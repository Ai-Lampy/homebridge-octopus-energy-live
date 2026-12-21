// Exercise the installed npm tarball, not the development checkout. No real
// account, network polling, bridge publication or Homebridge storage required.
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [, , prefix, expected] = process.argv;
assert(prefix && expected, 'Provide the isolated npm prefix and expected Homebridge version');
const modules = resolve(prefix, 'node_modules');
const name = 'homebridge-octopus-energy-live';
const plugin = join(modules, name);
const bridge = join(modules, 'homebridge');
const load = file => import(pathToFileURL(file).href);
const metadata = async dir => JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
const hb = await metadata(bridge);
assert.equal(hb.version, expected);
const { HomebridgeAPI } = await load(join(bridge, dirname(hb.main), 'api.js'));
const api = new HomebridgeAPI();
const { default: register } = await load(join(plugin, (await metadata(plugin)).main));
let Platform;
api.once('registerPlatform', (alias, constructor) => {
  assert.equal(alias, 'OctopusEnergyLive');
  Platform = constructor;
});
register(api);
const config = {
  platform: 'OctopusEnergyLive', apiKey: 'offline',
  import: { mpan: '1234567890123', meterSerial: 'TEST1' },
  gas: { mprn: '123456789', meterSerial: 'TEST2', unit: 'kWh' },
};
const registered = [];
api.on('registerPlatformAccessories', accessories => registered.push(...accessories));
const platform = new Platform(console, config, api);
// Run discovery only: didFinishLaunching would also start the polling timers.
await platform.discoverMeters();
assert.deepEqual(registered.map(a => a.displayName), ['Electricity Meter', 'Gas Meter']);
assert.equal(new Set(registered.map(a => a.UUID)).size, 2);
console.log('Homebridge', expected, 'registered both meter accessories');

if (expected === '2.6.0') await checkUi();

async function checkUi() {
  const ui = join(modules, 'homebridge-config-ui-x');
  const pkg = await metadata(ui);
  assert.equal(pkg.version, '5.31.0');
  const { PluginsSettingsUiService } = await load(join(ui,
    'dist/modules/custom-plugins/plugins-settings-ui/plugins-settings-ui.service.js'));
  const storagePath = await mkdtemp(join(tmpdir(), 'octopus-ui-'));
  const service = new PluginsSettingsUiService(console, {}, {
    uiSettings: () => ({}), webRoot: '', package: pkg, storagePath, configPath: join(storagePath, 'config.json'),
  }, {});
  const meta = {
    publicPath: join(plugin, 'homebridge-ui/public'),
    serverPath: join(plugin, 'homebridge-ui/server.js'), plugin: { name },
  };
  service.pluginUiMetadataCache.set(name, meta);
  const html = await service.buildIndexHtml(meta, '');
  assert(html.includes('Gas troubleshooting') && html.includes('src="ui.js"') && html.includes('ui.js?v=' + pkg.version));
  const { ReadingStatusStore } = await load(join(plugin, 'dist/status.js'));
  const store = new ReadingStatusStore(storagePath, config);
  store.report('gas', true, 1800, 'home-mini', new Date());
  await store.flush();
  const client = new EventEmitter();
  const signal = AbortSignal.timeout(20000);
  try {
    const ready = once(client, 'ready', { signal });
    await service.startCustomUiHandler(name, client);
    await ready;
    for (const path of ['/schema', '/status', '/connection', '/tariffs']) {
      const response = once(client, 'response', { signal });
      client.emit('request', { action: 'request', path, requestId: path, body: { ...config, apiKey: '' } });
      const [{ success, data, requestId }] = await response;
      assert.equal(requestId, path);
      assert(success);
      if (path === '/schema') {
        assert.deepEqual(data.layout[0].tabs.map(tab => tab.title), ['Account Info', 'Electricity', 'Gas']);
      } else if (path === '/status') {
        assert.equal(data.meters[0].status, 'Reading received');
      } else {
        assert.match(data.error, path === '/connection' ? /API key/ : /tariff information/);
      }
    }
    console.log('Homebridge UI', pkg.version, 'settings and diagnostic routes passed');
  } finally {
    client.emit('end');
  }
}
