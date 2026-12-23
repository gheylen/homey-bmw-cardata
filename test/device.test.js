'use strict';

/* The device and driver against a stand-in for Homey's SDK: the wiring, not Homey itself. */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { KEYS } = require('../lib/contract');
const { CODES, CarDataError } = require('../lib/errors');
const {
  VIN, GCID, HOUR, entry,
} = require('./helpers');

const load = Module._load;
Module._load = (name, ...rest) => (name === 'homey' ? { Device: class {}, Driver: class {}, App: class {} } : load(name, ...rest));
const CarDevice = require('../drivers/car/device');
const CarDriver = require('../drivers/car/driver');

async function device({ settings = {}, store = {}, now = Date.now() } = {}) {
  const d = new CarDevice();
  const values = new Map([['car_odometer', null], ['car_data_time', null]]);
  const kept = new Map(Object.entries({ gcid: GCID, ...store }));
  const all = {
    live: true, location: false, home_radius: 150, silent_hours: 72, ...settings,
  };
  const seen = {
    changes: [], refreshed: [], fired: [], timers: [], writes: 0, energy: null, cars: [], warning: null, available: true, left: [],
  };
  Object.assign(d, {
    seen,
    values,
    kept,
    all,
    log: () => {},
    error: (e) => {
      throw new Error(e);
    },
    getData: () => ({ id: VIN }),
    getStoreValue: (k) => kept.get(k),
    setStoreValue: async (k, v) => {
      seen.writes += 1;
      kept.set(k, structuredClone(v));
    },
    getSetting: (k) => all[k],
    hasCapability: (id) => values.has(id),
    getCapabilities: () => [...values.keys()],
    getCapabilityValue: (id) => values.get(id),
    addCapability: async (id) => values.set(id, null),
    removeCapability: async (id) => values.delete(id),
    setCapabilityValue: async (id, v) => {
      assert.ok(values.has(id), id);
      values.set(id, v);
    },
    getEnergy: () => seen.energy,
    setEnergy: async (e) => {
      seen.energy = e;
    },
    getAvailable: () => seen.available,
    setAvailable: async () => {
      seen.available = true;
    },
    setUnavailable: async () => {
      seen.available = false;
    },
    setWarning: async (w) => {
      seen.warning = w;
    },
    unsetWarning: async () => {
      seen.warning = null;
    },
    driver: { getDevices: () => [d], facts: ({ modelName }) => ({ model: modelName }) },
    setSettings: async (more) => Object.assign(all, more),
    homey: {
      __: (k) => k,
      i18n: { getLanguage: () => 'nl' },
      manifest: {
        capabilities: {
          car_odometer: {}, car_data_time: {}, car_fuel: {}, car_distance_home: {}, car_at_home: {}, car_lock: {}, car_doors_open: {},
        },
      },
      app: {
        note: () => {},
        core: {
          add: (c) => seen.cars.push(c),
          remove: () => {},
          canStream: () => true,
          isExpired: () => seen.expired === true,
          leave: (gcid) => seen.left.push(gcid),
          settingsChanged: (c, options) => seen.changes.push([c, options]),
          refresh: async (c) => seen.refreshed.push(c),
        },
      },
      clock: { getTimezone: () => 'Europe/Brussels' },
      geolocation: { getLatitude: () => 50, getLongitude: () => 4 },
      clearTimeout: () => {},
      setTimeout: (fn, ms) => (ms < 1000 ? fn() : seen.timers.push({ fn, ms })),
      flow: { getDeviceTriggerCard: (id) => ({ trigger: async (_, tokens) => seen.fired.push([id, tokens]) }) },
    },
  });
  await d.onInit();
  await d._queue;
  const say = async (data) => {
    d.car.onData(data);
    await d._queue;
  };
  return {
    d, seen, values, kept, all, say, now,
  };
}

test('a petrol car gets only the tiles it fills', async () => {
  const {
    seen, values, say, now,
  } = await device();
  await say({ [KEYS.odometer]: entry('42000', 'km', now), [KEYS.fuelPercent]: entry('50', '', now) });
  assert.deepEqual([...values.keys()], ['car_odometer', 'car_data_time', 'car_fuel']);
  assert.match(values.get('car_data_time'), /^\d{1,2} [a-z]{3}\.? \d{4}, \d{2}:\d{2}$/);
  assert.equal(seen.energy, null);
});

test('an electric car joins Homey Energy and reports the end of charging', async () => {
  const { seen, say, now } = await device();
  await say({ [KEYS.soc[0]]: entry('70', '', now), [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now) });
  assert.deepEqual(seen.energy, { electricCar: true });
  await say({ [KEYS.soc[0]]: entry('80', '', now + 1000), [KEYS.chargingStatus]: entry('CHARGINGENDED', '', now + 1000) });
  assert.deepEqual(seen.fired, [['charging_finished', { battery: 80 }]]);
});

test('silence fires once and is over when the car speaks', async () => {
  const {
    d, seen, say, now,
  } = await device();
  await say({ [KEYS.odometer]: entry('1', 'km', now - 100 * HOUR) });
  await say({});
  assert.deepEqual(seen.fired, [['went_silent', { hours: 72 }]]);
  await say({ [KEYS.odometer]: entry('2', 'km', now) });
  assert.equal(d.getStoreValue('silent'), false);
});

test('silence: old data is not the car\'s fault while BMW does not answer', async () => {
  const { d, seen } = await device({
    store: { entries: { [KEYS.odometer]: { value: '1', unit: 'km', at: Date.now() - 100 * HOUR } } },
  });
  d.car.onError(new CarDataError(CODES.NETWORK, 'x', { transient: true }));
  await d.onSettings({ newSettings: { ...d.all }, changedKeys: ['silent_hours'] });
  await d._queue;
  assert.deepEqual(seen.fired, []);
});

test('Flow cards start on a change, not on the first value, a restart or a gap', async () => {
  const {
    d, seen, say, now,
  } = await device();
  const lock = (word, at) => say({ [KEYS.lock[0]]: entry(word, '', now + at), [KEYS.doors[0]]: entry(word === 'UNLOCKED' ? 'OPEN' : 'CLOSED', '', now + at) });
  await lock('LOCKED', 0);
  assert.deepEqual(seen.fired, [], 'first value');
  await lock('UNKNOWN', 1000);
  await lock('SECURED', 2000);
  assert.deepEqual(seen.fired, [], 'unknown in between, and locked is locked');
  await lock('UNLOCKED', 3000);
  assert.deepEqual(seen.fired.map(([id]) => id), ['door_opened', 'unlocked']);
  const again = await device({ store: Object.fromEntries(d.kept) });
  await again.d._queue;
  assert.deepEqual(again.seen.fired, [], 'restart');
});

test('a tile that could not be written is written with the next answer', async () => {
  const {
    d, values, say, now,
  } = await device();
  const { setCapabilityValue } = d;
  d.error = () => {};
  d.setCapabilityValue = async () => {
    throw new Error('Homey is busy');
  };
  const data = { [KEYS.odometer]: entry('7', 'km', now) };
  await say(data);
  assert.equal(values.get('car_odometer'), null);
  d.setCapabilityValue = setCapabilityValue;
  await say(data);
  assert.equal(values.get('car_odometer'), 7);
});

test('a position alone, with location off, is no data', async () => {
  const { values, say, now } = await device();
  await say({ [KEYS.latitude]: entry('50', '', now), [KEYS.longitude]: entry('4', '', now) });
  assert.equal(values.get('car_data_time'), null);
});

test('conditions answer yes, no, or that it is not known', async () => {
  const conditions = {};
  const limits = {};
  const driver = new CarDriver();
  const actions = {};
  driver.homey = {
    __: (k) => k,
    setTimeout: () => {},
    flow: {
      getConditionCard: (id) => ({
        registerRunListener: (fn) => {
          conditions[id] = fn;
        },
      }),
      getActionCard: (id) => ({
        registerRunListener: (fn) => {
          actions[id] = fn;
        },
      }),
      getDeviceTriggerCard: (id) => ({
        registerRunListener: (fn) => {
          limits[id] = fn;
        },
      }),
    },
  };
  await driver.onInit();
  const { d, say, now } = await device();
  const ask = (id, args = {}) => conditions[id]({ device: d, ...args });
  for (const [id, args] of [['is_locked'], ['is_secure'], ['is_home'], ['is_open', { part: 'car_roof_open' }], ['is_silent', { hours: 1 }]]) {
    await assert.rejects(ask(id, args), /not_known/, id);
  }
  await say({ [KEYS.lock[0]]: entry('LOCKED', '', now) });
  assert.equal(await ask('is_locked'), true);
  await assert.rejects(ask('is_secure'), /not_known/, 'the doors are not known');
  await say({ [KEYS.doors[0]]: entry('CLOSED', '', now) });
  assert.equal(await ask('is_secure'), true);
  assert.equal(await ask('is_open', { part: 'car_doors_open' }), false);
  assert.equal(await ask('is_silent', { hours: 1 }), false);
  assert.equal(await limits.fuel_below({ limit: 15 }, { before: 15, after: 14 }), true);
  assert.equal(await limits.fuel_below({ limit: 15 }, { before: 14, after: 13 }), false);
  d.all.location = true;
  await say({ [KEYS.latitude]: entry('51', '', now), [KEYS.longitude]: entry('4', '', now) });
  assert.equal(await ask('is_home'), false);
  await actions.refresh({ device: d });
  assert.deepEqual(d.seen.refreshed, [d.car]);
});

test('location off: tiles go, nothing about a position is kept', async () => {
  const {
    d, seen, values, kept, all, say, now,
  } = await device({ settings: { location: true } });
  await say({ [KEYS.latitude]: entry('50', '', now), [KEYS.longitude]: entry('4', '', now) });
  assert.equal(values.get('car_at_home'), true);
  assert.deepEqual(kept.get('entries'), {});
  all.location = false;
  await d.onSettings({ newSettings: { ...all }, changedKeys: ['location'] });
  await d._queue;
  assert.ok(!values.has('car_at_home') && !values.has('car_distance_home'));
  assert.deepEqual([seen.changes, d.car.location], [[[d.car, { reread: false }]], false]);
  all.location = true;
  await d.onSettings({ newSettings: { ...all }, changedKeys: ['location'] });
  await d._queue;
  assert.deepEqual([seen.changes[1], d.car.location], [[d.car, { reread: true }], true]);
});

test('a lasting error warns, an outage does not, data clears it', async () => {
  const {
    d, seen, say, now,
  } = await device();
  d.car.onError(new CarDataError(CODES.NETWORK, 'x', { transient: true }));
  await d._queue;
  assert.equal(seen.warning, null);
  d.car.onError(new CarDataError(CODES.NO_PERMISSION, 'x', { id: 'CU-104' }));
  await d._queue;
  assert.equal(seen.warning, 'errors.no_permission (CU-104)');
  await say({ [KEYS.odometer]: entry('1', 'km', now) });
  assert.equal(seen.warning, null);
});

test('removing the last car forgets its account', async () => {
  const { d, seen } = await device();
  await d.onDeleted();
  assert.deepEqual(seen.left, [GCID]);
});

test('pairing: code to the page, then the cars with their account', async () => {
  const driver = new CarDriver();
  const handlers = {};
  let confirm;
  const core = {
    signIn: async () => ({ userCode: 'ABCD', url: 'https://customer.bmwgroup.com/x', expiresAt: Date.now() + 1000 }),
    waitForSignIn: () => new Promise((resolve) => {
      confirm = resolve;
    }),
    vehicles: async (gcid, { known }) => {
      assert.deepEqual([gcid, known], [GCID, []]);
      return [{
        vin: VIN,
        name: 'MINI',
        basic: {
          brand: 'MINI', modelName: 'Cooper', driveTrain: 'CONV', constructionDate: '2020-03-14',
        },
      }];
    },
  };
  core.accounts = () => [{
    gcid: GCID, clientId: 'x', signedIn: true, waiting: null,
  }];
  Object.assign(driver, { log: () => {}, getDevices: () => [], homey: { app: { core, note: () => {} }, setTimeout: () => {}, __: (k) => (k === 'drivetrain.CONV' ? 'Combustion engine' : k) } });
  await driver.onPair({
    setHandler: (id, fn) => {
      handlers[id] = fn;
    },
  });
  assert.deepEqual(await handlers.status(), {
    repair: false, clientId: 'x', signedIn: true, waiting: null,
  });
  assert.equal((await handlers.sign_in({ clientId: 'x' })).userCode, 'ABCD');
  assert.deepEqual(await handlers.progress(), { state: 'waiting' });
  confirm(GCID);
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.deepEqual(await handlers.progress(), { state: 'done' });
  const [found] = await handlers.list_devices();
  assert.deepEqual([found.data, found.store, found.settings], [
    { id: VIN }, { gcid: GCID, drivetrain: 'CONV' }, { model: 'MINI Cooper', drivetrain: 'Combustion engine', built: '2020-03' },
  ]);
});

test('pairing: starting again forgets the earlier code', async () => {
  const handlers = {};
  const ends = [];
  const driver = new CarDriver();
  const core = {
    accounts: () => [],
    signIn: async () => ({ userCode: 'ABCD', url: '', expiresAt: Date.now() }),
    waitForSignIn: () => new Promise((resolve, reject) => {
      ends.push(reject);
    }),
  };
  Object.assign(driver, { getDevices: () => [], homey: { app: { core, note: () => {} }, setTimeout: () => {}, __: (k) => k } });
  await driver.onPair({
    setHandler: (id, fn) => {
      handlers[id] = fn;
    },
  });
  await handlers.sign_in({ clientId: 'x' });
  await handlers.sign_in({ clientId: 'x' });
  ends[0](new CarDataError(CODES.CODE_EXPIRED));
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.deepEqual(await handlers.progress(), { state: 'waiting' }, 'the first code expiring changes nothing');
  ends[1](new CarDataError(CODES.ACCESS_DENIED));
  await new Promise((resolve) => {
    setImmediate(resolve);
  });
  assert.deepEqual(await handlers.progress(), { state: 'failed', message: 'errors.access_denied' });
});

test('a charging tile an earlier version gave a petrol car is taken away', async () => {
  const { d, values, say, now } = await device(); // eslint-disable-line object-curly-newline
  d.values.set('car_charge_target', 100);
  await say({ [KEYS.odometer]: entry('5', 'km', now), [KEYS.socTarget]: entry('100', '', now) });
  assert.ok(!values.has('car_charge_target'));
});

test('the end of a charge is reported once, also after a pause', async () => {
  const run = async (...words) => {
    const { seen, say, now } = await device();
    for (const [i, word] of words.entries()) {
      await say({ [KEYS.soc[0]]: entry('70', '', now + i * 1000), [KEYS.chargingStatus]: entry(word, '', now + i * 1000), [KEYS.plug[0]]: entry('CONNECTED', '', now + i * 1000) });
    }
    return seen.fired.map(([id]) => id);
  };
  assert.deepEqual(await run('CHARGINGACTIVE', 'CHARGINGPAUSED', 'CHARGINGENDED', 'NOCHARGING'), ['charging_finished']);
  assert.deepEqual(await run('CHARGINGACTIVE', 'INITIALIZATION', 'CHARGINGENDED'), ['charging_finished']);
  assert.deepEqual(await run('CHARGINGACTIVE', 'CHARGINGPAUSED', 'CHARGINGERROR', 'CHARGINGACTIVE', 'CHARGINGENDED'), ['charging_interrupted', 'charging_finished']);
  assert.deepEqual(await run('INITIALIZATION', 'CHARGINGENDED'), [], 'nothing was charged');
});

test('another home radius is not the car leaving', async () => {
  const {
    d, seen, values, all, say, now,
  } = await device({ settings: { location: true } });
  await say({ [KEYS.latitude]: entry('50.001', '', now), [KEYS.longitude]: entry('4', '', now) });
  assert.equal(values.get('car_at_home'), true);
  all.home_radius = 50;
  await d.onSettings({ newSettings: { ...all }, changedKeys: ['home_radius'] });
  await d._queue;
  assert.equal(values.get('car_at_home'), false);
  assert.deepEqual(seen.fired, []);
});

test('a chatty stream does not wear out the storage', async () => {
  const {
    d, seen, kept, say, now,
  } = await device();
  await say({ [KEYS.odometer]: entry('5', 'km', now), [KEYS.aux.voltage]: entry('12', 'V', now) });
  const { writes } = seen;
  for (let i = 1; i <= 100; i += 1) await say({ [KEYS.aux.voltage]: entry(String(12 + i / 100), 'V', now + i) });
  assert.equal(seen.writes, writes);
  assert.equal(seen.timers.length, 1);
  seen.timers[0].fn();
  await d._queue;
  assert.equal(kept.get('entries')[KEYS.aux.voltage].value, '13');
  await say({ [KEYS.lock[0]]: entry('LOCKED', '', now + 200) });
  assert.equal(kept.get('entries')[KEYS.lock[0]].value, 'LOCKED', 'what a card depends on is written at once');
});

test('a charge that stopped is finished only once the cable is known to be in', async () => {
  const stop = async (after) => {
    const {
      d, seen, say, now,
    } = await device();
    await say({ [KEYS.soc[0]]: entry('40', '', now - 9000), [KEYS.plug[0]]: entry('CONNECTED', '', now - 9000), [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 9000) });
    await say({ [KEYS.chargingStatus]: entry('NOCHARGING', '', now) });
    assert.deepEqual(seen.fired, []);
    await after(say, now);
    const { fn, ms } = seen.timers.find((timer) => timer.ms !== 60000);
    assert.ok(ms > 110000 && ms <= 120000);
    d.state._now = () => now + 121000;
    fn();
    await d._queue;
    return seen.fired.map(([id]) => id);
  };
  assert.deepEqual(await stop(() => {}), ['charging_finished']);
  assert.deepEqual(await stop((say, now) => say({ [KEYS.plug[0]]: entry('DISCONNECTED', '', now + 1000) })), []);
});

test('an electric car that missed Homey Energy joins at the next start', async () => {
  const first = await device();
  await first.say({ [KEYS.soc[0]]: entry('40', '', first.now) });
  const again = await device({ store: Object.fromEntries(first.kept) });
  assert.deepEqual(again.seen.energy, { electricCar: true });
});

test('an expired sign-in makes the car unavailable, a new one brings it back', async () => {
  const { d, seen } = await device();
  d.car.onLoginExpired();
  await d._queue;
  assert.equal(seen.available, false);
  d.car.onLogin();
  await d._queue;
  assert.equal(seen.available, true);
});

test('pairing that was given up lets go of its sign-in later', async () => {
  const seen = { released: [], timers: [] };
  const handlers = {};
  const driver = new CarDriver();
  const core = {
    accounts: () => [{ gcid: GCID, clientId: 'x', signedIn: true }],
    hold: () => {},
    release: (gcid) => seen.released.push(gcid),
  };
  Object.assign(driver, { getDevices: () => [], homey: { app: { core, note: () => {} }, __: (k) => k, setTimeout: (fn) => seen.timers.push(fn) } });
  await driver.onPair({
    setHandler: (id, fn) => {
      handlers[id] = fn;
    },
  });
  await handlers.use_known();
  await handlers.disconnect();
  assert.deepEqual(seen.released, []);
  seen.timers.at(-1)();
  assert.deepEqual(seen.released, [GCID]);
});

test('a live message is kept when showing it fails, and nothing runs on after a deletion', async () => {
  const {
    d, seen, say, now, kept,
  } = await device();
  d.error = () => {};
  const { setAvailable } = d;
  seen.available = false;
  d.setAvailable = async () => {
    throw new Error('Homey is busy');
  };
  await say({ [KEYS.lock[0]]: entry('LOCKED', '', now) });
  assert.equal(d.state.locked, true);
  d.setAvailable = setAvailable;
  await say({ [KEYS.odometer]: entry('5', 'km', now) });
  assert.equal(d.values.get('car_lock'), 'locked');
  assert.ok(kept.get('liveAt') >= now);
  await d.onDeleted();
  const { writes } = seen;
  await say({ [KEYS.lock[0]]: entry('UNLOCKED', '', now + 1000) });
  await d.onUninit();
  assert.deepEqual([seen.writes, seen.fired], [writes, []]);
});

test('an outage is no warning at first, but it is after a day', async () => {
  const { d, seen, say } = await device();
  const fail = async () => {
    d.car.onError(new CarDataError(CODES.HTTP, 'x', { transient: true }));
    await d._queue;
  };
  await fail();
  assert.equal(seen.warning, null);
  d._startedAt -= 25 * HOUR;
  await fail();
  assert.equal(seen.warning, 'errors.http');
  await say({});
  assert.equal(seen.warning, null);
});

test('a car paired without its details gets them later, and loses tiles its engine does not have', async () => {
  const {
    d, kept, all, values, say, now,
  } = await device();
  assert.equal(d.car.needsBasics, true);
  await say({ [KEYS.soc[0]]: entry('0', '', now), [KEYS.odometer]: entry('5', 'km', now) });
  assert.ok(values.has('measure_battery'));
  d.car.onBasics({ driveTrain: 'CONV', modelName: 'Cooper' });
  await d._queue;
  assert.deepEqual([kept.get('drivetrain'), all.model, values.has('measure_battery')], ['CONV', 'Cooper', false]);
  assert.equal((await device({ store: { drivetrain: '' } })).d.car.needsBasics, false, 'BMW does not say');
});

test('sign-in window: pairing lets go of every account it held, signing in again survives a phone that drops it', async () => {
  const open = async (method, ...args) => {
    const seen = {
      held: [], released: [], timers: [], cancelled: null, notes: [],
    };
    const handlers = {};
    const driver = new CarDriver();
    const core = {
      accounts: () => [{ gcid: 'a', signedIn: true }, { gcid: 'b', signedIn: true }],
      hold: (gcid) => seen.held.push(gcid),
      release: (gcid) => seen.released.push(gcid),
      signIn: async () => ({ userCode: 'X', url: 'u', expiresAt: 0 }),
      waitForSignIn: (_, { isCancelled }) => {
        seen.cancelled = isCancelled;
        return new Promise(() => {});
      },
      vehicles: async (gcid) => {
        if (gcid === 'b') throw new CarDataError(CODES.QUOTA, 'daily limit');
        return [{ vin: VIN, name: 'One', basic: null }];
      },
    };
    Object.assign(driver, {
      getDevices: () => [],
      homey: { app: { core, note: (text) => seen.notes.push(text) }, __: (k) => k, setTimeout: (fn) => seen.timers.push(fn) },
    });
    await driver[method]({
      setHandler: (id, fn) => {
        handlers[id] = fn;
      },
    }, ...args);
    return { seen, handlers };
  };
  const pair = await open('onPair');
  await pair.handlers.use_known();
  await pair.handlers.use_known();
  const [car] = await pair.handlers.list_devices();
  assert.equal(car.store.drivetrain, null);
  assert.deepEqual(pair.seen.notes, ['Pairing: daily limit'], 'the other account is not silently missing');
  await pair.handlers.sign_in({ clientId: 'x' });
  await pair.handlers.disconnect();
  assert.equal(pair.seen.cancelled(), true);
  pair.seen.timers.forEach((fn) => fn());
  assert.deepEqual(pair.seen.released.sort(), pair.seen.held.sort());

  const repair = await open('onRepair', { getStoreValue: () => 'a' });
  await repair.handlers.sign_in({ clientId: 'x' });
  await repair.handlers.disconnect();
  assert.equal(repair.seen.cancelled(), false);
  const { waiting } = await repair.handlers.status();
  assert.equal(waiting, null, 'this code has expired');
  await repair.handlers.cancel();
  assert.equal(repair.seen.cancelled(), true);
});

test('deleting one of two cars of an account keeps the sign-in', async () => {
  const { d, seen } = await device();
  d.driver.getDevices = () => [d, { getStoreValue: () => GCID }];
  await d.onDeleted();
  assert.deepEqual(seen.left, []);
});

test('what became unknown stays unknown after a crash, and a car seen charging stays one that charges', async () => {
  const {
    d, say, now, kept,
  } = await device();
  await say({ [KEYS.lock[0]]: entry('LOCKED', '', now), [KEYS.soc[1]]: entry('40', '', now) });
  await say({ [KEYS.lock[0]]: entry('UNKNOWN', '', now + 1) });
  assert.equal(d.values.get('car_lock'), null);
  assert.equal(kept.get('entries')[KEYS.lock[0]].value, 'UNKNOWN', 'written at once');
  await say({ [KEYS.soc[1]]: entry('0', '', now + 2) });
  await d.onUninit();
  const again = await device({ store: Object.fromEntries(kept) });
  assert.equal(again.d.state.locked, null);
  assert.equal(again.values.get('measure_battery'), 0);
});

test('pairing: an account just signed in to is let go of when the window closes', async () => {
  const seen = { released: [], timers: [] };
  const handlers = {};
  const driver = new CarDriver();
  const core = {
    accounts: () => [], release: (gcid) => seen.released.push(gcid), signIn: async () => ({ expiresAt: 0 }), waitForSignIn: async () => GCID,
  };
  Object.assign(driver, { getDevices: () => [], homey: { app: { core, note: () => {} }, __: (k) => k, setTimeout: (fn) => seen.timers.push(fn) } });
  await driver.onPair({
    setHandler: (id, fn) => {
      handlers[id] = fn;
    },
  });
  await handlers.sign_in({ clientId: 'x' });
  assert.deepEqual(await handlers.progress(), { state: 'done' });
  await handlers.disconnect();
  seen.timers.forEach((fn) => fn());
  assert.deepEqual(seen.released, [GCID]);
});

test('signing in again: a page that is opened again shows the running code, and learns that it worked', async () => {
  const driver = new CarDriver();
  let confirm;
  const core = {
    accounts: () => [{ gcid: GCID, clientId: 'x', signedIn: false }],
    signIn: async () => ({ userCode: 'ABCD', url: 'https://bmw', expiresAt: Date.now() + 300000 }),
    waitForSignIn: () => new Promise((resolve) => {
      confirm = () => resolve(GCID);
    }),
  };
  Object.assign(driver, { getDevices: () => [], homey: { app: { core, note: () => {} }, __: (k) => k, setTimeout: () => {} } });
  const open = async () => {
    const handlers = {};
    await driver.onRepair({
      setHandler: (id, fn) => {
        handlers[id] = fn;
      },
    }, { getStoreValue: () => GCID });
    return handlers;
  };
  const first = await open();
  await first.sign_in({ clientId: 'x' });
  await first.disconnect();
  const again = await open();
  const { waiting } = await again.status();
  assert.equal(waiting.userCode, 'ABCD');
  confirm();
  await new Promise(setImmediate);
  assert.deepEqual(await again.progress(), { state: 'done' });
  assert.equal((await (await open()).status()).waiting, null);
});

test('a change is shown at the next message when Homey failed at the first', async () => {
  const {
    d, values, say, now,
  } = await device();
  d.error = () => {};
  await say({ [KEYS.lock[0]]: entry('LOCKED', '', now) });
  const { unsetWarning } = d;
  d._warned = true;
  d.unsetWarning = async () => {
    throw new Error('Homey is busy');
  };
  await say({ [KEYS.lock[0]]: entry('UNLOCKED', '', now + 1) });
  d.unsetWarning = unsetWarning;
  await say({ [KEYS.lock[0]]: entry('UNLOCKED', '', now + 1) });
  assert.equal(values.get('car_lock'), 'unlocked');
});

test('service, warnings, tyres and a charge: each card once, also after a restart', async () => {
  const {
    d, say, now, kept, seen, values,
  } = await device();
  const list = (status) => JSON.stringify([{
    id: 1, title: 'Engine oil', date: '2099-11', status, unitOfLengthRemaining: '500',
  }]);
  const cards = () => seen.fired.splice(0).filter(([id]) => ['service_due', 'warning_shown', 'tyres_worn', 'charge_details'].includes(id));
  d.car.onData({ [KEYS.services]: entry(list('OK'), '', now) }, { polled: true });
  await d._queue;
  assert.equal(values.get('car_service_next'), 'Engine oil nov 2099');
  await say({ [KEYS.services]: entry(list('DUE'), '', now + 1), [KEYS.warnings]: entry('[{"id":7,"title":"Washer fluid low"}]', '', now + 1) });
  assert.deepEqual(cards(), [['service_due', { service: 'Engine oil', month: '2099-11', distance: 500 }], ['warning_shown', { warning: 'Washer fluid low' }]]);
  d.car.tyresAt = 1234;
  await d.car.onTyres({ passengerCar: { mountedTyres: { frontLeft: { tyreWear: { statusColor: 'GREEN', dueMileage: 9000, unit: 'KILOMETER' } } } } });
  assert.equal(values.get('car_tyre_distance'), 9000);
  await d.car.onTyres({ passengerCar: { mountedTyres: { frontLeft: { tyreWear: { statusColor: 'RED', dueMileage: 0, unit: 'KILOMETER' } } } } });
  assert.deepEqual(cards().map(([id]) => id), ['tyres_worn']);
  await d.onUninit();

  const again = await device({ store: Object.fromEntries(kept) });
  await again.say({ [KEYS.fuelPercent]: entry('50', '', now + 2) });
  assert.deepEqual(again.seen.fired.filter(([id]) => ['service_due', 'warning_shown', 'tyres_worn'].includes(id)), []);
  assert.equal(again.values.get('car_tyre_distance'), 0);
  assert.equal(again.d.car.tyresAt, 1234, 'and not asked for again');
});

test('a charge that ended is looked up, and told once', async () => {
  const {
    d, say, now, kept, seen, values,
  } = await device();
  await say({ [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 5000) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGENDED', '', now - 4000), [KEYS.plug[0]]: entry('CONNECTED', '', now - 4000) });
  assert.equal(d.car.chargedAt, now - 4000);
  assert.ok(d.car.chargedAt > 0 && kept.get('chargedAt') === d.car.chargedAt);
  await d.car.onCharges({ data: [] });
  assert.ok(d.car.chargedAt > 0, 'BMW does not have it yet');
  const answer = {
    data: [{
      endTime: Date.now() - 60000, energyConsumedFromPowerGridKwh: 10, displayedStartSoc: 40, displayedSoc: 60, totalChargingDurationSec: 3600,
    }],
  };
  await d.car.onCharges(answer);
  await d.car.onCharges(answer);
  assert.deepEqual(seen.fired.filter(([id]) => id === 'charge_details').map(([, tokens]) => tokens), [{
    energy: 10, from: 40, to: 60, minutes: 60,
  }]);
  assert.deepEqual([values.get('car_charge_energy'), d.car.chargedAt, kept.get('chargedAt')], [10, null, null]);
});

test('the details of a charge: not a first part of it, and late or without its energy only after hours', async () => {
  const {
    d, seen, values, say, now,
  } = await device();
  const MIN = 60000;
  const at = (minutes, energy) => ({ endTime: now + minutes * MIN, energyConsumedFromPowerGridKwh: energy });
  const details = () => seen.fired.filter(([id]) => id === 'charge_details').map(([, { energy }]) => energy);
  await say({ [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 900 * MIN) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGENDED', '', now - 60 * MIN), [KEYS.plug[0]]: entry('CONNECTED', '', now - 60 * MIN) });
  await d.car.onCharges({ data: [at(-110, 2), at(-60, null)] });
  assert.deepEqual(details(), [], 'charged on after a break, or no energy yet');
  d.car.chargedAt = now - 300 * MIN;
  await d.car.onCharges({ data: [at(-1000, 9)] });
  assert.deepEqual(details(), [], 'from before this charge began');
  await d.car.onCharges({ data: [at(-700, 0)] });
  assert.deepEqual([details(), values.get('car_charge_energy') ?? null, d.car.chargedAt], [[0], null, null]);
});

test('a car that never says a word about its cable still ends its charge', async () => {
  const {
    d, seen, say, now,
  } = await device();
  await say({ [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 5000) });
  await say({ [KEYS.chargingStatus]: entry('NOCHARGING', '', now - 4000) });
  assert.deepEqual([d.car.chargedAt, seen.fired], [now - 4000, []]);
  await say({ [KEYS.chargingStatus]: entry('CHARGINGERROR', '', now - 3000) });
  assert.deepEqual(seen.fired, [], 'a later fault interrupts nothing');
});

test('an answer that comes in after the login ended does not make the car available', async () => {
  const { seen, say, now } = await device();
  Object.assign(seen, { available: false, expired: true });
  await say({ [KEYS.odometer]: entry('5', 'km', now) });
  assert.equal(seen.available, false);
  seen.expired = false;
  await say({ [KEYS.odometer]: entry('6', 'km', now + 1) });
  assert.equal(seen.available, true);
});

test('two short charges soon after each other are two', async () => {
  const { d, seen } = await device();
  const now = Date.now();
  const charge = (endTime, energy) => ({ endTime, energyConsumedFromPowerGridKwh: energy });
  d.car.chargedAt = now - 20 * 60000;
  await d.car.onCharges({ data: [charge(now - 21 * 60000, 1)] });
  d.car.chargedAt = now;
  await d.car.onCharges({ data: [charge(now - 21 * 60000, 1)] });
  assert.equal(d.car.chargedAt, now, 'the second one is not there yet');
  await d.car.onCharges({ data: [charge(now - 21 * 60000, 1), charge(now, 2)] });
  assert.deepEqual(seen.fired.filter(([id]) => id === 'charge_details').map(([, { energy }]) => energy), [1, 2]);
});

test('conditions about service, warnings and tyres: not known is an error, never "no"', async () => {
  const run = {};
  const driver = new CarDriver();
  const card = (id) => ({
    registerRunListener: (fn) => {
      run[id] = fn;
    },
  });
  driver.homey = {
    __: (k) => k, setTimeout: () => {}, flow: { getConditionCard: card, getDeviceTriggerCard: card, getActionCard: card },
  };
  await driver.onInit();
  const car = (state, season) => ({ state, hasCapability: () => season !== undefined, getCapabilityValue: () => season });
  assert.equal(await run.service_is_due({ device: car({ services: [{ due: false }, { due: true }] }) }), true);
  assert.equal(await run.service_is_due({ device: car({ services: [] }) }), false);
  await assert.rejects(run.service_is_due({ device: car({ services: null }) }), /not_known/);
  assert.equal(await run.has_warning({ device: car({ hasWarning: false }) }), false);
  await assert.rejects(run.has_warning({ device: car({ hasWarning: null }) }), /not_known/);
  assert.equal(await run.has_tyres({ device: car({}, 'winter'), season: 'winter' }), true);
  assert.equal(await run.has_tyres({ device: car({}, 'winter'), season: 'summer' }), false);
  await assert.rejects(run.has_tyres({ device: car({}, null), season: 'summer' }), /not_known/);
});

test('a charge that ended half an hour before the cable came out, or the car drove, is told when the app hears of it later', async () => {
  const MIN = 60000;
  const told = async (word, later, away) => {
    const { say, seen, now } = await device({ store: { drivetrain: 'BEV' } });
    await say({
      [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 90 * MIN), [KEYS.plug[0]]: entry('CONNECTED', '', now - 91 * MIN), [KEYS.moving]: entry('false', '', now - 92 * MIN),
    });
    await say({ [KEYS.chargingStatus]: entry(word, '', now - 40 * MIN), ...away(now - 40 * MIN + later) });
    await say({ [KEYS.soc[0]]: entry('80', '%', now) });
    return seen.fired.map(([id]) => id).filter((id) => id.startsWith('charging_'));
  };
  const unplugged = (at) => ({ [KEYS.plug[0]]: entry('DISCONNECTED', '', at) });
  const drove = (at) => ({ [KEYS.moving]: entry('true', '', at) });
  for (const away of [unplugged, drove]) {
    for (const word of ['CHARGINGENDED', 'NOCHARGING']) assert.deepEqual(await told(word, 30 * MIN, away), ['charging_finished'], word);
    assert.deepEqual(await told('CHARGINGERROR', 30 * MIN, away), ['charging_interrupted']);
    for (const word of ['CHARGINGENDED', 'NOCHARGING', 'CHARGINGERROR']) assert.deepEqual(await told(word, MIN, away), [], `${word}: the cable ended it`);
  }
});

test('a warning that was there before BMW was asked is no news', async () => {
  const {
    d, say, seen, now, values,
  } = await device();
  const poll = async (data) => {
    d.car.onData(data, { polled: true });
    await d._queue;
  };
  const warning = (id, at) => ({ [KEYS.warnings]: entry(`[{"id":${id},"title":"Warning ${id}"}]`, '', at) });
  await say({ [KEYS.odometer]: entry('5', 'km', now - 1000) });
  assert.equal(d.state.hasWarning, null);
  await poll({ [KEYS.odometer]: entry('5', 'km', now - 1000), ...warning(7, now - 20 * 24 * HOUR) });
  assert.deepEqual([seen.fired, values.get('car_warning')], [[], 'Warning 7']);
  await poll(warning(8, now));
  assert.deepEqual(seen.fired.map(([id]) => id), ['warning_shown']);
});

test('the details of a charge survive a tile that fails and a second charge that ends before BMW has the first', async () => {
  const MIN = 60000;
  const {
    d, say, seen, now, kept,
  } = await device();
  const charge = (minutes, energy) => ({ endTime: now - minutes * MIN, energyConsumedFromPowerGridKwh: energy });
  const details = () => seen.fired.filter(([id]) => id === 'charge_details').map(([, { energy }]) => energy);
  const plug = (minutes) => ({ [KEYS.plug[0]]: entry('CONNECTED', '', now - minutes * MIN) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 100 * MIN), ...plug(100) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGENDED', '', now - 60 * MIN) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 40 * MIN) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGENDED', '', now - 20 * MIN) });
  assert.deepEqual([d.car.chargedAt, kept.get('chargeBegan')], [now - 20 * MIN, now - 100 * MIN], 'the first one still counts');
  d.error = () => {};
  const { addCapability } = d;
  d.addCapability = async (id) => {
    if (id === 'car_charge_energy') throw new Error('Homey is busy');
    return addCapability(id);
  };
  await d.car.onCharges({ data: [charge(20, 5), charge(60, 20)] });
  assert.deepEqual(details(), [20, 5]);
  assert.deepEqual([d.car.chargedAt, kept.get('chargedAt')], [null, null]);
  d.addCapability = addCapability;
  await d.car.onCharges({ data: [charge(20, 5), charge(60, 20)] });
  assert.deepEqual(details(), [20, 5], 'each once');
  // the first is there, the second not yet
  await say({ [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 15 * MIN) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGENDED', '', now - 14 * MIN) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGACTIVE', '', now - 3 * MIN) });
  await say({ [KEYS.chargingStatus]: entry('CHARGINGENDED', '', now - 2 * MIN) });
  await d.car.onCharges({ data: [charge(14, 3)] });
  assert.deepEqual([details(), d.car.chargedAt], [[20, 5, 3], now - 2 * MIN]);
  await d.car.onCharges({ data: [charge(14, 3), charge(2, 4)] });
  assert.deepEqual([details(), d.car.chargedAt], [[20, 5, 3, 4], null]);
});

test('the questions about a charge are counted across a restart, and a stop writes down the last values', async () => {
  const {
    d, kept, say, now,
  } = await device({ store: { chargedAt: 5 } });
  await d.car.onAsked({ chargedAt: 5, times: 3 });
  await say({ [KEYS.fuelPercent]: entry('50', '', now) });
  await say({ [KEYS.fuelPercent]: entry('50', '', now + 1000) });
  await d.onUninit();
  assert.equal(kept.get('entries')[KEYS.fuelPercent].at, now + 1000);
  assert.deepEqual((await device({ store: Object.fromEntries(kept) })).d.car.asked, { chargedAt: 5, times: 3 });
});

test('a stop halfway writing never leaves the memory of the cards ahead of the values', async () => {
  const { d, say, now } = await device();
  const order = [];
  const { setStoreValue } = d;
  d.setStoreValue = async (key, value) => {
    order.push(key);
    return setStoreValue(key, value);
  };
  await say({ [KEYS.fuelPercent]: entry('50', '', now) });
  assert.ok(order.indexOf('entries') >= 0 && order.indexOf('entries') < order.indexOf('last'), order.join());
});

test('a charge that began and ended between two answers is told, a fuller battery alone or a repeated word is not', async () => {
  const MIN = 60000;
  const {
    d, say, seen, now,
  } = await device({ store: { drivetrain: 'BEV' } });
  const told = () => seen.fired.splice(0).map(([id]) => id).filter((id) => id.startsWith('charging_'));
  const report = (minutes, level, word) => say({
    [KEYS.soc[0]]: entry(String(level), '%', now - minutes * MIN), [KEYS.chargingStatus]: entry(word, '', now - minutes * MIN), [KEYS.plug[0]]: entry('CONNECTED', '', now - minutes * MIN),
  });
  await report(900, 40, 'NOCHARGING');
  assert.deepEqual(told(), [], 'the first word is no news');
  await report(400, 80, 'CHARGINGENDED');
  assert.deepEqual([told(), d.car.chargedAt], [['charging_finished'], now - 400 * MIN]);
  await report(390, 82, 'CHARGINGENDED');
  assert.deepEqual(told(), [], 'the level comes in a little later');
  await report(200, 60, 'CHARGINGENDED');
  await report(150, 66, 'CHARGINGENDED');
  assert.deepEqual(told(), [], 'the same old word after a drive downhill');
  await report(120, 50, 'NOCHARGING');
  await report(110, 58, 'NOCHARGING');
  assert.deepEqual(told(), [], 'downhill, and the cable in at home while a schedule waits');
  await report(105, 60, 'CHARGINGENDED');
  assert.deepEqual(told(), [], 'hardly fuller: the cable was in, but no charge');
  await report(102, 60, 'NOCHARGING');
  await report(100, 90, 'CHARGINGENDED');
  assert.deepEqual([told(), d.car.chargedAt], [['charging_finished'], now - 100 * MIN], 'another charge');
  await say({ [KEYS.soc[0]]: entry('96', '%', now) });
  assert.deepEqual(told(), [], 'no word about a charge');
});
