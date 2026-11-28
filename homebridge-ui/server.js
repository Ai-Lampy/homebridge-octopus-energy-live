'use strict';
const diagnostics = require('./diagnostics');
// Dynamic import also supports Node 22 versions before require(ESM) was enabled.
async function start() {
const { HomebridgePluginUiServer } = await import('@homebridge/plugin-ui-utils');
class UiServer extends HomebridgePluginUiServer {
  constructor() {
    super();
    const nextAllowed = new Map();
    this.onRequest('/schema', async () => require('../config.schema.json'));
    for (const route of ['connection', 'status', 'tariffs']) {
      this.onRequest(`/${route}`, async payload => {
        try {
          if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.platform !== 'OctopusEnergyLive') {
            throw new diagnostics.SafeError('Select an Octopus Energy Live configuration first.');
          }
          if (route === 'status') return await diagnostics.readingStatus(this.homebridgeStoragePath, payload);
          if (Date.now() < (nextAllowed.get(route) || 0)) throw new diagnostics.SafeError('Wait 60 seconds before repeating this check.');
          nextAllowed.set(route, Date.now() + 60000);
          return await (route === 'connection' ? diagnostics.connectionTest(payload) : diagnostics.tariffPrices(payload));
        } catch (error) { return { error: diagnostics.safeMessage(error) }; }
      });
    }
    this.ready();
  }
}
new UiServer();
}
start().catch(() => { console.error('Octopus settings server could not start. Check the plugin installation.'); });
