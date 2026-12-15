'use strict';
const fetch = require('node-fetch');
const fs = require('node:fs/promises');
const path = require('node:path');
const { statusFile } = require('../dist/status');
const BASE = 'https://api.oegb-kraken.energy/v1';

class SafeError extends Error {}
function segment(value, pattern, label) {
  if (typeof value !== 'string' || !pattern.test(value.trim())) throw new SafeError(`Check ${label} in the configuration.`);
  return value.trim();
}
function masked(value) { return typeof value === 'string' && value.length > 4 ? `••••${value.slice(-4)}` : 'not configured'; }
function safeMessage(error) {
  return error instanceof SafeError ? error.message : 'Request failed. Check network access and try again. Provider details are hidden.';
}
async function request(endpoint, key, transport = fetch) {
  const headers = { Accept: 'application/json' };
  if (key) headers.Authorization = `Basic ${Buffer.from(`${key}:`).toString('base64')}`;
  const response = await transport(`${BASE}${endpoint}`, {
    headers, signal: AbortSignal.timeout(15000), timeout: 15000, size: 2 * 1024 * 1024, redirect: 'error',
  });
  if (!response.ok) {
    if ([401, 403].includes(response.status)) throw new SafeError('Authentication denied. Check the API key and account access.');
    if (response.status === 404) throw new SafeError('Not found. Check the account, meter or tariff details.');
    if (response.status === 429) throw new SafeError('Octopus rate limit reached. Wait before retrying.');
    throw new SafeError('Octopus is temporarily unavailable. Try again later.');
  }
  return response.json();
}
function apiKey(config) { return segment(config.apiKey, /^[A-Za-z0-9_-]{10,256}$/, 'the API key'); }
async function account(config, transport) {
  const number = segment(config.accountNumber, /^A-[A-Za-z0-9]{4,20}$/, 'the account number');
  return request(`/accounts/${number}/`, apiKey(config), transport);
}
async function connectionTest(config, transport) {
  const key = apiKey(config);
  const results = [];
  // REST tests do not consume the Home Mini GraphQL telemetry budget.
  if (config.accountNumber) {
    try { await account(config, transport); results.push({ name: 'Account', ok: true, message: 'Account access confirmed.' }); }
    catch (error) { results.push({ name: 'Account', ok: false, message: safeMessage(error) }); }
  }
  for (const [role, fuel, id] of [['import', 'electricity', 'mpan'], ['export', 'electricity', 'mpan'], ['gas', 'gas', 'mprn']]) {
    const meter = config[role];
    if (role !== 'import' && !meter?.[id] && !meter?.meterSerial) continue;
    try {
      const point = segment(meter?.[id], /^\d{6,20}$/, id.toUpperCase());
      const serial = segment(meter?.meterSerial, /^[A-Za-z0-9-]{1,40}$/, 'the meter serial');
      const data = await request(`/${fuel}-meter-points/${point}/meters/${serial}/consumption/?page_size=1`, key, transport);
      if (!Array.isArray(data.results)) throw new SafeError('Unexpected consumption response from Octopus.');
      results.push({ name: role, ok: true, meter: masked(point), serial: masked(serial),
        message: data.results.length ? 'Meter access confirmed. REST readings may be delayed.' : 'Meter access confirmed; no consumption readings returned.' });
    } catch (error) { results.push({ name: role, ok: false, message: safeMessage(error) }); }
  }
  return { checkedAt: new Date().toISOString(), results,
    note: 'Tests REST access only, not live Home Mini telemetry or Apple Home delivery. Credentials and full meter identifiers are omitted.' };
}
function currentRate(results, now = Date.now(), paymentMethod = 'DIRECT_DEBIT') {
  return (Array.isArray(results) ? results : []).filter(r => typeof r.value_inc_vat === 'number' && Number.isFinite(r.value_inc_vat)
    && (!r.payment_method || r.payment_method === paymentMethod)
    && Date.parse(r.valid_from) <= now && (r.valid_to === null || Date.parse(r.valid_to) > now))
    .sort((a, b) => Date.parse(b.valid_from) - Date.parse(a.valid_from))[0];
}
async function tariffPrices(config, transport, now = Date.now()) {
  if (config.showTariffInformation !== true) throw new SafeError('Enable optional tariff information in Account Info first.');
  const data = await account(config, transport);
  const paymentMethod = config.tariffPaymentMethod === 'NON_DIRECT_DEBIT' ? 'NON_DIRECT_DEBIT' : 'DIRECT_DEBIT';
  const rows = [];
  for (const [role, fuel, id] of [['import', 'electricity', 'mpan'], ['export', 'electricity', 'mpan'], ['gas', 'gas', 'mprn']]) {
    if (!config[role]?.[id]) continue;
    try {
      const points = (data.properties || []).flatMap(p => p[`${fuel}_meter_points`] || []);
      const point = points.find(p => String(p[id]) === String(config[role][id]).trim());
      const agreement = point?.agreements?.filter(a => Date.parse(a.valid_from) <= now
        && (a.valid_to === null || Date.parse(a.valid_to) > now))
        .sort((a, b) => Date.parse(b.valid_from) - Date.parse(a.valid_from))[0];
      const code = agreement?.tariff_code;
      const match = typeof code === 'string' && /^([EG])-(1R|2R)-([A-Z0-9-]+)-([A-P])$/.exec(code);
      if (!match || match[1] !== (fuel === 'gas' ? 'G' : 'E')) throw new SafeError('No supported active tariff found for this meter.');
      const base = `/products/${match[3]}/${fuel}-tariffs/${code}/`;
      const query = `?period_from=${encodeURIComponent(new Date(now).toISOString())}&period_to=${encodeURIComponent(new Date(now + 1000).toISOString())}&page_size=100`;
      const types = match[2] === '2R' ? ['day-unit-rates', 'night-unit-rates'] : ['standard-unit-rates'];
      for (const kind of [...types, 'standing-charges']) {
        try {
          const result = await request(`${base}${kind}/${query}`, undefined, transport);
          const rate = currentRate(result.results, now, paymentMethod);
          rows.push({ meter: role, tariff: code, kind, price: rate?.value_inc_vat ?? null,
            unit: kind === 'standing-charges' ? 'p/day incl. VAT' : 'p/kWh incl. VAT', paymentMethod,
            validFrom: rate?.valid_from, validTo: rate?.valid_to,
            message: rate ? undefined : 'No published rate covers the current time.' });
        } catch (error) { rows.push({ meter: role, tariff: code, kind, message: safeMessage(error) }); }
      }
    } catch (error) { rows.push({ meter: role, message: safeMessage(error) }); }
  }
  return { checkedAt: new Date(now).toISOString(), rows,
    note: 'Published tariff rates, not a bill estimate. Day/night prices do not identify your active register. Intelligent charging adjustments and account discounts may differ. Refresh to retrieve a new price.' };
}
async function readingStatus(storage, config, now = Date.now()) {
  let data;
  try { data = JSON.parse(await fs.readFile(path.join(storage, statusFile(config)), 'utf8')); }
  catch { return { meters: [], note: 'No runtime status yet. Save and restart the plugin, then wait for its first poll.' }; }
  const meters = [];
  for (const role of ['import', 'export', 'gas']) {
    if (!config[role]) continue;
    const row = data.meters?.[role];
    if (!row) continue;
    const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
    const attempt = timestamp(row.lastAttempt);
    const poll = Number.isFinite(row.pollSeconds) ? Math.min(86400, Math.max(60, row.pollSeconds)) : 1800;
    meters.push({ meter: role, lastAttempt: attempt, lastSuccess: timestamp(row.lastSuccess), readingTime: timestamp(row.readingTime),
      source: ['home-mini', 'rest'].includes(row.source) ? row.source : 'unknown',
      status: !attempt || now - Date.parse(attempt) > Math.max(300, poll * 3) * 1000 ? 'No recent poll'
        : !row.ok ? 'Latest poll failed'
        : role === 'gas' && row.source === 'rest' ? 'Delayed REST reading'
        : role === 'gas' && now - Date.parse(row.readingTime) > 75 * 60000 ? 'Stale gas reading' : 'Reading received' });
  }
  return { meters, note: 'Last success is when the plugin obtained data; reading time is the source timestamp. REST can be delayed. This does not verify delivery to Apple Home.' };
}
module.exports = { SafeError, safeMessage, connectionTest, tariffPrices, currentRate, readingStatus, masked };
