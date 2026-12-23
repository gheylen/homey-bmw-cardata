'use strict';

const crypto = require('crypto');

/** Names a car to the widget without its VIN. */
const widgetId = (vin) => crypto.createHash('sha256').update(vin).digest('hex').slice(0, 12);

const orNull = (value) => value ?? null;

/** What the dashboard widget shows of one car; null is not known, or not something this car has. */
function widgetPayload(state) {
  const values = state.capabilities();
  const { open, complete } = state.openings;
  return {
    lock: orNull(state.lastLock),
    open,
    // set when the lock was reported before the last drive: the widget then says when
    lockAt: state.oldLockAt,
    closed: open.length === 0 && complete && state.oldLockAt === null,
    range: orNull(values.car_range ?? values.car_electric_range),
    electricRange: orNull(values.car_range) === null ? null : orNull(values.car_electric_range),
    battery: orNull(values.measure_battery),
    fuel: orNull(values.car_fuel),
    litres: orNull(values.car_fuel_litres),
    charging: orNull(values.ev_charging_state),
    power: orNull(values.car_charge_power),
    minutes: orNull(values.car_charge_minutes),
    tyresLow: values.car_tyres_low === true,
    alarm: values.car_alarm === true,
    dataAt: state.dataAt,
  };
}

module.exports = { widgetId, widgetPayload };
