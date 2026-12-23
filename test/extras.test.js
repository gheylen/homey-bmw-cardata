'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { KEYS } = require('../lib/contract');
const x = require('../lib/extras');
const { newItems } = require('../lib/rules');
const { VehicleState } = require('../lib/state');
const { START, entry } = require('./helpers');

/** As a car sent it on 2026-12-22. */
const SERVICES = [
  {
    date: '2027-06', description: 'Next change due at the latest by the stated date.', id: 3, messageType: 'CBS', status: 'OK', title: 'Brake fluid', text: '-', unitOfLengthRemaining: '-',
  },
  {
    date: '2028-11',
    description: 'Next service due when the stated distance has been covered or by the specified date.',
    id: 1,
    messageType: 'CBS',
    status: 'OK',
    title: 'Engine oil',
    text: '-',
    unitOfLengthRemaining: '23000',
  },
];
const JUNK = [
  undefined, null, '', '-', 'x', '{', '{}', '[1, null, "a", {}]',
  5, true, {}, [], [[]], { data: 5 }, { data: [null, 1, {}] }, { passengerCar: { mountedTyres: { frontLeft: 5 } } },
];

const stateWith = (key, value, now = START) => {
  const state = new VehicleState({ now: () => now });
  state.merge({ [key]: entry(value, '', START) });
  return state;
};

test('service items: the first due first, and due by word, by distance or by month', () => {
  const next = (changes, now) => stateWith(KEYS.services, JSON.stringify(SERVICES.map((item, i) => (i === 1 ? { ...item, ...changes } : item))), now);
  const [first, second] = next({}).services;
  assert.deepEqual(first, {
    id: '3', title: 'Brake fluid', month: '2027-06', km: null, due: false,
  });
  assert.deepEqual([second.id, second.km, second.due], ['1', 23000, false]);
  for (const changes of [{ status: 'OVERDUE' }, { unitOfLengthRemaining: '-200' }, { date: '2026-05' }]) {
    assert.deepEqual(next(changes).services.map(({ id, due }) => [id, due]), [['1', true], ['3', false]], JSON.stringify(changes));
  }
  assert.equal(next({ date: '2026-06', status: '-' }).services[0].due, false, 'the month itself still counts');
  assert.equal(next({}, Date.parse('2027-07-01T12:00:00Z')).services[0].due, true, 'time passes without a message');
  assert.equal(stateWith(KEYS.services, SERVICES).services.length, 2, 'a list that is not in a text');
});

test('warnings: none, a list, a text, and nothing readable', () => {
  const of = (value) => stateWith(KEYS.warnings, value);
  const several = of('[{"id":5,"title":"-","description":"Oil level low"},{"title":"Lamp"},{"title":"Fine","status":"OK"}]').warnings;
  assert.deepEqual(several, [{ id: 'Oil level low', title: 'Oil level low' }, { id: 'Lamp', title: 'Lamp' }]);
  assert.deepEqual(of('Oil level low').warnings, [{ id: 'Oil level low', title: 'Oil level low' }]);
  assert.deepEqual([of('[]').warnings, of('[]').hasWarning, of('[]').capabilities().car_warning], [[], false, '-']);
  assert.deepEqual([of('{broken').warnings, of('{broken').hasWarning], [null, null]);
  assert.equal(of('["Oil level low", "Oil level low"]').warnings.length, 1);
  assert.equal(of('[{"type":"OIL","severity":"HIGH"}]').hasWarning, null, 'something is there, but what?');
  const state = of('[{"id":5,"title":"Oil"}]');
  assert.equal(state.hasWarning, true);
  state.merge({ [KEYS.warnings]: entry(null, '', START + 1) });
  assert.deepEqual([state.warnings, state.hasWarning], [[], false], 'BMW sends nothing once it is gone');
  assert.equal(new VehicleState().hasWarning, null);
  const quiet = stateWith(KEYS.fuelPercent, '5');
  assert.equal(quiet.hasWarning, null, 'a live message tells only what changed');
  quiet.merge({ [KEYS.fuelPercent]: entry('5') }, { polled: true });
  assert.equal(quiet.hasWarning, false, 'BMW was asked, and mentions none');
});

test('an item is new once, and a list that is not known changes nothing', () => {
  const item = (id) => ({ id });
  assert.deepEqual(newItems(undefined, [item('1')]), { fresh: [], seen: ['1'] });
  assert.deepEqual(newItems(undefined, [item('1')], { first: true }), { fresh: [item('1')], seen: ['1'] });
  assert.deepEqual(newItems(['1'], [item('2'), item('1')]), { fresh: [item('2')], seen: ['1', '2'] });
  assert.deepEqual(newItems(['1'], null), { fresh: [], seen: ['1'] });
  assert.deepEqual(newItems(['1'], []), { fresh: [], seen: [] });
});

test('the 12 V battery: a word this app does not know is not an alarm', () => {
  const of = (key, value) => stateWith(key, value).capabilities().car_aux_attention;
  assert.deepEqual(['0', '1', 'false', '7'].map((value) => of(KEYS.aux.recharge, value)), [false, true, false, undefined]);
  assert.deepEqual(['200', '140', '110', '80', '90'].map((value) => of(KEYS.aux.replace, value)), [false, true, true, true, undefined]);
});

const wheel = (wear = {}, season = 'SUMMER', defect = {}) => ({
  season: { label: 'Season', season },
  tyreDefect: { label: 'Tyre pressure status', ...defect },
  tyreProductionDate: { statusColor: 'GREEN', value: '3224' },
  tyreWear: {
    dueMileage: 30000, status: 'OK', statusColor: 'GREEN', unit: 'KILOMETER', ...wear,
  },
});
const tyres = (...wheels) => {
  const [frontLeft, frontRight, rearLeft, rearRight] = [0, 1, 2, 3].map((i) => wheels[i] || wheel());
  return {
    passengerCar: {
      mountedTyres: {
        frontLeft, frontRight, rearLeft, rearRight,
      },
    },
  };
};

test('tyres: the worst of four, and a car without the sensors says nothing', () => {
  const tiles = (season, distance, worn) => ({ car_tyre_season: season, car_tyre_distance: distance, car_tyres_worn: worn });
  assert.deepEqual(x.tyreTiles(tyres()), tiles('summer', 30000, false));
  assert.deepEqual(x.tyreTiles(tyres(wheel({ dueMileage: 1000, unit: 'MILE', statusColor: 'YELLOW' }))), tiles('summer', 1609, true));
  assert.deepEqual(x.tyreTiles(tyres(wheel({}, 'SUMMER', { statusColor: 'RED' }))), tiles('summer', 30000, true));
  assert.deepEqual(x.tyreTiles(tyres(wheel({}, 'WINTER'))), tiles(null, 30000, false), 'two kinds');
  assert.equal(x.tyreTiles(tyres(...[1, 2, 3, 4].map(() => wheel({}, 'ALL_SEASON')))).car_tyre_season, 'all_season');
  const empty = {
    season: { label: 'Season' }, tyreDefect: {}, tyreProductionDate: {}, tyreWear: { dueMileage: 0 },
  };
  assert.deepEqual(x.tyreTiles(tyres(empty, empty, empty, empty)), tiles(null, null, null));
});

test('the last charge, in seconds or milliseconds, without where it was', () => {
  const charge = (endTime, energy = 42.123) => ({
    endTime, energyConsumedFromPowerGridKwh: energy, displayedStartSoc: 20, displayedSoc: 80, totalChargingDurationSec: 14400, chargingLocation: { formattedAddress: 'Somewhere 1' },
  });
  const found = {
    endedAt: START, energy: 42.12, from: 20, to: 80, minutes: 240,
  };
  assert.deepEqual(x.chargesSince({ data: [charge(START), charge(START - 5000), charge(START + 1, 0)] }, 0), [{ ...found, endedAt: START - 5000 }, found]);
  assert.deepEqual(x.chargesSince({ data: [charge(START / 1000)] }, 0), [found]);
  assert.deepEqual(x.chargesSince({ data: [charge(START)] }, START), []);
});

test('anything else BMW may answer does no harm', () => {
  for (const junk of JUNK) {
    assert.ok([undefined, 0].includes((x.services(junk) || []).length || undefined), String(junk));
    assert.deepEqual(Object.values(x.tyreTiles(junk)), [null, null, null]);
    assert.deepEqual(x.chargesSince(junk, 0), []);
    const found = x.warnings(junk);
    assert.ok(found === undefined || Array.isArray(found));
  }
});

test('a warning that was only streamed is gone when a poll knows none', () => {
  const state = stateWith(KEYS.warnings, '[{"id":7,"title":"Washer fluid low"}]');
  assert.equal(state.warnings.length, 1);
  state.merge({ [KEYS.warnings]: { value: null, unit: null, timestamp: null } }, { polled: true });
  assert.equal((state.warnings || []).length, 0);
});
