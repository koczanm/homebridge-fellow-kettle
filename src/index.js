'use strict';

const { FellowKettlePlatform, PLUGIN_NAME, PLATFORM_NAME } = require('./platform');

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, FellowKettlePlatform);
};
