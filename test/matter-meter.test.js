const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { readOnlyMeterHandlers, resetMeterStartupState } = require('../dist/matterMeter');
const { OctopusEnergyLivePlatform } = require('../dist/platform');
const { OctopusGasMeterAccessory } = require('../dist/gasAccessory');
const { dailyGasLabel } = require('../dist/gas');

const clusterNames = { OnOff: 'onOff', ElectricalPowerMeasurement: 'electricalPowerMeasurement' };

test('read-only meters reject Off and Toggle with a Matter status, and accept On', async () => {
  class InvalidAction extends Error {}
  const handlers = readOnlyMeterHandlers({ InvalidAction });
  await assert.doesNotReject(handlers.on());
  await assert.rejects(handlers.off(), InvalidAction);
  await assert.rejects(handlers.toggle(), InvalidAction);
});

test('read-only commands remain rejected on older bridges without status helpers', async () => {
  await assert.rejects(readOnlyMeterHandlers().off(), /read-only energy meter/);
  await assert.rejects(readOnlyMeterHandlers({}).toggle(), /read-only energy meter/);
});

test('startup resets live power and On state without overwriting energy or the daily proxy', async () => {
  const updates = [];
  const matter = { clusterNames, updateAccessoryState: async (...args) => { updates.push(args); } };
  const meters = [
    { UUID: 'electricity', clusters: { electricalPowerMeasurement: { activePower: 2300000 }, electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 9000 } } } },
    { UUID: 'gas', clusters: { electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 1000 } } } },
    { UUID: 'gas-live', clusters: { electricalPowerMeasurement: { activePower: 0 } } },
    { UUID: 'daily-gas', context: { powerDisplayProxy: true }, clusters: { electricalPowerMeasurement: { activePower: 1403000 } } },
  ];
  await resetMeterStartupState(matter, meters, () => assert.fail('Unexpected failure'));
  assert.deepEqual(updates.filter(([, cluster]) => cluster === clusterNames.ElectricalPowerMeasurement), [
    ['electricity', 'electricalPowerMeasurement', { activePower: null }],
    ['gas-live', 'electricalPowerMeasurement', { activePower: null }],
  ]);
  assert.equal(updates.filter(([, cluster]) => cluster === 'onOff').length, 4);
  assert(!updates.some(([, cluster]) => cluster === 'electricalEnergyMeasurement'));
});

test('one startup failure does not skip the other cluster or remaining meters', async () => {
  const updates = [], errors = [];
  await resetMeterStartupState({ clusterNames, updateAccessoryState: async (...args) => {
    updates.push(args);
    if (args[1] === 'electricalPowerMeasurement') throw new Error('unavailable');
  } }, [{ UUID: 'one', clusters: { electricalPowerMeasurement: {} } }, { UUID: 'two' }],
  (...args) => errors.push(args));
  assert.deepEqual(errors, [['one', 'electricalPowerMeasurement']]);
  assert.equal(updates.length, 3);
});

test('all three meter profiles use read-only handlers and reset only after registration', async () => {
  const source = await fs.readFile(path.join(__dirname, '../src/platform.ts'), 'utf8');
  assert.equal(source.match(/onOff: readOnlyMeterHandlers\(matter.status\)/g).length, 3);
  assert(source.indexOf('await resetMeterStartupState') > source.indexOf('await matter.registerPlatformAccessories'));
});

function gasPlatform(matter) {
  return Object.assign(Object.create(OctopusEnergyLivePlatform.prototype), {
    api: { matter, isMatterEnabled: () => true, hap: { uuid: { generate: value => value } } },
    log: { info() {}, debug() {}, warn() {} }, accessories: [], matterAccessories: [],
    pendingMatterRegistrations: [], pendingMatterUnregistrations: [],
    config: { gas: { mprn: '123456789', meterSerial: 'sample', exposeDailyUsageAccessory: true } },
  });
}

test('daily name mode is opt-in, reversible and replaces only the daily gas endpoint', async () => {
  const platform = gasPlatform({ deviceTypes: { OnOffOutlet: 'outlet' } });
  const gas = platform.config.gas;
  const cached = { context: { lastGasValuesAreKWh: true, lastGasTotalConsumption: 13.173 } };
  const register = () => platform.registerMatterDailyGasUsage(gas, cached);
  const original = await register();
  assert.equal(original, 'matter-gas-daily-usage-123456789-sample');
  const originalOutlet = platform.matterAccessories[0];
  assert.equal(originalOutlet.displayName, 'Gas Used Today');
  assert.equal(originalOutlet.clusters.electricalPowerMeasurement.activePower, 13173000);
  platform.pendingMatterRegistrations.length = 0;
  const electricity = { UUID: 'electricity', context: { fuel: 'electricity' } };
  platform.matterAccessories.push(electricity);
  gas.dynamicDailyName = true;
  const dynamic = await register();
  assert.notEqual(dynamic, original);
  await platform.removeStaleGasAccessories();
  assert.deepEqual(platform.pendingMatterUnregistrations.map(a => a.UUID), [original]);
  cached.context.lastGasTotalConsumption = 14;
  assert.equal(await register(), dynamic);
  assert.equal(platform.matterAccessories.length, 2);
  gas.dynamicDailyName = false;
  assert.equal(await register(), original);
  await platform.removeStaleGasAccessories();
  assert.deepEqual(platform.pendingMatterUnregistrations.map(a => a.UUID), [original, dynamic]);
  assert(platform.matterAccessories.includes(electricity));
  assert(Buffer.byteLength(dailyGasLabel(1e20)) <= 32);
});

test('startup retries a stale daily label and skips duplicate verified updates', async () => {
  let reads = 0;
  const names = [];
  const platform = gasPlatform({ deviceTypes: { OnOffOutlet: 'outlet' }, clusterNames,
    registerPlatformAccessories: async () => {},
    updatePlatformAccessories: async ([item]) => names.push(item.displayName),
    updateAccessoryState: async () => {},
    getAccessoryState: () => ({ nodeLabel: ++reads === 1 ? 'old' : 'Gas 14.24 kWh' }),
  });
  const id = await platform.registerMatterDailyGasUsage({ ...platform.config.gas, dynamicDailyName: true },
    { context: { lastGasValuesAreKWh: true, lastGasTotalConsumption: 14.239 } });
  await platform.flushMatterAccessoryChanges();
  assert.equal(reads, 2);
  await platform.syncDailyGasName(id, 'Gas 14.24 kWh');
  assert.deepEqual(names, ['Gas 14.24 kWh', 'Gas 14.24 kWh']);
});

test('real Homebridge 2.5.1 offline endpoints handle read-only power and name-only daily gas', { timeout: 20000 }, async () => {
  // Test-only access to Homebridge internals; production uses only api.matter.
  const hb = path.dirname(require.resolve('homebridge'));
  const load = file => import(pathToFileURL(path.join(hb, file)).href);
  const { AccessoryManager } = await load('matter/server/AccessoryManager.js');
  const { StateManager } = await load('matter/server/StateManager.js');
  const { MatterServer } = await load('matter/server.js');
  const { BehaviorRegistry, RegistryManager } = await load('matter/behaviors/index.js');
  const { MatterStatus } = await load('matter/errors.js');
  const { deviceTypes } = await load('matter/types.js');
  const { Endpoint, Environment, ServerNode } = await import('@matter/main');
  const { Filesystem } = await import('@matter/general');
  const { AggregatorEndpoint } = await import('@matter/main/endpoints');
  const { NodeJsFilesystem } = await import('@matter/nodejs');
  const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'octopus-matter-test-'));
  let node;
  try {
    const environment = new Environment('octopus-test', Environment.default);
    environment.vars.set('log.level', 'fatal');
    environment.set(Filesystem, new NodeJsFilesystem(storage));
    node = await ServerNode.create({ id: 'octopus-test', environment, network: { port: 0 } });
    const aggregator = new Endpoint(AggregatorEndpoint, { id: 'aggregator' });
    await node.add(aggregator);
    const accessories = new Map();
    const stateManager = new StateManager(accessories, new EventEmitter(), () => false);
    const manager = new AccessoryManager();
    const accessory = {
      UUID: 'octopus-test-meter', displayName: 'Test Meter', manufacturer: 'Octopus Energy',
      model: 'Electricity meter', serialNumber: 'test', context: {}, deviceType: deviceTypes.OnOffOutlet,
      clusters: { onOff: { onOff: true }, electricalPowerMeasurement: { activePower: null },
        electricalEnergyMeasurement: { cumulativeEnergyImported: { energy: 9000000 } } },
      handlers: { onOff: readOnlyMeterHandlers(MatterStatus) },
    };
    manager.keepKnownState(accessory.clusters, { onOff: { onOff: false }, electricalPowerMeasurement: { activePower: 2300000 } });
    assert.equal(accessory.clusters.electricalPowerMeasurement.activePower, 2300000);
    const registration = {
      config: {}, accessories, behaviorRegistry: new BehaviorRegistry(accessories), registryManager: new RegistryManager(),
      accessoryCache: null, getServerNode: () => node, getAggregator: () => aggregator,
      getIsRunning: () => false, getMonitoringEnabled: () => false, isCommissioned: () => false,
    };
    await manager.registerAccessory('homebridge-octopus-energy-live', 'OctopusEnergyLive', accessory, registration);
    const endpoint = accessories.get(accessory.UUID).endpoint;
    await resetMeterStartupState({ clusterNames,
      updateAccessoryState: (...args) => stateManager.updateAccessoryState(...args),
    }, [accessory], () => assert.fail('Startup reset failed'));
    assert.equal(endpoint.state.electricalPowerMeasurement.activePower, null);
    assert.equal(endpoint.state.onOff.onOff, true);
    assert.equal(Number(endpoint.state.electricalEnergyMeasurement.cumulativeEnergyImported.energy), 9000000);
    for (const command of ['off', 'toggle']) {
      await assert.rejects(endpoint.act(agent => agent.onOff[command]()), /read-only energy meter/);
      assert.equal(endpoint.state.onOff.onOff, true);
    }
    await endpoint.act(agent => agent.onOff.on());
    assert.equal(endpoint.state.onOff.onOff, true);

    const writes = [];
    const savedNames = [];
    const server = { accessories, accessoryManager: manager, config: {},
      accessoryCache: { requestSave: map => savedNames.push(map.get(dailyMatterUuid).displayName) } };
    const platform = gasPlatform({ deviceTypes, status: MatterStatus, clusterNames,
      updatePlatformAccessories: items => MatterServer.prototype.updatePlatformAccessories.call(server, items),
      getAccessoryState: (...args) => stateManager.getAccessoryState(...args),
      updateAccessoryState: async (...args) => {
        writes.push(args);
        await stateManager.updateAccessoryState(...args);
      },
    });
    const meter = { ...platform.config.gas, dynamicDailyName: true, unit: 'm³' };
    const dailyMatterUuid = await platform.registerMatterDailyGasUsage(meter,
      { context: { lastGasValuesAreKWh: true, lastGasTotalConsumption: 13.173 } });
    await manager.registerAccessory('homebridge-octopus-energy-live', 'OctopusEnergyLive',
      platform.pendingMatterRegistrations[0], registration);
    const daily = accessories.get(dailyMatterUuid).endpoint;
    const label = () => daily.state.bridgedDeviceBasicInformation.nodeLabel;
    assert.equal(label(), 'Gas 13.17 kWh');
    const gas = Object.assign(Object.create(OctopusGasMeterAccessory.prototype), {
      platform, meter, dailyMatterUuid, lastValuesAreKWh: true, lastTotalConsumption: 14.256,
    });
    await gas.updateMatter();
    assert.equal(label(), 'Gas 14.26 kWh');
    await gas.updateMatter();
    assert.equal(writes.length, 1);
    gas.lastTotalConsumption = 0;
    await gas.updateMatter();
    assert.equal(label(), 'Gas 0.00 kWh');
    assert.equal(accessories.get(dailyMatterUuid).displayName, label());
    assert.deepEqual(savedNames, ['Gas 14.26 kWh', 'Gas 0.00 kWh']);
    assert.equal(daily.state.electricalPowerMeasurement, undefined);
    assert.equal(daily.state.electricalEnergyMeasurement, undefined);
    assert(writes.every(([id, cluster]) => id === dailyMatterUuid && cluster === 'bridgedDeviceBasicInformation'));
    assert.equal(Number(endpoint.state.electricalEnergyMeasurement.cumulativeEnergyImported.energy), 9000000);
  } finally {
    if (node) await node.close();
    await fs.rm(storage, { recursive: true, force: true });
  }
});
