'use strict';

// Lists the appliances Sense has detected, with live watts and recent energy use.
// Read-only. Usage: node scripts/list-devices.js [--seconds 60] [--login]
// Uses the saved Sense sign-in; add --login to sign in again when it has expired.
// Prints names and readings only, never tokens, account details or ids.

const { keepSession, loadSession, signIn } = require('./sense-session');

// Merges the detected list, live samples and energy totals into one row per appliance.
function buildRows(devices, samples, totals = {}) {
  const rows = new Map();
  const row = (id, name) => {
    if (!rows.has(id)) rows.set(id, { name, seen: 0, sum: 0, max: 0, watts: 0 });
    return rows.get(id);
  };

  for (const device of devices) {
    Object.assign(row(device.id, device.name), {
      type: device.tags?.UserDeviceType ?? device.tags?.Type ?? device.type,
      make: [device.make, device.model].filter(Boolean).join(' '),
      location: device.location,
      hidden: device.tags?.UserDeleted === 'true',
    });
  }

  for (const sample of samples) {
    for (const device of sample.devices ?? []) {
      const entry = row(device.id, device.name);
      entry.seen += 1;
      entry.sum += device.w ?? 0;
      entry.max = Math.max(entry.max, device.w ?? 0);
    }
  }

  const last = samples[samples.length - 1];
  for (const device of last?.devices ?? []) row(device.id, device.name).watts = device.w ?? 0;

  for (const [scale, list] of Object.entries(totals)) {
    for (const device of list) row(device.id, device.name)[scale] = device.total_kwh;
  }

  return [...rows.values()]
    .map(({ sum, ...entry }) => ({ ...entry, average: samples.length ? sum / samples.length : 0 }))
    .sort((a, b) => b.watts - a.watts || (b.MONTH ?? 0) - (a.MONTH ?? 0));
}

// Sense lists solar beside the loads, so it is left out of the comparison with home usage.
function compareTotals(sample) {
  const listed = (sample.devices ?? [])
    .filter((device) => device.id !== 'solar')
    .reduce((total, device) => total + (device.w ?? 0), 0);
  return { listed, home: sample.w, difference: sample.w - listed };
}

async function main() {
  const { SenseApiClient } = require('sense-js-sdk');
  const index = process.argv.indexOf('--seconds');
  const seconds = index > 0 ? Number(process.argv[index + 1]) : 60;

  const login = process.argv.includes('--login');
  const client = new SenseApiClient(login ? undefined : loadSession());
  keepSession(client);
  if (login) await signIn(client);
  if (!client.session) throw new Error('No saved Sense sign-in. Run again with --login');

  const monitorId = client.session.monitorIds[0];
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const devices = await client.getMonitorDevices(monitorId);

  const totals = {};
  for (const scale of ['DAY', 'MONTH', 'YEAR']) {
    const trends = await client.getMonitorTrends(monitorId, timezone, scale);
    totals[scale] = trends.consumption?.devices ?? [];
  }

  const samples = [];
  client.emitter.on('realtimeUpdate', (id, message) => {
    if (id === monitorId && message?.type === 'realtime_update') samples.push(message.payload);
  });
  try {
    await client.startRealtimeUpdates(monitorId);
    await new Promise((resolve) => { setTimeout(resolve, seconds * 1000); });
  } finally {
    await client.stopRealtimeUpdates();
  }

  const round = (value, digits = 0) => (value === undefined ? '' : Number(value.toFixed(digits)));
  console.table(buildRows(devices, samples, totals).map((row) => ({
    name: row.name,
    type: row.type ?? '',
    make: row.make ?? '',
    location: row.location ?? '',
    hidden: row.hidden ? 'yes' : '',
    'W now': round(row.watts),
    'W avg': round(row.average),
    'W max': round(row.max),
    'kWh today': round(row.DAY, 1),
    'kWh month': round(row.MONTH, 1),
    'kWh year': round(row.YEAR, 0),
  })));

  console.log(`${samples.length} live samples in ${seconds} s`);
  if (samples.length) {
    const { listed, home, difference } = compareTotals(samples[samples.length - 1]);
    console.log(`Listed ${round(listed)} W, whole home ${round(home)} W, difference ${round(difference)} W`);
    console.log('Live fields:', [...new Set(samples.flatMap((s) => (s.devices ?? []).flatMap(Object.keys)))].join(', '));
  }
}

if (require.main === module) {
  main().then(() => process.exit(0)).catch((err) => {
    console.error('Could not list devices:', err.message);
    if (err.status === 401) console.error('The Sense sign-in has expired. Run again with --login');
    process.exit(1);
  });
}

module.exports = { buildRows, compareTotals };
