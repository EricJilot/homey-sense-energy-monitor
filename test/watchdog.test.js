'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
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

const MINUTE = 60 * 1000;

function harness(start = 1_000_000) {
  const calls = { restarts: 0, unavailable: [], available: 0, errors: [] };
  const d = Object.create(SenseDevice.prototype);
  d.monitorId = 42;
  d.client = {};
  d.available = true;
  d.lastRealtimeAt = start;
  d.getAvailable = () => d.available;
  d.setUnavailable = async (message) => { d.available = false; calls.unavailable.push(message); };
  d.setAvailable = async () => { d.available = true; calls.available += 1; };
  d.log = () => {};
  d.error = (...args) => calls.errors.push(args.join(' '));
  d.homey = { app: { restartRealtime: async () => { calls.restarts += 1; } } };
  return { d, calls, start };
}

test('a live stream is left alone', async () => {
  const { d, calls, start } = harness();
  await d.checkRealtimeStale(start + 60 * 1000);
  assert.equal(calls.restarts, 0);
  assert.equal(d.available, true);
});

test('two silent minutes restart the stream once per stale window', async () => {
  const { d, calls, start } = harness();
  await d.checkRealtimeStale(start + 2 * MINUTE);
  await d.checkRealtimeStale(start + 2 * MINUTE + 30 * 1000);
  assert.equal(calls.restarts, 1);
  await d.checkRealtimeStale(start + 4 * MINUTE);
  assert.equal(calls.restarts, 2);
  assert.equal(calls.errors.length, 1, 'the stall is logged once, not every tick');
  assert.equal(d.available, true);
});

test('ten silent minutes mark the device unavailable', async () => {
  const { d, calls, start } = harness();
  await d.checkRealtimeStale(start + 10 * MINUTE);
  assert.equal(d.available, false);
  assert.match(calls.unavailable[0], /No live data from Sense for 10 minutes/);
});

test('a resumed frame clears the stall and restores availability', async () => {
  const { d, calls, start } = harness();
  await d.checkRealtimeStale(start + 10 * MINUTE);
  d.onRealtimePower = async () => {};
  d.handleRealtimeUpdate(42, { type: 'realtime_update', payload: { w: 500 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(d.available, true);
  assert.equal(d.realtimeStaleLogged, false);
  assert.equal(d.isRealtimeStale(), false);
  assert.equal(calls.restarts, 1);
});

test('a device waiting for repair is not restarted', async () => {
  const { d, calls, start } = harness();
  d.authFailed = true;
  await d.checkRealtimeStale(start + 30 * MINUTE);
  assert.equal(calls.restarts, 0);
});

test('a successful trend refresh does not mask a silent stream', async () => {
  const { d, start } = harness(Date.now() - 15 * MINUTE);
  d.available = false;
  d.client = { getMonitorTrends: async () => null };
  await d.refreshTrends();
  assert.equal(d.available, false);
  d.lastRealtimeAt = Date.now();
  await d.refreshTrends();
  assert.equal(d.available, true);
  assert.ok(start);
});

test('sibling devices share one restart of the monitor client', async () => {
  const app = Object.create(SenseApp.prototype);
  app.senseClients = new Map();
  let stops = 0;
  let starts = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  app.senseClients.set('42', {
    refs: 2,
    client: {
      stopRealtimeUpdates: async () => { stops += 1; await gate; },
      startRealtimeUpdates: async () => { starts += 1; },
    },
  });

  const first = app.restartRealtime(42);
  const second = app.restartRealtime(42);
  release();
  await Promise.all([first, second]);
  assert.equal(stops, 1);
  assert.equal(starts, 1);

  await app.restartRealtime(42);
  assert.equal(stops, 2, 'a later stall gets a fresh restart');
});
