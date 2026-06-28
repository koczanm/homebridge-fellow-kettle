'use strict';

// All read/write/notify happen on this single characteristic.
// noble wants UUIDs without dashes, lowercase.
const CHARACTERISTIC_UUID = '2291c4b55d7f4477a88bb266edb97142';

// State blob is 17 bytes.
const STATE_LENGTH = 17;

// Byte offsets within the state blob.
const BYTE = Object.freeze({
  FLAGS: 0, // bit 3 = schedule enabled
  UNIT_FLAGS: 1, // bit 1 = units (Celsius), bit 3 = pre-boil
  ALTITUDE: 2, // uint16 LE, spans bytes 2-3 (meters)
  TARGET_TEMP: 4, // target temperature, stored as celsius * 2
  SCHEDULE_TEMP: 6, // schedule temperature (celsius * 2), 0xc0 = disabled
  SCHEDULE_MINUTE: 8,
  SCHEDULE_HOUR: 9,
  CLOCK_MINUTE: 10,
  CLOCK_HOUR: 11,
  CLOCK_MODE: 12, // 0=off, 1=digital, 2=analog
  HOLD_TIME: 13, // minutes
  CHIME_VOLUME: 14, // 0-10
  LANGUAGE: 15,
  COUNTER: 16, // 8-bit rolling counter; bit 3 = schedule mode on activation
});

// Bit masks.
const FLAG_SCHEDULE_ENABLED = 0x08; // within BYTE.FLAGS
const FLAG_UNITS_CELSIUS = 0x02; // within BYTE.UNIT_FLAGS
const FLAG_PREBOIL = 0x08; // within BYTE.UNIT_FLAGS
const SCHEDULE_MODE_ONCE = 0x08; // within BYTE.COUNTER (set => ONCE, clear => DAILY)

// Clock modes (BYTE.CLOCK_MODE).
const CLOCK_MODE = Object.freeze({ OFF: 0, DIGITAL: 1, ANALOG: 2 });

// Temperatures are stored as whole-degree-Celsius * 2.
const TEMP_SCALE = 2;

// The counter byte wraps at 256.
const COUNTER_MAX = 0xff;

// Schedule temperature "disabled" sentinel.
const SCHEDULE_TEMP_DISABLED = 0xc0;

// How long to scan for the device before giving up.
const DEFAULT_CONNECT_TIMEOUT_MS = 30000;
// How long to wait for an individual GATT operation (connect/read/write/etc.).
const DEFAULT_OPERATION_TIMEOUT_MS = 15000;

// @abandonware/noble is a process-wide singleton: scanning and the "discover"
// event are global. Lazy-load it so a missing/broken native binding does not
// crash Homebridge at plugin-load time, and so it can be mocked in tests.
let _noble = null;
function getNoble() {
  if (!_noble) {
    _noble = require('@abandonware/noble');
  }
  return _noble;
}

// Because noble is global, all BLE sessions across every kettle must run one at
// a time. This module-level promise chain acts as a mutex.
let _bleLock = Promise.resolve();

/**
 * Run `fn` while holding the global BLE lock. Serializes all BLE access across
 * the whole plugin, even when multiple kettles are configured.
 * @param {() => Promise<any>} fn
 * @returns {Promise<any>}
 */
function withBleLock(fn) {
  const run = _bleLock.then(fn, fn);
  // Keep the chain alive regardless of how `fn` settles.
  _bleLock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * Reject if `promise` does not settle within `ms` milliseconds.
 * @param {Promise<any>} promise
 * @param {number} ms
 * @param {string} label
 */
function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${ms}ms`)),
      ms
    );
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * KettleBLE — low level BLE communication with a Fellow Stagg/Corvo EKG Pro.
 *
 * The kettle exposes a single characteristic carrying a 17-byte state blob.
 * Writes follow a read-modify-write pattern: read current state, modify the
 * relevant bytes, increment the counter byte (16), and write the whole blob.
 *
 * A connection is intended to be opened per command and closed afterwards;
 * see KettleAccessory for that lifecycle.
 */
class KettleBLE {
  /**
   * @param {object} opts
   * @param {string} opts.deviceName  Advertised BLE name, e.g. "EKG-a8-3d-54".
   * @param {object} [opts.log]       Homebridge-style logger (optional).
   * @param {number} [opts.connectTimeoutMs]
   */
  constructor({ deviceName, log, connectTimeoutMs, operationTimeoutMs } = {}) {
    if (!deviceName) {
      throw new Error('KettleBLE requires a deviceName');
    }
    this.deviceName = deviceName;
    this.log = log || console;
    this.connectTimeoutMs = connectTimeoutMs || DEFAULT_CONNECT_TIMEOUT_MS;
    this.operationTimeoutMs = operationTimeoutMs || DEFAULT_OPERATION_TIMEOUT_MS;

    this.peripheral = null;
    this.characteristic = null;
    this.state = null; // most recent raw Buffer (length STATE_LENGTH)

    this._onNotify = this._onNotify.bind(this);
  }

  /**
   * Wait for the noble adapter to reach the "poweredOn" state.
   */
  _waitPoweredOn() {
    const noble = getNoble();
    return new Promise((resolve, reject) => {
      if (noble.state === 'poweredOn') {
        resolve();
        return;
      }

      const onState = (state) => {
        if (state === 'poweredOn') {
          cleanup();
          resolve();
        } else if (state === 'unsupported' || state === 'unauthorized') {
          cleanup();
          reject(new Error(`BLE adapter unavailable: ${state}`));
        }
      };

      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('Timed out waiting for BLE adapter to power on'));
      }, this.connectTimeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        noble.removeListener('stateChange', onState);
      };

      noble.on('stateChange', onState);
    });
  }

  /**
   * Scan for the configured device by advertised name.
   * @returns {Promise<object>} noble peripheral
   */
  _scanForDevice() {
    const noble = getNoble();
    return new Promise((resolve, reject) => {
      let settled = false;

      const onDiscover = (peripheral) => {
        const localName =
          peripheral.advertisement && peripheral.advertisement.localName;
        if (localName === this.deviceName) {
          finish(null, peripheral);
        }
      };

      const timer = setTimeout(() => {
        finish(new Error(`Device "${this.deviceName}" not found while scanning`));
      }, this.connectTimeoutMs);

      const finish = (err, peripheral) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        noble.removeListener('discover', onDiscover);
        noble
          .stopScanningAsync()
          .catch(() => {})
          .finally(() => {
            if (err) {
              reject(err);
            } else {
              resolve(peripheral);
            }
          });
      };

      noble.on('discover', onDiscover);
      noble.startScanningAsync([], false).catch((err) => finish(err));
    });
  }

  /**
   * Scan, connect, discover the characteristic, read the initial state and
   * subscribe to notifications.
   */
  async connect() {
    await this._waitPoweredOn();
    this.peripheral = await this._scanForDevice();

    this.peripheral.once('disconnect', () => {
      this.characteristic = null;
      this.peripheral = null;
    });

    await withTimeout(
      this.peripheral.connectAsync(),
      this.operationTimeoutMs,
      'connect'
    );

    const { characteristics } = await withTimeout(
      this.peripheral.discoverSomeServicesAndCharacteristicsAsync(
        [],
        [CHARACTERISTIC_UUID]
      ),
      this.operationTimeoutMs,
      'discover characteristics'
    );

    if (!characteristics || characteristics.length === 0) {
      throw new Error('Kettle characteristic not found');
    }
    this.characteristic = characteristics[0];

    // Read initial state.
    const data = await withTimeout(
      this.characteristic.readAsync(),
      this.operationTimeoutMs,
      'read state'
    );
    this._storeState(data);

    // Subscribe to notifications to keep our cached state fresh.
    this.characteristic.on('data', this._onNotify);
    try {
      await withTimeout(
        this.characteristic.subscribeAsync(),
        this.operationTimeoutMs,
        'subscribe'
      );
    } catch (err) {
      // Notifications are nice-to-have; reads still work without them.
      this.log.debug(`Could not subscribe to notifications: ${err.message}`);
    }

    return this.getState();
  }

  /**
   * Disconnect and tear down listeners.
   */
  async disconnect() {
    if (this.characteristic) {
      this.characteristic.removeListener('data', this._onNotify);
      try {
        await withTimeout(
          this.characteristic.unsubscribeAsync(),
          this.operationTimeoutMs,
          'unsubscribe'
        );
      } catch {
        // Best-effort cleanup; ignore failures.
      }
      this.characteristic = null;
    }
    if (this.peripheral) {
      try {
        await withTimeout(
          this.peripheral.disconnectAsync(),
          this.operationTimeoutMs,
          'disconnect'
        );
      } catch {
        // Best-effort cleanup; ignore failures.
      }
      this.peripheral = null;
    }
  }

  _onNotify(data) {
    this._storeState(data);
  }

  _storeState(data) {
    if (!Buffer.isBuffer(data)) {
      data = Buffer.from(data);
    }
    if (data.length < STATE_LENGTH) {
      throw new Error(
        `Unexpected state length ${data.length}, expected ${STATE_LENGTH}`
      );
    }
    // Keep a private copy so external mutation can't corrupt us.
    this.state = Buffer.from(data.subarray(0, STATE_LENGTH));
  }

  _ensureState() {
    if (!this.state) {
      throw new Error('No kettle state available; call connect() first');
    }
  }

  _ensureCharacteristic() {
    if (!this.characteristic) {
      throw new Error('Not connected to kettle');
    }
  }

  /**
   * Parse the cached 17-byte blob into a friendly object.
   * @returns {object}
   */
  getState() {
    this._ensureState();
    const b = this.state;
    const scheduleTemp = b[BYTE.SCHEDULE_TEMP];
    return {
      scheduleEnabled: (b[BYTE.FLAGS] & FLAG_SCHEDULE_ENABLED) !== 0,
      unitsCelsius: (b[BYTE.UNIT_FLAGS] & FLAG_UNITS_CELSIUS) !== 0,
      preBoil: (b[BYTE.UNIT_FLAGS] & FLAG_PREBOIL) !== 0,
      altitude: b.readUInt16LE(BYTE.ALTITUDE),
      targetTemperature: b[BYTE.TARGET_TEMP] / TEMP_SCALE,
      scheduleTemperature:
        scheduleTemp === SCHEDULE_TEMP_DISABLED ? null : scheduleTemp / TEMP_SCALE,
      scheduleMinutes: b[BYTE.SCHEDULE_MINUTE],
      scheduleHours: b[BYTE.SCHEDULE_HOUR],
      clockMinutes: b[BYTE.CLOCK_MINUTE],
      clockHours: b[BYTE.CLOCK_HOUR],
      clockMode: b[BYTE.CLOCK_MODE], // 0=off, 1=digital, 2=analog
      holdTime: b[BYTE.HOLD_TIME],
      chimeVolume: b[BYTE.CHIME_VOLUME],
      language: b[BYTE.LANGUAGE],
      // Full 8-bit rolling counter. Note: bit 3 is the schedule mode only at
      // the moment a schedule is activated; since the counter rolls through
      // that bit it is not a reliable read-back of ONCE vs DAILY.
      counter: b[BYTE.COUNTER],
      raw: Buffer.from(b),
    };
  }

  /**
   * Read-modify-write: apply a mutator to a copy of the current state,
   * increment the counter byte, and write it back.
   *
   * @param {(buf: Buffer) => void} mutate
   */
  async _writeState(mutate) {
    this._ensureCharacteristic();
    this._ensureState();

    const buf = Buffer.from(this.state);
    mutate(buf);

    // The counter is a full 8-bit rolling value: increment by one (wrapping at
    // 256) on every write. When activating a schedule the mutator sets/clears
    // the schedule-mode bit (0x08) *before* this increment, so the ONCE/DAILY
    // semantics fall out of the same operation.
    buf[BYTE.COUNTER] = (buf[BYTE.COUNTER] + 1) & COUNTER_MAX;

    // withoutResponse = false to get an ack from the kettle.
    await withTimeout(
      this.characteristic.writeAsync(buf, false),
      this.operationTimeoutMs,
      'write state'
    );
    this._storeState(buf);
    return this.getState();
  }

  /**
   * Sync the kettle clock to current system time. Enables the digital clock
   * (mode 1) if the clock is currently off (mode 0).
   */
  async syncClock() {
    const now = new Date();
    return this._writeState((buf) => {
      buf[BYTE.CLOCK_MINUTE] = now.getMinutes();
      buf[BYTE.CLOCK_HOUR] = now.getHours();
      if (buf[BYTE.CLOCK_MODE] === CLOCK_MODE.OFF) {
        buf[BYTE.CLOCK_MODE] = CLOCK_MODE.DIGITAL;
      }
    });
  }

  /**
   * Activate a one-time (ONCE) schedule.
   * @param {number} hour         target hour (0-23)
   * @param {number} minute       target minute (0-59)
   * @param {number} tempCelsius  target temperature in °C
   */
  async setSchedule(hour, minute, tempCelsius) {
    return this._writeState((buf) => {
      buf[BYTE.FLAGS] |= FLAG_SCHEDULE_ENABLED;
      buf[BYTE.SCHEDULE_TEMP] = Math.round(tempCelsius * TEMP_SCALE);
      buf[BYTE.SCHEDULE_MINUTE] = minute;
      buf[BYTE.SCHEDULE_HOUR] = hour;
      // ONCE mode: set the mode bit before the counter increment, yielding
      // (byte | 0x08) + 1. (DAILY mode would instead clear it: &= ~0x08.)
      buf[BYTE.COUNTER] |= SCHEDULE_MODE_ONCE;
    });
  }

  /**
   * Cancel any active schedule.
   */
  async cancelSchedule() {
    return this._writeState((buf) => {
      buf[BYTE.FLAGS] &= ~FLAG_SCHEDULE_ENABLED;
      buf[BYTE.SCHEDULE_TEMP] = SCHEDULE_TEMP_DISABLED;
      buf[BYTE.SCHEDULE_MINUTE] = 0;
      buf[BYTE.SCHEDULE_HOUR] = 0;
    });
  }

  /**
   * Set the kettle's normal target temperature (byte 4).
   * @param {number} tempCelsius
   */
  async setTargetTemperature(tempCelsius) {
    return this._writeState((buf) => {
      buf[BYTE.TARGET_TEMP] = Math.round(tempCelsius * TEMP_SCALE);
    });
  }
}

module.exports = {
  KettleBLE,
  withBleLock,
  CHARACTERISTIC_UUID,
  STATE_LENGTH,
  SCHEDULE_TEMP_DISABLED,
};
