'use strict';

const { ALL_KEYS, KEYS, LOCATION_KEYS } = require('./contract');
const { services, warnings } = require('./extras');
const { distanceMetres } = require('./geo');
const { isLocked } = require('./rules');
const v = require('./values');

/** A clock may run ahead by this much before a stamp is not believed. */
const FUTURE_MS = 10 * 60 * 1000;
/** Below this share of the recommended pressure a tyre counts as low. */
const LOW_TYRE = 0.85;
/** Litres this much older than the percentage describe another tank. */
const STALE_LITRES_MS = 60 * 60 * 1000;
/** What a car said about its lock or doors this long before its mileage went up says nothing about now. */
const BEFORE_DRIVE_MS = 60 * 60 * 1000;
/** The same against the first mileage seen: whether the car drove in between is a guess. */
const BEFORE_FIRST_MS = 7 * 24 * 60 * 60 * 1000;
/** Keys with one meaning, sent this close together, are one report: the first in the list counts. */
const SAME_REPORT_MS = 2 * 60 * 1000;
/** Up to this long they do not take turns either, unless the newest really says something else. */
const SAME_LEVEL_MS = 15 * 60 * 1000;
/** A first alarm older than this is history. */
const ALARM_MS = 60 * 60 * 1000;
/** The end of a charge and "unplugged" may arrive in any order: this long the charge is not called finished. */
const SETTLE_MS = 2 * 60 * 1000;
/** The two halves of one position. */
const SAME_POSITION_MS = 2000;

const LOCKS = {
  SECURED: 'secured', LOCKED: 'locked', UNLOCKED: 'unlocked', SELECTIVELOCKED: 'partly',
};
const ROOF = {
  OPEN: true,
  OPENSECURED: true,
  INTERMEDIATEPOSITION: true,
  LOADINGPOSITION: true,
  LOADINGPOSITIONIMMEDIATE: true,
  CLOSED: false,
  CLOSEDSECURED: false,
  HARDTOPMOUNTED: false,
};
const SUNROOF = {
  OPEN: true, OPENTILT: true, INTERMEDIATE: true, INTERMEDIATETILT: true, CLOSED: false,
};
/** BMW lists 200, 140, 110 and 80 without a word about them; two cars with a good battery say 200. */
const AUX_REPLACE = {
  200: false, 140: true, 110: true, 80: true,
};
const LISTS = [KEYS.services, KEYS.warnings];
const PLUG = { CONNECTED: true, DISCONNECTED: false };
const CHARGING = {
  CHARGINGACTIVE: 'plugged_in_charging',
  CHARGINGPAUSED: 'plugged_in_paused',
  CHARGINGINTERRUPTED: 'plugged_in_paused',
  // says nothing about the cable
  NOCHARGING: null,
  INITIALIZATION: 'plugged_in',
  CHARGINGENDED: 'plugged_in',
  CHARGINGERROR: 'plugged_in',
  CHARGINGDISRUPTED: 'plugged_in',
};
const CLIMATE = {
  STANDBY: false, INACTIVE: false, HEATING: true, COOLING: true, VENTILATION: true,
};
const COMFORT = {
  NOT_ACTIVE: false, COMFORT_HEATING: true, COMFORT_COOLING: true, COMFORT_VENTILATION: true, DEFROST: true,
};

/** Tiles for cars that charge. */
const CHARGE_ONLY = ['measure_battery', 'car_electric_range', 'ev_charging_state', 'car_charge_power', 'car_charge_minutes', 'car_charge_target', 'car_battery_health'];
const CHARGING_FAULTS = ['CHARGINGERROR', 'CHARGINGINTERRUPTED', 'CHARGINGDISRUPTED'];
/** The words for a charge that is over. */
const CHARGE_OVER = ['NOCHARGING', 'CHARGINGENDED', ...CHARGING_FAULTS];

/** True when any is open, false when every reported one is closed, null when one is no longer known, undefined when none is reported. */
function anyOpen(values) {
  const known = values.filter((x) => x !== undefined);
  if (known.length === 0) return undefined;
  if (known.includes(true)) return true;
  return known.includes(null) ? null : false;
}

/** Every part that can be open: its name under `parts` in /locales, its key and how to read it. */
const PARTS = [
  ...['door_driver', 'door_passenger', 'door_rear_driver', 'door_rear_passenger'].map((name, i) => [name, KEYS.doors[i], v.toOpen]),
  ...['window_driver', 'window_passenger', 'window_rear_driver', 'window_rear_passenger'].map((name, i) => [name, KEYS.windows[i], v.toOpen]),
  ['rear_window', KEYS.rearWindow, v.toOpen],
  ['bonnet', KEYS.hood, v.toOpen],
];

const wordIn = (table) => (raw) => table[(v.toWord(raw) || '').replace(/[-_]/g, '')];

const isNothing = (raw) => raw === undefined || raw === null || raw === '' || (typeof raw === 'string' && v.toWord(raw) === undefined);

const ROOFS = [KEYS.sunroofOverall, KEYS.sunroof, KEYS.sunroofTilt, KEYS.convertible, KEYS.foldingRoof];

/**
 * What one car last said, key by key. Polling and streaming both feed it; for
 * each key the car's newest timestamp wins, so an old poll never undoes a
 * newer live message. A value reads as undefined when the car never gave a
 * usable one, and as null when it did but its latest is not: "unknown" must
 * replace "locked", not leave it standing.
 */
class VehicleState {
  /** `drivetrain` is BMW's word for it, when known; `charges`: this car was seen to charge before. */
  constructor({
    entries = {}, drivetrain = null, charges = false, now = Date.now,
  } = {}) {
    this._now = now;
    this.drivetrain = drivetrain;
    this._charges = charges;
    this._entries = new Map(Object.entries(entries || {}).filter(([key, entry]) => ALL_KEYS.includes(key) && entry && Number.isFinite(entry.at)));
    // version 0.1.0 noted the last drive this way
    const odometer = this._entries.get(KEYS.odometer);
    if (odometer && odometer.changed && !odometer.since) Object.assign(odometer, { since: odometer.changed, drove: true });
  }

  /**
   * Merge BMW's `{ key: { value, unit, timestamp } }`; returns the keys whose entry was replaced.
   * Keys the app does not use are dropped: an owner may stream anything, a destination included.
   * `polled`: an answer about every key. No value and no stamp in it means BMW has none any more, but only
   * for what a poll gave before: some keys are only streamed. A warning may come and go between two polls.
   */
  merge(data, { polled = false } = {}) {
    const replaced = [];
    // the unit the car shows first: a distance in the same message may count on it
    const entries = Object.entries(data || {}).sort(([a], [b]) => (b === KEYS.distanceUnit) - (a === KEYS.distanceUnit));
    for (const [key, entry] of entries) {
      if (!ALL_KEYS.includes(key) || !entry || typeof entry !== 'object') continue;
      // anything else cannot be read, nor written down
      const sent = LISTS.includes(key) && Array.isArray(entry.value) ? JSON.stringify(entry.value) : entry.value;
      const value = ['string', 'boolean'].includes(typeof sent) || Number.isFinite(sent) ? sent : null;
      const old = this._entries.get(key);
      const gone = polled && old && (old.polled || key === KEYS.warnings) && old.value !== null && isNothing(value) && !entry.timestamp;
      const at = gone ? old.at : v.timestamp(entry.timestamp);
      if (at === null || at > this._now() + FUTURE_MS) continue;
      if (old && !gone && old.at === at && old.value === value) {
        // streamed first, now in a poll as well: a later poll may say that it is gone
        if (polled) old.polled = true;
        continue;
      }
      if (old && !gone && old.at > at) continue;
      if (isNothing(value) && !old) continue;
      const known = Boolean(old && old.known);
      this._entries.set(key, {
        value, unit: entry.unit || null, at, ...(known && { known }), ...((polled || (old && old.polled)) && { polled: true }), ...this._history(key, old, { value, unit: entry.unit, at }),
      });
      replaced.push(key);
    }
    return replaced;
  }

  /** What later values must not erase: since when a value stands, when the car last moved and stopped, and its last usable mileage in km. */
  _history(key, old, { value, unit, at }) {
    const since = old && old.value === value ? old.since ?? old.at : at;
    if (key === KEYS.chargingStatus) return { since };
    if (key === KEYS.moving) {
      const wasMoving = old && v.toBoolean(old.value);
      const moved = v.toBoolean(value) ? at : old && (old.moved ?? (wasMoving ? old.at : undefined));
      // the drive lasted until the first "not moving"
      const stopped = wasMoving && v.toBoolean(value) === false ? at : old && old.stopped;
      return { ...(moved && { moved }), ...(stopped && { stopped }) };
    }
    if (key !== KEYS.odometer) return {};
    const km = this._km(v.kilometres);
    const before = old && (old.mileage ?? km(old.value, old.unit));
    const mileage = km(value, unit) ?? before;
    if (before === undefined || before === null) return { mileage, since: at };
    // a stamp alone may be the same mileage sent again; after a switch between km and miles it may round differently
    const rounding = old.unit && unit && old.unit !== unit ? 2 : 0;
    return Math.abs(mileage - before) <= rounding ? { mileage, since: old.since ?? old.at, ...(old.drove && { drove: true }) } : { mileage, since: at, drove: true };
  }

  /** For the device store: where the car is never gets written down. */
  toJSON() {
    return Object.fromEntries([...this._entries].filter(([key]) => !LOCATION_KEYS.includes(key)));
  }

  forgetLocation() {
    for (const key of LOCATION_KEYS) this._entries.delete(key);
  }

  /** What the car asks for, the first due first: `[{ id, title, month, km, due }]`, or null when not known. */
  get services() {
    const items = this._read(KEYS.services, services);
    const month = new Date(this._now()).toISOString().slice(0, 7);
    return items ? items.map(({ ok, left, ...item }) => {
      const km = left === null ? null : this._km(v.serviceKilometres)(left) ?? null;
      return { ...item, km, due: ok === false || (km !== null && km <= 0) || (item.month !== null && item.month < month) };
    }).sort((a, b) => b.due - a.due || (a.month || '9999').localeCompare(b.month || '9999')) : null;
  }

  /** What the dashboard warns about: `[{ id, title }]`, or null when not known. BMW sends nothing at all when there is no warning. */
  get warnings() {
    const entry = this._entries.get(KEYS.warnings);
    if (entry && isNothing(entry.value)) return [];
    return this._read(KEYS.warnings, warnings) ?? null;
  }

  /** Whether BMW was ever asked for everything; live messages alone tell only what changed. */
  get polled() {
    return [...this._entries.values()].some((entry) => entry.polled === true);
  }

  /** A car that never mentioned a warning has none, as far as it says. */
  get hasWarning() {
    if (!this._entries.has(KEYS.warnings)) return this.polled ? false : null;
    return this.warnings && this.warnings.length > 0;
  }

  /** When the car last sent anything, in ms, or null. */
  get dataAt() {
    const all = [...this._entries.values()].map((e) => e.at);
    return all.length === 0 ? null : Math.max(...all);
  }

  /** The alarm sounds, and said so just now. */
  get newAlarm() {
    return this._read(KEYS.alarm, v.toBoolean) === true && this._now() - this._entries.get(KEYS.alarm).at < ALARM_MS;
  }

  /** Hours since each key was reported, for the diagnostics. */
  get ages() {
    return Object.entries(this.toJSON()).map(([key, { at }]) => `${key.replace(/^vehicle\./, '')} ${Math.round((this._now() - at) / 3600000)}`);
  }

  _read(key, reader) {
    const entry = this._entries.get(key);
    if (!entry) return undefined;
    const value = reader(entry.value, entry.unit) ?? undefined;
    if (value === undefined) return entry.known ? null : undefined;
    // kept with the entry: a key that never held a usable value must not hide one that does
    entry.known = true;
    return value;
  }

  /** A lock or something that opens: a word this app does not know is "not known", never "no such part". */
  _part(key, reader) {
    const value = this._read(key, reader);
    const entry = this._entries.get(key);
    return value === undefined && entry && !isNothing(entry.value) ? null : value;
  }

  /** Of several keys with one meaning, the newest: `{ value, at }`. */
  _newest(keys, reader) {
    return this._latest(keys.map((key) => ({ key, value: this._read(key, reader) })));
  }

  _latest(found) {
    let best;
    for (const { key, value } of found) {
      if (value === undefined) continue;
      const { at } = this._entries.get(key);
      if (!best || at > best.at) best = { value, at };
    }
    return best;
  }

  /** As `_newest`, but keys that came together do not take turns: their values may differ a little. */
  _preferred(keys, reader) {
    const newest = this._newest(keys, reader);
    if (!newest) return undefined;
    const near = (value) => Math.abs(value - newest.value) <= Math.max(3, newest.value * 0.05);
    const together = keys.map((key) => ({ value: this._read(key, reader), age: newest.at - (this._entries.get(key) || {}).at }))
      .find(({ value, age }) => value !== undefined && value !== null && (age <= SAME_REPORT_MS || (age <= SAME_LEVEL_MS && near(value))));
    return (together || newest).value;
  }

  /** Distances without a unit are in what the car shows its driver. */
  get _km() {
    const shown = this._read(KEYS.distanceUnit, v.toWord);
    return (reader) => (raw, unit) => reader(raw, unit || shown);
  }

  _lock() {
    return this._latest(KEYS.lock.map((key) => ({ key, value: this._part(key, wordIn(LOCKS)) })));
  }

  /** Did the car drive after it said something at `at`, as far as can be known? */
  _beforeDrive(at) {
    const { moved = 0, stopped = 0 } = this._entries.get(KEYS.moving) || {};
    const { since, drove } = this._entries.get(KEYS.odometer) || {};
    return Math.max(moved, stopped) > at || since - at > (drove ? BEFORE_DRIVE_MS : BEFORE_FIRST_MS);
  }

  /** When the car last said it was locked, if it drove since; otherwise null. Unlocked stays unlocked: locking it is news. */
  get oldLockAt() {
    const lock = this._lock();
    return lock && isLocked(lock.value) && this._beforeDrive(lock.at) ? lock.at : null;
  }

  /** The lock as last reported, however long ago. */
  get lastLock() {
    return (this._lock() || {}).value;
  }

  /** true, false, or null when that is not known now. */
  get locked() {
    const { value } = this._lock() || {};
    return value && this.oldLockAt === null ? isLocked(value) : null;
  }

  /** Locked and nothing open; null when the car does not say enough to be sure. */
  get secure() {
    const { open, complete } = this.openings;
    if (this.locked === false || open.length > 0) return false;
    return this.locked && complete ? true : null;
  }

  _plug() {
    const plugs = [
      this._newest(KEYS.plug, (raw) => PLUG[v.toWord(raw)]),
      this._newest([KEYS.portPlugged], v.toBoolean),
    ].filter(Boolean).sort((a, b) => b.at - a.at);
    return plugs[0];
  }

  /** The latest about the cable and the charge; a drive ends both, for nobody drives with the cable in. */
  _session() {
    const { moved = 0 } = this._entries.get(KEYS.moving) || {};
    const plug = this._plug();
    const status = this._newest([KEYS.chargingStatus], v.toWord);
    if (!plug && !status) return null;
    return {
      plug: moved > (plug ? plug.at : 0) ? { value: false, at: moved } : plug,
      status: status && moved > status.at ? undefined : status,
    };
  }

  _chargingState() {
    const session = this._session();
    if (!session) return undefined;
    const { plug, status } = session;
    const state = status && CHARGING[status.value];
    // a charge that ends because the cable is pulled may say so a little later
    const slack = state === 'plugged_in_charging' ? 0 : SETTLE_MS;
    if (plug && plug.value === false && (!state || plug.at >= status.at - slack)) return 'plugged_out';
    if (state) return state;
    const notCharging = !status || status.value === 'NOCHARGING';
    return plug && plug.value && notCharging ? 'plugged_in' : null;
  }

  /** Does this car charge? BMW's word decides, else what it reported; once seen, it stays so. */
  get charges() {
    if (['CONV', 'MHEV'].includes(this.drivetrain)) return false;
    this._charges = this._charges || ['PHEV', 'BEV'].includes(this.drivetrain) || this._seemsToCharge();
    return this._charges;
  }

  /** A petrol car has been seen with a charge limit of 100 %, so that alone proves nothing. */
  _seemsToCharge() {
    const [displayed, header, level] = KEYS.soc.map((key) => this._read(key, v.percent));
    // the header alone at 0 is what a car without a battery to charge may send
    return displayed !== undefined || level !== undefined || header > 0
      || KEYS.electricRange.some((key) => this._read(key, v.kilometres) !== undefined)
      || (this._plug() || {}).value === true || String(this._chargingState()).startsWith('plugged_in');
  }

  /** How long to wait before a charge that stopped counts as over: the cable may just have been pulled. */
  get settleMs() {
    const { plug, status } = this._session() || {};
    const ended = status && CHARGE_OVER.includes(status.value);
    if (!ended || !plug || plug.at >= status.at) return 0;
    return Math.max(0, Math.min(SETTLE_MS, status.at + SETTLE_MS - this._now()));
  }

  /** How a charge that is over ended: 'finished', 'interrupted' or null. */
  get chargingOutcome() {
    const status = this._newest([KEYS.chargingStatus], v.toWord);
    if (!status || this.settleMs > 0) return null;
    // the cable came out, or the car drove, after the last word about the charge
    const { plug } = this._session();
    const out = plug && plug.value === false && plug.at >= status.at - SETTLE_MS ? plug.at : null;
    if (out !== null && out < status.at + SETTLE_MS) return null;
    if (CHARGING_FAULTS.includes(status.value)) return 'interrupted';
    const stayedIn = Boolean(plug) && (plug.value || out !== null);
    return status.value === 'CHARGINGENDED' || (status.value === 'NOCHARGING' && stayedIn) ? 'finished' : null;
  }

  /** Since when the car says that a charge ended, once that is sure; otherwise null. "Not charging" alone tells of no charge. */
  get chargeOverAt() {
    const { value, since = null } = this._entries.get(KEYS.chargingStatus) || {};
    return this.chargingOutcome && v.toWord(value) === 'CHARGINGENDED' ? since : null;
  }

  /** The car says it stopped charging, but never a word about the cable: over, without knowing how. */
  get chargeOver() {
    const { plug, status } = this._session() || {};
    return !plug && Boolean(status) && CHARGE_OVER.includes(status.value);
  }

  /**
   * The whole range. For a car that charges, `range` is electric and fuel together and `fuelRange` only a part.
   * BMW calls `range` "likely 0" for an electric car, which has its own.
   */
  _range(electric) {
    if (!this.charges) return this._preferred([KEYS.range, KEYS.fuelRange], this._km(v.kilometres));
    const range = this._read(KEYS.range, this._km(v.kilometres));
    if (range === null) return null;
    // the part on fuel is not the whole, and must not stay behind from before the car was known to charge
    if (range === undefined) return this._read(KEYS.fuelRange, v.kilometres) === undefined ? undefined : null;
    const tank = this.drivetrain === 'PHEV' || this._read(KEYS.fuelPercent, v.percent) !== undefined
      || this._read(KEYS.fuelLitres, v.litres) !== undefined;
    if (!tank && electric !== undefined) return null;
    return range === 0 && (!tank || electric > 0) ? null : range;
  }

  /** Since when the car says it is charging. */
  get chargeBeganAt() {
    const { value, since } = this._entries.get(KEYS.chargingStatus) || {};
    return CHARGING[v.toWord(value)] === 'plugged_in_charging' ? since : null;
  }

  /** When the last charge ended, by the car's own words: it may have taken a while to reach this app. */
  get chargeEndedAt() {
    const { status, plug } = this._session() || {};
    const unplugged = plug && plug.value === false ? plug.at : Infinity;
    const said = this._entries.get(KEYS.chargingStatus) || {};
    // also when the car has driven since
    if (!status && CHARGE_OVER.includes(v.toWord(said.value)) && said.since) return Math.min(unplugged, said.since);
    if (!status) return Number.isFinite(unplugged) ? unplugged : null;
    if (String(CHARGING[status.value]).startsWith('plugged_in_')) return Number.isFinite(unplugged) ? unplugged : status.at;
    return Math.min(unplugged, this._entries.get(KEYS.chargingStatus).since ?? status.at);
  }

  /** Any door open; "closed" from before the last drive is not known, just like "locked". */
  _doors() {
    const doors = KEYS.doors.map((key) => ({ key, value: this._part(key, v.toOpen) }));
    const open = anyOpen(doors.map(({ value }) => value));
    return open === false && this._beforeDrive(this._latest(doors).at) ? null : open;
  }

  /** `{ open: names of what is open, complete: whether everything this car reports is known, since the last drive }`. */
  get openings() {
    const parts = [...PARTS.map(([name, key, reader]) => [name, this._part(key, reader)]), ['boot', this._trunk()], ['roof', this._roof()]];
    const open = [...new Set(parts.filter(([, value]) => value === true).map(([name]) => name))];
    // the newest word of each part that can be opened on its own; the cars seen send them all together
    const last = (keys) => Math.max(...keys.map((key) => {
      const entry = this._entries.get(key);
      return entry && !isNothing(entry.value) ? entry.at : 0;
    }));
    const alone = PARTS.filter(([name]) => !name.startsWith('door_')).map(([, key]) => [key]);
    const said = [KEYS.doors, ...alone, KEYS.trunk, ROOFS].map(last);
    const known = said[0] > 0 && !said.some((at) => at > 0 && this._beforeDrive(at));
    return { open, complete: known && !parts.some(([, value]) => value === null) };
  }

  /** Something reported as a whole and in parts: the whole, corrected by the parts that are newer. */
  _opening(wholeKey, partKeys, reader) {
    const [whole, ...parts] = [wholeKey, ...partKeys].map((key) => ({ value: this._part(key, reader), at: (this._entries.get(key) || {}).at }));
    const known = parts.filter(({ value }) => value !== undefined);
    if (whole.value === undefined) return anyOpen(known.map(({ value }) => value));
    const newer = known.filter(({ at }) => at > whole.at);
    if (newer.length === 0) return anyOpen([whole.value, ...known.filter(({ at }) => at === whole.at).map(({ value }) => value)]);
    const open = anyOpen(newer.map(({ value }) => value));
    // the whole was open, and not every part has said since that it is closed
    return open === false && whole.value !== false && newer.length < known.length ? null : open;
  }

  _trunk() {
    const [whole, ...parts] = KEYS.trunk;
    return this._opening(whole, parts, v.toOpen);
  }

  _roof() {
    const sunroof = this._opening(KEYS.sunroofOverall, [KEYS.sunroof, KEYS.sunroofTilt], wordIn(SUNROOF));
    const convertible = this._part(KEYS.convertible, wordIn(ROOF));
    // BMW does not list the words of the folding roof, so it only counts on a car that is a convertible
    const folding = convertible === undefined ? undefined : this._part(KEYS.foldingRoof, wordIn(ROOF));
    return anyOpen([sunroof, convertible, folding]);
  }

  /** null when a car keeps its percentage fresh but not its litres: seen as 35 L, weeks old, next to 11 %. */
  _litres() {
    const litres = this._newest([KEYS.fuelLitres], v.litres);
    const level = this._newest([KEYS.fuelPercent], v.percent);
    if (litres && level && level.value !== null && level.at - litres.at > STALE_LITRES_MS) return null;
    return litres && litres.value;
  }

  _tyres() {
    const out = {};
    const low = [];
    for (const [name, base] of Object.entries(KEYS.tyres)) {
      const pressure = this._read(`${base}.pressure`, v.bar);
      const target = this._read(`${base}.pressureTarget`, v.bar);
      out[`car_tyre_pressure.${name}`] = pressure;
      if (pressure === null || (pressure !== undefined && target === null)) low.push(null);
      else if (pressure !== undefined && target) low.push(pressure < target * LOW_TYRE);
    }
    out.car_tyres_low = anyOpen(low);
    return out;
  }

  _location(home) {
    const latitude = this._read(KEYS.latitude, v.toNumber);
    const longitude = this._read(KEYS.longitude, v.toNumber);
    if (!home || !Number.isFinite(home.latitude) || !Number.isFinite(home.longitude) || latitude === undefined || longitude === undefined) return {};
    if (latitude === null || longitude === null) return { car_distance_home: null, car_at_home: null };
    // each half of a position has its own stamp; halves of two positions are no position
    const apart = Math.abs(this._entries.get(KEYS.latitude).at - this._entries.get(KEYS.longitude).at);
    if (apart > SAME_POSITION_MS || (latitude === 0 && longitude === 0)) return {};
    const metres = distanceMetres(home, { latitude, longitude });
    return { car_distance_home: Math.round(metres / 100) / 10, car_at_home: metres <= home.radius };
  }

  /**
   * Capability values, only those the car has reported; null means no longer known. `home` is
   * `{ latitude, longitude, radius }` when the user switched location on. `words` puts a service item and "no warnings" in the owner's language.
   */
  capabilities({ home = null, words = { service: ({ title, month }) => [title, month].filter(Boolean).join(' '), none: '-' } } = {}) {
    const charging = this._chargingState();
    const isCharging = charging === 'plugged_in_charging';
    const started = isCharging ? this._session().status : null;
    const begun = started ? (this._entries.get(KEYS.chargingStatus).since ?? started.at) - SETTLE_MS : 0;
    const whileCharging = (keys, reader) => {
      const value = this._preferred(keys, reader);
      if (value === undefined) return value;
      if (!isCharging) return charging ? 0 : charging;
      // a value from before this charge began is about another one
      return this._preferred(keys.filter((key) => (this._entries.get(key) || {}).at >= begun), reader) ?? null;
    };
    const kilometres = this._km(v.kilometres);
    const electricRange = this._preferred(KEYS.electricRange, kilometres);
    const climate = [[KEYS.climate, CLIMATE], [KEYS.comfort, COMFORT]].map(([key, words]) => ({ key, value: this._read(key, (raw) => words[v.toWord(raw)]) }));
    const has = (key) => this._entries.has(key);
    const [next] = this.services || [];
    const values = {
      measure_battery: this._preferred(KEYS.soc, v.percent),
      ev_charging_state: charging,
      car_charge_power: whileCharging([KEYS.chargingPower], v.kilowatts),
      car_charge_minutes: whileCharging(KEYS.chargingMinutes, v.minutes),
      car_charge_target: this._read(KEYS.socTarget, v.percent),
      car_electric_range: electricRange,
      car_battery_health: this._read(KEYS.batteryHealth, v.percent),
      car_fuel: this._read(KEYS.fuelPercent, v.percent),
      car_fuel_litres: this._litres(),
      car_range: this._range(electricRange),
      car_odometer: this._read(KEYS.odometer, kilometres),
      car_lock: this.oldLockAt === null ? this.lastLock : null,
      car_doors_open: this._doors(),
      car_windows_open: anyOpen([...KEYS.windows, KEYS.rearWindow].map((k) => this._part(k, v.toOpen))),
      car_trunk_open: this._trunk(),
      car_hood_open: this._part(KEYS.hood, v.toOpen),
      car_roof_open: this._roof(),
      car_moving: this._read(KEYS.moving, v.toBoolean),
      car_climate: (this._latest(climate) || {}).value,
      car_alarm: this._read(KEYS.alarm, v.toBoolean),
      ...this._tyres(),
      car_aux_voltage: this._read(KEYS.aux.voltage, v.volts),
      car_aux_charge: this._read(KEYS.aux.charge, v.percent),
      car_aux_attention: anyOpen([
        this._read(KEYS.aux.recharge, v.toFlag), this._read(KEYS.aux.replace, (raw) => AUX_REPLACE[v.toNumber(raw)]),
      ]),
      car_service_next: has(KEYS.services) ? (next && words.service(next)) || null : undefined,
      car_warning: has(KEYS.warnings) ? this.warnings && (this.warnings.map(({ title }) => title).join(', ') || words.none) : undefined,
      car_service_distance: this._read(KEYS.serviceDistance, this._km(v.serviceKilometres)),
      car_inspection_date: this._read(KEYS.inspectionDate, v.dateOnly),
      ...this._location(home),
    };
    const { charges } = this;
    return Object.fromEntries(Object.entries(values).filter(([id, value]) => value !== undefined && (charges || !CHARGE_ONLY.includes(id))));
  }
}

module.exports = { VehicleState, CHARGE_ONLY };
