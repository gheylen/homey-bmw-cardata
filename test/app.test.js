'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { ENDPOINTS, ALL_KEYS } = require('../lib/contract');
const { CODES } = require('../lib/errors');
const { redact } = require('../lib/redact');
const rules = require('../lib/rules');
const { CLIENT, VIN } = require('./helpers');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const json = (file) => JSON.parse(read(file));

test('the app can only read cars: the whole list of requests', () => {
  const all = Object.values(ENDPOINTS).map((e) => `${e.method} ${e.path({
    vin: '{vin}', containerId: 'id', from: 'a', to: 'b',
  })}`).sort();
  assert.deepEqual(all, [
    'DELETE /customers/containers/id',
    'GET /customers/containers',
    'GET /customers/vehicles/mappings',
    'GET /customers/vehicles/{vin}/basicData',
    'GET /customers/vehicles/{vin}/chargingHistory?from=a&to=b',
    'GET /customers/vehicles/{vin}/smartMaintenanceTyreDiagnosis',
    'GET /customers/vehicles/{vin}/telematicData?containerId=id',
    'POST /customers/containers',
  ]);
  for (const file of fs.readdirSync(path.join(ROOT, 'lib')).filter((f) => f !== 'contract.js')) {
    assert.ok(!/['"`]\/customers?\/|bmwgroup\.com['"`/]/.test(read(`lib/${file}`)), `${file} names a BMW address`);
  }
});

test('keys look like BMW\'s and appear once', () => {
  assert.equal(new Set(ALL_KEYS).size, ALL_KEYS.length);
  for (const key of ALL_KEYS) assert.match(key, /^vehicle(\.[A-Za-z0-9]+)+$/);
});

test('lib never needs Homey', () => {
  for (const file of fs.readdirSync(path.join(ROOT, 'lib'))) assert.ok(!read(`lib/${file}`).includes('require(\'homey\')'), file);
});

test('every error has a text', () => {
  const en = json('locales/en.json');
  assert.deepEqual(Object.keys(en.errors).sort(), [...Object.values(CODES), 'unknown', 'not_known'].sort());
});

test('every value the state can produce has a tile', () => {
  const own = fs.readdirSync(path.join(ROOT, '.homeycompose/capabilities')).map((f) => f.replace('.json', ''));
  const produced = [...new Set(['lib/state.js', 'lib/extras.js'].flatMap((file) => read(file).match(/\bcar_[a-z0-9_]+(?=:|\.|`)/g)).concat('car_tyres_low', 'car_data_time', 'car_charge_energy'))];
  assert.deepEqual(produced.map((id) => id.replace(/_$/, '')).filter((id) => !own.includes(id)), []);
  assert.deepEqual(own.filter((id) => !produced.includes(id)), []);
});

test('the sign-in page is the same in pairing and repair, but for its last step', () => {
  const pair = read('drivers/car/pair/connect.html').replace('Homey.showView(\'list_devices\');', 'NEXT');
  assert.equal(read('drivers/car/repair/connect.html').replace('Homey.done();', 'NEXT'), pair);
});

test('logs hold no token, VIN or id', () => {
  assert.equal(redact('at eyJhbGci.eyJzdWIi.c2ln end'), 'at [jwt] end');
  const line = redact(`Bearer abc.def ${VIN} ${CLIENT} refresh_token=xyz "id_token":"eyJa.eyJb.c"`);
  for (const secret of ['abc.def', VIN, CLIENT, 'xyz', 'eyJa']) assert.ok(!line.includes(secret), line);
});

test('rules', () => {
  assert.deepEqual(rules.events({}, { car_alarm: true }, null, { newAlarm: true }), [], 'the first data of a car');
  assert.deepEqual(rules.events({ charging: false }, { car_alarm: true }, null, { newAlarm: true }), [['alarm_started']], 'a car that mentions its alarm only now');
  assert.deepEqual(rules.remember({ car_odometer: 5 }, { car_odometer: 6, car_lock: 'locked', car_fuel: null }, null), { car_lock: 'locked', charging: false });
  assert.equal(rules.isSilent(null, 1, Date.now()), false);
  assert.equal(rules.isSilent(0, 1, 3600 * 1000), true);
  assert.deepEqual(rules.unknownCapabilities(['car_lock', 'car_tyre_pressure.front_left', 'measure_battery', 'gone'], json('app.json')), ['gone']);
});

test('every Flow card of the car has code behind it and is offered only to cars that can use it', () => {
  const { triggers } = json('drivers/car/driver.flow.compose.json');
  const started = [...Object.values(rules.SWITCHES).flat(), ...Object.values(rules.LIMITS), 'locked', 'unlocked', 'charging_finished', 'charging_interrupted', 'went_silent',
    'service_due', 'warning_shown', 'charge_details'];
  assert.deepEqual(triggers.map(({ id }) => id).filter((id) => !id.endsWith('_changed')).sort(), started.sort());
  const own = [...Object.keys(json('app.json').capabilities), 'measure_battery', 'ev_charging_state'];
  for (const { id, $filter } of triggers) {
    if (['car_odometer_changed', 'went_silent', 'warning_shown'].includes(id)) continue;
    const capability = ($filter || '').replace('capabilities=', '');
    assert.ok(own.includes(capability), id);
    if (id.endsWith('_changed')) assert.equal(`${capability}_changed`, id);
  }
  for (const [capability, card] of Object.entries(rules.LIMITS)) assert.equal(triggers.find(({ id }) => id === card).$filter, `capabilities=${capability}`);
});
