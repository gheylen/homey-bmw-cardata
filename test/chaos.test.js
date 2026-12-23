'use strict';

/* Random but repeatable trouble: whatever BMW, the car, Homey or the network does, these things must stay true. */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ALL_KEYS, API, AUTH, LOCATION_KEYS,
} = require('../lib/contract');
const { Core } = require('../lib/core');
const { events, remember } = require('../lib/rules');
const { VehicleState } = require('../lib/state');
const { widgetPayload } = require('../lib/widget');
const {
  Clock, FakeBmw, FakeMqtt, settings, CLIENT, GCID, VIN, START, HOUR,
} = require('./helpers');

/** Numbers from 0 to 1, the same ones for the same seed. */
function dice(seed) {
  let state = seed;
  const roll = () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
  return { roll, pick: (list) => list[Math.floor(roll() * list.length)] };
}

const WORDS = [
  'OPEN', 'CLOSED', 'INTERMEDIATE', 'SECURED', 'LOCKED', 'UNLOCKED', 'CONNECTED', 'DISCONNECTED', 'CHARGINGACTIVE', 'CHARGINGENDED', 'NOCHARGING',
  'CHARGINGERROR', 'HEATING', 'INACTIVE', 'true', 'false', 'ASN_isTrue', 'INVALID', 'UNKNOWN', 'A_NEW_WORD', '', '0', '1', '50', '100', '-5', '1e9', 'NaN',
  '30.09.2027 22:00 UTC', '99.99.9999', '__proto__', null, undefined, 0, 42, NaN, true, false, {}, [], ['OPEN'],
  '[]', '{', '[{"id":1,"title":"Oil","date":"2026-01","status":"OK"}]', '[{"title":{},"date":5,"status":[]},null,7]', [{ id: 2, title: 'Lamp' }], '200', '110',
];

test('any value for any key: no crash, only values a tile can hold, and the same after a restart', () => {
  for (let seed = 1; seed <= Number(process.env.SEEDS || 60); seed += 1) {
    const { roll, pick } = dice(seed);
    let time = START;
    const drivetrain = pick([null, '', 'CONV', 'MHEV', 'PHEV', 'BEV', 'REX']);
    const now = () => time;
    const state = new VehicleState({ now, drivetrain });
    let last = {};
    for (let step = 0; step < 60; step += 1) {
      time += Math.floor(roll() * 5 * HOUR);
      const data = {};
      for (let i = 0; i < 6; i += 1) {
        const stamp = pick([time, time, time, time - HOUR, time + 48 * HOUR]);
        data[pick([...ALL_KEYS, 'vehicle.unknown.key'])] = pick([
          { value: pick(WORDS), unit: pick(['', 'km', 'mi', 'psi', null, 7]), timestamp: new Date(stamp).toISOString() },
          { value: pick(WORDS), unit: null, timestamp: pick([null, 'yesterday', 12]) }, null, 'text',
        ]);
      }
      state.merge(data, { polled: roll() < 0.5 });
      const home = pick([null, { latitude: 50, longitude: 4, radius: 150 }, { latitude: null, longitude: undefined, radius: 150 }]);
      const values = state.capabilities({ home });
      for (const [id, value] of Object.entries(values)) {
        assert.ok(value === null || ['boolean', 'string'].includes(typeof value) || Number.isFinite(value), `${seed}: ${id} ${value}`);
      }
      assert.ok(!(state.secure && (state.openings.open.length > 0 || !state.locked)), `${seed}: secure`);
      for (const item of [...state.services || [], ...state.warnings || []]) assert.ok(item.id && typeof item.title === 'string', `${seed}: ${JSON.stringify(item)}`);
      assert.ok(!widgetPayload(state).closed || state.openings.open.length === 0);
      const { chargingOutcome } = state;
      for (const [card, tokens = {}] of events(last, values, chargingOutcome, state)) {
        assert.ok(card && Object.values(tokens).every((x) => Number.isFinite(x)), `${seed}: ${card} ${JSON.stringify(tokens)}`);
      }
      last = remember(last, values, chargingOutcome);

      const again = new VehicleState({
        now, drivetrain, charges: state.charges, entries: JSON.parse(JSON.stringify(state.toJSON())),
      });
      state.forgetLocation();
      assert.deepEqual(again.capabilities(), state.capabilities(), `${seed}: restart`);
      assert.deepEqual([again.secure, again.oldLockAt, again.chargingOutcome], [state.secure, state.oldLockAt, state.chargingOutcome]);
      assert.ok(LOCATION_KEYS.every((key) => !(key in state.toJSON())));
    }
  }
});

test('a month of outages, restarts, lost connections and a wrong clock', async () => {
  for (let seed = Number(process.env.FROM || 1); seed <= Number(process.env.SEEDS || 8); seed += 1) {
    const { roll, pick } = dice(seed);
    const clock = new Clock(Date.parse('2026-06-02T00:20:00Z'));
    const bmw = new FakeBmw(clock);
    const store = settings();
    const links = [];
    let expired = 0;
    let skew = 0;
    const start = () => new Core({
      settings: store,
      transport: bmw.transport,
      connect: (options) => {
        links.push(new FakeMqtt(options));
        if (roll() < 0.7) setImmediate(() => links.at(-1).emit('connect'));
        return links.at(-1);
      },
      now: () => clock.now() + skew,
      timers: clock.timers,
      onLoginExpired: () => {
        expired += 1;
      },
    });
    let core = start();
    const waiting = core.waitForSignIn(await core.signIn(CLIENT));
    await clock.advance(6000);
    await waiting;
    const vins = Array.from({ length: pick([1, 3, 6]) }, (_, i) => `${VIN.slice(0, -1)}${i}`);
    for (const vin of vins) bmw.data[vin] = {};
    const heard = new Map(vins.map((vin) => [vin, clock.now()]));
    const join = () => vins.forEach((vin) => core.add({
      vin,
      gcid: GCID,
      live: true,
      onData: () => heard.set(vin, clock.now()),
      onError: () => {},
      onLogin: () => {},
      onLoginExpired: () => {},
      onTyres: () => {},
      onCharges: () => {},
      chargedAt: pick([null, clock.now()]),
    }));
    join();

    const perDay = new Map();
    const skews = new Set();
    let counted = 0;
    const count = () => {
      for (; counted < bmw.calls.length; counted += 1) {
        const day = new Date(bmw.calls[counted].at).toISOString().slice(0, 10);
        if (bmw.calls[counted].url.startsWith(API.baseUrl)) perDay.set(day, (perDay.get(day) || 0) + 1);
      }
    };
    for (let hour = 0; hour < 30 * 24; hour += 1) {
      const trouble = roll();
      if (trouble < 0.04) {
        const answer = pick([[500, {}], [503, {}], [429, {}], [200, {}], [403, { error: 'busy' }], [404, {}]]);
        const only = pick([API.baseUrl, AUTH.tokenUrl, 'https://']);
        bmw.override = (r) => (r.url.startsWith(only) ? answer : null);
      } else if (trouble < 0.2) bmw.override = null;
      else if (trouble < 0.25 && links.length) links.at(-1).emit(pick(['close', 'connect']));
      else if (trouble < 0.27) {
        core.stop();
        core = start();
        join();
      } else if (trouble < 0.28) {
        skew = pick([0, 0, 400 * 24 * HOUR]);
        if (skew) skews.add(new Date(clock.now()).toISOString().slice(0, 13));
      } else if (trouble < 0.3) skew = 0;
      await clock.advance(HOUR);
      count();
    }
    assert.equal(expired, 0, `${seed}: the sign-in survived`);
    const worst = Math.max(...perDay.values());
    assert.ok(worst <= API.dailyLimit, `${seed}: ${worst} requests in a day${process.env.TRACE ? JSON.stringify([...skews]) : ''}`);

    bmw.override = null;
    skew = 0;
    const calm = clock.now();
    await clock.advance(26 * HOUR);
    for (const [vin, at] of heard) assert.ok(at > calm, `${seed}: ${vin} is updated again`);
    core.stop();
  }
});
