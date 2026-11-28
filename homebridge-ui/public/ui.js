/* global homebridge */
'use strict';
(async () => {
  const el = id => document.getElementById(id);
  const output = el('results');
  let configs = await homebridge.getPluginConfig();
  const schema = await homebridge.getPluginConfigSchema();
  let selected = 0;
  let form;
  let queue = Promise.resolve();
  let pendingSaves = 0;
  let saveFailed = false;
  const copy = value => JSON.parse(JSON.stringify(value));
  // Preserve child-bridge settings and unknown/hidden keys when editing a form.
  function merge(previous, change) {
    const result = { ...previous };
    for (const [key, value] of Object.entries(change)) {
      if (['__proto__', 'constructor', 'prototype'].includes(key)) continue;
      result[key] = value && typeof value === 'object' && !Array.isArray(value)
        ? merge(previous?.[key] || {}, value) : value;
    }
    return result;
  }
  function sync() {
    const snapshot = copy(configs);
    pendingSaves++;
    homebridge.disableSaveButton();
    queue = queue.then(() => homebridge.updatePluginConfig(snapshot)).then(() => {
    }).catch(() => {
      saveFailed = true;
      homebridge.disableSaveButton();
      output.textContent = 'Could not update settings. Close and reopen settings before saving.';
    }).finally(() => {
      pendingSaves--;
      if (!pendingSaves && !saveFailed) homebridge.enableSaveButton();
    });
    return queue;
  }
  function render() {
    if (form) form.end();
    el('instance').replaceChildren();
    configs.forEach((config, index) => {
      const option = document.createElement('option');
      option.value = String(index);
      option.textContent = `${index + 1}. ${config.name || 'Octopus Energy Live'}`;
      el('instance').append(option);
    });
    el('instance').value = String(selected);
    for (const id of ['remove', 'connection', 'status', 'tariffs']) el(id).disabled = !configs.length;
    if (!configs.length) return;
    form = homebridge.createForm({ schema: schema.schema, layout: schema.layout, form: schema.form }, copy(configs[selected]));
    const index = selected;
    form.onChange(change => {
      configs[index] = merge(configs[index], change);
      configs[index].platform = 'OctopusEnergyLive';
      void sync();
    });
  }
  el('instance').addEventListener('change', () => {
    selected = Number(el('instance').value); output.textContent = ''; render();
  });
  el('add').addEventListener('click', async () => {
    configs.push({ platform: 'OctopusEnergyLive', name: 'Octopus Energy Live' });
    selected = configs.length - 1; await sync(); render();
  });
  el('remove').addEventListener('click', async () => {
    if (!window.confirm('Remove this configuration? This takes effect only after Save and restart.')) return;
    configs.splice(selected, 1); selected = Math.max(0, selected - 1); await sync(); render();
  });
  const time = value => value ? new Date(value).toLocaleString() : 'Not yet available';
  function format(route, data) {
    if (data.error) return data.error;
    if (route === 'connection') return [
      `Checked: ${time(data.checkedAt)}`,
      ...data.results.map(r => `${r.name}: ${r.ok ? 'OK' : 'Failed'} — ${r.message}${r.meter ? ` (${r.meter}; serial ${r.serial})` : ''}`), data.note,
    ].join('\n\n');
    if (route === 'status') return [...data.meters.map(r =>
      `${r.meter}: ${r.status}\nSource: ${r.source === 'home-mini' ? 'Home Mini telemetry' : r.source === 'rest' ? 'Delayed half-hourly REST' : 'Unknown'}\nLast successful fetch: ${time(r.lastSuccess)}\nSource reading time: ${time(r.readingTime)}\nLast attempt: ${time(r.lastAttempt)}`), data.note].join('\n\n');
    return [`Retrieved: ${time(data.checkedAt)}`, ...data.rows.map(r =>
      `${r.meter}${r.tariff ? ` — ${r.tariff}` : ''}${r.kind ? `\n${r.kind}` : ''}: ${typeof r.price === 'number' ? `${r.price.toFixed(4)} ${r.unit}\nPayment: ${r.paymentMethod}\nValid: ${time(r.validFrom)} – ${r.validTo ? time(r.validTo) : 'open-ended'}` : r.message}`), data.note].join('\n\n');
  }
  for (const route of ['connection', 'status', 'tariffs']) {
    el(route).addEventListener('click', async () => {
      const index = selected;
      const snapshot = copy(configs[index]);
      el(route).disabled = true;
      output.textContent = 'Checking…';
      try {
        const data = await homebridge.request(`/${route}`, snapshot);
        if (index === selected) output.textContent = format(route, data);
      } catch { output.textContent = 'Unable to contact the plugin UI server. Reopen settings and try again.'; }
      finally { el(route).disabled = !configs.length; }
    });
  }
  if (!configs.length) {
    configs = [{ platform: 'OctopusEnergyLive', name: 'Octopus Energy Live' }];
    await sync();
  }
  render();
})().catch(() => {
  document.getElementById('results').textContent = 'Settings could not load. Close this window and use Homebridge JSON configuration if needed.';
});
