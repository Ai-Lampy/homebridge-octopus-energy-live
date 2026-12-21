const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { EventEmitter } = require('node:events');
const { pathToFileURL } = require('node:url');
const { readOnlyMeterHandlers, resetMeterStartupState } = require('../dist/matterMeter');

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

test('retiring dynamic names removes only the obsolete outlet and respects the daily gas setting', async () => {
  const { OctopusEnergyLivePlatform } = require('../dist/platform');
  for (const enabled of [true, false]) {
    const gas = { mprn: '123456789', meterSerial: 'sample', exposeDailyUsageAccessory: enabled, dynamicDailyName: true };
    const old = { UUID: 'matter-gas-daily-name-123456789-sample', context: { fuel: 'gas', profile: 'daily-name' } };
    const electricity = { UUID: 'electricity', context: { fuel: 'electricity' } };
    const platform = Object.assign(Object.create(OctopusEnergyLivePlatform.prototype), {
      api: { matter: { deviceTypes: { OnOffOutlet: 'outlet' } }, isMatterEnabled: () => true,
        hap: { uuid: { generate: value => value } } },
      log: { info() {}, debug() {} }, config: { gas }, accessories: [], matterAccessories: [electricity, old],
      pendingMatterRegistrations: [], pendingMatterUnregistrations: [],
    });
    const cached = { context: { lastGasValuesAreKWh: true, lastGasTotalConsumption: 13.173 } };
    if (enabled) await platform.registerMatterDailyGasUsage(gas, cached);
    await platform.removeStaleGasAccessories();
    assert.deepEqual(platform.pendingMatterUnregistrations, [old]);
    assert.equal(platform.matterAccessories[0], electricity);
    assert.equal(platform.matterAccessories.length, enabled ? 2 : 1);
    if (enabled) {
      const daily = platform.matterAccessories[1];
      assert.equal(daily.UUID, 'matter-gas-daily-usage-123456789-sample');
      assert.equal(daily.displayName, 'Gas Used Today');
      assert.equal(daily.clusters.electricalPowerMeasurement.activePower, 13173000);
    }
  }
});

test('real Homebridge 2.6.0 offline Matter endpoint rejects switching and clears restored power', { timeout: 20000 }, async () => {
  // Test-only access to Homebridge internals; production uses only api.matter.
  const hb = path.dirname(require.resolve('homebridge'));
  const load = file => import(pathToFileURL(path.join(hb, file)).href);
  const { AccessoryManager } = await load('matter/server/AccessoryManager.js');
  const { StateManager } = await load('matter/server/StateManager.js');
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
    await manager.registerAccessory('homebridge-octopus-energy-live', 'OctopusEnergyLive', accessory, {
      config: {}, accessories, behaviorRegistry: new BehaviorRegistry(accessories), registryManager: new RegistryManager(),
      accessoryCache: null, getServerNode: () => node, getAggregator: () => aggregator,
      getIsRunning: () => false, getMonitoringEnabled: () => false, isCommissioned: () => false,
    });
    const endpoint = accessories.get(accessory.UUID).endpoint;
    await resetMeterStartupState({ clusterNames,
      updateAccessoryState: (...args) => stateManager.updateAccessoryState(...args),
    }, [accessory], () => assert.fail('Startup reset failed'));
    assert.equal(endpoint.state.electricalPowerMeasurement.activePower, null);
    assert.equal(endpoint.state.onOff.onOff, true);
    assert.equal(Number(endpoint.state.electricalEnergyMeasurement.cumulativeEnergyImported.energy), 9000000);
    const { verifyMeasurement } = require('../dist/matterMeter');
    assert(await verifyMeasurement(stateManager, accessory.UUID, 'electricalPowerMeasurement', 'activePower', null));
    assert(await verifyMeasurement(stateManager, accessory.UUID, 'electricalEnergyMeasurement', 'cumulativeEnergyImported', 9000000));
    await stateManager.updateAccessoryState(accessory.UUID, 'electricalPowerMeasurement', { activePower: 8662000 });
    assert(await verifyMeasurement(stateManager, accessory.UUID, 'electricalPowerMeasurement', 'activePower', 8662000));
    for (const command of ['off', 'toggle']) {
      await assert.rejects(endpoint.act(agent => agent.onOff[command]()), /read-only energy meter/);
      assert.equal(endpoint.state.onOff.onOff, true);
    }
    await endpoint.act(agent => agent.onOff.on());
    assert.equal(endpoint.state.onOff.onOff, true);
  } finally {
    if (node) await node.close();
    await fs.rm(storage, { recursive: true, force: true });
  }
});
