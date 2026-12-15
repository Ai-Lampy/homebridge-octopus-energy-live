const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { fork } = require('node:child_process');
const { once } = require('node:events');
const { ReadingStatusStore, statusFile } = require('../dist/status');
const { connectionTest, tariffPrices, currentRate, readingStatus, safeMessage } = require('../homebridge-ui/diagnostics');
const config = {
  platform: 'OctopusEnergyLive', apiKey: 'sk_test_private_key', accountNumber: 'A-12345678',
  import: { mpan: '1234567890123', meterSerial: 'SECRET12345' },
  gas: { mprn: '1234567890', meterSerial: 'GAS12345' },
};
const now = Date.parse('2026-11-28T12:00:00Z');
const rate = { value_inc_vat: -2.5, valid_from: '2026-11-28T12:00:00Z', valid_to: '2026-11-28T12:30:00Z' };
const ok = body => ({ ok: true, json: async () => body });

test('connection test masks identifiers and uses bounded REST requests only', async () => {
  const calls = [];
  const result = await connectionTest(config, async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    assert.equal(options.timeout, 15000);
    assert(options.headers.Authorization.startsWith('Basic '));
    return ok(url.includes('/accounts/') ? { number: config.accountNumber, address: 'PRIVATE ADDRESS' } : { results: [] });
  });
  assert.equal(result.results.length, 3);
  assert(result.results.every(row => row.ok));
  assert(calls.every(url => url.startsWith('https://api.oegb-kraken.energy/v1/') && !url.includes('graphql')));
  for (const secret of [config.apiKey, config.accountNumber, config.import.mpan, config.import.meterSerial, 'PRIVATE ADDRESS']) {
    assert(!JSON.stringify(result).includes(secret));
  }
});

test('provider bodies, network errors, tokens and invalid paths cannot leak through diagnostics', async () => {
  const secret = 'SECRET token and personal identifiers';
  const result = await connectionTest(config, async () => { throw new Error(secret); });
  assert(result.results.every(r => !r.ok));
  assert(!JSON.stringify(result).includes(secret));
  assert(!safeMessage(new Error(secret)).includes(secret));
  const bad = await connectionTest({ ...config, accountNumber: undefined, gas: undefined,
    import: { mpan: '../secret', meterSerial: 'bad/path' } }, async () => { assert.fail('Invalid path must not be requested'); });
  assert.equal(bad.results[0].ok, false);
});

test('authentication and throttling produce safe actionable errors', async () => {
  for (const [status, expected] of [[401, /Authentication/], [403, /Authentication/], [429, /rate limit/], [500, /temporarily/]]) {
    const result = await connectionTest(config, async () => ({ ok: false, status,
      json: async () => { assert.fail('Must not read error body'); } }));
    assert.match(result.results[0].message, expected);
  }
});

test('current prices respect boundaries, negatives, VAT and payment methods', () => {
  assert.equal(currentRate([rate], now).value_inc_vat, -2.5);
  assert.equal(currentRate([rate], now + 1800000), undefined);
  assert.equal(currentRate([{ ...rate, valid_from: '2026-11-29T00:00:00Z' }], now), undefined);
  assert.equal(currentRate([{ ...rate, value_inc_vat: null }], now), undefined);
  assert.equal(currentRate([{ ...rate, payment_method: 'NON_DIRECT_DEBIT' }], now), undefined);
  assert.equal(currentRate([{ ...rate, payment_method: 'NON_DIRECT_DEBIT' }], now, 'NON_DIRECT_DEBIT').value_inc_vat, -2.5);
  assert(currentRate([{ ...rate, valid_to: null }], now + 86400000));
});

test('tariffs require opt-in before any network access', async () => {
  await assert.rejects(tariffPrices(config, () => assert.fail('No network without opt-in')), /Enable optional/);
});

test('tariffs select matching active accounts and separate day, night and gas prices', async () => {
  const calls = [];
  const agreement = code => ({ tariff_code: code, valid_from: '2026-01-01T00:00:00Z', valid_to: null });
  const data = { properties: [{ electricity_meter_points: [{ mpan: config.import.mpan,
    agreements: [agreement('E-2R-FIX-26-01-01-A')] }], gas_meter_points: [{ mprn: config.gas.mprn,
    agreements: [agreement('G-1R-FIX-26-01-01-A')] }] }] };
  const result = await tariffPrices({ ...config, showTariffInformation: true }, async (url, options) => {
    calls.push(url);
    if (url.includes('/accounts/')) return ok(data);
    assert.equal(options.headers.Authorization, undefined);
    return ok({ results: [rate] });
  }, now);
  assert.equal(result.rows.length, 5);
  assert(calls.some(url => url.includes('/day-unit-rates/')));
  assert(calls.some(url => url.includes('/night-unit-rates/')));
  assert(calls.some(url => url.includes('/gas-tariffs/')));
  assert(result.rows.every(row => row.price === -2.5));
});

test('tariff gaps are unavailable, not zero, and malicious codes cannot alter URL', async () => {
  for (const code of ['E-1R-FIX-26-01-01-A', 'E-1R-../../private-A']) {
    let calls = 0;
    const data = await tariffPrices({ ...config, gas: undefined, showTariffInformation: true }, async () => {
      calls++;
      return ok(calls === 1 ? { properties: [{ electricity_meter_points: [{ mpan: config.import.mpan,
        agreements: [{ tariff_code: code, valid_from: '2026-01-01T00:00:00Z', valid_to: null }] }] }] } : { results: [] });
    }, now);
    assert(data.rows.every(row => row.price == null));
    if (code.includes('../')) assert.equal(calls, 1);
  }
});

test('status writes atomically without secrets, preserves last success and matches child-bridge config', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'octopus-status-test-'));
  try {
    const store = new ReadingStatusStore(dir, config);
    store.report('import', true, 60, 'home-mini', new Date(now));
    store.report('gas', true, 1800, 'rest', new Date(now - 86400000));
    store.report('import', false, 60);
    await store.flush();
    const saved = await fs.readFile(path.join(dir, statusFile(config)), 'utf8');
    assert(!saved.includes(config.apiKey));
    assert(!saved.includes(config.import.mpan));
    const data = await readingStatus(dir, config);
    assert.equal(data.meters[0].status, 'Latest poll failed');
    assert(data.meters[0].lastSuccess);
    assert.equal(data.meters[1].source, 'rest');
    assert.equal(data.meters[1].status, 'Delayed REST reading');
    store.report('gas', true, 1800, 'home-mini', new Date(Date.now() - 76 * 60000));
    await store.flush();
    assert.equal((await readingStatus(dir, config)).meters[1].status, 'Stale gas reading');
    const stale = await readingStatus(dir, config, Date.now() + 86400000);
    assert(stale.meters.every(row => row.status === 'No recent poll'));
    assert.equal(statusFile(config), statusFile({ ...config, _bridge: { username: 'AA:BB:CC' } }));
    assert.notEqual(statusFile(config), statusFile({ ...config, name: 'Another configuration' }));
    assert.match(statusFile(config), /^octopus-status-[a-f0-9]{64}\.json$/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('status failures never reject polling and missing status is explicit', async () => {
  const store = new ReadingStatusStore('/does-not-exist/octopus-status-test', config);
  store.report('gas', false, 1800);
  await assert.doesNotReject(store.flush());
  const data = await readingStatus('/does-not-exist/octopus-status-test', config);
  assert.equal(data.meters.length, 0);
  assert.match(data.note, /No runtime status/);
});

test('custom UI preserves multiple configurations, hidden fields, meter identifiers and bridge settings', async () => {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) elements.set(id, { listeners: {}, replaceChildren() {}, append() {},
      addEventListener(name, fn) { this.listeners[name] = fn; } });
    return elements.get(id);
  };
  const existing = [{ ...config, _bridge: { username: 'AA:BB', port: 5555 }, hiddenOption: true },
    { ...config, name: 'Other account', import: { mpan: '2222222222222', meterSerial: 'OTHER' } }];
  let onChange;
  existing[0].gas = { ...config.gas, exposeToMatter: true, exposeDailyUsageToMatter: true, useLiveTelemetry: true };
  let updated;
  const schema = require('../config.schema.json');
  const context = { document: { getElementById: element, createElement: () => ({}) },
    window: { confirm: () => true }, homebridge: {
      getPluginConfig: async () => structuredClone(existing), getPluginConfigSchema: async () => schema,
      createForm: (passed, data) => { assert.equal(passed.layout[0].tabs.length, 3); assert.equal(data.import.mpan, config.import.mpan);
        return { onChange: cb => { onChange = cb; }, end() {} }; },
      updatePluginConfig: async data => { updated = data; }, disableSaveButton() {}, enableSaveButton() {},
    } };
  await vm.runInNewContext(await fs.readFile(path.join(__dirname, '../homebridge-ui/public/ui.js'), 'utf8'), context);
  assert.equal(updated, undefined, 'Opening settings must not replace existing configuration');
  onChange({ gas: { exposeDailyUsageAccessory: true }, showTariffInformation: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(updated.length, 2);
  assert.equal(updated[0].gas.mprn, config.gas.mprn);
  assert.equal(updated[0].gas.meterSerial, config.gas.meterSerial);
  assert.equal(updated[0]._bridge.username, 'AA:BB');
  assert.equal(updated[0].hiddenOption, true);
  assert.equal(updated[1].import.mpan, '2222222222222');
  assert.equal(updated[0].showTariffInformation, true);
  assert.deepEqual({ ...updated[0].gas }, { ...existing[0].gas, exposeDailyUsageAccessory: true });
  onChange({ gas: { exposeToMatter: false, exposeDailyUsageToMatter: false } });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual({ ...updated[0].gas }, { ...config.gas, useLiveTelemetry: true,
    exposeDailyUsageAccessory: true, exposeToMatter: false, exposeDailyUsageToMatter: false });
});

test('npm ships the UI and status implementation with tariff defaults off', () => {
  const pkg = require('../package.json');
  const schema = require('../config.schema.json');
  assert(pkg.files.includes('homebridge-ui'));
  assert(pkg.dependencies['@homebridge/plugin-ui-utils']);
  assert.equal(schema.customUi, true);
  assert.equal(schema.singular, false);
  assert.equal(schema.schema.properties.showTariffInformation.default, false);
});

test('real UI server starts, handles IPC, rejects invalid payloads and enforces cooldown', { timeout: 10000 }, async t => {
  const child = fork(path.join(__dirname, '../homebridge-ui/server.js'), [], { silent: true,
    env: { ...process.env, HOMEBRIDGE_STORAGE_PATH: os.tmpdir() } });
  t.after(() => child.kill());
  const [ready] = await once(child, 'message');
  assert.equal(ready.action, 'ready');
  async function request(route, body) {
    const response = once(child, 'message');
    child.send({ action: 'request', requestId: 'test', path: route, body });
    return (await response)[0].payload.data;
  }
  assert.match((await request('/connection', {})).error, /Select an Octopus/);
  assert.match((await request('/connection', { platform: 'OctopusEnergyLive' })).error, /API key/);
  assert.match((await request('/connection', { platform: 'OctopusEnergyLive' })).error, /Wait 60 seconds/);
  assert.match((await request('/tariffs', { platform: 'OctopusEnergyLive' })).error, /Enable optional/);
});
