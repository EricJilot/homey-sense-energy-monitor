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
try {
  SenseDevice = require('../lib/SenseDevice');
} finally {
  Module._load = originalLoad;
}

// A device with an in-memory store, in the monitor's timezone.
function device(timezone = 'America/Phoenix', store = {}) {
  const d = Object.create(SenseDevice.prototype);
  d.timezone = timezone;
  d.store = { ...store };
  d.getStoreValue = (key) => d.store[key];
  d.setStoreValue = async (key, value) => { d.store[key] = value; };
  return d;
}

// Phoenix is UTC-7 all year, so local midnight is 07:00Z.
const DEC1 = '2026-12-01T07:00:00.000Z';
const DEC2 = '2026-12-02T07:00:00.000Z';

test('the meter follows today\'s total within one day', async () => {
  const d = device();
  assert.equal(await d.accumulateDaily('imported', 1.5, DEC1), 1.5);
  assert.equal(await d.accumulateDaily('imported', 4, DEC1), 4);
  assert.equal(await d.accumulateDaily('imported', 9.25, DEC1), 9.25);
});

test('a downward revision within the day neither rolls over nor runs backwards', async () => {
  const d = device();
  await d.accumulateDaily('imported', 10, DEC1);
  assert.equal(await d.accumulateDaily('imported', 9.8, DEC1), 10);
  assert.equal(await d.accumulateDaily('imported', 11, DEC1), 11);
});

test('an intraday change to the window start does not count the day again', async () => {
  const d = device();
  await d.accumulateDaily('imported', 5, DEC1);
  assert.equal(await d.accumulateDaily('imported', 6, '2026-12-01T15:00:00.000Z'), 6);
  assert.equal(await d.accumulateDaily('imported', 7, '2026-12-01T00:00:00-07:00'), 7);
});

test('the next local day carries yesterday into the base', async () => {
  const d = device();
  await d.accumulateDaily('imported', 27, DEC1);
  assert.equal(await d.accumulateDaily('imported', 0.4, DEC2), 27.4);
  assert.equal(await d.accumulateDaily('imported', 3, DEC2), 30);
});

test('a late response for the previous day changes nothing', async () => {
  const d = device();
  await d.accumulateDaily('imported', 27, DEC1);
  await d.accumulateDaily('imported', 2, DEC2);
  assert.equal(await d.accumulateDaily('imported', 28, DEC1), 29);
  assert.equal(await d.accumulateDaily('imported', 3, DEC2), 30);
});

test('a day of hourly refreshes adds that day once, not repeatedly', async () => {
  const d = device();
  let total = 0;
  for (let hour = 0; hour < 24; hour += 1) {
    total += 1.1;
    // Sense revises the running total down slightly after each hour closes.
    await d.accumulateDaily('imported', total, DEC1);
    await d.accumulateDaily('imported', total - 0.05, DEC1);
  }
  const value = await d.accumulateDaily('imported', 0, DEC2);
  assert.ok(Math.abs(value - total) < 1e-9, `expected ${total}, got ${value}`);
});

test('without a window start, the current local date decides the day', async () => {
  const d = device();
  await d.accumulateDaily('imported', 8, undefined, Date.parse('2026-12-01T20:00:00Z'));
  assert.equal(await d.accumulateDaily('imported', 1, undefined, Date.parse('2026-12-02T08:00:00Z')), 9);
});

test('a period stored as a timestamp by earlier releases is read as its local day', async () => {
  const d = device('America/Phoenix', { base_imported: 100, last_imported: 5, period_imported: DEC1 });
  assert.equal(await d.accumulateDaily('imported', 6, '2026-12-01T12:00:00.000Z'), 106);
  assert.equal(d.store.period_imported, '2026-12-01');
});

test('a first run after upgrading from 1.0.6 does not roll over', async () => {
  const d = device('America/Phoenix', { base_imported: 500, last_imported: 12 });
  assert.equal(await d.accumulateDaily('imported', 11, DEC1), 512);
  assert.equal(await d.accumulateDaily('imported', 13, DEC1), 513);
});

test('an unknown timezone falls back to UTC days', async () => {
  const d = device('Not/AZone');
  assert.equal(d.localDay('2026-12-01T23:30:00Z'), '2026-12-01');
  assert.equal(d.localDay('2026-12-02T00:30:00Z'), '2026-12-02');
});
