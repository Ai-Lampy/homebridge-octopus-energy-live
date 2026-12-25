const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { OctopusApiClient } = require('../dist/octopusApi');
const { electricityPollSeconds, TELEMETRY_LIMIT } = require('../dist/telemetry');
const { parseGasTelemetry, nextGasMidnight, rollGasDay } = require('../dist/gas');
const { OctopusGasMeterAccessory } = require('../dist/gasAccessory');
const { ukDayStart } = require('../dist/octopusUrls');
const { dailyConsumption } = require('../dist/octopusApi');
const { verifyMeasurement } = require('../dist/matterMeter');
const { OctopusMeterAccessory } = require('../dist/accessory');
const { telemetryDiagnostic } = require('../dist/telemetry');
const { InsufficientGasSamples } = require('../dist/gas');

function electricity(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse('2026-12-25T12:00Z') });
  const power = [], eve = [], warnings = [], info = [];
  const sample = { demandWatts: 214, importedWh: 10000, readAt: new Date().toISOString() };
  const client = {
    fetchLiveTelemetry: async () => sample,
    fetchIntervalReading: async () => ({ watts: 999, totalKWh: 5, periodEnd: new Date() }),
  };
  const matter = {
    clusterNames: { ElectricalPowerMeasurement: 'power', ElectricalEnergyMeasurement: 'energy' },
    updateAccessoryState: async (_, cluster, value) => { if (cluster === 'power') power.push(value.activePower); },
  };
  const meter = Object.assign(Object.create(OctopusMeterAccessory.prototype), {
    client, meter: { side: 'import', name: 'Electricity' }, accessory: { context: {} },
    homeMiniDeviceId: 'test', matterUuid: 'meter', pollSeconds: 60, liveFailures: 0,
    evePower: { updateValue: w => eve.push(w) },
    platform: { api: { matter, updatePlatformAccessories() {} }, log: { debug() {}, warn: m => warnings.push(m), info: m => info.push(m) } },
  });
  return { meter, client, power, sample, warnings, info, eve };
}

test('interval fallback holds only recent power; duplicates do not renew the expiry', async t => {
  const { meter, client, power, warnings, info, eve } = electricity(t);
  await meter.refreshNow();
  t.mock.timers.tick(60000);
  await meter.refreshNow();
  client.fetchLiveTelemetry = async () => { throw new Error('No live smart meter telemetry returned'); };
  await meter.refreshNow();
  assert.equal(meter.accessory.context.readingSource, 'interval');
  assert.equal(warnings.length, 0);
  await meter.refreshNow();
  await meter.refreshNow();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /missing telemetry/);
  t.mock.timers.tick(239999);
  assert.equal(power.at(-1), 214000);
  assert.equal(eve.at(-1), 214);
  t.mock.timers.tick(1);
  assert.equal(power.at(-1), null);
  assert.equal(eve.at(-1), 999);
  client.fetchLiveTelemetry = async () => ({ demandWatts: 0, importedWh: 12000, readAt: new Date().toISOString() });
  await meter.refreshNow();
  await meter.refreshNow();
  assert.equal(power.at(-1), 0);
  assert.equal(info.filter(m => m.includes('telemetry recovered')).length, 1);
});

test('live expiry survives REST failure, recovery supersedes old timer and shutdown cancels it', async t => {
  const { meter, client, power, sample, warnings, info, eve } = electricity(t);
  await meter.refreshNow();
  t.mock.timers.tick(240000);
  const live = client.fetchLiveTelemetry;
  client.fetchLiveTelemetry = async () => { throw new Error('Octopus GraphQL HTTP 429'); };
  client.fetchIntervalReading = async () => { throw new Error('REST down'); };
  await meter.refreshNow();
  assert.deepEqual(power, [214000]);
  assert.equal(warnings.length, 0);
  client.fetchLiveTelemetry = live;
  sample.readAt = new Date().toISOString();
  sample.demandWatts = 308;
  await meter.refreshNow();
  t.mock.timers.tick(60000);
  assert.equal(power.at(-1), 308000);
  assert.deepEqual(info, []);
  t.mock.timers.tick(240000);
  assert.equal(power.at(-1), null);
  assert(eve.at(-1) instanceof Error);
  sample.readAt = new Date().toISOString();
  await meter.refreshNow();
  meter.stopPolling();
  t.mock.timers.tick(300000);
  assert.equal(power.at(-1), 308000);
});

test('only insufficient samples get a UK midnight grace window, including BST', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-07-01T23:01Z') });
  const messages = [];
  let error = new InsufficientGasSamples('Not enough Home Mini gas telemetry');
  const meter = Object.assign(Object.create(OctopusGasMeterAccessory.prototype), {
    platform: { log: { info: () => messages.push('info'), warn: () => messages.push('warn'), debug() {} } },
    meter: { useLiveTelemetry: true, homeMiniDeviceId: 'test' },
    client: { fetchGasLiveReading: async () => { throw error; }, fetchGasIntervalReading: async () => 'rest' },
  });
  assert.equal(await meter.fetchReading(), 'rest');
  await meter.fetchReading();
  assert.deepEqual(messages, ['info']);
  t.mock.timers.tick(89 * 60000);
  await meter.fetchReading();
  await meter.fetchReading();
  assert.deepEqual(messages, ['info', 'warn']);
  t.mock.timers.tick(23 * 3600000);
  await meter.fetchReading();
  error = new Error('HTTP 429');
  await meter.fetchReading();
  assert.deepEqual(messages, ['info', 'warn', 'info', 'warn']);
});

test('diagnostics distinguish provider throttling, budget, missing data and API errors without identifiers', () => {
  for (const [message, category] of [['HTTP 429', /rate limit/], ['Too many requests', /rate limit/],
    ['Telemetry request budget exhausted', /local/], ['HTTP 503', /API error.*503/],
    ['No live smart meter telemetry returned', /missing/], ['Unable to query smart meter telemetry data', /API/]]) {
    const diagnostic = telemetryDiagnostic(new Error(message + ' private-id'));
    assert.match(diagnostic, category);
    assert(!diagnostic.includes('private-id'));
  }
});

test('live watts survive incomplete REST totals without repeated warnings', async () => {
  const warnings = [];
  const meter = Object.assign(Object.create(OctopusMeterAccessory.prototype), {
    homeMiniDeviceId: 'test', meter: { side: 'import' }, lastTotalKWh: 2.3,
    platform: { log: { warn: m => warnings.push(m), info() {} } },
    client: {
      fetchLiveTelemetry: async () => ({ demandWatts: 254, readAt: new Date().toISOString() }),
      fetchIntervalReading: async () => { throw new Error('incomplete'); },
    },
  });
  assert.equal((await meter.fetchReading()).watts, 254);
  assert.equal((await meter.fetchReading()).totalKWh, 2.3);
  assert.equal(warnings.length, 1);
  meter.client.fetchIntervalReading = async () => ({ totalKWh: 3.2 });
  assert.equal((await meter.fetchReading()).totalKWh, 3.2);
  assert.equal(meter.dailyTotalFailed, false);
});

function rows(start, count) {
  const iso = i => new Date(Date.parse(start) + i * 1800000).toISOString();
  return Array.from({ length: count }, (_, i) => ({
    interval_start: iso(i), interval_end: iso(i + 1), consumption: 0.5,
  }));
}

test('daily intervals tolerate delayed publication and both UK clock changes', () => {
  for (const [start, count] of [['2026-03-29T00:00Z', 45], ['2026-10-24T23:00Z', 49]]) {
    const results = rows(start, count);
    const at = new Date(Date.parse(results.at(-1).interval_end) + 1200000);
    assert.equal(dailyConsumption({ results }, results.at(-1), at).total, count / 2);
  }
});

test('partial, malformed and inconsistent intervals cannot produce a daily total', () => {
  const [a,b,c] = rows('2026-12-17T00:00Z', 3);
  const at = new Date('2026-12-17T03:00Z');
  for (const results of [[], [a,b], [a,c], [a,a,b,c], [a,b,{...c,consumption:1}],
    [{...a,consumption:null},b,c], [{...a,consumption:-1},b,c], [{...a,interval_end:'invalid'},b,c]]) {
    assert.throws(() => dailyConsumption({ results }, c, at));
  }
  assert.throws(() => dailyConsumption({ results:[a,b,c], next:'another page' }, c, at));
});

test('Matter absence, mismatch, null power and bigint values are distinct', async () => {
  assert.equal(await verifyMeasurement({}, 'daily', 'power', 'activePower', 0), false);
  const api = { getAccessoryState: async () => ({ activePower: null, periodicEnergyImported: { energy: 8662000n } }) };
  await assert.rejects(verifyMeasurement(api, 'daily', 'power', 'activePower', 0), /mismatch/);
  assert(await verifyMeasurement(api, 'daily', 'energy', 'periodicEnergyImported', 8662000));
});

test('a failed gas outlet does not block the other, and recovery is logged once', async () => {
  const values = new Map(), info = [], warnings = [];
  let broken = 'main';
  const matter = {
    clusterNames: { ElectricalPowerMeasurement: 'power', ElectricalEnergyMeasurement: 'energy' },
    async updateAccessoryState(id, cluster, state) {
      if (id === broken) throw new Error('offline');
      values.set(id + cluster, state);
    },
    async getAccessoryState(id, cluster) { return values.get(id + cluster); },
  };
  const meter = Object.assign(Object.create(OctopusGasMeterAccessory.prototype), {
    platform: { api: { matter }, log: { info: m => info.push(m), warn: m => warnings.push(m), debug() {} } },
    meter: { name:'Gas Meter' }, matterUuid:'main', dailyMatterUuid:'daily', lastValuesAreKWh:true,
    lastTotalConsumption:8.662, matterCumulativeKWh:13815.988,
  });
  assert.equal(await meter.updateMatter(), false);
  assert.equal(await meter.updateMatter(), false);
  assert.equal(values.get('dailypower').activePower, 8662000);
  assert.equal(info.filter(m => m.includes('Matter verified')).length, 1);
  assert.equal(warnings.length, 1);
  broken = 'daily';
  assert.equal(await meter.updateMatter(), false);
  assert.equal(values.get('mainenergy').cumulativeEnergyImported.energy, 13815988000);
  broken = undefined;
  assert.equal(await meter.updateMatter(), true);
  assert.equal(info.filter(m => m.includes('recovered')).length, 2);
});

test('electricity schedule stays within the rolling budget and respects slower settings', () => {
  for (const requested of [undefined, 30, 31, 35, 60, 300]) {
    for (const gas of [true, false]) {
      const seconds = electricityPollSeconds(requested, true, gas);
      assert(seconds >= (requested ?? 0));
      assert(Math.ceil(3600 / seconds) + (gas ? 2 : 0) < TELEMETRY_LIMIT);
    }
  }
  assert.equal(electricityPollSeconds(30, true, false), 35);
  assert.equal(electricityPollSeconds(30, true, true), 60);
  assert.equal(electricityPollSeconds(undefined, false, false), 300);
});

const now = new Date('2026-08-14T06:10:00Z');
const first = { readAt: '2026-08-14T00:00:00Z', consumption: 100000 };
const last = { readAt: '2026-08-14T06:00:00Z', consumption: 100146 };
test('invalid gas samples cannot turn a lifetime register into daily consumption', () => {
  for (const consumption of [null, undefined, '', ' ', false, -1, NaN, Infinity]) {
    assert.throws(() => parseGasTelemetry([{ ...first, consumption }, last], now));
    assert.equal(parseGasTelemetry([{ ...first, consumption }, first, last], now).todayKWh, 0.146);
  }
});

test('reject stale, future, duplicate-only and previous UK day readings', () => {
  for (const readAt of ['2026-08-14T04:54:00Z', '2026-08-14T06:15:00Z', first.readAt, '2026-08-13T22:59:00Z']) {
    assert.throws(() => parseGasTelemetry([first, { ...last, readAt }], now));
  }
});

test('UK midnight survives 23 and 25 hour days and restores only current daily totals', () => {
  for (const [start, hours] of [['2026-03-29T00:00:00Z', 23], ['2026-10-24T23:00:00Z', 25]]) {
    const midnight = nextGasMidnight(new Date(start));
    assert.equal(midnight.getTime() - Date.parse(start), hours * 3600000);
    const cache = { lastGasReadAt: start, lastGasTotalConsumption: 12, matterGasCumulativeKWh: 456 };
    assert.equal(rollGasDay(cache, new Date(midnight.getTime() - 1)), false);
    assert.equal(cache.lastGasTotalConsumption, 12);
    assert.equal(rollGasDay(cache, midnight), true);
    assert.equal(cache.lastGasTotalConsumption, 0);
    assert.equal(cache.matterGasCumulativeKWh, 456);
    assert.equal(rollGasDay(cache, midnight), false);
  }
});

test('offline rollover clears the daily outlet but retains lifetime energy', async () => {
  const writes = [];
  const meter = Object.assign(Object.create(OctopusGasMeterAccessory.prototype), {
    platform: { log: { warn() {} }, api: { updatePlatformAccessories() {}, matter: {
      clusterNames: { ElectricalPowerMeasurement: 'power', ElectricalEnergyMeasurement: 'energy' },
      async updateAccessoryState(id, cluster, data) { writes.push(data); },
    } } },
    accessory: { context: { gasDayStart: '2000-01-01T00:00:00.000Z' } }, meter: {}, dailyMatterUuid: 'daily',
    matterCumulativeKWh: 301, lastTotalConsumption: 8, lastValuesAreKWh: true,
    fetchReading: async () => { throw new Error('offline'); },
  });
  await meter.refreshNow();
  assert.equal(writes[0].activePower, 0);
  assert.equal(writes[1].periodicEnergyImported.energy, 0);
  assert.equal(writes[1].cumulativeEnergyImported.energy, 301000000);
  meter.lastTotalConsumption = 2;
  meter.lastMatterIntervalEnd = new Date().toISOString();
  meter.fetchReading = async () => ({periodStart: ukDayStart(new Date()), periodEnd: new Date(0), totalConsumption: 0});
  await meter.refreshNow();
  assert.equal(meter.lastTotalConsumption, 2);
  meter.fetchReading = async () => ({periodStart: new Date(0), periodEnd: new Date(), totalConsumption: 99, valuesAreKWh: true});
  await meter.refreshNow();
  assert.equal(meter.lastTotalConsumption, 2);
  assert.equal(writes.length, 2);
});

test('stale Home Mini gas falls back to REST without changing configuration', async () => {
  const client = new OctopusApiClient('fake', {});
  client.fetchGraphQL = async () => ({ data: { smartMeterTelemetry: [
    { readAt: '2000-01-01T00:00:00Z', consumption: 100 },
    { readAt: '2000-01-01T00:30:00Z', consumption: 200 },
  ] } });
  client.fetchGasIntervalReading = async () => ({ totalConsumption: 0.25 });
  const meter = Object.assign(Object.create(OctopusGasMeterAccessory.prototype), {
    platform: { log: { info() {}, warn() {} } }, client,
    meter: { useLiveTelemetry: true, homeMiniDeviceId: 'AA-BB-CC-DD-EE-FF-00-11' },
  });
  assert.equal((await meter.fetchReading()).totalConsumption, 0.25);
  assert.equal(meter.liveTelemetryFailed, true);
  assert.equal(meter.meter.useLiveTelemetry, true);
});

test('Octopus transport bounds stalled and oversized bodies after headers', { timeout: 6000 }, async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/limited') { res.writeHead(429, { 'Retry-After': '120' }); res.end('rate limited'); return; }
    if (req.url === '/busy') { res.writeHead(503); res.end(); return; }
    res.writeHead(200);
    res.write('{');
    if (req.url === '/large') res.end(' '.repeat(2 * 1024 * 1024));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const client = new OctopusApiClient('fake', {});
  const limited = new OctopusApiClient('fake', {});
  const busy = new OctopusApiClient('fake', {});
  assert.equal((await busy.fetchWithTimeout(url + '/busy', {})).delay, 60000);
  await assert.rejects(busy.fetchWithTimeout(url, {}), /cooldown/);
  const response = await limited.fetchWithTimeout(url + '/limited', {});
  assert.equal(response.status, 429);
  assert.equal(response.delay, 120000);
  await assert.rejects(limited.fetchWithTimeout(url, {}), /cooldown/);
  assert.equal(limited.cooldowns.has('GraphQL'), false);
  limited.cooldowns.set('REST', Date.now() - 1);
  assert.equal((await limited.fetchWithTimeout(url + '/limited', {})).status, 429);
  await assert.rejects(client.fetchWithTimeout(url, {}, 200), /timed out/);
  await assert.rejects(client.fetchWithTimeout(url + '/large', {}, 3000), /size/i);
});
