const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { OctopusApiClient } = require('../dist/octopusApi');
const { electricityPollSeconds, TELEMETRY_LIMIT } = require('../dist/telemetry');
const { parseGasTelemetry, nextGasMidnight, rollGasDay } = require('../dist/gas');
const { OctopusGasMeterAccessory } = require('../dist/gasAccessory');
const { ukDayStart } = require('../dist/octopusUrls');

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
    platform: { log: { warn() {} } }, client,
    meter: { useLiveTelemetry: true, homeMiniDeviceId: 'AA-BB-CC-DD-EE-FF-00-11' },
  });
  assert.equal((await meter.fetchReading()).totalConsumption, 0.25);
  assert.equal(meter.liveTelemetryFailed, true);
  assert.equal(meter.meter.useLiveTelemetry, true);
});

test('Octopus transport bounds stalled and oversized bodies after headers', { timeout: 6000 }, async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/limited') { res.writeHead(429); res.end('rate limited'); return; }
    res.writeHead(200);
    res.write('{');
    if (req.url === '/large') res.end(' '.repeat(2 * 1024 * 1024));
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + server.address().port;
  const client = new OctopusApiClient('fake', {});
  assert.equal((await client.fetchWithTimeout(url + '/limited', {})).status, 429);
  await assert.rejects(client.fetchWithTimeout(url, {}, 200), /timed out/);
  await assert.rejects(client.fetchWithTimeout(url + '/large', {}, 3000), /size/i);
});
