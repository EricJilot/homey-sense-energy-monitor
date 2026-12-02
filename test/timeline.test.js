'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const originalLoad = Module._load;
Module._load = function load(request, ...args) {
  if (request === 'homey') return { Device: class {}, Driver: class {}, App: class {} };
  return originalLoad.call(this, request, ...args);
};
let SenseDevice;
let SenseApp;
try {
  SenseDevice = require('../lib/SenseDevice');
  SenseApp = require('../app');
} finally {
  Module._load = originalLoad;
}

function device(settings) {
  const written = [];
  const d = Object.create(SenseDevice.prototype);
  d.getSetting = (id) => settings[id];
  d.getName = () => 'Sense Monitor';
  d.error = () => {};
  d.homey = { notifications: { createNotification: async (n) => { written.push(n.excerpt); } } };
  return { d, written };
}

test('a state-change entry is written only when its setting is on', () => {
  const on = device({ timelineExporting: true });
  on.d.notifyTimeline('started exporting to the grid', 'timelineExporting');
  assert.deepEqual(on.written, ['Sense Monitor started exporting to the grid']);

  const off = device({ timelineExporting: false });
  off.d.notifyTimeline('started exporting to the grid', 'timelineExporting');
  assert.deepEqual(off.written, []);
});

test('a device paired before the setting existed writes nothing', () => {
  const { d, written } = device({});
  d.notifyTimeline('became self-sufficient', 'timelineSelfSufficient');
  assert.deepEqual(written, []);
});

test('each setting controls only its own entries', () => {
  const { d, written } = device({ timelineSelfSufficient: true });
  d.notifyTimeline('started exporting to the grid', 'timelineExporting');
  d.notifyTimeline('became self-sufficient', 'timelineSelfSufficient');
  assert.deepEqual(written, ['Sense Monitor became self-sufficient']);
});

test('repair notices are written regardless of the timeline settings', async () => {
  const written = [];
  const app = Object.create(SenseApp.prototype);
  app.repairTimelineMonitors = new Set();
  app.error = () => {};
  app.homey = { notifications: { createNotification: async (n) => { written.push(n.excerpt); } } };
  const d = { getStoreValue: () => 42, getName: () => 'Sense Monitor', getSetting: () => false };

  await app.notifyRepairRequired(d);
  await app.notifyRepairRecovered(d);
  assert.deepEqual(written, [
    'Sense Monitor needs repair to reconnect to Sense.',
    'Sense Monitor reconnected to Sense.',
  ]);
});

test('every timeline setting a device uses is declared, and off by default', () => {
  const declared = (driver) => {
    const file = path.join(__dirname, '..', 'drivers', driver, 'driver.compose.json');
    const { settings } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return settings.flatMap((s) => (s.type === 'group' ? s.children : [s]));
  };
  const used = {
    sense_monitor: ['timelineExporting', 'timelineSelfSufficient'],
    sense_solar: ['timelineProducing'],
  };

  for (const [driver, ids] of Object.entries(used)) {
    const settings = declared(driver);
    for (const id of ids) {
      const setting = settings.find((s) => s.id === id);
      assert.ok(setting, `${driver} declares ${id}`);
      assert.equal(setting.type, 'checkbox');
      assert.equal(setting.value, false, `${id} is off by default`);
    }
  }
});
