'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { KEYS } = require('../lib/contract');
const { VehicleState } = require('../lib/state');
const { widgetPayload } = require('../lib/widget');
const { entry, START, HOUR } = require('./helpers');

const now = () => START + 2 * HOUR;
const caps = (data, options) => {
  const state = new VehicleState({ now });
  state.merge(data);
  return state.capabilities(options);
};

test('a car that said nothing has no values: not 0 km, not unlocked, not closed', () => {
  assert.deepEqual(caps({}), {});
  assert.deepEqual(caps({
    [KEYS.odometer]: entry(''),
    [KEYS.lock[0]]: entry('UNKNOWN'),
    [KEYS.doors[0]]: entry('INVALID'),
    [KEYS.chargingStatus]: entry('UNKNOWN'),
  }), {});
});

test('petrol car', () => {
  assert.deepEqual(caps({
    [KEYS.odometer]: entry('42000', 'km'),
    [KEYS.fuelPercent]: entry('60', 'percent'),
    [KEYS.fuelRange]: entry('450', 'km'),
    [KEYS.lock[0]]: entry('SECURED'),
    [KEYS.doors[0]]: entry('false'),
    [KEYS.windows[0]]: entry('INTERMEDIATE'),
    [KEYS.aux.voltage]: entry('12.4', 'V'),
  }), {
    car_odometer: 42000, car_fuel: 60, car_range: 450, car_lock: 'secured', car_doors_open: false, car_windows_open: true, car_aux_voltage: 12.4,
  });
});

test('lock: the streamed key counts when it is newer', () => {
  const values = caps({ [KEYS.lock[0]]: entry('SECURED', '', START), [KEYS.lock[1]]: entry('ASN_unlocked', '', START + HOUR) });
  assert.deepEqual(values, { car_lock: 'unlocked' });
});

test('doors, boot and bonnet as real cars report them', () => {
  assert.deepEqual(caps({
    [KEYS.doors[0]]: entry('CLOSED'), [KEYS.doors[1]]: entry('OPEN'), [KEYS.trunk[0]]: entry('CLOSED'), [KEYS.hood]: entry('CLOSED'), [KEYS.rearWindow]: entry('OPEN'),
  }), {
    car_doors_open: true, car_trunk_open: false, car_hood_open: false, car_windows_open: true,
  });
});

test('litres from weeks ago are not shown next to a fresh percentage', () => {
  const at = (hours) => new Date(START + hours * HOUR).toISOString();
  const fuel = (litresAt, percentAt) => caps({
    [KEYS.fuelLitres]: { value: '35', unit: null, timestamp: at(litresAt) }, [KEYS.fuelPercent]: { value: '11', unit: '%', timestamp: at(percentAt) },
  });
  assert.deepEqual(fuel(-500, 0), { car_fuel: 11, car_fuel_litres: null });
  assert.deepEqual(fuel(0, 0), { car_fuel: 11, car_fuel_litres: 35 });
  assert.deepEqual(fuel(0, -500), { car_fuel: 11, car_fuel_litres: 35 });
});

test('electric car, charging', () => {
  const values = caps({
    [KEYS.soc[0]]: entry('55.5', 'percent'),
    [KEYS.socTarget]: entry('80', 'percent'),
    [KEYS.chargingStatus]: entry('CHARGINGACTIVE'),
    [KEYS.chargingPower]: entry('10800', 'W'),
    [KEYS.chargingMinutes[0]]: entry('95', 'min'),
    [KEYS.plug[0]]: entry('CONNECTED'),
  });
  assert.deepEqual(values, {
    measure_battery: 55.5, ev_charging_state: 'plugged_in_charging', car_charge_power: 10.8, car_charge_minutes: 95, car_charge_target: 80,
  });
});

test('charging state follows status and plug, the newer one first', () => {
  const state = (status, plug, plugAt = START) => caps({
    [KEYS.soc[0]]: entry('50'),
    ...(status && { [KEYS.chargingStatus]: entry(status) }),
    ...(plug && { [KEYS.plug[0]]: entry(plug, '', plugAt) }),
  }).ev_charging_state;
  assert.equal(state('NOCHARGING', 'CONNECTED'), 'plugged_in');
  assert.equal(state('NOCHARGING', 'DISCONNECTED'), 'plugged_out');
  assert.equal(state('CHARGINGENDED', 'CONNECTED'), 'plugged_in');
  assert.equal(state('CHARGINGPAUSED', 'CONNECTED'), 'plugged_in_paused');
  assert.equal(state('CHARGINGACTIVE', 'DISCONNECTED', START + HOUR), 'plugged_out', 'unplugged after the last status');
  assert.equal(state('CHARGINGACTIVE', 'DISCONNECTED', START - HOUR), 'plugged_in_charging', 'an old plug report');
  assert.equal(state('NOCHARGING', null), null, 'not charging says nothing about the cable');
  assert.equal(state(null, 'DISCONNECTED'), 'plugged_out');
});

test('power left over from the last session reads 0 once charging stopped', () => {
  assert.equal(caps({ [KEYS.chargingStatus]: entry('CHARGINGENDED'), [KEYS.chargingPower]: entry('10800', 'W') }).car_charge_power, 0);
});

test('the car\'s newest stamp wins, whichever way it came', () => {
  const state = new VehicleState({ now });
  assert.deepEqual(state.merge({ [KEYS.odometer]: entry('200', 'km', START + HOUR) }), [KEYS.odometer]);
  assert.deepEqual(state.merge({ [KEYS.odometer]: entry('100', 'km', START) }), []);
  assert.equal(state.capabilities().car_odometer, 200);
  assert.equal(state.dataAt, START + HOUR);
});

test('entries without a stamp, or from the future, are not believed', () => {
  assert.deepEqual(caps({
    [KEYS.odometer]: { value: '1', unit: 'km' },
    [KEYS.fuelPercent]: entry('50', '', START + 10 * HOUR),
  }), {});
});

test('tyres: low against the recommended pressure, silent without one', () => {
  const { front_left: fl, front_right: fr } = KEYS.tyres;
  const values = caps({
    [`${fl}.pressure`]: entry('190', 'kPa'), [`${fl}.pressureTarget`]: entry('240', 'kPa'), [`${fr}.pressure`]: entry('235', 'kPa'),
  });
  assert.equal(values['car_tyre_pressure.front_left'], 1.9);
  assert.equal(values.car_tyres_low, true);
  assert.equal(caps({ [`${fr}.pressure`]: entry('100', 'kPa') }).car_tyres_low, undefined);
});

test('location is used only when switched on, and never stored', () => {
  const data = { [KEYS.latitude]: entry('50.001'), [KEYS.longitude]: entry('4') };
  const home = { latitude: 50, longitude: 4, radius: 150 };
  assert.deepEqual(caps(data), {});
  assert.deepEqual(caps(data, { home }), { car_distance_home: 0.1, car_at_home: true });
  const state = new VehicleState({ now });
  state.merge(data);
  assert.deepEqual(state.toJSON(), {});
  const halves = { [KEYS.latitude]: entry('50'), [KEYS.longitude]: entry('4', '', START + 10000) };
  assert.deepEqual(caps(halves, { home }), {}, 'halves of two positions');
});

test('survives a restart', () => {
  const state = new VehicleState({ now });
  state.merge({ [KEYS.odometer]: entry('200', 'km') });
  const again = new VehicleState({ now, entries: JSON.parse(JSON.stringify(state.toJSON())) });
  assert.deepEqual(again.capabilities(), { car_odometer: 200 });
});

test('a value that became unknown is null, not the old one', () => {
  const after = (key, first, then) => {
    const state = new VehicleState({ now });
    state.merge({ [key]: entry(first) });
    state.capabilities();
    state.merge({ [key]: { value: then, unit: null, timestamp: new Date(START + HOUR).toISOString() } });
    return Object.values(new VehicleState({ now, entries: JSON.parse(JSON.stringify(state.toJSON())) }).capabilities())[0];
  };
  assert.equal(after(KEYS.lock[0], 'LOCKED', 'UNKNOWN'), null);
  assert.equal(after(KEYS.lock[0], 'LOCKED', 'A_NEW_WORD'), null);
  assert.equal(after(KEYS.lock[0], 'LOCKED', null), null);
  assert.equal(after(KEYS.doors[0], 'CLOSED', 'INVALID'), null);
  assert.equal(after(KEYS.odometer, '5', '6'), 6);
});

test('a key the car never fills does not hide one it does', () => {
  assert.deepEqual(caps({ [KEYS.soc[0]]: entry('INVALID', '', START + HOUR), [KEYS.soc[1]]: entry('70') }), { measure_battery: 70 });
  assert.deepEqual(caps({ [KEYS.doors[0]]: entry('CLOSED'), [KEYS.doors[2]]: entry('INVALID', '', START + HOUR) }), { car_doors_open: false });
});

test('an electric car shows its own range, not the 0 of the general one', () => {
  const [electric] = KEYS.electricRange;
  assert.deepEqual(caps({ [KEYS.range]: entry('0'), [electric]: entry('310') }), { car_range: null, car_electric_range: 310 });
  assert.deepEqual(caps({ [KEYS.range]: entry('520'), [electric]: entry('60'), [KEYS.fuelPercent]: entry('70') }), {
    car_fuel: 70, car_range: 520, car_electric_range: 60,
  });
});

test('split tailgates, roofs and an overdue service', () => {
  assert.deepEqual(caps({ [KEYS.trunk[0]]: entry('false'), [KEYS.trunk[4]]: entry('true') }), { car_trunk_open: true });
  assert.deepEqual(caps({ [KEYS.sunroofOverall]: entry('OPEN_TILT') }), { car_roof_open: true });
  assert.deepEqual(caps({ [KEYS.sunroof]: entry('CLOSED'), [KEYS.sunroofOverall]: entry('OPEN', '', START - HOUR) }), { car_roof_open: false });
  assert.deepEqual(caps({ [KEYS.convertible]: entry('CLOSEDSECURED') }), { car_roof_open: false });
  assert.deepEqual(caps({ [KEYS.serviceDistance]: entry('-300') }), { car_service_distance: -300 });
});

test('how a charge ended', () => {
  const outcome = (status, plug) => {
    const state = new VehicleState({ now });
    state.merge({ [KEYS.chargingStatus]: entry(status), ...(plug && { [KEYS.plug[0]]: entry(plug) }) });
    return state.chargingOutcome;
  };
  assert.equal(outcome('CHARGINGENDED'), 'finished');
  assert.equal(outcome('NOCHARGING', 'CONNECTED'), 'finished');
  assert.equal(outcome('NOCHARGING', 'DISCONNECTED'), null);
  for (const fault of ['CHARGINGERROR', 'CHARGINGINTERRUPTED', 'CHARGINGDISRUPTED']) assert.equal(outcome(fault, 'CONNECTED'), 'interrupted');
  for (const none of ['INITIALIZATION', 'CHARGINGACTIVE', 'CHARGINGPAUSED', 'UNKNOWN']) assert.equal(outcome(none, 'CONNECTED'), null, none);
});

test('a petrol car with a charge limit is still a petrol car', () => {
  assert.deepEqual(caps({
    [KEYS.odometer]: entry('5'), [KEYS.socTarget]: entry('100'), [KEYS.chargingStatus]: entry('NOCHARGING'), [KEYS.plug[0]]: entry('DISCONNECTED'),
  }), { car_odometer: 5 });
  assert.equal(caps({ [KEYS.chargingStatus]: entry('CHARGINGACTIVE') }).ev_charging_state, 'plugged_in_charging');
});

/** What a car shows after each of several updates, an hour apart. */
function sequence(...updates) {
  const state = new VehicleState({ now: () => START + 100 * HOUR });
  return updates.map((update, i) => {
    state.merge(Object.fromEntries(Object.entries(update).map(([key, value]) => [key, entry(value, '', START + i * HOUR)])));
    return state.capabilities();
  });
}

test('a key that never held a usable value hides nothing, also after many updates', () => {
  const [full, header] = KEYS.soc;
  for (const values of sequence(...Array(3).fill({ [full]: '255', [header]: '70' }))) assert.equal(values.measure_battery, 70);
  const [left, toFull] = KEYS.chargingMinutes;
  const charging = { [KEYS.chargingStatus]: 'CHARGINGACTIVE', [left]: '65535', [toFull]: '95' };
  for (const values of sequence(...Array(3).fill(charging))) assert.equal(values.car_charge_minutes, 95);
});

test('ranges do not freeze when the tank runs empty or the general one falls behind', () => {
  const [electric] = KEYS.electricRange;
  const hybrid = sequence({ [KEYS.range]: '60', [electric]: '20', [KEYS.fuelPercent]: '3' }, { [KEYS.range]: '20', [electric]: '20', [KEYS.fuelPercent]: '0' });
  assert.deepEqual(hybrid.map((values) => values.car_range), [60, 20]);
  const battery = sequence({ [KEYS.range]: '300', [electric]: '298' }, { [KEYS.range]: '100', [electric]: '101' });
  assert.deepEqual(battery.map((values) => values.car_range), [null, null]);
});

test('no power or time tile for a car that never reports them', () => {
  const [plugged, charging] = sequence({ [KEYS.plug[0]]: 'CONNECTED' }, { [KEYS.chargingStatus]: 'CHARGINGACTIVE' });
  for (const values of [plugged, charging]) assert.ok(!('car_charge_power' in values) && !('car_charge_minutes' in values));
});

test('a low tyre is not normal again because its target went missing', () => {
  const base = KEYS.tyres.front_left;
  const [low, lost] = sequence({ [`${base}.pressure`]: '190', [`${base}.pressureTarget`]: '240' }, { [`${base}.pressureTarget`]: 'INVALID' });
  assert.deepEqual([low.car_tyres_low, lost.car_tyres_low], [true, null]);
});

test('the boot: the newer of the whole and its parts', () => {
  const [whole, , left, right] = KEYS.trunk;
  const shown = sequence({ [whole]: 'OPEN' }, { [left]: 'false', [right]: 'false' }, { [whole]: 'OPEN' }, { [whole]: 'CLOSED' });
  assert.deepEqual(shown.map((values) => values.car_trunk_open), [true, false, true, false]);
});

test('a value BMW no longer has is unknown, but a live message about something else changes nothing', () => {
  const state = new VehicleState({ now });
  state.merge({ [KEYS.lock[0]]: entry('LOCKED') }, { polled: true });
  assert.equal(state.capabilities().car_lock, 'locked');
  const none = { [KEYS.lock[0]]: { value: null, unit: null, timestamp: null } };
  state.merge(none);
  assert.equal(state.capabilities().car_lock, 'locked');
  state.merge(none, { polled: true });
  assert.equal(state.capabilities().car_lock, null);
  assert.deepEqual(state.merge(none, { polled: true }), []);
  state.merge({ [KEYS.lock[0]]: entry('LOCKED') });
  assert.equal(state.capabilities().car_lock, 'locked', 'back with the same stamp');
  state.merge({ [KEYS.lock[0]]: entry('UNLOCKED', '', START + HOUR) });
  assert.equal(state.capabilities().car_lock, 'unlocked');
  state.merge(none, { polled: true });
  assert.equal(state.capabilities().car_lock, null, 'streamed in between, but polls did give it before');

  const streamed = new VehicleState({ now });
  streamed.merge({ [KEYS.lock[0]]: entry('UNLOCKED', '', START + HOUR) });
  streamed.merge(none, { polled: true });
  assert.equal(streamed.capabilities().car_lock, 'unlocked', 'a key that only streams is not in a poll');
  assert.deepEqual(streamed.merge({ [KEYS.lock[0]]: entry('UNLOCKED', '', START + HOUR) }, { polled: true }), [], 'the same value, now polled');
  streamed.merge(none, { polled: true });
  assert.equal(streamed.capabilities().car_lock, null);
});

const closedCar = (at = START) => ({ [KEYS.lock[0]]: entry('SECURED', '', at), [KEYS.doors[0]]: entry('CLOSED', '', at) });
const secure = (...updates) => {
  const state = new VehicleState({ now: () => START + 1000 * HOUR });
  for (const update of updates) state.merge(update);
  return state.secure;
};

test('locked and closed: never on a guess', () => {
  assert.equal(secure(closedCar()), true);
  assert.equal(secure({ [KEYS.lock[0]]: entry('SECURED') }), null, 'doors not reported');
  assert.equal(secure({ [KEYS.doors[0]]: entry('CLOSED') }), null, 'lock not reported');
  assert.equal(secure({ ...closedCar(), [KEYS.lock[0]]: entry('SELECTIVE-LOCKED') }), false);
  for (const [key, word, answer] of [
    [KEYS.convertible, 'OPEN', false], [KEYS.convertible, 'INTERMEDIATEPOSITION', false], [KEYS.convertible, 'LOADINGPOSITION', false],
    [KEYS.convertible, 'EMERGENCYLOCKED', null], [KEYS.convertible, 'CLOSED', true], [KEYS.convertible, 'HARDTOPMOUNTED', true],
    [KEYS.windows[1], 'TILTED', null], [KEYS.doors[2], 'AJAR', null], [KEYS.hood, 'OPEN', false], [KEYS.sunroof, 'A_NEW_WORD', null],
    [KEYS.foldingRoof, 'A_NEW_WORD', true], [KEYS.windows[1], 'INVALID', true],
  ]) assert.equal(secure({ ...closedCar(), [key]: entry(word) }), answer, `${key} ${word}`);
  assert.equal(secure({ ...closedCar(), [KEYS.convertible]: entry('CLOSED'), [KEYS.foldingRoof]: entry('A_NEW_WORD') }), null);
  assert.equal(secure({ ...closedCar(), [KEYS.sunroof]: entry('CLOSED'), [KEYS.sunroofOverall]: entry('OPEN_TILT', '', START + 1) }), false, 'newer whole');
});

test('a lock reported before the last drive says nothing about now', () => {
  const km = (n, hours) => ({ [KEYS.odometer]: entry(n, 'km', START + hours * HOUR) });
  assert.equal(secure(closedCar(), km('10', 0), km('10', 100)), true, 'the same mileage sent again');
  assert.equal(secure(closedCar(), km('10', 0), km('11', 0.5)), true, 'the end of the same drive');
  assert.equal(secure(closedCar(), km('10', 0), km('11', 3)), null, 'driven since');
  assert.equal(secure(closedCar(), km('10', 0), km('11', 3), km('11', 9)), null, 'still driven since');
  assert.equal(secure(closedCar(), km('10', 0), km('11', 3), closedCar(START + 3 * HOUR)), true, 'locked again');
  assert.equal(secure(closedCar(), km('10', 21 * 24)), null, 'three weeks older than the mileage');
  const miles = (n, hours) => ({ [KEYS.odometer]: entry(n, 'mi', START + hours * HOUR) });
  assert.equal(secure(closedCar(), km('42010', 0), miles('26104', 5)), true, 'the car switched to miles');
  assert.equal(secure(closedCar(), km('42010', 0), miles('26106', 5)), null, 'and drove');
});

test('a car that locks itself while driving is not known to be locked afterwards', () => {
  const moving = (value, hours) => ({ [KEYS.moving]: entry(value, '', START + hours * HOUR) });
  const locksItself = [moving('true', -0.1), closedCar(), moving('false', 0.7)];
  assert.equal(secure(...locksItself), null);
  assert.equal(secure(...locksItself, closedCar(START + HOUR)), true, 'locked after it stopped');
  assert.equal(secure(...locksItself, closedCar(START + HOUR), moving('false', 2)), true, 'still parked');
});

test('fully closed: a window or the boot from before the drive is not known to be closed', () => {
  const drive = { [KEYS.moving]: entry('true', '', START + HOUR) };
  for (const key of [KEYS.windows[1], KEYS.rearWindow, KEYS.hood, KEYS.trunk[0], KEYS.sunroofOverall]) {
    const part = (at) => ({ [key]: entry('CLOSED', '', at) });
    assert.equal(secure({ ...closedCar(), ...part(START) }, drive, closedCar(START + 2 * HOUR)), null, key);
    assert.equal(secure(drive, { ...closedCar(START + 2 * HOUR), ...part(START + 2 * HOUR) }), true, key);
  }
});

test('the lock tile and the Flow cards agree about an old lock, and the widget says how old it is', () => {
  const state = new VehicleState({ now: () => START + 100 * HOUR });
  state.merge({ ...closedCar(), [KEYS.odometer]: entry('10', 'km') });
  state.merge({ [KEYS.odometer]: entry('20', 'km', START + 5 * HOUR) });
  assert.deepEqual([state.capabilities().car_lock, state.locked, state.secure], [null, null, null]);
  const { lock, lockAt, closed } = widgetPayload(state);
  assert.deepEqual([lock, lockAt, closed], ['secured', START, false]);
});

test('only what the app uses is kept', () => {
  const state = new VehicleState({ now, entries: { 'vehicle.somewhere.latitude': { value: '1', at: START } } });
  assert.deepEqual(state.merge({ 'vehicle.cabin.infotainment.navigation.destinationSet.latitude': entry('50') }), []);
  assert.deepEqual([state.toJSON(), state.dataAt], [{}, null]);
});

test('range: a plug-in hybrid does not jump between its whole range and that on fuel', () => {
  const [electric] = KEYS.electricRange;
  const car = { [electric]: '50', [KEYS.fuelPercent]: '60', [KEYS.soc[0]]: '80' };
  const shown = sequence({ ...car, [KEYS.range]: '450' }, { [KEYS.fuelRange]: '400' }, { [KEYS.range]: '449' }).map((values) => values.car_range);
  assert.deepEqual(shown, [450, 450, 449]);
  assert.equal(sequence({ ...car, [KEYS.fuelRange]: '400' })[0].car_range, null, 'fuel alone is not the whole range');
  assert.equal(sequence({ [KEYS.soc[0]]: '70', [KEYS.range]: '0' })[0].car_range, null, 'electric, without an electric range');
  assert.equal(sequence({ [KEYS.range]: '500' }, { [KEYS.fuelRange]: '480' })[1].car_range, 480, 'petrol: the newest');
});

test('battery: three keys for one level do not take turns', () => {
  const [displayed, header] = KEYS.soc;
  const state = new VehicleState({ now });
  const level = (data) => {
    state.merge(data);
    return state.capabilities().measure_battery;
  };
  assert.equal(level({ [displayed]: entry('20'), [header]: entry('19', '', START + 1000) }), 20);
  assert.equal(level({ [header]: entry('15', '', START + HOUR) }), 15, 'but a much newer one counts');
});

test('a car BMW calls a combustion car or mild hybrid has no battery to charge', () => {
  const data = { [KEYS.soc[1]]: entry('0'), [KEYS.fuelPercent]: entry('50') };
  assert.deepEqual(caps(data), { car_fuel: 50 });
  const state = new VehicleState({ now, drivetrain: 'MHEV' });
  state.merge({ ...data, [KEYS.soc[1]]: entry('60') });
  assert.deepEqual(state.capabilities(), { car_fuel: 50 });
});

test('unplugged: a car that drives has no cable, and "not charging" waits for the cable', () => {
  assert.equal(caps({ [KEYS.plug[0]]: entry('CONNECTED'), [KEYS.moving]: entry('true', '', START + 1) }).ev_charging_state, 'plugged_out');
  let time = START + 1000;
  const state = new VehicleState({ now: () => time });
  state.merge({ [KEYS.plug[0]]: entry('CONNECTED', '', START - HOUR), [KEYS.chargingStatus]: entry('NOCHARGING') });
  assert.equal(state.chargingOutcome, null);
  assert.equal(state.settleMs, 119000);
  time += 119000;
  assert.deepEqual([state.settleMs, state.chargingOutcome], [0, 'finished']);
  state.merge({ [KEYS.plug[0]]: entry('DISCONNECTED', '', START + 1) });
  assert.equal(state.chargingOutcome, null);
});

test('preconditioning: the newer of the two keys', () => {
  assert.equal(caps({ [KEYS.climate]: entry('INACTIVE'), [KEYS.comfort]: entry('COMFORT_HEATING', '', START + 1) }).car_climate, true);
  assert.equal(caps({ [KEYS.climate]: entry('INACTIVE', '', START + 1), [KEYS.comfort]: entry('COMFORT_HEATING') }).car_climate, false);
});

test('a distance without a unit is in what the car shows its driver', () => {
  const service = (unit, shown) => caps({ [KEYS.serviceDistance]: entry('5000', unit), ...(shown && { [KEYS.distanceUnit]: entry(shown) }) }).car_service_distance;
  assert.deepEqual([service('', null), service('', 'km'), service('', 'miles'), service('km', 'miles')], [5000, 5000, 8047, 5000]);
});

test('of two values with one stamp the last to arrive counts', () => {
  const state = new VehicleState({ now });
  state.merge({ [KEYS.lock[0]]: entry('UNLOCKED') });
  state.merge({ [KEYS.lock[0]]: entry('LOCKED') });
  assert.equal(state.capabilities().car_lock, 'locked');
});

/** One car through several updates: `[hours, { key: value }]`; returns what `look` sees after each. */
function follow(look, steps, options = {}) {
  let time = START;
  const state = new VehicleState({ now: () => time, ...options });
  return steps.map(([hours, data]) => {
    time = START + hours * HOUR;
    state.merge(Object.fromEntries(Object.entries(data).map(([key, value]) => [key, entry(value, '', time)])));
    return look(state);
  });
}
const cable = (state) => [state.capabilities().ev_charging_state, state.chargingOutcome];
const [PLUG] = KEYS.plug;

test('a charge does not come back after a drive', () => {
  assert.deepEqual(follow(cable, [
    [0, { [KEYS.chargingStatus]: 'CHARGINGACTIVE', [PLUG]: 'CONNECTED' }],
    [1, { [KEYS.moving]: 'true' }],
    [1.5, { [KEYS.moving]: 'false' }],
    [1.6, { [KEYS.chargingStatus]: 'NOCHARGING' }],
    [2, {}],
    [3, { [PLUG]: 'CONNECTED' }],
  ]), [['plugged_in_charging', null], ['plugged_out', null], ['plugged_out', null], ['plugged_out', null], ['plugged_out', null], ['plugged_in', 'finished']]);
});

test('pulling the cable is not the end of a charge, whichever word comes first', () => {
  const second = 1 / 3600;
  for (const word of ['CHARGINGENDED', 'NOCHARGING', 'CHARGINGINTERRUPTED', 'CHARGINGERROR']) {
    for (const steps of [
      [[1, { [PLUG]: 'DISCONNECTED' }], [1 + 3 * second, { [KEYS.chargingStatus]: word }], [2, {}]],
      [[1, { [KEYS.chargingStatus]: word }], [1 + 6 * second, { [PLUG]: 'DISCONNECTED' }], [2, {}]],
    ]) {
      const seen = follow(cable, [[0, { [KEYS.chargingStatus]: 'CHARGINGACTIVE', [PLUG]: 'CONNECTED' }], ...steps]);
      assert.deepEqual([seen.at(-1), seen.some(([, outcome]) => outcome)], [['plugged_out', null], false], word);
    }
  }
});

test('a car that charges keeps its tiles, whatever it leaves out', () => {
  const [, header] = KEYS.soc;
  const battery = (state) => state.capabilities().measure_battery;
  assert.deepEqual(follow(battery, [[0, { [header]: '3' }], [1, { [header]: '0' }]]), [3, 0]);
  assert.deepEqual(follow(battery, [[0, { [header]: '0' }]], { drivetrain: 'BEV' }), [0]);
  assert.deepEqual(follow(battery, [[0, { [header]: '0' }]], { charges: true }), [0], 'after a restart');
  assert.deepEqual(follow(cable, [[0, { [PLUG]: 'CONNECTED' }], [1, { [PLUG]: 'DISCONNECTED' }]]).at(-1), ['plugged_out', null]);
});

test('an old part does not open a roof or boot that was closed as a whole', () => {
  const roof = (state) => state.capabilities().car_roof_open;
  assert.deepEqual(follow(roof, [[0, { [KEYS.sunroofTilt]: 'OPEN' }], [1, { [KEYS.sunroofOverall]: 'CLOSED' }], [2, { [KEYS.sunroof]: 'CLOSED' }]]), [true, false, false]);
  const [whole, , left, right] = KEYS.trunk;
  const boot = (state) => state.capabilities().car_trunk_open;
  assert.deepEqual(follow(boot, [[0, { [left]: 'CLOSED', [right]: 'CLOSED' }], [1, { [whole]: 'OPEN' }], [2, { [left]: 'CLOSED' }], [3, { [right]: 'CLOSED' }]]), [false, true, null, false]);
});

test('what is known about a parked car stays known until it drives', () => {
  const locked = { [KEYS.lock[0]]: 'SECURED', [KEYS.doors[0]]: 'CLOSED' };
  const safe = (state) => state.secure;
  assert.deepEqual(follow(safe, [[0, { ...locked, [KEYS.odometer]: '10' }], [8 * 24, { [KEYS.odometer]: '10' }]]), [true, true], 'parked for a week');
  assert.deepEqual(follow(safe, [[0, locked], [0.5, { [KEYS.moving]: 'true' }], [1, { [KEYS.moving]: 'false' }], [1.1, locked]]), [true, null, null, true]);
  assert.deepEqual(follow(safe, [[0, { ...locked, [KEYS.lock[0]]: 'UNLOCKED' }], [1, { [KEYS.moving]: 'true' }]]), [false, false], 'unlocked stays unlocked');
  assert.deepEqual(follow(safe, [[0, { ...locked, [KEYS.odometer]: '10' }], [5, { [KEYS.odometer]: 'INVALID' }], [6, { [KEYS.odometer]: '50' }]]), [true, true, null]);
  const closed = (state) => widgetPayload(state).closed;
  assert.deepEqual(follow(closed, [[0, { [KEYS.doors[0]]: 'CLOSED', [KEYS.odometer]: '10' }], [5, { [KEYS.odometer]: '50' }]]), [true, false], 'a car without a lock report');
});

test('three keys for one battery do not flap in a slow stream', () => {
  const [displayed, header] = KEYS.soc;
  const minutes = (n) => n / 60;
  const steps = [0, 3, 6, 9, 12].map((n, i) => [minutes(n), i % 2 ? { [header]: '19' } : { [displayed]: '20' }]);
  assert.deepEqual(follow((state) => state.capabilities().measure_battery, steps), [20, 20, 20, 20, 20]);
});

test('plug-in hybrid: the range on fuel does not stay behind, and BMW\'s word for the drivetrain is enough', () => {
  const range = (state) => state.capabilities().car_range;
  assert.deepEqual(follow(range, [[0, { [KEYS.fuelRange]: '400' }], [1, { [KEYS.soc[0]]: '50' }]]), [400, null]);
  const total = { [KEYS.range]: '450', [KEYS.electricRange[0]]: '50' };
  assert.deepEqual([follow(range, [[0, total]], { drivetrain: 'PHEV' }), follow(range, [[0, total]], { drivetrain: 'BEV' })], [[450], [null]]);
});

test('charging power of an earlier charge is not shown as today\'s', () => {
  const power = (state) => state.capabilities().car_charge_power;
  assert.deepEqual(follow(power, [
    [0, { [KEYS.chargingStatus]: 'CHARGINGACTIVE', [KEYS.chargingPower]: '150000' }],
    [1, { [KEYS.chargingStatus]: 'CHARGINGENDED' }],
    [48, { [KEYS.chargingStatus]: 'CHARGINGACTIVE' }],
    [48.1, { [KEYS.chargingPower]: '11000' }],
    [50, { [KEYS.chargingStatus]: 'CHARGINGACTIVE' }],
  ]), [150, 0, null, 11, 11]);
});

test('an alarm of days ago is not a new one, and "is unknown" hides nothing', () => {
  assert.deepEqual(follow((state) => state.newAlarm, [[0, { [KEYS.alarm]: 'true' }], [300, {}]]), [true, false]);
  assert.equal(caps({ [KEYS.lock[0]]: entry('LOCKED'), [KEYS.lock[1]]: entry('ASN_isUnknown', '', START + 1) }).car_lock, 'locked');
});

test('a first mileage weeks newer than the lock is a guess, one of hours is not', () => {
  const safe = (state) => state.secure;
  const locked = { [KEYS.lock[0]]: 'SECURED', [KEYS.doors[0]]: 'CLOSED' };
  assert.deepEqual(follow(safe, [[0, locked], [5, { [KEYS.odometer]: '10' }]]), [true, true]);
  assert.deepEqual(follow(safe, [[0, locked], [21 * 24, { [KEYS.odometer]: '10' }]]), [true, null]);
});

test('a charge from before a drive is over, also without a word about the cable', () => {
  assert.deepEqual(follow(cable, [[0, { [KEYS.chargingStatus]: 'CHARGINGACTIVE' }], [1, { [KEYS.moving]: 'true' }], [2, { [PLUG]: 'CONNECTED' }]]), [
    ['plugged_in_charging', null], ['plugged_out', null], ['plugged_in', null]]);
});

test('stored rubbish and a Homey without a location do no harm', () => {
  const state = new VehicleState({ now, entries: { [KEYS.odometer]: { value: '5' }, [KEYS.fuelPercent]: 'x', [KEYS.latitude]: null } });
  assert.deepEqual([state.toJSON(), state.dataAt], [{}, null]);
  state.merge({ [KEYS.latitude]: entry('50'), [KEYS.longitude]: entry('4') });
  for (const nowhere of [{ latitude: undefined, longitude: 4 }, { latitude: 50, longitude: null }]) {
    assert.deepEqual(state.capabilities({ home: { ...nowhere, radius: 150 } }), {});
  }
});

test('an update of the app does not forget that the car drove after it was locked', () => {
  const entries = {
    [KEYS.lock[0]]: { value: 'SECURED', unit: null, at: START },
    [KEYS.odometer]: {
      value: '11', unit: 'km', at: START + 5 * HOUR, changed: START + 4 * HOUR,
    },
  };
  const state = new VehicleState({ now: () => START + 9 * HOUR, entries });
  assert.equal(state.locked, null);
  state.merge({ [KEYS.odometer]: entry('11', 'km', START + 8 * HOUR) });
  assert.equal(state.locked, null);
});

test('another key that says something really different counts at once, and time left is of this charge', () => {
  const [displayed, , level] = KEYS.soc;
  assert.deepEqual(follow((state) => state.capabilities().measure_battery, [[0, { [displayed]: '20' }], [0.2, { [level]: '65' }]]), [20, 65]);
  const [first, second] = KEYS.chargingMinutes;
  assert.deepEqual(follow((state) => state.capabilities().car_charge_minutes, [
    [0, { [KEYS.chargingStatus]: 'CHARGINGACTIVE', [first]: '5' }], [0.05, { [KEYS.chargingStatus]: 'CHARGINGENDED' }],
    [0.1, { [KEYS.chargingStatus]: 'CHARGINGACTIVE', [second]: '180' }],
  ]).at(-1), 180);
});

test('doors last seen closed before a drive are not known, an open one stays open', () => {
  const doors = (state) => state.capabilities().car_doors_open;
  const drive = { [KEYS.moving]: 'true' };
  assert.deepEqual(follow(doors, [[0, { [KEYS.doors[0]]: 'CLOSED' }], [1, drive], [2, { [KEYS.doors[1]]: 'CLOSED' }]]), [false, null, false]);
  assert.deepEqual(follow(doors, [[0, { [KEYS.doors[0]]: 'OPEN' }], [1, drive]]), [true, true]);
});

test('when a charge ended is what the car says, not when it was heard', () => {
  const ended = (state) => state.chargeEndedAt;
  const active = { [KEYS.chargingStatus]: 'CHARGINGACTIVE' };
  assert.equal(follow(ended, [[0, active], [1, { [KEYS.chargingStatus]: 'CHARGINGENDED' }], [2, { [KEYS.chargingStatus]: 'CHARGINGENDED' }]]).at(-1), START + HOUR);
  assert.equal(follow(ended, [[0, active], [1, { [KEYS.plug[0]]: 'DISCONNECTED' }]]).at(-1), START + HOUR);
  assert.equal(follow(ended, [[0, active], [1, { [KEYS.chargingStatus]: 'NOCHARGING' }], [9, { [KEYS.plug[0]]: 'DISCONNECTED' }]]).at(-1), START + HOUR, 'unplugged hours later');
  assert.equal(follow(ended, [[0, { [KEYS.fuelPercent]: '5' }]]).at(-1), null);
});

test('an older poll does not undo a newer live message, and a unit in the same answer counts for its distances', () => {
  const state = new VehicleState({ now: () => START + HOUR });
  state.merge({ [KEYS.lock[0]]: entry('UNLOCKED', '', START + 1000) });
  state.merge({ [KEYS.lock[0]]: entry('LOCKED', '', START) }, { polled: true });
  assert.equal(state.lastLock, 'unlocked');
  const miles = new VehicleState({ now: () => START + 9 * HOUR });
  miles.merge({ [KEYS.odometer]: entry('1000'), [KEYS.lock[0]]: entry('LOCKED'), [KEYS.distanceUnit]: entry('MILES') });
  miles.merge({ [KEYS.odometer]: entry('1000', '', START + 8 * HOUR) });
  assert.equal(miles.locked, true, 'the same mileage is no drive');
});

test('a cable last reported out long before a charge ended does not hide how it ended', () => {
  const state = new VehicleState({ now: () => START + HOUR });
  state.merge({ [KEYS.plug[0]]: entry('DISCONNECTED', '', START - 24 * HOUR), [KEYS.chargingStatus]: entry('CHARGINGENDED', '', START) });
  assert.equal(state.chargingOutcome, 'finished');
});
