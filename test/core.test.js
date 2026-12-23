'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { API, AUTH, KEYS } = require('../lib/contract');
const { Core } = require('../lib/core');
const { CODES, CarDataError } = require('../lib/errors');
const { parseMessage } = require('../lib/stream');
const {
  Clock, FakeBmw, FakeMqtt, settings, CLIENT, GCID, VIN, VIN2, HOUR, entry,
} = require('./helpers');

const MINUTE = 60 * 1000;

function setup({ scopes } = {}) {
  const clock = new Clock();
  const bmw = new FakeBmw(clock);
  if (scopes) bmw.scopes = scopes;
  const links = [];
  const events = { expired: 0 };
  const store = settings();
  const core = new Core({
    settings: store,
    transport: bmw.transport,
    connect: (options) => {
      links.push(new FakeMqtt(options));
      return links.at(-1);
    },
    now: clock.now,
    timers: clock.timers,
    onLoginExpired: () => {
      events.expired += 1;
    },
  });
  const signIn = async (options) => {
    const waiting = core.waitForSignIn(await core.signIn(CLIENT), options);
    waiting.catch(() => {});
    await clock.advance(6000);
    return waiting;
  };
  const car = (vin = VIN, more = {}) => {
    const seen = {
      data: [], errors: [], expired: 0, login: 0,
    };
    return {
      vin,
      gcid: GCID,
      live: true,
      seen,
      onData: (data) => seen.data.push(data),
      onError: (err) => seen.errors.push(err),
      onLoginExpired: () => {
        seen.expired += 1;
      },
      onLogin: () => {
        seen.login += 1;
      },
      ...more,
    };
  };
  return {
    clock, bmw, links, core, events, signIn, car, store,
  };
}

test('pairing: waits for the confirmation, then offers the car by name', async () => {
  const { clock, bmw, core } = setup();
  bmw.confirmed = false;
  const waiting = core.waitForSignIn(await core.signIn(CLIENT));
  await clock.advance(30000);
  bmw.confirmed = true;
  await clock.advance(6000);
  assert.equal(await waiting, GCID);
  const [found] = await core.vehicles(GCID);
  assert.equal(found.name, 'MINI Cooper S');
  await assert.rejects(core.vehicles(GCID, { known: [VIN] }), { code: 'no_vehicles' });
});

test('pairing: closing the window ends the wait', async () => {
  const { clock, bmw, core } = setup();
  bmw.confirmed = false;
  let cancelled = false;
  const waiting = core.waitForSignIn(await core.signIn(CLIENT), { isCancelled: () => cancelled });
  cancelled = true;
  await clock.advance(6000);
  assert.equal(await waiting, null);
});

test('pairing: a client ID without the stream still signs in', async () => {
  const { bmw, core } = setup();
  bmw.override = (r) => (r.url === AUTH.deviceCodeUrl && r.body.includes('streaming') ? [400, { error: 'invalid_scope' }] : null);
  assert.equal((await core.signIn(CLIENT)).userCode, 'ABCD');
});

test('repair: another account is refused', async () => {
  const { signIn } = setup();
  await assert.rejects(signIn({ gcid: 'someone-else' }), { code: 'other_account' });
});

test('polling: a day of one car stays inside the limit and leaves the reserve', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car();
  core.add(one);
  clock.time = Date.parse('2026-06-02T00:00:00Z');
  bmw.calls = [];
  await clock.advance(24 * HOUR - 1);
  const used = bmw.calls.filter((c) => c.url.startsWith(API.baseUrl)).length;
  assert.ok(used >= 35 && used <= 40, `${used} requests`);
  assert.equal(one.seen.errors.length, 0);
});

test('polling: a restart does not spend a request', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car();
  core.add(one);
  await clock.advance(MINUTE);
  const used = bmw.count('telematicData');
  core.remove(one);
  core.add(one);
  await clock.advance(MINUTE);
  assert.equal(bmw.count('telematicData'), used);
});

test('stream: connects as BMW asks, delivers to the right car, renews before the token ends', async () => {
  const {
    clock, bmw, core, links, signIn, car,
  } = setup();
  bmw.data[VIN2] = {};
  await signIn();
  const one = car();
  const two = car(VIN2);
  core.add(one);
  core.add(two);
  await clock.advance(MINUTE);
  const [link] = links;
  assert.equal(links.length, 1, 'one connection per account');
  assert.equal(link.options.protocol, 'mqtts');
  assert.equal(link.options.username, GCID);
  assert.match(link.options.password, /^id-/);
  link.emit('connect');
  assert.deepEqual(link.topics, [`${GCID}/+`]);
  one.seen.data.length = 0;
  two.seen.data.length = 0;
  link.emit('message', `${GCID}/${VIN}`, JSON.stringify({ vin: VIN, data: { [KEYS.odometer]: entry('5', 'km') } }));
  link.emit('message', `${GCID}/${VIN}`, 'not json');
  assert.equal(one.seen.data.length, 1);
  assert.equal(two.seen.data.length, 0);
  await clock.advance(57 * MINUTE);
  assert.equal(link.ended, true);
  assert.equal(links.length, 2);
  assert.notEqual(links[1].options.password, link.options.password);
});

test('stream: a silent one does not slow polling down', async () => {
  const {
    clock, bmw, core, links, signIn, car,
  } = setup();
  await signIn();
  core.add(car());
  await clock.advance(MINUTE);
  links.at(-1).emit('connect');
  bmw.calls = [];
  await clock.advance(12 * HOUR);
  assert.ok(bmw.count('telematicData') >= 15, `${bmw.count('telematicData')} polls`);
});

test('stream: an odd answer to a token refresh is not the end of it', async () => {
  const {
    clock, bmw, core, links, signIn, car,
  } = setup();
  await signIn();
  core.add(car());
  await clock.advance(MINUTE);
  links.at(-1).emit('connect');
  bmw.override = (r) => (r.url === AUTH.tokenUrl ? [200, {}] : null);
  await clock.advance(2 * HOUR);
  const { length } = links;
  bmw.override = null;
  await clock.advance(2 * HOUR);
  assert.ok(links.length > length);
});

test('polling: a car that keeps failing leaves the other its updates', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  bmw.data[VIN2] = {};
  clock.time = Date.parse('2026-06-02T00:00:00Z');
  const good = car();
  core.add(good);
  core.add(car(VIN2));
  bmw.override = (r) => (r.url.includes(VIN2) ? [500, {}] : null);
  await clock.advance(20 * HOUR);
  const { length } = good.seen.data;
  await clock.advance(4 * HOUR);
  assert.ok(good.seen.data.length > length, 'still read in the evening');
});

test('polling: back soon after an outage of hours', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  clock.time = Date.parse('2026-06-02T00:00:00Z');
  const one = car();
  core.add(one);
  bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [503, {}] : null);
  await clock.advance(7 * HOUR);
  bmw.override = null;
  await clock.advance(HOUR);
  assert.ok(one.seen.data.length > 0);
});

test('polling: a car added when little is left still gets its first data', async () => {
  const {
    clock, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  clock.time = Date.parse('2026-06-02T23:00:00Z');
  const { quota } = core._run(GCID).account;
  while (quota.remaining > 10) quota.take();
  const one = car(VIN, { isNew: true });
  core.add(one);
  await clock.advance(MINUTE);
  assert.equal(one.seen.data.length, 1);
  await clock.advance(30 * MINUTE);
  assert.equal(one.seen.data.length, 1, 'then it waits for the new day');
});

test('switching location on asks BMW again at once', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car();
  core.add(one);
  await clock.advance(MINUTE);
  one.location = true;
  core.settingsChanged(one, { reread: true });
  await clock.advance(1000);
  assert.equal(one.seen.data.length, 2);
  assert.equal(bmw.containers.length, 2);
});

test('a sign-in that ran out while Homey was off is reported once', async () => {
  const {
    clock, bmw, core, events, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  clock.time += 15 * 24 * HOUR;
  bmw.refreshToken = 'gone';
  const one = car();
  const two = car(VIN2);
  core.add(one);
  core.add(two);
  await clock.advance(HOUR);
  assert.equal(events.expired, 1);
  assert.deepEqual([one.seen.expired, two.seen.expired], [1, 1]);
});

test('stream: a rival program does not start a reconnect war', async () => {
  const {
    clock, core, links, signIn, car,
  } = setup();
  await signIn();
  core.add(car());
  await clock.advance(1000);
  for (let i = 0; i < 24 * 60; i += 1) {
    const link = links.at(-1);
    if (!link.ended) {
      link.emit('connect');
      link.emit('close');
    }
    await clock.advance(MINUTE);
  }
  assert.ok(links.length < 40, `${links.length} connections in a day`);
});

test('stream: a refused token is refreshed before the next try', async () => {
  const {
    clock, bmw, core, links, signIn, car,
  } = setup();
  await signIn();
  core.add(car());
  await clock.advance(1000);
  const first = links[0].options.password;
  links[0].emit('error', Object.assign(new Error('refused'), { code: 5 }));
  links[0].emit('close');
  await clock.advance(MINUTE);
  assert.equal(links.length, 2);
  assert.notEqual(links[1].options.password, first);
  assert.equal(links[1].options.password, `id-${bmw.serial}`);
});

test('stream: switched off per car', async () => {
  const {
    clock, core, links, signIn, car,
  } = setup();
  await signIn();
  const one = car(VIN, { live: false });
  core.add(one);
  await clock.advance(MINUTE);
  assert.equal(links.length, 0);
  one.live = true;
  core.settingsChanged(one);
  await clock.advance(1000);
  assert.equal(links.length, 1);
});

test('an expired sign-in stops everything, says so once, and repair resumes', async () => {
  const {
    clock, bmw, core, links, events, signIn, car,
  } = setup();
  await signIn();
  const one = car();
  core.add(one);
  await clock.advance(MINUTE);
  links.at(-1).emit('connect');
  bmw.refreshToken = 'revoked';
  await clock.advance(3 * HOUR);
  assert.equal(events.expired, 1);
  assert.equal(one.seen.expired, 1);
  assert.equal(links.at(-1).ended, true);
  bmw.calls = [];
  await clock.advance(24 * HOUR);
  assert.equal(bmw.calls.length, 0, 'quiet while expired');
  await signIn({ gcid: GCID });
  assert.equal(one.seen.login, 1);
  await clock.advance(MINUTE);
  assert.ok(bmw.count('telematicData') > 0);
});

test('an abandoned pairing leaves no tokens behind', async () => {
  const { core, signIn, store } = setup();
  await signIn();
  core.dropUnused();
  assert.ok(store.get('accounts')[GCID], 'pairing is still open');
  core.release(GCID);
  assert.deepEqual(store.get('accounts'), {});
});

test('live messages: only an object with data for a car', () => {
  assert.equal(parseMessage('g/v', '[]'), null);
  assert.equal(parseMessage('g/v', '{"data":null}'), null);
  assert.equal(parseMessage('g', '{"data":{}}'), null);
  assert.deepEqual(parseMessage(`g/${VIN}`, '{"data":{}}'), { vin: VIN, data: {} });
});

test('the Flow action does not spend a request on data of two minutes old', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car();
  await core.refresh(one);
  const { length } = bmw.calls;
  await core.refresh(one);
  assert.equal(bmw.calls.length, length);
  await clock.advance(3 * 60 * 1000);
  await core.refresh(one);
  assert.equal(bmw.calls.length, length + 1);
});

test('a request that ends after the last car was deleted reports no expired sign-in and keeps no account', async () => {
  const { core, events, signIn } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const { account } = core._run(GCID);
  core.release(GCID);
  await assert.rejects(account.tokens(), { code: 'login_expired' });
  account.quota.take();
  assert.deepEqual(core.accounts(), []);
  assert.equal(events.expired, 0);
});

test('cars added while the first one is being read are read in the same round', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  bmw.data[VIN2] = {};
  core.add(car(VIN, { isNew: true }));
  const polling = core._poll(GCID);
  const second = car(VIN2, { isNew: true });
  core.add(second);
  await polling;
  assert.ok(second.fetchedAt, 'the second car has data');
  const { length } = bmw.calls;
  await clock.advance(1000);
  assert.equal(bmw.calls.length, length, 'and nobody is asked twice');
});

test('restarts with six cars neither spend requests nor leave a car out', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  clock.time = Date.parse('2026-06-02T00:00:00Z');
  const cars = ['1', '2', '3', '4', '5', '6'].map((n) => car(VIN.slice(0, -1) + n));
  for (const { vin } of cars) bmw.data[vin] = {};
  bmw.calls = [];
  for (let restart = 0; restart < 30; restart += 1) {
    for (const one of cars) {
      delete one.fetchedAt;
      core.add(one);
      await clock.advance(50);
    }
    await clock.advance(45 * MINUTE);
    for (const one of cars) core._cars.delete(one);
    core.stop();
    core._stopped = false;
  }
  assert.ok(bmw.count('telematicData') <= 40, `${bmw.count('telematicData')} requests`);
  for (const one of cars) assert.ok(one.seen.data.length >= 4, `${one.seen.data.length} reads`);
});

test('a clock set back does not stop the updates', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  clock.time = Date.parse('2026-06-02T13:00:00Z');
  const one = car();
  core.add(one);
  await clock.advance(HOUR);
  const { length } = one.seen.data;
  clock.time -= 12 * HOUR;
  await core.refresh(one);
  assert.equal(one.seen.data.length, length + 1);
  // the stand-in's timers follow its clock, real ones do not
  core.settingsChanged(one);
  bmw.calls = [];
  await clock.advance(14 * HOUR);
  assert.ok(bmw.count('telematicData') > 3, `${bmw.count('telematicData')} polls`);
});

test('location switched on during a read is asked for right after it', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car();
  core.add(one);
  await clock.advance(MINUTE);
  await clock.advance(HOUR);
  one.fetchedAt = 0;
  let once = true;
  bmw.override = (r) => {
    if (once && r.url.includes('telematicData')) {
      once = false;
      one.location = true;
      core.settingsChanged(one, { reread: true });
    }
    return null;
  };
  await clock.advance(HOUR);
  const { length } = one.seen.data;
  assert.ok(length > 1);
  assert.equal(bmw.containers.length, 2);
});

test('pairing: a confirmation in the last seconds counts', async () => {
  const { clock, bmw, core } = setup();
  bmw.confirmed = false;
  const waiting = core.waitForSignIn(await core.signIn(CLIENT));
  waiting.catch(() => {});
  await clock.advance(299 * 1000);
  bmw.confirmed = true;
  await clock.advance(10 * 1000);
  assert.equal(await waiting, GCID);
});

test('sign-in: a request too soon after another is not a wrong client ID', async () => {
  const { bmw, core } = setup();
  bmw.override = () => [429, {}];
  await assert.rejects(core.signIn(CLIENT), { code: 'http', transient: true });
});

test('a sign-in a car uses is never cleaned up, only given up with the last car', async () => {
  const {
    core, signIn, car, store,
  } = setup();
  await signIn();
  const one = car();
  core.add(one);
  core.release(GCID);
  // Homey stops: the car has not started again when the clean-up runs
  core.remove(one);
  core.dropUnused();
  assert.ok(store.get('accounts')[GCID]);
  core.add(one);
  core.leave(GCID);
  assert.ok(store.get('accounts')[GCID], 'another car of the account');
  core.remove(one);
  core.leave(GCID);
  assert.deepEqual(store.get('accounts'), {});
});

test('polling goes on after an error nobody foresaw', async () => {
  const {
    clock, bmw, core, signIn, car, store,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  core.add(car());
  const { set } = store;
  store.set = () => {
    throw new Error('disk full');
  };
  await clock.advance(HOUR);
  assert.equal(bmw.count('telematicData'), 0);
  store.set = set;
  await clock.advance(HOUR);
  assert.ok(bmw.count('telematicData') > 0);
});

test('a Flow that asks every few minutes cannot use up the day', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car();
  core.add(one);
  clock.time = Date.parse('2026-06-02T00:00:00Z');
  bmw.calls = [];
  const refused = [];
  for (let i = 0; i < 24 * 12; i += 1) {
    await clock.advance(5 * MINUTE);
    if (clock.now() >= Date.parse('2026-06-03T00:00:00Z')) break;
    await core.refresh(one).catch((err) => refused.push(err.code));
  }
  assert.deepEqual([...new Set(refused)], ['quota_kept']);
  assert.equal(one.seen.errors.length, 0);
  assert.ok(core.status()[0].requestsLeft >= 9, `${core.status()[0].requestsLeft} left`);
  const late = one.fetchedAt - Date.parse('2026-06-02T00:00:00Z');
  assert.ok(late > 16 * HOUR, `last data at ${late / HOUR} h`);
});

test('two Flows that ask at the same moment cost one request', async () => {
  const {
    bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car();
  await Promise.all([core.refresh(one), core.refresh(one)]);
  assert.equal(bmw.count('telematicData'), 1);
});

test('stream: a connection that never answers is opened again', async () => {
  const {
    clock, core, links, signIn, car,
  } = setup();
  await signIn();
  core.add(car());
  await clock.advance(MINUTE);
  assert.equal(links.length, 1);
  await clock.advance(3 * MINUTE);
  assert.deepEqual([links.length, links[0].ended], [2, true]);
});

test('an outage does not use up the day, however many cars there are', async () => {
  for (const [count, hours, least] of [[1, 3, 20], [5, 1.25, 5], [10, 3, 2]]) {
    const {
      clock, bmw, core, signIn, car,
    } = setup({ scopes: AUTH.apiScope });
    await signIn();
    clock.time = Date.parse('2026-06-02T00:20:00Z');
    const cars = Array.from({ length: count }, (_, i) => car(`TESTCAR00000000${String(i).padStart(2, '0')}`));
    for (const one of cars) {
      bmw.data[one.vin] = {};
      core.add(one);
    }
    bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [429, {}] : null);
    bmw.calls = [];
    await clock.advance(hours * HOUR);
    const spent = bmw.calls.filter((r) => r.url.startsWith(API.baseUrl)).length;
    assert.ok(spent <= 8, `${count} cars: ${spent} requests during the outage`);
    bmw.override = null;
    await clock.advance((23.5 - hours) * HOUR);
    for (const one of cars) assert.ok(one.seen.data.length >= least, `${count} cars: ${one.seen.data.length} updates`);
  }
});

test('pairing that closes while BMW confirms keeps nothing', async () => {
  const {
    clock, bmw, core, store,
  } = setup();
  let closed = false;
  const { transport } = bmw;
  core._oauth._transport = async (request) => {
    const answer = await transport(request);
    if (request.url === AUTH.tokenUrl) closed = true;
    return answer;
  };
  const waiting = core.waitForSignIn(await core.signIn(CLIENT), { isCancelled: () => closed });
  await clock.advance(6000);
  assert.equal(await waiting, null);
  assert.equal(store.get('accounts'), null);
});

test('repair: a car deleted meanwhile leaves no tokens, and a waiting stream starts at once', async () => {
  const {
    clock, core, links, signIn, car, store,
  } = setup();
  await signIn();
  const one = car();
  core.add(one);
  core.release(GCID);
  await clock.advance(MINUTE);
  for (let i = 0; i < 6; i += 1) {
    links.at(-1).emit('close');
    await clock.advance(MINUTE * 2 ** i);
  }
  links.at(-1).emit('close');
  const { length } = links;
  await signIn({ gcid: GCID });
  assert.equal(links.length, length + 1);
  core.remove(one);
  core.leave(GCID);
  assert.equal(await signIn({ gcid: GCID }), null);
  assert.deepEqual(store.get('accounts'), {});
});

test('stream: after a day of renewals one drop is mended in a minute', async () => {
  const {
    clock, core, links, signIn, car,
  } = setup();
  await signIn();
  core.add(car());
  await clock.advance(MINUTE);
  for (let i = 0; i < 4; i += 1) {
    links.at(-1).emit('close');
    await clock.advance(MINUTE * 2 ** i);
  }
  links.at(-1).emit('connect');
  const renewing = links.length;
  while (links.length === renewing) await clock.advance(MINUTE);
  links.at(-1).emit('connect');
  const { length } = links;
  links.at(-1).emit('close');
  await clock.advance(MINUTE);
  assert.equal(links.length, length + 1);
});

test('what pairing could not read about a car is read later, once', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  bmw.override = (r) => (r.url.endsWith('/basicData') ? [500, {}] : null);
  const [found] = await core.vehicles(GCID);
  assert.deepEqual([found.basic, found.name], [null, 'BMW/MINI (0001)']);
  bmw.override = null;
  const seen = [];
  core.add(car(VIN, { needsBasics: true, onBasics: (basic) => seen.push(basic.driveTrain) }));
  bmw.calls = [];
  await clock.advance(5 * HOUR);
  assert.deepEqual([seen, bmw.count('basicData')], [['CONV'], 1]);
});

test('when BMW is down one car asks, not all of them, and a car that fails goes last', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  clock.time = Date.parse('2026-06-02T00:20:00Z');
  const cars = [1, 2, 3].map((n) => car(`TESTCAR000000000${n}`));
  for (const one of cars) {
    bmw.data[one.vin] = {};
    core.add(one);
  }
  await clock.advance(MINUTE);
  await clock.advance(core._run(GCID).account.quota.pollEveryMs(3) - 2 * MINUTE);
  cars.forEach((one) => one.seen.data.splice(0));
  bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [503, {}] : null);
  bmw.calls = [];
  await clock.advance(5 * MINUTE);
  assert.equal(bmw.count('telematicData'), 1);
  // now only the first car's data is broken: the two others are read first
  bmw.override = (r) => (r.url.includes(cars[0].vin) ? [503, {}] : null);
  bmw.calls = [];
  await clock.advance(11 * MINUTE);
  assert.deepEqual(cars.map((one) => one.seen.data.length), [0, 1, 1]);
  assert.match(bmw.calls.at(-1).url, new RegExp(cars[0].vin));
  // the good answers count: the next try is after 20 minutes, not 40
  bmw.override = null;
  await clock.advance(21 * MINUTE);
  assert.equal(cars[0].seen.data.length, 1);
});

test('nothing starts again after the app stopped', async () => {
  const {
    clock, bmw, core, links, signIn, car,
  } = setup();
  await signIn();
  const one = car();
  const two = car(VIN2);
  core.add(one);
  core.add(two);
  await clock.advance(MINUTE);
  core.stop();
  const before = [links.length, bmw.calls.length];
  core.remove(one);
  await clock.advance(5 * HOUR);
  assert.deepEqual([links.length, bmw.calls.length], before);
});

test('a Flow that updates the only car every hour is never refused', async () => {
  const {
    clock, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car();
  core.add(one);
  clock.time = Date.parse('2026-06-02T00:00:00Z');
  for (let hour = 0; hour < 24; hour += 1) {
    await clock.advance(HOUR);
    await core.refresh(one);
  }
});

test('new cars do not wait for each other when one fails', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const cars = [1, 2, 3].map((n) => car(`TESTCAR000000000${n}`, { isNew: true }));
  bmw.override = (r) => (r.url.includes(cars[0].vin) ? [500, {}] : null);
  for (const one of cars) {
    bmw.data[one.vin] = {};
    core.add(one);
  }
  await clock.advance(MINUTE);
  assert.deepEqual(cars.map((one) => one.seen.data.length), [0, 1, 1]);
  bmw.override = null;
  await clock.advance(10 * MINUTE);
  assert.equal(cars[0].seen.data.length, 1);
});

test('a hiccup long after an outage is tried again after ten minutes', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  clock.time = Date.parse('2026-06-02T00:20:00Z');
  bmw.data[VIN2] = {};
  const one = car();
  core.add(one);
  core.add(car(VIN2));
  bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [503, {}] : null);
  await clock.advance(35 * MINUTE);
  bmw.override = null;
  await clock.advance(5 * HOUR);
  bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [503, {}] : null);
  one.seen.errors.splice(0);
  while (one.seen.errors.length === 0) await clock.advance(MINUTE);
  bmw.override = null;
  const { length } = one.seen.data;
  await clock.advance(11 * MINUTE);
  assert.equal(one.seen.data.length, length + 1);
});

test('tyres are asked for once a week, a charge until BMW knows it, and neither harms the car\'s data', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const seen = { tyres: 0, charges: 0 };
  const one = car();
  Object.assign(one, {
    onTyres: () => {
      seen.tyres += 1;
    },
    onCharges: () => {
      seen.charges += 1;
      if (seen.charges === 2) one.chargedAt = null;
    },
  });
  let broken = true;
  bmw.override = (r) => {
    if (r.url.includes('TyreDiagnosis')) return broken ? [500, {}] : [200, {}];
    return r.url.includes('chargingHistory') ? [200, { data: [] }] : null;
  };
  core.add(one);
  await clock.advance(12 * HOUR);
  assert.deepEqual([bmw.count('TyreDiagnosis'), seen.tyres, one.seen.errors.length], [1, 0, 0], 'a failure waits a day');
  broken = false;
  await clock.advance(24 * HOUR);
  assert.equal(seen.tyres, 1);
  await clock.advance(5 * 24 * HOUR);
  assert.equal(seen.tyres, 1);
  await clock.advance(3 * 24 * HOUR);
  assert.equal(seen.tyres, 2);

  one.chargedAt = clock.time;
  clock.time += 3 * MINUTE;
  await core.refresh(one);
  assert.equal(bmw.count('chargingHistory'), 0, 'too soon after the charge');
  await clock.advance(6 * HOUR);
  assert.equal(seen.charges, 2);
  const asked = new URL(bmw.calls.find((r) => r.url.includes('chargingHistory')).url).searchParams;
  assert.ok(Date.parse(asked.get('from')) < Date.parse(asked.get('to')));
  // BMW never has it: a few questions, not one with every round
  const before = seen.charges;
  const counted = [];
  one.onAsked = ({ times }) => counted.push(times);
  one.chargedAt = clock.time;
  await clock.advance(48 * HOUR);
  assert.deepEqual([one.chargedAt, seen.charges - before, counted], [null, 4, [1, 2, 3, 4]]);

  // a Flow and a round at the same moment share one answer, and the status page knows how BMW does
  const polls = () => bmw.count('telematicData');
  clock.time += 6 * HOUR;
  const asked2 = polls();
  await Promise.all([core.refresh(one), core._poll(one.gcid)]);
  assert.equal(polls() - asked2, 1);
  assert.equal(core.status()[0].problem, null);
  const { time } = clock;
  bmw.override = (r) => (r.url.includes('telematicData') ? [503, {}] : null);
  await clock.advance(3 * HOUR);
  const { code, since } = core.status()[0].problem;
  assert.ok(code === 'http' && since > time && since < time + 2 * HOUR, 'since the first failure');
});

test('no extra questions when the day\'s requests run low', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const { quota } = core._run(GCID).account;
  while (quota.remaining > 15) quota.take();
  const one = car();
  Object.assign(one, { onTyres: () => {}, onCharges: () => {}, isNew: true });
  core.add(one);
  while (quota.remaining > 12) quota.take();
  await clock.advance(MINUTE);
  assert.deepEqual([one.seen.data.length, bmw.count('TyreDiagnosis')], [1, 0]);
});

test('removing the last car and adding it again the same day does not forget the day\'s requests', async () => {
  const {
    clock, core, store, signIn, car,
  } = setup();
  await signIn();
  const one = car();
  core.add(one);
  await clock.advance(MINUTE);
  const { used } = core._run(GCID).account.quota;
  assert.ok(used > 0);
  core.remove(one);
  core.release(GCID);
  core.leave(GCID);
  assert.deepEqual(store.get('accounts'), {});
  assert.ok(!JSON.stringify(store.get('counts')).includes(GCID));
  await signIn();
  assert.equal(core._run(GCID).account.quota.used, used);
});

test('stream: a subscription BMW refuses is no connection, and a clock that was weeks ahead makes no reconnect storm', async () => {
  const {
    clock, core, links, signIn, car,
  } = setup();
  await signIn();
  core.add(car());
  await clock.advance(1000);
  links[0].subscribe = (topic, options, done) => done(null, [{ topic, qos: 128 }]);
  links[0].emit('connect');
  assert.equal(core.status()[0].streaming, false);

  const ahead = setup();
  ahead.clock.time += 400 * 24 * HOUR;
  await ahead.signIn();
  ahead.clock.time -= 400 * 24 * HOUR;
  ahead.core.add(ahead.car());
  for (let minute = 0; minute < 120; minute += 1) {
    await ahead.clock.advance(MINUTE);
    if (!ahead.links.at(-1).ended && ahead.links.at(-1).topics.length === 0) ahead.links.at(-1).emit('connect');
  }
  assert.ok(ahead.links.length > 0 && ahead.links.length <= 5, `${ahead.links.length} connections in two hours`);
});

test('the details of a charge from over a day ago are not asked for any more', async () => {
  const {
    clock, bmw, core, signIn, car,
  } = setup({ scopes: AUTH.apiScope });
  await signIn();
  const one = car(VIN, { chargedAt: clock.time - 25 * HOUR, onCharges: () => {} });
  core.add(one);
  await clock.advance(2 * HOUR);
  assert.deepEqual([bmw.count('chargingHistory'), one.chargedAt], [0, null]);
});

test('after a night without internet live updates are back with the first answer, and the status page claims nothing before it', async () => {
  const {
    clock, bmw, core, links, signIn, car,
  } = setup();
  await signIn();
  core.add(car());
  assert.equal(core.status()[0].answered, false);
  await clock.advance(1000);
  links.at(-1).emit('connect');
  await clock.advance(MINUTE);
  assert.deepEqual([core.status()[0].answered, core.status()[0].streaming], [true, true]);
  bmw.override = () => {
    throw new CarDataError(CODES.NETWORK, 'no internet', { transient: true });
  };
  for (let minute = 0; minute < 9 * 60; minute += 1) {
    if (!links.at(-1).ended) links.at(-1).emit('close');
    await clock.advance(MINUTE);
  }
  assert.ok(core.status()[0].problem);
  bmw.override = null;
  const polled = () => core.status()[0].problem === null;
  for (let minute = 0; minute < 120 && !polled(); minute += 1) {
    if (!links.at(-1).ended) links.at(-1).emit('close');
    await clock.advance(MINUTE);
  }
  assert.ok(polled());
  await clock.advance(MINUTE);
  assert.equal(links.at(-1).ended, false);
  links.at(-1).emit('connect');
  assert.equal(core.status()[0].streaming, true);
});

test('two BMW accounts side by side keep their cars, requests and live messages apart', async () => {
  const clock = new Clock();
  const fakes = [new FakeBmw(clock), new FakeBmw(clock, { gcid: 'second-account', name: 'b' })];
  let [signingIn] = fakes;
  fakes[1].mappings = [{ vin: VIN2, mappingType: 'PRIMARY' }];
  fakes[1].data = { [VIN2]: {} };
  const mine = (request) => fakes.find((bmw) => [`Bearer ${bmw.accessToken}`, bmw.refreshToken].includes(
    (request.headers || {}).Authorization || new URLSearchParams(request.body).get('refresh_token'),
  ));
  const links = [];
  const core = new Core({
    settings: settings(),
    transport: (request) => (mine(request) || signingIn).transport(request),
    connect: (options) => {
      links.push(new FakeMqtt(options));
      return links.at(-1);
    },
    now: clock.now,
    timers: clock.timers,
    onLoginExpired: () => assert.fail('no login expired'),
  });
  const seen = {};
  for (const [bmw, vin] of [[fakes[0], VIN], [fakes[1], VIN2]]) {
    signingIn = bmw;
    const waiting = core.waitForSignIn(await core.signIn(CLIENT));
    await clock.advance(6000);
    assert.equal(await waiting, bmw.gcid);
    seen[vin] = [];
    core.add({
      vin, gcid: bmw.gcid, live: true, onData: (data) => seen[vin].push(data), onError: (err) => assert.fail(err), onLoginExpired() {}, onLogin() {},
    });
  }
  await clock.advance(24 * HOUR);
  assert.equal(core.status().length, 2);
  for (const [bmw, own, other] of [[fakes[0], VIN, VIN2], [fakes[1], VIN2, VIN]]) {
    assert.ok(bmw.count(own) > 20 && bmw.count(own) <= API.dailyLimit, `${bmw.count(own)}`);
    assert.equal(bmw.count(other), 0);
    assert.ok(seen[own].length > 20);
  }
});

test('a connection that closes after the last car is gone stays closed', async () => {
  const {
    clock, core, links, signIn, car,
  } = setup();
  await signIn();
  const one = car();
  core.add(one);
  await clock.advance(MINUTE);
  const opened = links.length;
  assert.ok(opened > 0);
  core.remove(one);
  links.at(-1).emit('close');
  await clock.advance(3 * HOUR);
  assert.equal(links.length, opened);
});
