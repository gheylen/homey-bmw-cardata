'use strict';

const crypto = require('crypto');
const { Account } = require('./account');
const { AUTH } = require('./contract');
const { CODES, CarDataError } = require('./errors');
const { OAuth } = require('./oauth');
const { Stream } = require('./stream');

/** After a failure that may pass; doubled each time, until the normal round is sooner. */
const RETRY_MS = 10 * 60 * 1000;
/** Data this fresh is not asked for again: it would only cost one of the day's requests. */
const FRESH_MS = 2 * 60 * 1000;
/** Cars register one by one at a start; planning waits until all have. */
const SETTLE_MS = 10 * 1000;
/** Tyres wear slowly, and asking costs a request. */
const TYRES_MS = 7 * 24 * 60 * 60 * 1000;
/** BMW needs a while to write down a charge; after a day it will not come any more. */
const CHARGE_MS = 10 * 60 * 1000;
/** After these waits, one request each: BMW may take minutes or hours, and each question costs one of the day's 50. */
const CHARGE_TRIES_MS = [CHARGE_MS, 60 * 60 * 1000, 4 * 60 * 60 * 1000, 12 * 60 * 60 * 1000];
const CHARGE_GIVE_UP_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const ACCOUNTS = 'accounts';
/** The day's requests of accounts that were removed: BMW still counts them when the owner adds the car again. */
const COUNTS = 'counts';
/** So that nothing that names the account stays behind. */
const countId = (gcid) => crypto.createHash('sha256').update(gcid).digest('hex').slice(0, 16);

/**
 * Accounts, polling and live streams for every car in the app. A car is
 * `{ vin, gcid, live, location, isNew, needsBasics, onData(data), onBasics(basic), onError(err), onLoginExpired(), onLogin() }`,
 * and if it wants them `{ tyresAt, onTyres(json), chargedAt, onCharges(json) }`: when BMW was last asked, and when a charge ended.
 */
class Core {
  constructor({
    settings, transport, connect, log = () => {}, now = Date.now, timers = { setTimeout, clearTimeout }, onLoginExpired = () => {},
  }) {
    this._settings = settings;
    this._transport = transport;
    this._connect = connect;
    this._log = log;
    this._now = now;
    this._timers = timers;
    this._onLoginExpired = onLoginExpired;
    this._oauth = new OAuth({ transport, now });
    this._runs = new Map();
    this._cars = new Set();
    this._held = new Map();
    this._stopped = false;
  }

  // --- accounts ---------------------------------------------------------

  _all() {
    return this._settings.get(ACCOUNTS) || {};
  }

  _store(gcid) {
    return {
      get: () => this._all()[gcid] || null,
      set: (value) => this._settings.set(ACCOUNTS, { ...this._all(), [gcid]: value }),
    };
  }

  /** The running side of one account: its Account, stream and poll timer. */
  _run(gcid) {
    let run = this._runs.get(gcid);
    if (!run) {
      const account = new Account({
        store: this._store(gcid),
        oauth: this._oauth,
        transport: this._transport,
        now: this._now,
        onExpired: () => this._expired(gcid),
        wantsLocation: () => this._carsOf(gcid).some((car) => car.location),
      });
      const stream = new Stream({
        connect: this._connect,
        now: this._now,
        timers: this._timers,
        log: this._log,
        tokens: (options) => account.tokens(options),
        onData: (vin, data) => this._carsOf(gcid).filter((car) => car.vin === vin && car.live).forEach((car) => car.onData(data)),
      });
      run = {
        account, stream, timer: null, polling: null, settledAt: 0, retryAt: null, failures: 0,
      };
      this._runs.set(gcid, run);
    }
    return run;
  }

  _carsOf(gcid) {
    return [...this._cars].filter((car) => car.gcid === gcid);
  }

  _expired(gcid) {
    const { stream, timer } = this._run(gcid);
    stream.stop();
    if (timer) this._timers.clearTimeout(timer);
    this._carsOf(gcid).forEach((car) => car.onLoginExpired());
    this._onLoginExpired();
  }

  // --- signing in -------------------------------------------------------

  /** Start signing in; asks for the live stream too, unless BMW says this client ID has no such scope. */
  async signIn(clientId) {
    try {
      return await this._oauth.start(clientId);
    } catch (err) {
      if (!['invalid_scope', 'invalid_request'].includes(err.id)) throw err;
      return this._oauth.start(clientId, [AUTH.apiScope]);
    }
  }

  /**
   * Wait until the user confirmed at BMW, then keep the account. `gcid`, set
   * by repair, is the account it must be. `isCancelled` ends the wait: null.
   */
  async waitForSignIn(flow, { gcid = null, isCancelled = () => false } = {}) {
    const pause = (ms) => new Promise((resolve) => {
      this._timers.setTimeout(resolve, ms);
    });
    let wait = flow.intervalMs;
    for (;;) {
      await pause(wait);
      if (isCancelled()) return null;
      let answer;
      try {
        answer = await this._oauth.poll(flow);
      } catch (err) {
        if (!err.transient) throw err;
        continue;
      }
      if (answer.slowDown) wait += 5000;
      if (answer.tokens) {
        const { tokens } = answer;
        if (isCancelled()) return null;
        if (gcid && tokens.gcid !== gcid) throw new CarDataError(CODES.OTHER_ACCOUNT);
        // the car was deleted meanwhile
        if (gcid && this._carsOf(gcid).length === 0) return null;
        if (!tokens.scopes.includes(AUTH.apiScope)) throw new CarDataError(CODES.NO_API_SCOPE);
        const isNew = !this._store(tokens.gcid).get();
        const { [countId(tokens.gcid)]: quota } = this._settings.get(COUNTS) || {};
        if (!gcid) this.hold(tokens.gcid);
        this._run(tokens.gcid).account.adopt(flow.clientId, tokens);
        if (isNew && quota) this._store(tokens.gcid).set({ ...this._store(tokens.gcid).get(), quota });
        if (isNew && this._carsOf(tokens.gcid).length === 0) this._run(tokens.gcid).account.inUse = false;
        this._carsOf(tokens.gcid).forEach((car) => car.onLogin());
        // it may be waiting an hour after refusals that this sign-in ended
        this._run(tokens.gcid).stream.stop();
        this._start(tokens.gcid);
        return tokens.gcid;
      }
    }
  }

  /** `[{ gcid, clientId, signedIn }]`: what pairing and repair can start from. */
  accounts() {
    return Object.entries(this._all()).map(([gcid, { clientId }]) => ({ gcid, clientId, signedIn: !this._run(gcid).account.expired }));
  }

  /** The cars to offer in pairing: `[{ vin, name, basic }]`. */
  async vehicles(gcid, { known = [] } = {}) {
    const { account } = this._run(gcid);
    const vins = (await account.primaryVins()).filter((vin) => !known.includes(vin));
    if (vins.length === 0) throw new CarDataError(CODES.NO_VEHICLES);
    const cars = [];
    for (const vin of vins) {
      let basic = null;
      try {
        basic = await account.basicData(vin);
      } catch (err) {
        // the car asks for it again later
        this._log(`Basic data: ${err.message}`);
      }
      cars.push({ vin, name: basic ? [basic.brand, basic.modelName].filter(Boolean).join(' ') : '', basic });
    }
    // only cars that would otherwise look the same get the end of their VIN
    const twin = ({ name }) => !name || cars.filter((car) => car.name === name).length > 1;
    return cars.map((car) => (twin(car) ? { ...car, name: `${car.name || 'BMW/MINI'} (${car.vin.slice(-4)})` } : car));
  }

  /** Pairing is busy with this account: keep it although no car uses it yet. */
  hold(gcid) {
    this._held.set(gcid, (this._held.get(gcid) || 0) + 1);
  }

  release(gcid) {
    const left = (this._held.get(gcid) || 0) - 1;
    if (left > 0) this._held.set(gcid, left);
    else this._held.delete(gcid);
    this.dropUnused();
  }

  /** The owner deleted the last car of this account. */
  leave(gcid) {
    if (this._carsOf(gcid).length > 0) return;
    this._run(gcid).account.inUse = false;
    this.dropUnused();
  }

  /** Forget sign-ins that no car uses. One that a car ever used goes only through `leave`: a car may be slow to start. */
  dropUnused() {
    const all = this._all();
    const unused = Object.keys(all).filter((gcid) => all[gcid].inUse === false && !this._held.has(gcid) && this._carsOf(gcid).length === 0);
    if (unused.length === 0) return;
    // days gone by count for nothing any more
    const recent = new Date(this._now() - DAY_MS).toISOString().slice(0, 10);
    const counts = Object.entries({ ...this._settings.get(COUNTS), ...Object.fromEntries(unused.map((gcid) => [countId(gcid), all[gcid].quota])) });
    this._settings.set(COUNTS, Object.fromEntries(counts.filter(([, quota]) => quota && Object.keys(quota.days || {}).some((day) => day >= recent))));
    this._settings.set(ACCOUNTS, Object.fromEntries(Object.entries(all).filter(([gcid]) => !unused.includes(gcid))));
    unused.forEach((gcid) => this._runs.delete(gcid));
  }

  // --- cars -------------------------------------------------------------

  add(car) {
    this._cars.add(car);
    const { account } = this._run(car.gcid);
    account.inUse = true;
    if (account.expired) {
      car.onLoginExpired();
      return;
    }
    this._run(car.gcid).settledAt = this._now() + SETTLE_MS;
    // a car without data yet should not wait for the next round
    this._start(car.gcid, { now: car.isNew === true });
  }

  remove(car) {
    this._cars.delete(car);
    const run = this._run(car.gcid);
    if (this._carsOf(car.gcid).length > 0) {
      run.settledAt = this._now() + SETTLE_MS;
      this._start(car.gcid);
      return;
    }
    run.stream.stop();
    if (run.timer) this._timers.clearTimeout(run.timer);
    this._runs.delete(car.gcid);
  }

  /** After a setting changed, a car was added or a sign-in finished. */
  _start(gcid, { now = false } = {}) {
    if (this._stopped) return;
    const { account, stream } = this._run(gcid);
    if (account.canStream && this._carsOf(gcid).some((car) => car.live)) stream.start();
    else stream.stop();
    this._schedule(gcid, { now });
  }

  /** `reread` when the setting asks BMW for something it did not send before. */
  settingsChanged(car, { reread = false } = {}) {
    if (reread) car.reread = true;
    if (!this._run(car.gcid).account.expired) this._start(car.gcid, { now: reread });
  }

  // --- polling ----------------------------------------------------------

  _lastPoll(gcid) {
    const { lastPoll = 0 } = this._store(gcid).get() || {};
    // a stamp from the future, after the clock was set back, would stop polling
    return lastPoll > this._now() ? 0 : lastPoll;
  }

  /**
   * Plan the next round. The live stream does not slow polling down: BMW cannot
   * stream every value, and a connected stream may well have nothing selected.
   */
  _schedule(gcid, { now = false } = {}) {
    if (this._stopped) return;
    const run = this._run(gcid);
    if (run.timer) this._timers.clearTimeout(run.timer);
    run.timer = null;
    const cars = this._carsOf(gcid);
    if (cars.length === 0 || run.account.expired) return;
    const { quota } = run.account;
    const time = this._now();
    let delay = quota.resetMs;
    if (quota.canPoll(cars.length)) {
      const every = quota.pollEveryMs(cars.length);
      delay = Math.max(0, Math.min(every, this._lastPoll(gcid) + every - time));
    }
    if (run.retryAt && quota.remaining > 0) delay = Math.min(delay, Math.max(0, run.retryAt - time));
    delay = Math.max(delay, Math.min(SETTLE_MS, run.settledAt - time));
    if (now || cars.some((car) => car.reread)) delay = 0;
    run.timer = this._timers.setTimeout(() => {
      this._poll(gcid).catch((err) => {
        this._log(`Poll: ${err.message}`);
        // whatever went wrong, polling goes on
        if (run.timer) this._timers.clearTimeout(run.timer);
        run.timer = this._timers.setTimeout(() => this._schedule(gcid), RETRY_MS);
      });
    }, delay);
  }

  async _poll(gcid) {
    const run = this._run(gcid);
    if (run.polling) return run.polling;
    run.polling = this._pollCars(run, gcid).finally(() => {
      run.polling = null;
    });
    return run.polling;
  }

  /** One round: every car when that is due, otherwise only new cars and those a failure left behind. */
  async _pollCars(run, gcid) {
    const { account } = run;
    const { quota } = account;
    const count = this._carsOf(gcid).length;
    const isNew = (car) => car.isNew && !car.fetchedAt && !car.failures;
    const all = quota.canPoll(count) && this._now() >= this._lastPoll(gcid) + quota.pollEveryMs(count);
    const store = this._store(gcid);
    if (all) {
      store.set({ ...store.get(), lastPoll: this._now() });
      for (const car of this._carsOf(gcid)) car.due = true;
    }
    run.retryAt = null;
    let failed = null;
    const asked = new Set();
    for (;;) {
      // looked up each time: pairing adds several cars while the first one is being read. A car that keeps failing comes last
      const [car] = this._carsOf(gcid).filter((one) => !asked.has(one) && (one.due || isNew(one) || one.reread))
        .sort((a, b) => (a.failures || 0) - (b.failures || 0));
      if (!car) break;
      asked.add(car);
      // a Flow is asking right now
      if (car.asking) await car.asking.catch(() => {});
      if (!car.reread && this._isFresh(car)) {
        car.due = false;
        continue;
      }
      try {
        await this._fetch(account, car);
        run.failures = 0;
      } catch (err) {
        const first = isNew(car);
        car.onError(err);
        if (err.code === CODES.LOGIN_EXPIRED) return;
        car.failures = (car.failures || 0) + 1;
        car.due = err.transient;
        if (err.transient) failed = car;
        // most likely all of BMW: the other cars would only spend requests on the same answer. Someone waits for a new car
        if (err.transient && !first) break;
      }
    }
    if (failed) this._later(run, gcid, failed);
    this._schedule(gcid);
  }

  /** Try again after a failure that may pass, ever later, until the normal round is sooner. */
  _later(run, gcid, car) {
    const { quota } = run.account;
    run.failures += 1;
    const wait = RETRY_MS * 2 ** (Math.max(run.failures, car.failures) - 1);
    const cars = this._carsOf(gcid);
    const affordable = quota.canPoll(1) || car.isNew;
    if (wait < quota.pollEveryMs(cars.length) && affordable) run.retryAt = this._now() + wait;
    else cars.forEach((one) => Object.assign(one, { due: false }));
  }

  /** The Flow action: ask BMW now, also out of the reserve kept back from polling. */
  async refresh(car) {
    const { account, polling } = this._run(car.gcid);
    if (polling) await polling;
    if (this._isFresh(car)) return;
    if (!account.quota.canRefresh(this._carsOf(car.gcid).length)) throw new CarDataError(CODES.QUOTA_KEPT);
    // several Flows may ask at the same moment
    if (!car.asking) {
      car.asking = this._fetch(account, car).finally(() => {
        car.asking = null;
      });
    }
    await car.asking;
    if (this._carsOf(car.gcid).length !== 1) return;
    // this was the round: another one soon after would only cost a request
    const store = this._store(car.gcid);
    if (store.get()) store.set({ ...store.get(), lastPoll: this._now() });
    this._schedule(car.gcid);
  }

  /** A stamp from the future, after the clock was set back, is not fresh. */
  _isFresh(car) {
    const age = this._now() - (car.fetchedAt || 0);
    return age >= 0 && age < FRESH_MS;
  }

  async _fetch(account, car) {
    // before asking: a setting that changes during the request needs another one
    car.reread = false;
    const data = await this._heard(car.gcid, account.telematicData(car.vin));
    Object.assign(car, { fetchedAt: this._now(), failures: 0, due: false });
    await car.onData(data, { polled: true });
    if (car.needsBasics) await this._basics(account, car);
    await this._tyres(account, car);
    await this._charges(account, car);
  }

  /** Remember, for the status page, since when BMW fails in a way that may pass. */
  async _heard(gcid, request) {
    const run = this._run(gcid);
    try {
      const data = await request;
      if (run.problem) run.stream.hurry();
      Object.assign(run, { problem: null, answered: true });
      return data;
    } catch (err) {
      if (err.transient) run.problem = { code: err.code, since: run.problem ? run.problem.since : this._now() };
      throw err;
    }
  }

  /** What pairing could not read about the car; once per start, for it costs a request. */
  async _basics(account, car) {
    car.needsBasics = false;
    try {
      await car.onBasics(await account.basicData(car.vin));
    } catch (err) {
      this._log(`Basic data: ${err.message}`);
    }
  }

  /** Something extra: only from what polling may spend, and never a reason to call the car's data late. */
  async _extra(account, car, what, ask) {
    if (!account.quota.canPoll(this._carsOf(car.gcid).length + 1)) return;
    try {
      await ask();
    } catch (err) {
      this._log(`${what}: ${err.message}`);
    }
  }

  async _tyres(account, car) {
    const age = this._now() - Math.max(car.tyresAt || 0, car.tyresTriedAt ? car.tyresTriedAt + DAY_MS - TYRES_MS : 0);
    if (!car.onTyres || (age >= 0 && age < TYRES_MS)) return;
    await this._extra(account, car, 'Tyres', async () => {
      car.tyresTriedAt = this._now();
      const json = await account.tyres(car.vin);
      car.tyresAt = this._now();
      await car.onTyres(json);
    });
  }

  /** The details of a charge that ended, asked for with each round until they are there. */
  async _charges(account, car) {
    const age = this._now() - (car.chargedAt || 0);
    if (!car.chargedAt) return;
    // counted per charge
    if (!car.asked || car.asked.chargedAt !== car.chargedAt) car.asked = { chargedAt: car.chargedAt, times: 0 };
    const wait = CHARGE_TRIES_MS[car.asked.times];
    if (wait && age < wait) return;
    if (!wait || age > CHARGE_GIVE_UP_MS) {
      car.chargedAt = null;
      return;
    }
    await this._extra(account, car, 'Charges', async () => {
      car.asked.times += 1;
      if (car.onAsked) car.onAsked(car.asked);
      await car.onCharges(await account.charges(car.vin, car.chargedAt - 2 * DAY_MS, this._now()));
    });
  }

  isExpired(gcid) {
    return this._run(gcid).account.expired;
  }

  canStream(gcid) {
    return this._run(gcid).account.canStream;
  }

  /** Secret-free facts for the settings page, for the accounts that cars use. */
  status() {
    return Object.keys(this._all()).filter((gcid) => this._carsOf(gcid).length > 0).map((gcid) => {
      const {
        account, stream, problem = null, answered = false,
      } = this._run(gcid);
      return {
        problem,
        answered,
        signedIn: !account.expired,
        canStream: account.canStream,
        streaming: stream.connected,
        requestsLeft: account.quota.remaining,
        resetAt: account.quota.resetAt,
        lastPoll: this._lastPoll(gcid) || null,
      };
    });
  }

  stop() {
    this._stopped = true;
    for (const { stream, timer } of this._runs.values()) {
      stream.stop();
      if (timer) this._timers.clearTimeout(timer);
    }
  }
}

module.exports = { Core };
