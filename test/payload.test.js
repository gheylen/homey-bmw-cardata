'use strict';

/*
 * What BMW calls things, written out once more: a typing error in lib/contract.js must not pass because
 * the other tests use the same constant. One line per key: name, value, unit, the tile and what it shows.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { ALL_KEYS, STREAM, LOCATION_KEYS } = require('../lib/contract');
const { SWITCHES, LIMITS, events } = require('../lib/rules');
const { VehicleState } = require('../lib/state');
const { entry, START } = require('./helpers');

const CHARGES = { 'vehicle.powertrain.electric.battery.stateOfCharge.displayed': ['50', '%'] };
const CHARGING = { ...CHARGES, 'vehicle.drivetrain.electricEngine.charging.status': ['CHARGINGACTIVE', ''] };
const tyre = (row, side) => `vehicle.chassis.axle.row${row}.wheel.${side}.tire`;
const TABLE = [
  ['vehicle.vehicle.travelledDistance', '1000', 'mi', 'car_odometer', 1609],
  ['vehicle.drivetrain.lastRemainingRange', '400', 'km', 'car_range', 400],
  ['vehicle.cabin.infotainment.navigation.remainingRange', '390', 'km', 'car_range', 390],
  ['vehicle.drivetrain.fuelSystem.level', '61', '%', 'car_fuel', 61],
  ['vehicle.drivetrain.fuelSystem.remainingFuel', '10', 'gal', 'car_fuel_litres', 37.9],
  ['vehicle.isMoving', 'true', '', 'car_moving', true],
  ['vehicle.cabin.door.lock.status', 'SELECTIVE-LOCKED', '', 'car_lock', 'partly'],
  ['vehicle.cabin.door.status', 'ASN_locked', '', 'car_lock', 'locked'],
  ...['row1.driver', 'row1.passenger', 'row2.driver', 'row2.passenger'].flatMap((seat) => [
    [`vehicle.cabin.door.${seat}.isOpen`, 'true', '', 'car_doors_open', true],
    [`vehicle.cabin.window.${seat}.status`, 'INTERMEDIATE', '', 'car_windows_open', true],
  ]),
  ['vehicle.body.trunk.window.isOpen', 'true', '', 'car_windows_open', true],
  ...['isOpen', 'door.isOpen', 'left.door.isOpen', 'right.door.isOpen', 'upper.door.isOpen', 'lower.door.isOpen']
    .map((part) => [`vehicle.body.trunk.${part}`, 'OPEN', '', 'car_trunk_open', true]),
  ['vehicle.body.hood.isOpen', 'OPEN', '', 'car_hood_open', true],
  ['vehicle.cabin.sunroof.status', 'OPEN', '', 'car_roof_open', true],
  ['vehicle.cabin.sunroof.overallStatus', 'INTERMEDIATE_TILT', '', 'car_roof_open', true],
  ['vehicle.cabin.sunroof.tiltStatus', 'OPEN', '', 'car_roof_open', true],
  ['vehicle.cabin.convertible.roofStatus', 'OPENSECURED', '', 'car_roof_open', true],
  ['vehicle.cabin.convertible.roofRetractableStatus', 'OPEN', '', 'car_roof_open', true, { 'vehicle.cabin.convertible.roofStatus': ['CLOSED', ''] }],
  ['vehicle.vehicle.antiTheftAlarmSystem.alarm.isOn', 'true', '', 'car_alarm', true],
  ['vehicle.electricalSystem.battery.voltage', '12.43', 'V', 'car_aux_voltage', 12.43],
  ['vehicle.electricalSystem.battery.stateOfCharge', '81', '%', 'car_aux_charge', 81],
  ['vehicle.electricalSystem.battery.serviceDemand.recharge', '1', '', 'car_aux_attention', true],
  ['vehicle.electricalSystem.battery.serviceDemand.replace', '200', '', 'car_aux_attention', false],
  ['vehicle.status.conditionBasedServices', '[{"date":"2028-11","id":1,"status":"OK","title":"Engine oil"}]', '', 'car_service_next', 'Engine oil 2028-11'],
  ['vehicle.status.checkControlMessages', '[{"id":7,"title":"Washer fluid low"}]', '', 'car_warning', 'Washer fluid low'],
  ['vehicle.status.serviceDistance.next', '8000', '', 'car_service_distance', 8000],
  ['vehicle.cabin.infotainment.displayUnit.distance', 'miles', '', 'car_service_distance', 1609, { 'vehicle.status.serviceDistance.next': ['1000', ''] }],
  ['vehicle.status.serviceTime.inspectionDateLegal', '30.09.2027 12:00 UTC', '', 'car_inspection_date', '2027-09-30'],
  ['vehicle.powertrain.electric.battery.stateOfCharge.displayed', '71.5', '%', 'measure_battery', 71.5],
  ['vehicle.drivetrain.batteryManagement.header', '72', '%', 'measure_battery', 72],
  ['vehicle.drivetrain.electricEngine.charging.level', '73', '%', 'measure_battery', 73],
  ['vehicle.powertrain.electric.battery.stateOfCharge.target', '80', '%', 'car_charge_target', 80, CHARGES],
  ['vehicle.powertrain.electric.battery.stateOfHealth.displayed', '96', '%', 'car_battery_health', 96, CHARGES],
  ['vehicle.drivetrain.electricEngine.kombiRemainingElectricRange', '311', 'km', 'car_electric_range', 311],
  ['vehicle.drivetrain.electricEngine.remainingElectricRange', '100', 'miles', 'car_electric_range', 161],
  ['vehicle.drivetrain.electricEngine.charging.status', 'CHARGINGPAUSED', '', 'ev_charging_state', 'plugged_in_paused'],
  ['vehicle.powertrain.electric.battery.charging.power', '10800', 'W', 'car_charge_power', 10.8, CHARGING],
  ['vehicle.drivetrain.electricEngine.charging.timeRemaining', '95', 'min', 'car_charge_minutes', 95, CHARGING],
  ['vehicle.drivetrain.electricEngine.charging.timeToFullyCharged', '96', 'min', 'car_charge_minutes', 96, CHARGING],
  ['vehicle.body.chargingPort.combinedStatus', 'CONNECTED', '', 'ev_charging_state', 'plugged_in'],
  ['vehicle.body.chargingPort.statusClearText', 'CONNECTED', '', 'ev_charging_state', 'plugged_in'],
  ['vehicle.drivetrain.electricEngine.charging.connectorStatus', 'CONNECTED', '', 'ev_charging_state', 'plugged_in'],
  ['vehicle.powertrain.tractionBattery.charging.port.anyPosition.isPlugged', 'true', '', 'ev_charging_state', 'plugged_in'],
  ['vehicle.vehicle.preConditioning.activity', 'HEATING', '', 'car_climate', true],
  ['vehicle.cabin.hvac.preconditioning.status.comfortState', 'COMFORT_COOLING', '', 'car_climate', true],
  ...[[1, 'left', 'front_left'], [1, 'right', 'front_right'], [2, 'left', 'rear_left'], [2, 'right', 'rear_right']].flatMap(([row, side, name]) => [
    [`${tyre(row, side)}.pressure`, '35', 'psi', `car_tyre_pressure.${name}`, 2.41],
    [`${tyre(row, side)}.pressureTarget`, '250', 'kPa', 'car_tyres_low', true, { [`${tyre(row, side)}.pressure`]: ['212', 'kPa'] }],
  ]),
  ['vehicle.cabin.infotainment.navigation.currentLocation.latitude', '50', '', 'car_at_home', true, { 'vehicle.cabin.infotainment.navigation.currentLocation.longitude': ['4', ''] }],
  ['vehicle.cabin.infotainment.navigation.currentLocation.longitude', '4', '', 'car_at_home', true, { 'vehicle.cabin.infotainment.navigation.currentLocation.latitude': ['50', ''] }],
];

test('every key BMW sends ends up in its tile', () => {
  assert.deepEqual([...new Set(TABLE.map(([key]) => key))].sort(), [...ALL_KEYS]);
  for (const [key, value, unit, tile, shown, more = {}] of TABLE) {
    const state = new VehicleState({ now: () => START });
    state.merge(Object.fromEntries(Object.entries({ ...more, [key]: [value, unit] }).map(([k, args]) => [k, entry(...args)])));
    assert.equal(state.capabilities({ home: { latitude: 50, longitude: 4, radius: 150 } })[tile], shown, key);
  }
  assert.deepEqual(LOCATION_KEYS.map((key) => key.split('.').pop()), ['latitude', 'longitude']);
});

test('the words of preconditioning', () => {
  const climate = (key, word) => {
    const state = new VehicleState({ now: () => START });
    state.merge({ [key]: entry(word) });
    return state.capabilities().car_climate;
  };
  for (const word of ['HEATING', 'COOLING', 'VENTILATION']) assert.equal(climate('vehicle.vehicle.preConditioning.activity', word), true, word);
  for (const word of ['STANDBY', 'INACTIVE']) assert.equal(climate('vehicle.vehicle.preConditioning.activity', word), false, word);
});

test('the stream\'s address, as BMW\'s portal shows it', () => {
  assert.deepEqual({ ...STREAM }, { host: 'customer.streaming-cardata.bmwgroup.com', port: 9000 });
});

test('every change starts its own card, the right way round', () => {
  assert.deepEqual(SWITCHES, {
    car_doors_open: ['door_opened', 'doors_closed'],
    car_windows_open: ['window_opened', 'windows_closed'],
    car_trunk_open: ['boot_opened', 'boot_closed'],
    car_hood_open: ['bonnet_opened', 'bonnet_closed'],
    car_roof_open: ['roof_opened', 'roof_closed'],
    car_moving: ['driving_started', 'driving_stopped'],
    car_climate: ['climate_started', 'climate_stopped'],
    car_alarm: ['alarm_started', 'alarm_stopped'],
    car_tyres_low: ['tyres_low', 'tyres_normal'],
    car_at_home: ['came_home', 'left_home'],
    car_aux_attention: ['aux_attention', 'aux_fine'],
    car_tyres_worn: ['tyres_worn', 'tyres_fine'],
  });
  for (const [id, [yes, no]] of Object.entries(SWITCHES)) {
    assert.deepEqual([events({ [id]: false }, { [id]: true }), events({ [id]: true }, { [id]: false })], [[[yes]], [[no]]], id);
  }
  for (const [id, card] of Object.entries(LIMITS)) {
    assert.deepEqual(events({ [id]: 9 }, { [id]: 8 }), [[card, { value: 8 }, { before: 9, after: 8 }]]);
    assert.deepEqual(events({ [id]: 8 }, { [id]: 9 }), []);
  }
});

test('a tyre is low from 15 % under the recommended pressure', () => {
  const low = (pressure) => {
    const state = new VehicleState({ now: () => START });
    state.merge({ [`${tyre(1, 'left')}.pressure`]: entry(pressure, 'kPa'), [`${tyre(1, 'left')}.pressureTarget`]: entry('200', 'kPa') });
    return state.capabilities().car_tyres_low;
  };
  assert.deepEqual([low('169'), low('170')], [true, false]);
});
