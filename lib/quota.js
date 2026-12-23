'use strict';

const { API } = require('./contract');

/** Calls kept back from automatic polling for pairing, repair and a user's own refresh. */
const RESERVE = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
/** This long after midnight UTC "limit reached" may still be about yesterday, and BMW's clock is not ours. */
const RESET_GRACE_MS = 15 * 60 * 1000;

/** Clocks this close count as equal. */
const SAME_CLOCK_MS = 60 * 1000;
/** Days whose count is kept, for a clock that jumps and comes back. */
const KEPT_DAYS = 3;

/** BMW's limit of 50 requests a day per account, reset at 00:00 UTC by BMW's clock. The count survives a restart. */
class Quota {
  constructor({ load, save, now = Date.now }) {
    this._load = load;
    this._save = save;
    this._clock = now;
    this._ahead = 0;
  }

  /** BMW's time, as far as known: Homey's may be wrong, and then the day would be too. */
  _now() {
    return this._clock() + this._ahead;
  }

  /** The time in BMW's latest answer, or null. */
  sync(date) {
    if (!date) return;
    const ahead = date - this._clock();
    this._ahead = Math.abs(ahead) < SAME_CLOCK_MS ? 0 : ahead;
  }

  /** `{ day: requests }`. */
  _days() {
    const { days, day, used } = this._load() || {};
    // version 0.1.0 kept one day
    return days || (day ? { [day]: used } : {});
  }

  _count(day, used) {
    const { [day]: _, ...others } = this._days();
    this._save({ days: Object.fromEntries([...Object.entries(others).slice(1 - KEPT_DAYS), [day, used]]) });
  }

  _today() {
    return new Date(this._now()).toISOString().slice(0, 10);
  }

  get used() {
    return this._days()[this._today()] || 0;
  }

  get remaining() {
    return Math.max(0, API.dailyLimit - this.used);
  }

  /** Count one request before it is sent: the day it counts for, or null when none is left. */
  take() {
    if (this.remaining === 0) return null;
    const day = this._today();
    this._count(day, this.used + 1);
    return day;
  }

  /** BMW refused a request of `day` for its limit. True when that closes today, false when it was about yesterday. */
  exhaust(day) {
    if (day !== this._today() || this._now() % DAY_MS < RESET_GRACE_MS) return false;
    this._count(day, API.dailyLimit);
    return true;
  }

  /** May automatic polling spend `calls` now? */
  canPoll(calls = 1) {
    return this.remaining - calls >= RESERVE;
  }

  /**
   * May the Flow card spend a request? A Flow that asks every few minutes must leave the cars
   * a round every six hours for the rest of the day, and what signing in or adding a car takes.
   */
  canRefresh(cars) {
    const rounds = Math.ceil((DAY_MS - (this._now() % DAY_MS)) / (6 * 60 * 60 * 1000));
    return this.remaining > Math.min(API.dailyLimit / 2, RESERVE + cars * (rounds - 1));
  }

  /** When BMW starts counting anew, by Homey's clock. */
  get resetAt() {
    return this._clock() + DAY_MS - (this._now() % DAY_MS);
  }

  /** Time until requests count for a new day, with the grace above. */
  get resetMs() {
    return DAY_MS - (this._now() % DAY_MS) + RESET_GRACE_MS;
  }

  /** Time between polls of `cars` cars that spreads what is left over the rest of the day. */
  pollEveryMs(cars) {
    const perDay = Math.floor((API.dailyLimit - RESERVE) / Math.max(1, cars));
    const rounds = Math.floor((this.remaining - RESERVE) / Math.max(1, cars));
    if (perDay < 1 || rounds < 1) return this.resetMs;
    return Math.ceil(Math.max(DAY_MS / perDay, (DAY_MS - (this._now() % DAY_MS)) / rounds) / 60000) * 60000;
  }
}

module.exports = { Quota, RESERVE };
