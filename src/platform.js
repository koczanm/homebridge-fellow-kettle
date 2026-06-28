'use strict';

const { KettleAccessory } = require('./accessory');

const PLUGIN_NAME = 'homebridge-fellow-kettle';
const PLATFORM_NAME = 'FellowKettle';

/**
 * FellowKettlePlatform — a dynamic Homebridge platform that exposes one or more
 * Fellow Stagg/Corvo EKG Pro kettles, configured entirely through the
 * Homebridge Config UI X settings form (see config.schema.json).
 */
class FellowKettlePlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;

    // Restored cached accessories, keyed by UUID.
    this.accessories = new Map();
    // Live KettleAccessory handlers, keyed by UUID.
    this.handlers = new Map();

    if (!api) {
      // Running outside Homebridge (e.g. tests).
      return;
    }

    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    this.api.on('didFinishLaunching', () => this.discoverDevices());
  }

  /**
   * Called by Homebridge for each accessory restored from disk cache.
   */
  configureAccessory(accessory) {
    this.log.debug(`Restoring cached accessory: ${accessory.displayName}`);
    this.accessories.set(accessory.UUID, accessory);
  }

  /**
   * Reconcile configured kettles with registered accessories.
   */
  discoverDevices() {
    const kettles = Array.isArray(this.config.kettles) ? this.config.kettles : [];
    const activeUUIDs = new Set();
    const seenDeviceNames = new Set();

    for (const device of kettles) {
      if (!device || !device.deviceName) {
        this.log.warn('Skipping a kettle entry with no "deviceName" configured.');
        continue;
      }

      if (seenDeviceNames.has(device.deviceName)) {
        this.log.warn(
          `Skipping duplicate kettle with deviceName "${device.deviceName}".`
        );
        continue;
      }
      seenDeviceNames.add(device.deviceName);

      const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${device.deviceName}`);
      activeUUIDs.add(uuid);

      let accessory = this.accessories.get(uuid);
      if (accessory) {
        this.log.info(
          `Configuring existing kettle: ${device.name || device.deviceName}`
        );
        accessory.displayName = device.name || accessory.displayName;
        accessory.context.device = device;
        this.api.updatePlatformAccessories([accessory]);
      } else {
        this.log.info(`Adding new kettle: ${device.name || device.deviceName}`);
        accessory = new this.api.platformAccessory(device.name || 'Kettle', uuid);
        accessory.context.device = device;
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        this.accessories.set(uuid, accessory);
      }

      this.handlers.set(uuid, new KettleAccessory(this, accessory, device));
    }

    // Remove accessories that are no longer in the config.
    for (const [uuid, accessory] of this.accessories) {
      if (!activeUUIDs.has(uuid)) {
        this.log.info(
          `Removing kettle no longer in config: ${accessory.displayName}`
        );
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [
          accessory,
        ]);
        this.accessories.delete(uuid);
        this.handlers.delete(uuid);
      }
    }
  }
}

module.exports = { FellowKettlePlatform, PLUGIN_NAME, PLATFORM_NAME };
