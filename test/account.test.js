'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { Account, CONTAINER_PREFIX } = require('../lib/account');
const {
  ALL_KEYS, API, AUTH, LOCATION_KEYS,
} = require('../lib/contract');
const { OAuth } = require('../lib/oauth');
const { Quota, RESERVE } = require('../lib/quota');
const {
  Clock, FakeBmw, CLIENT, VIN, START, HOUR, entry,
} = require('./helpers');

async function signedIn({ wantsLocation } = {}) {
  const clock = new Clock();
  const bmw = new FakeBmw(clock);
  const oauth = new OAuth({ transport: bmw.transport, now: clock.now });
  let record = null;
  const events = { expired: 0 };
  const account = new Account({
    oauth,
    wantsLocation,
    transport: bmw.transport,
    now: clock.now,
    store: {
      get: () => record,
      set: (value) => {
        record = value;
      },
    },
    onExpired: () => {
      events.expired += 1;
    },
  });
  const flow = await oauth.start(CLIENT);
  account.adopt(CLIENT, (await oauth.poll(flow)).tokens);
  bmw.calls = [];
  return {
    clock, bmw, oauth, account, events, record: () => record,
  };
}

test('sign-in: PKCE, BMW\'s fixed values, and a link on BMW\'s domain only', async () => {
  const clock = new Clock();
  const bmw = new FakeBmw(clock);
  const oauth = new OAuth({ transport: bmw.transport, now: clock.now });
  const flow = await oauth.start(` ${CLIENT} `);
  const sent = new URLSearchParams(bmw.calls[0].body);
  assert.equal(sent.get('code_challenge_method'), 'S256');
  assert.equal(sent.get('response_type'), 'device_code');
  assert.equal(sent.get('scope'), 'authenticate_user openid cardata:api:read cardata:streaming:read');
  assert.notEqual(sent.get('code_challenge'), flow.verifier);
  assert.equal(flow.url, 'https://customer.bmwgroup.com/oneid/link?user_code=ABCD');
  await assert.rejects(oauth.start('nonsense'), { code: 'bad_client_id' });
  for (const link of ['http://customer.bmwgroup.com/', 'https://bmwgroup.com.example/', 'javascript:alert(1)', undefined]) { // eslint-disable-line no-script-url
    assert.throws(() => OAuth.signInUrl(link, 'X'), { code: 'bad_response' }, String(link));
  }
});

test('sign-in: every polling answer', async () => {
  const clock = new Clock();
  const bmw = new FakeBmw(clock);
  const oauth = new OAuth({ transport: bmw.transport, now: clock.now });
  const flow = await oauth.start(CLIENT);
  const answer = (status, error) => {
    bmw.override = () => [status, { error }];
    return oauth.poll(flow);
  };
  assert.deepEqual(await answer(403, 'authorization_pending'), { pending: true, slowDown: false });
  assert.deepEqual(await answer(400, 'slow_down'), { pending: true, slowDown: true });
  await assert.rejects(answer(403, 'access_denied'), { code: 'access_denied' });
  await assert.rejects(answer(401, 'expired_token'), { code: 'code_expired' });
  await assert.rejects(answer(401, 'invalid_client'), { code: 'bad_client_id' });
  clock.time += HOUR;
  await assert.rejects(oauth.poll(flow), { code: 'code_expired' });
});

test('refresh: once for many callers, and the rotated token is stored', async () => {
  const {
    clock, bmw, account, record,
  } = await signedIn();
  clock.time += HOUR;
  const all = await Promise.all([account.tokens(), account.tokens(), account.tokens()]);
  assert.equal(bmw.calls.length, 1);
  assert.equal(new Set(all.map((t) => t.accessToken)).size, 1);
  assert.equal(record().tokens.refreshToken, bmw.refreshToken);
  clock.time += HOUR;
  await account.tokens();
  assert.equal(record().tokens.refreshToken, bmw.refreshToken);
});

test('refresh: an outage is not an expired sign-in', async () => {
  const {
    clock, bmw, account, events,
  } = await signedIn();
  clock.time += HOUR;
  bmw.override = () => [503, {}];
  await assert.rejects(account.tokens(), { transient: true });
  assert.equal(account.expired, false);
  bmw.override = null;
  await account.tokens();
  assert.equal(events.expired, 0);
});

test('refresh: refused, or two weeks offline, expires once', async () => {
  const refused = await signedIn();
  refused.clock.time += HOUR;
  refused.bmw.refreshToken = 'another';
  await assert.rejects(refused.account.tokens(), { code: 'login_expired' });
  await assert.rejects(refused.account.tokens(), { code: 'login_expired' });
  assert.equal(refused.events.expired, 1);

  const offline = await signedIn();
  offline.clock.time += AUTH.refreshTokenMs + 1;
  offline.bmw.override = () => [503, {}];
  await assert.rejects(offline.account.tokens(), { code: 'http' });
  assert.equal(offline.account.expired, false, 'no answer is no refusal');
  offline.bmw.override = () => [400, { error: 'something_new' }];
  for (let i = 0; i < 23; i += 1) {
    await assert.rejects(offline.account.tokens(), { code: 'http' });
    await assert.rejects(offline.account.tokens(), { code: 'http' });
    offline.clock.time += HOUR;
  }
  await assert.rejects(offline.account.tokens(), { code: 'login_expired' });

  const wrongClock = await signedIn();
  wrongClock.clock.time += AUTH.refreshTokenMs * 100;
  await wrongClock.account.tokens();
  assert.equal(wrongClock.events.expired, 0, 'BMW decides, not Homey\'s clock');
});

test('container: made once, without the position, then reused', async () => {
  const { bmw, account } = await signedIn();
  bmw.data[VIN] = { 'vehicle.isMoving': entry('false') };
  await account.telematicData(VIN);
  await account.telematicData(VIN);
  assert.equal(bmw.containers.length, 1);
  assert.deepEqual(bmw.containers[0].technicalDescriptors, ALL_KEYS.filter((key) => !LOCATION_KEYS.includes(key)));
  assert.equal(bmw.calls.length, 4, 'list, create, data, data');
});

test('container: the position is asked for only when a car uses it', async () => {
  let wanted = false;
  const { bmw, account } = await signedIn({ wantsLocation: () => wanted });
  await account.telematicData(VIN);
  wanted = true;
  await account.telematicData(VIN);
  assert.deepEqual(bmw.containers.map((c) => c.technicalDescriptors.length), [ALL_KEYS.length - 2, ALL_KEYS.length]);
});

test('container: lists of this app give way only when BMW is full, others never', async () => {
  const { bmw, account } = await signedIn();
  bmw.containers = [
    { containerId: 'MINE', name: `${CONTAINER_PREFIX}old`, state: 'ACTIVE' },
    { containerId: 'OTHER', name: 'home assistant', state: 'ACTIVE' },
  ];
  bmw.override = (r) => (r.method === 'POST' && r.url.endsWith('/containers') && bmw.containers.length === 2 ? [403, { exveErrorId: 'CU-124' }] : null);
  await account.telematicData(VIN);
  assert.equal(bmw.containers.length, 2);
  assert.ok(bmw.containers.some((c) => c.containerId === 'OTHER'));
  assert.ok(!bmw.containers.some((c) => c.containerId === 'MINE'));
});

test('container: made again when it was deleted elsewhere', async () => {
  const { bmw, account } = await signedIn();
  await account.telematicData(VIN);
  bmw.containers = [];
  await account.telematicData(VIN);
  assert.equal(bmw.containers.length, 1);
});

test('a token BMW calls expired is refreshed and the request repeated once', async () => {
  const { bmw, account } = await signedIn();
  bmw.accessToken = 'changed-at-bmw';
  assert.deepEqual(await account.primaryVins(), [VIN]);
  bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [401, { exveErrorId: 'CU-102' }] : null);
  bmw.calls = [];
  await assert.rejects(account.primaryVins(), { code: 'http' });
  assert.equal(bmw.count('/mappings'), 2);
});

test('only cars this account is the main user of; one object or a list', async () => {
  const { bmw, account } = await signedIn();
  bmw.mappings = [{ vin: VIN, mappingType: 'SECONDARY' }];
  assert.deepEqual(await account.primaryVins(), []);
  bmw.mappings = { vin: VIN, mappingType: 'PRIMARY' };
  assert.deepEqual(await account.primaryVins(), [VIN]);
});

test('quota: 50 a day, back at midnight UTC, and BMW\'s own count wins', async () => {
  const { clock, bmw, account } = await signedIn();
  for (let i = 0; i < API.dailyLimit; i += 1) await account.primaryVins();
  await assert.rejects(account.primaryVins(), { code: 'quota' });
  assert.equal(bmw.count('/mappings'), API.dailyLimit, 'the 51st is never sent');
  clock.time = Date.parse('2026-06-02T00:00:01Z');
  await account.primaryVins();
  assert.equal(account.quota.remaining, API.dailyLimit - 1);
  clock.time = Date.parse('2026-06-02T10:00:00Z');
  bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [403, { exveErrorId: 'CU-429' }] : null);
  await assert.rejects(account.primaryVins(), { code: 'quota' });
  assert.equal(account.quota.remaining, 0);
});

test('polling all day fits the limit for any number of cars', () => {
  for (let cars = 1; cars <= 50; cars += 1) {
    let time = Date.parse('2026-06-01T00:00:00Z');
    let record = null;
    const quota = new Quota({
      now: () => time,
      load: () => record,
      save: (value) => {
        record = value;
      },
    });
    let used = 0;
    while (time < Date.parse('2026-06-02T00:00:00Z')) {
      if (quota.canPoll(cars)) for (let i = 0; i < cars; i += 1) used += quota.take() ? 1 : 0;
      time += quota.pollEveryMs(cars);
    }
    assert.ok(used <= API.dailyLimit - RESERVE && (used > 0 || cars > 40), `${cars} cars: ${used}`);
  }
});

test('BMW\'s refusals get their own message', async () => {
  const { bmw, account } = await signedIn();
  for (const [id, code] of [['CU-103', 'no_api_scope'], ['CU-104', 'no_permission'], ['CU-124', 'containers_full'], ['CU-500', 'http']]) {
    bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [403, { exveErrorId: id }] : null);
    await assert.rejects(account.primaryVins(), { code, id });
  }
});

test('a limit reached around midnight does not close the new day', async () => {
  const { clock, bmw, account } = await signedIn();
  clock.time = Date.parse('2026-06-01T23:59:59Z');
  const { transport } = bmw;
  bmw.override = (r) => {
    if (!r.url.startsWith(API.baseUrl)) return null;
    clock.time = Date.parse('2026-06-02T00:20:00Z');
    return [429, { exveErrorId: 'CU-429' }];
  };
  await assert.rejects(account.primaryVins(), { code: 'quota', transient: true });
  assert.equal(account.quota.remaining, API.dailyLimit, 'asked yesterday');
  bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [429, { exveErrorId: 'CU-429' }] : null);
  clock.time = Date.parse('2026-06-03T00:01:00Z');
  await account.tokens();
  await assert.rejects(account.primaryVins(), { code: 'quota', transient: true });
  assert.ok(account.quota.remaining > 0, 'one minute into the day');
  assert.equal(bmw.transport, transport);
});

test('refresh: a refused old token does not undo a sign-in that finished meanwhile', async () => {
  const {
    clock, bmw, oauth, account, events,
  } = await signedIn();
  clock.time += HOUR;
  const fresh = (await oauth.poll(await oauth.start(CLIENT))).tokens;
  bmw.override = (r) => {
    if (!r.url.endsWith('/token')) return null;
    account.adopt(CLIENT, fresh);
    return [401, { error: 'invalid_token' }];
  };
  assert.equal((await account.tokens()).refreshToken, fresh.refreshToken);
  assert.equal(account.expired, false);
  assert.equal(events.expired, 0);
});

test('a 429 without BMW\'s own id is about the pace: tried again, the day stays open', async () => {
  const { bmw, account } = await signedIn();
  bmw.override = (r) => (r.url.startsWith(API.baseUrl) ? [429, {}] : null);
  await assert.rejects(account.primaryVins(), { code: 'http', transient: true });
  assert.equal(account.quota.remaining, API.dailyLimit - 1);
});

test('refresh: only a real refusal ends the sign-in', async () => {
  for (const [status, error, code] of [
    [400, 'temporarily_unavailable', 'http'], [403, 'server_busy', 'http'], [429, 'slow_down', 'http'], [400, 'invalid_grant', 'login_expired'],
  ]) {
    const { clock, bmw, account } = await signedIn();
    clock.time += HOUR;
    bmw.override = () => [status, { error }];
    await assert.rejects(account.tokens(), { code });
    assert.equal(account.expired, code === 'login_expired', error);
  }
});

test('refusals nobody explains: a good answer in between, or tokens that should still work, keep the sign-in', async () => {
  const refuse = async ({ clock, bmw, account }, times) => {
    bmw.override = () => [400, { error: 'something_new' }];
    for (let i = 0; i < times; i += 1) {
      clock.time += HOUR;
      await account.tokens({ force: true }).catch(() => {});
    }
    bmw.override = null;
  };
  const young = await signedIn();
  await refuse(young, 30);
  assert.equal(young.account.expired, false, 'not two weeks old');

  const old = await signedIn();
  await refuse(old, 20);
  await old.account.tokens({ force: true });
  old.clock.time += AUTH.refreshTokenMs;
  await refuse(old, 10);
  assert.equal(old.account.expired, false, 'counted from the last good answer');
});

test('quota: the day is BMW\'s, also while Homey\'s clock is wrong', () => {
  let time = START;
  let stored = { day: '2026-06-01', used: 7 };
  const quota = new Quota({
    now: () => time,
    load: () => stored,
    save: (value) => {
      stored = value;
    },
  });
  assert.equal(quota.used, 7, 'counted by an earlier version');
  quota.take();
  time += 400 * 24 * HOUR;
  quota.take();
  quota.sync(START);
  assert.equal(quota.used, 8);
  assert.equal(quota.resetAt, time + 16 * HOUR);
  time = START;
  quota.sync(START + 1000);
  assert.deepEqual([quota.used, quota.resetAt], [8, START + 16 * HOUR]);
  for (let day = 0; day < 9; day += 1) {
    quota.take();
    time += 24 * HOUR;
  }
  assert.ok(Object.keys(stored.days).length <= 3);
});

test('quota: BMW\'s clock comes with each answer', async () => {
  const { clock, bmw, account } = await signedIn();
  await account.primaryVins();
  const { transport } = bmw;
  account._transport = async (request) => ({ ...await transport(request), date: clock.time - 24 * HOUR });
  await account.primaryVins();
  assert.equal(account.quota.used, 0, 'yesterday, for BMW');
});

test('refresh: tokens that come in after a repair do not replace the newer ones, and scopes BMW leaves out stay', async () => {
  const {
    clock, oauth, account,
  } = await signedIn();
  clock.time += HOUR;
  const { scopes } = await account.tokens();
  assert.ok(scopes.length > 0);
  const { refresh } = oauth;
  oauth.refresh = async (...args) => ({ ...await refresh.apply(oauth, args), scopes: [] });
  clock.time += HOUR;
  assert.deepEqual((await account.tokens()).scopes, scopes);
  clock.time += HOUR;
  const fresh = (await oauth.poll(await oauth.start(CLIENT))).tokens;
  oauth.refresh = async () => {
    account.adopt(CLIENT, fresh);
    return { ...fresh, refreshToken: 'of-the-old-sign-in' };
  };
  assert.equal((await account.tokens({ force: true })).refreshToken, fresh.refreshToken);
  assert.equal((await account.tokens()).refreshToken, fresh.refreshToken, 'and what is kept');
});
