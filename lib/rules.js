'use strict';

/** Flow cards for a yes/no value: [became yes, became no]. */
const SWITCHES = {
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
};

/** Flow cards for a value that drops below the number in the card. */
const LIMITS = {
  measure_battery: 'battery_below',
  car_fuel: 'fuel_below',
  car_range: 'range_below',
  car_electric_range: 'electric_range_below',
  car_service_distance: 'service_below',
};

const isLocked = (lock) => ['locked', 'secured'].includes(lock);

/**
 * The Flow cards to start, `[[id, tokens, state]]`, for a car that went from `last` to `values`.
 * `last` holds the latest known values: a first value starts nothing, and unknown in between is no change.
 */
function events(last, values, outcome, { newAlarm = false } = {}) {
  const found = [];
  const changed = (id) => last[id] !== undefined && values[id] !== undefined && values[id] !== null && last[id] !== values[id];
  // a car may mention its alarm only once it sounds
  if (newAlarm && last.car_alarm === undefined && Object.keys(last).length > 0) found.push(['alarm_started']);
  for (const [id, [yes, no]] of Object.entries(SWITCHES)) if (changed(id)) found.push([values[id] ? yes : no]);
  for (const [id, card] of Object.entries(LIMITS)) {
    if (changed(id) && values[id] < last[id]) found.push([card, { value: values[id] }, { before: last[id], after: values[id] }]);
  }
  if (changed('car_lock') && isLocked(last.car_lock) !== isLocked(values.car_lock)) found.push([isLocked(values.car_lock) ? 'locked' : 'unlocked']);
  if (last.charging && outcome) found.push([`charging_${outcome}`, { battery: values.measure_battery ?? last.measure_battery ?? 0 }]);
  return found;
}

/** What to remember as `last`: only what a card depends on; `charging` is a charge that has begun and not ended, pauses included. */
function remember(last, values, outcome) {
  const wanted = ([id, value]) => value !== null && (id in SWITCHES || id in LIMITS || id === 'car_lock');
  let { charging = false } = last;
  if (values.ev_charging_state === 'plugged_in_charging') charging = true;
  else if (outcome || values.ev_charging_state === 'plugged_out') charging = false;
  return { ...Object.fromEntries(Object.entries({ ...last, ...Object.fromEntries(Object.entries(values).filter(wanted)) }).filter(wanted)), charging };
}

/**
 * Which items of a list are new since `seen`, and what to remember: `{ fresh, seen }`. A list that is not
 * known changes nothing. `first`: does an item count that is there the first time the list comes in?
 */
function newItems(seen, items, { first = false } = {}) {
  if (items === null) return { fresh: [], seen };
  const fresh = seen || first ? items.filter(({ id }) => !(seen || []).includes(id)) : [];
  return { fresh, seen: items.map(({ id }) => id).sort() };
}

const passedBelow = (limit, { before, after }) => before >= limit && after < limit;

/** Data older than `hours` at the moment `at`; a car that never sent any is not "gone silent". */
function isSilent(dataAt, hours, at) {
  return dataAt !== null && at - dataAt >= hours * 60 * 60 * 1000;
}

/** What to remove when the user switches location off. */
function staleCapabilities(ids) {
  return ids.filter((id) => ['car_at_home', 'car_distance_home'].includes(id));
}

/** Tiles an earlier version of the app added and this one no longer fills. */
function unknownCapabilities(ids, manifest) {
  const own = [...Object.keys(manifest.capabilities), 'measure_battery', 'ev_charging_state'];
  return ids.filter((id) => !own.includes(id.split('.')[0]));
}

module.exports = {
  SWITCHES, LIMITS, events, remember, newItems, passedBelow, isLocked, isSilent, staleCapabilities, unknownCapabilities,
};
