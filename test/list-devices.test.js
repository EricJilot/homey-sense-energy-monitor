'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRows, compareTotals } = require('../scripts/list-devices');

const samples = [
  { w: 3000, devices: [{ id: 'a', name: 'AC', w: 2000 }, { id: 'solar', name: 'Solar', w: 1500 }] },
  { w: 1000, devices: [{ id: 'b', name: 'Dryer', w: 900 }, { id: 'solar', name: 'Solar', w: 1500 }] },
];

test('an appliance that turned off keeps its peak but shows no current watts', () => {
  const ac = buildRows([], samples).find((row) => row.name === 'AC');
  assert.equal(ac.watts, 0);
  assert.equal(ac.max, 2000);
  assert.equal(ac.average, 1000);
});

test('detected appliances that are off are still listed, with their energy', () => {
  const rows = buildRows([{ id: 'c', name: 'Heat', tags: {} }], samples, { MONTH: [{ id: 'c', name: 'Heat', total_kwh: 12 }] });
  const heat = rows.find((row) => row.name === 'Heat');
  assert.equal(heat.watts, 0);
  assert.equal(heat.MONTH, 12);
});

test('solar is not counted as a load', () => {
  assert.deepEqual(compareTotals(samples[1]), { listed: 900, home: 1000, difference: 100 });
});
