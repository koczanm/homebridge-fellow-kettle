'use strict';

const { KettleBLE, withBleLock } = require('./ble');
const { version: PLUGIN_VERSION } = require('../package.json');

const DEFAULT_MIN_TEMP = 40;
const DEFAULT_MAX_TEMP = 100;
const DEFAULT_SCHEDULE_DELAY_SECONDS = 60;

/**
 * KettleAccessory — wires a single Fellow Stagg/Corvo EKG Pro kettle to a
 * HomeKit HeaterCooler service on a dynamic platform accessory.
 *
 * The kettle cannot be turned on directly over BLE, so "Active = ON" is
 * implemented by setting a one-time schedule a short time in the future, and
 * "Active = OFF" cancels that schedule.
 *
 * BLE connections are opened per command and closed afterwards. All BLE work
 * is serialized through a simple promise queue so commands never overlap.
 */
class KettleAccessory {
  /**
   * @param {object} platform   FellowKettlePlatform instance.
   * @param {object} accessory  Homebridge PlatformAccessory.
   * @param {object} device     This kettle's config block.
   */
  constructor(platform, accessory, device) {
    this.platform = platform;
    this.accessory = accessory;
    this.log = platform.log;
    this.api = platform.api;

    this.Service = platform.Service;
    this.Characteristic = platform.Characteristic;

    this.config = device || {};
    this.name = this.config.name || 'Kettle';
    this.deviceName = this.config.deviceName;
    this.minTemperature = numberOr(this.config.minTemperature, DEFAULT_MIN_TEMP);
    this.maxTemperature = numberOr(this.config.maxTemperature, DEFAULT_MAX_TEMP);
    this.scheduleDelaySeconds = Math.max(
      1,
      numberOr(this.config.scheduleDelaySeconds, DEFAULT_SCHEDULE_DELAY_SECONDS)
    );

    if (!this.deviceName) {
      this.log.error(
        `[${this.name}] Missing required "deviceName"; this kettle will not work.`
      );
    }

    if (this.minTemperature > this.maxTemperature) {
      this.log.warn(
        `[${this.name}] minTemperature (${this.minTemperature}) > maxTemperature ` +
          `(${this.maxTemperature}); swapping them.`
      );
      const tmp = this.minTemperature;
      this.minTemperature = this.maxTemperature;
      this.maxTemperature = tmp;
    }

    // Logical state mirrored to HomeKit.
    this.active = this.Characteristic.Active.INACTIVE;
    this.targetTemperature = clamp(
      numberOr(this.config.defaultTemperature, this.maxTemperature),
      this.minTemperature,
      this.maxTemperature
    );

    // Serializes BLE commands.
    this._queue = Promise.resolve();

    this._setupServices();
  }

  _setupServices() {
    const { Service, Characteristic } = this;

    // Accessory information.
    const info =
      this.accessory.getService(Service.AccessoryInformation) ||
      this.accessory.addService(Service.AccessoryInformation);
    info
      .setCharacteristic(Characteristic.Manufacturer, 'Fellow')
      .setCharacteristic(Characteristic.Model, 'Stagg/Corvo EKG Pro')
      .setCharacteristic(Characteristic.SerialNumber, this.deviceName || 'unknown')
      .setCharacteristic(Characteristic.FirmwareRevision, PLUGIN_VERSION);

    // HeaterCooler service.
    this.service =
      this.accessory.getService(Service.HeaterCooler) ||
      this.accessory.addService(Service.HeaterCooler, this.name);
    this.service.setCharacteristic(Characteristic.Name, this.name);

    // Active (on/off).
    this.service
      .getCharacteristic(Characteristic.Active)
      .onGet(() => this.active)
      .onSet(this._handleActiveSet.bind(this));

    // CurrentHeaterCoolerState — HEATING when on, INACTIVE when off.
    this.service
      .getCharacteristic(Characteristic.CurrentHeaterCoolerState)
      .setProps({
        validValues: [
          Characteristic.CurrentHeaterCoolerState.INACTIVE,
          Characteristic.CurrentHeaterCoolerState.HEATING,
        ],
      })
      .onGet(() => this._currentHeaterCoolerState());

    // TargetHeaterCoolerState — locked to HEAT.
    this.service
      .getCharacteristic(Characteristic.TargetHeaterCoolerState)
      .setProps({
        validValues: [Characteristic.TargetHeaterCoolerState.HEAT],
      })
      .onGet(() => Characteristic.TargetHeaterCoolerState.HEAT)
      .onSet(() => {
        // Locked to HEAT; ignore any other request.
      });
    this.service.updateCharacteristic(
      Characteristic.TargetHeaterCoolerState,
      Characteristic.TargetHeaterCoolerState.HEAT
    );

    // CurrentTemperature — kettle doesn't report live temp, so mirror target.
    this.service
      .getCharacteristic(Characteristic.CurrentTemperature)
      .setProps({
        minValue: 0,
        maxValue: this.maxTemperature,
        minStep: 1,
      })
      .onGet(() => this.targetTemperature);

    // HeatingThresholdTemperature — the user-facing setpoint.
    this.service
      .getCharacteristic(Characteristic.HeatingThresholdTemperature)
      .setProps({
        minValue: this.minTemperature,
        maxValue: this.maxTemperature,
        minStep: 1,
      })
      .onGet(() => this.targetTemperature)
      .onSet(this._handleTargetTemperatureSet.bind(this));

    // Initialize displayed values.
    this.service.updateCharacteristic(
      Characteristic.HeatingThresholdTemperature,
      this.targetTemperature
    );
    this.service.updateCharacteristic(
      Characteristic.CurrentTemperature,
      this.targetTemperature
    );
    this.service.updateCharacteristic(
      Characteristic.CurrentHeaterCoolerState,
      this._currentHeaterCoolerState()
    );
  }

  _currentHeaterCoolerState() {
    const { Characteristic } = this;
    return this.active === Characteristic.Active.ACTIVE
      ? Characteristic.CurrentHeaterCoolerState.HEATING
      : Characteristic.CurrentHeaterCoolerState.INACTIVE;
  }

  /**
   * Serialize a BLE operation. Returns a promise that resolves with fn's value.
   * @param {() => Promise<any>} fn
   */
  _enqueue(fn) {
    const run = this._queue.then(fn, fn);
    // Keep the chain alive even if fn rejects.
    this._queue = run.catch(() => {});
    return run;
  }

  /**
   * Open a BLE connection, run fn(ble), then always disconnect.
   * @param {(ble: KettleBLE) => Promise<any>} fn
   */
  async _withConnection(fn) {
    // The global BLE lock serializes sessions across every configured kettle,
    // since @abandonware/noble is a process-wide singleton.
    return withBleLock(async () => {
      const ble = new KettleBLE({
        deviceName: this.deviceName,
        log: this.log,
      });
      try {
        await ble.connect();
        return await fn(ble);
      } finally {
        await ble.disconnect();
      }
    });
  }

  /**
   * Compute the next scheduled boil time: now + scheduleDelaySeconds, rounded
   * up to the next full minute.
   * @returns {Date}
   */
  _computeTargetTime() {
    const now = new Date();
    const target = new Date(now);
    target.setSeconds(0, 0);
    target.setMinutes(target.getMinutes() + 1);
    // Push out a whole minute at a time until we satisfy the requested delay.
    // (The default 60s delay rounds up to the next full minute.)
    while (target - now < this.scheduleDelaySeconds * 1000) {
      target.setMinutes(target.getMinutes() + 1);
    }
    return target;
  }

  async _handleActiveSet(value) {
    const { Characteristic } = this;
    const previous = this.active;

    if (value === previous) {
      return;
    }

    if (!this.deviceName) {
      this.log.error(
        `[${this.name}] Cannot control kettle: "deviceName" not configured.`
      );
      this._revertActive(previous);
      throw new this.api.hap.HapStatusError(
        this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
      );
    }

    try {
      if (value === Characteristic.Active.ACTIVE) {
        await this._enqueue(() => this._turnOn());
      } else {
        await this._enqueue(() => this._turnOff());
      }
      this.active = value;
      this.service.updateCharacteristic(
        Characteristic.CurrentHeaterCoolerState,
        this._currentHeaterCoolerState()
      );
    } catch (err) {
      this.log.error(`[${this.name}] Failed to set Active=${value}: ${err.message}`);
      this._revertActive(previous);
      throw new this.api.hap.HapStatusError(
        this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
      );
    }
  }

  async _turnOn() {
    return this._withConnection(async (ble) => {
      await ble.syncClock();
      const target = this._computeTargetTime();
      this.log.info(
        `[${this.name}] Scheduling heat to ${this.targetTemperature}°C at ` +
          `${pad(target.getHours())}:${pad(target.getMinutes())}`
      );
      await ble.setSchedule(
        target.getHours(),
        target.getMinutes(),
        this.targetTemperature
      );
    });
  }

  async _turnOff() {
    return this._withConnection(async (ble) => {
      this.log.info(`[${this.name}] Cancelling schedule (off)`);
      await ble.cancelSchedule();
    });
  }

  _revertActive(previous) {
    const { Characteristic } = this;
    this.active = previous;
    // Defer so HomeKit accepts the revert after the failed write.
    setTimeout(() => {
      this.service.updateCharacteristic(Characteristic.Active, previous);
      this.service.updateCharacteristic(
        Characteristic.CurrentHeaterCoolerState,
        this._currentHeaterCoolerState()
      );
    }, 100);
  }

  async _handleTargetTemperatureSet(value) {
    const { Characteristic } = this;
    const temp = clamp(Math.round(value), this.minTemperature, this.maxTemperature);
    const previous = this.targetTemperature;
    this.targetTemperature = temp;

    // Mirror to CurrentTemperature (kettle has no live temp readout).
    this.service.updateCharacteristic(Characteristic.CurrentTemperature, temp);

    // If active, re-apply the schedule with the new temperature.
    if (this.active === Characteristic.Active.ACTIVE) {
      try {
        await this._enqueue(() => this._turnOn());
      } catch (err) {
        this.log.error(
          `[${this.name}] Failed to re-apply schedule at ${temp}°C: ${err.message}`
        );
        this.targetTemperature = previous;
        setTimeout(() => {
          this.service.updateCharacteristic(
            Characteristic.HeatingThresholdTemperature,
            previous
          );
          this.service.updateCharacteristic(
            Characteristic.CurrentTemperature,
            previous
          );
        }, 100);
        throw new this.api.hap.HapStatusError(
          this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE
        );
      }
    }
  }
}

function numberOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function pad(n) {
  return String(n).padStart(2, '0');
}

module.exports = { KettleAccessory };
