'use strict';

const crypto = require('crypto');
const { STREAM } = require('./contract');
const { CODES } = require('./errors');
const { parseJson } = require('./http');

const MINUTE = 60 * 1000;
const RENEW_EARLY_MS = 4 * MINUTE;
const STABLE_MS = 10 * MINUTE;
/** A connection that got no further than this is stuck. */
const CONNECT_MS = 2 * MINUTE;
const MAX_WAIT_MS = 60 * MINUTE;

/** `{ vin, data }` of one live message, or null. The shape is not in BMW's docs: see docs/cardata.md. */
function parseMessage(topic, payload) {
  const json = parseJson(String(payload));
  if (!json || typeof json !== 'object' || !json.data || typeof json.data !== 'object') return null;
  const vin = typeof json.vin === 'string' ? json.vin : String(topic).split('/')[1];
  return vin ? { vin, data: json.data } : null;
}

/**
 * BMW's live stream for one account (MQTT over TLS). BMW allows one connection
 * per account and closes it when the hourly ID token ends, so this reconnects
 * just before that, and waits ever longer when connections keep dropping:
 * another program on the same account would otherwise fight it forever.
 */
class Stream {
  constructor({
    connect, tokens, onData, log = () => {}, now = Date.now, timers = { setTimeout, clearTimeout },
  }) {
    Object.assign(this, {
      _connect: connect, _tokens: tokens, _onData: onData, _log: log, _now: now, _timers: timers,
    });
    this._client = null;
    this._timer = null;
    this._drops = 0;
    this._active = false;
    this._run = 0;
    this._refused = false;
    this.connected = false;
  }

  start() {
    if (this._active) return;
    this._active = true;
    this._drops = 0;
    this._start();
  }

  /** BMW can be reached again: no need to sit out the wait after an outage. */
  hurry() {
    if (!this._active || this.connected || this._client || this._drops === 0) return;
    this._drops = 0;
    this._later(0);
  }

  _start() {
    this._open().catch((err) => {
      this._log(`Stream: ${err.message}`);
      this._retry();
    });
  }

  stop() {
    this._active = false;
    this._run += 1;
    this._clear();
  }

  /** `renewing` keeps `connected` as it was: the gap of a planned renewal is seconds, not an outage. */
  _clear({ renewing = false } = {}) {
    if (this._timer) this._timers.clearTimeout(this._timer);
    this._timer = null;
    const client = this._client;
    this._client = null;
    // the handlers below ignore a client that is no longer this one
    if (client) client.end(true);
    if (!renewing) this.connected = false;
  }

  _later(ms) {
    if (this._timer) this._timers.clearTimeout(this._timer);
    this._timer = this._timers.setTimeout(() => {
      // it held until its renewal
      if (this.connected && ms >= STABLE_MS) this._drops = 0;
      this._start();
    }, ms);
  }

  _retry() {
    this._drops += 1;
    this._clear();
    this._later(Math.min(MAX_WAIT_MS, MINUTE * 2 ** (this._drops - 1)));
  }

  async _open() {
    this._clear({ renewing: this.connected });
    this._run += 1;
    const run = this._run;
    let tokens;
    try {
      tokens = await this._tokens({ force: this._refused });
      this._refused = false;
    } catch (err) {
      if (this._run !== run) return;
      this._log(`Stream: no token (${err.message})`);
      if (err.code === CODES.LOGIN_EXPIRED) this.stop();
      else this._retry();
      return;
    }
    if (this._run !== run) return;
    const client = this._connect({
      protocol: 'mqtts',
      host: STREAM.host,
      port: STREAM.port,
      servername: STREAM.host,
      protocolVersion: 4,
      username: tokens.gcid,
      password: tokens.idToken,
      clientId: `homey-${crypto.randomUUID()}`,
      clean: true,
      keepalive: 30,
      reconnectPeriod: 0,
      connectTimeout: 30000,
    });
    this._client = client;
    this._timer = this._timers.setTimeout(() => {
      this._log('Stream: no answer');
      this._retry();
    }, CONNECT_MS);
    let since = null;
    client.on('connect', () => {
      if (this._client !== client) return;
      since = this._now();
      client.subscribe(`${tokens.gcid}/+`, { qos: 0 }, (err, granted) => {
        if (this._client !== client) return;
        if (err || (granted || []).some((g) => g.qos >= 128)) {
          this._log('Stream: subscription refused');
          this._retry();
          return;
        }
        this.connected = true;
        // tokens last an hour; more means that Homey's clock was wrong, and a timer cannot wait for weeks
        this._later(Math.min(MAX_WAIT_MS, Math.max(MINUTE, tokens.expiresAt - this._now() - RENEW_EARLY_MS)));
      });
    });
    client.on('message', (topic, payload) => {
      const message = this._client === client ? parseMessage(topic, payload) : null;
      if (message) this._onData(message.vin, message.data);
    });
    client.on('error', (err) => {
      if (this._client !== client) return;
      // 4 and 5: bad credentials or not authorized (MQTT 3.1.1)
      if ([4, 5].includes(err.code)) this._refused = true;
      this._log(`Stream: ${err.code || err.name}`);
    });
    client.on('close', () => {
      if (this._client !== client) return;
      if (since !== null && this._now() - since >= STABLE_MS) this._drops = 0;
      this._retry();
    });
  }
}

module.exports = { Stream, parseMessage };
