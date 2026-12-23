'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { KEYS } = require('../lib/contract');
const { VehicleState } = require('../lib/state');
const { widgetId, widgetPayload } = require('../lib/widget');
const {
  entry, START, HOUR, VIN,
} = require('./helpers');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const payload = (data) => {
  const state = new VehicleState({ now: () => START + HOUR });
  state.merge(data);
  return widgetPayload(state);
};

test('widget: names what is open, and says closed only when everything reported is known', () => {
  const closed = { [KEYS.doors[0]]: entry('CLOSED'), [KEYS.trunk[0]]: entry('CLOSED') };
  assert.equal(payload(closed).closed, true);
  const open = payload({ ...closed, [KEYS.doors[3]]: entry('OPEN'), [KEYS.trunk[2]]: entry('true') });
  assert.deepEqual([open.open, open.closed], [['door_rear_passenger', 'boot'], false]);
  assert.equal(payload({ [KEYS.hood]: entry('CLOSED') }).closed, false, 'nothing known about the doors');
  const lost = new VehicleState({ now: () => START + HOUR });
  lost.merge(closed);
  lost.merge({ [KEYS.doors[0]]: entry('INVALID', '', START + 1000) });
  assert.equal(widgetPayload(lost).closed, false, 'a door no longer known');
});

test('widget: one range for a petrol or electric car, both for a plug-in hybrid', () => {
  const [electric] = KEYS.electricRange;
  const ranges = (data) => [payload(data).range, payload(data).electricRange];
  assert.deepEqual(ranges({ [KEYS.range]: entry('400') }), [400, null]);
  assert.deepEqual(ranges({ [KEYS.range]: entry('0'), [electric]: entry('310') }), [310, null]);
  assert.deepEqual(ranges({ [KEYS.range]: entry('520'), [electric]: entry('48'), [KEYS.fuelPercent]: entry('60') }), [520, 48]);
  assert.deepEqual(ranges({}), [null, null]);
});

test('widget: holds no VIN, and every text it asks for exists', () => {
  assert.ok(!widgetId(VIN).includes(VIN.slice(-4)));
  const { widget, parts } = JSON.parse(read('locales/en.json'));
  const html = read('widgets/car/public/index.html');
  for (const [, key] of html.matchAll(/\bt\('([a-z_]+)'/g)) assert.ok(key === 'lock_' || widget[key], key);
  for (const state of JSON.parse(read('.homeycompose/capabilities/car_lock.json')).values) assert.ok(widget[`lock_${state.id}`], state.id);
  for (const [, error] of read('app.js').matchAll(/'(no_car|pick_car)'/g)) assert.ok(widget[error], error);
  const names = [...read('lib/state.js').matchAll(/'((?:door|window)_\w+|rear_window|boot|bonnet|roof)'/g)].map(([, name]) => name);
  assert.deepEqual([...new Set(names)].filter((name) => name !== 'door_').sort(), Object.keys(parts).sort());
});
