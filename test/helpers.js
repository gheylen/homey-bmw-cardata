'use strict';

const { EventEmitter } = require('node:events');
const { AUTH } = require('../lib/contract');

/** Made up, and not a valid BMW VIN: the check is on shape only. */
const VIN = 'TESTCAR0000000001';
const VIN2 = 'TESTCAR0000000002';
const GCID = '00000000-0000-4000-8000-000000000001';
const CLIENT = '00000000-0000-4000-8000-00000000000c';
const START = Date.parse('2026-06-01T08:00:00Z');
const HOUR = 3600 * 1000;

/** Virtual time: `advance` runs due timers in order and lets promises settle in between. */
class Clock {
  constructor(now = START) {
    this.time = now;
    this._timers = new Map();
    this._id = 0;
    this.now = () => this.time;
    this.timers = {
      setTimeout: (fn, ms) => {
        this._id += 1;
        // as Node does: a wait too long for it is no wait at all
        this._timers.set(this._id, { fn, at: this.time + (ms > 2 ** 31 - 1 ? 1 : ms) });
        return this._id;
      },
      clearTimeout: (id) => this._timers.delete(id),
    };
  }

  static async settle() {
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  async advance(ms) {
    const end = this.time + ms;
    await Clock.settle();
    for (;;) {
      const [next] = [...this._timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at);
      if (!next) break;
      this._timers.delete(next[0]);
      this.time = Math.max(this.time, next[1].at);
      next[1].fn();
      await Clock.settle();
    }
    this.time = end;
  }
}

/** BMW, as far as this app can tell: sign-in, tokens that rotate, containers and data. */
class FakeBmw {
  constructor(clock, { gcid = GCID, name = '' } = {}) {
    Object.assign(this, { clock, gcid, name });
    this.calls = [];
    this.confirmed = true;
    this.scopes = `${AUTH.apiScope} ${AUTH.streamScope}`;
    this.refreshToken = 'refresh-0';
    this.accessToken = 'access-0';
    this.serial = 0;
    this.containers = [];
    this.mappings = [{ vin: VIN, mappingType: 'PRIMARY' }];
    this.data = { [VIN]: {} };
    this.override = null;
    this.transport = (request) => this._answer(request);
  }

  _tokens() {
    this.serial += 1;
    this.refreshToken = `refresh-${this.name}${this.serial}`;
    this.accessToken = `access-${this.name}${this.serial}`;
    return {
      access_token: this.accessToken,
      refresh_token: this.refreshToken,
      id_token: `id-${this.serial}`,
      expires_in: 3600,
      token_type: 'Bearer',
      scope: `authenticate_user openid ${this.scopes}`,
      gcid: this.gcid,
    };
  }

  count(path) {
    return this.calls.filter((c) => c.url.includes(path)).length;
  }

  async _answer(request) {
    this.calls.push(Object.assign(request, { at: this.clock.now() }));
    const reply = (status, json) => ({ status, body: json === undefined ? '' : JSON.stringify(json), date: this.clock.now() });
    const special = this.override && this.override(request);
    if (special) return reply(...special);
    const { pathname, searchParams } = new URL(request.url);
    if (request.url === AUTH.deviceCodeUrl) {
      return reply(200, {
        device_code: 'device', user_code: 'ABCD', verification_uri: 'https://customer.bmwgroup.com/oneid/link', expires_in: 300, interval: 5,
      });
    }
    if (request.url === AUTH.tokenUrl) {
      const fields = new URLSearchParams(request.body);
      if (fields.get('grant_type') === 'refresh_token') {
        return fields.get('refresh_token') === this.refreshToken ? reply(200, this._tokens()) : reply(401, { error: 'invalid_token' });
      }
      return this.confirmed ? reply(200, this._tokens()) : reply(403, { error: 'authorization_pending' });
    }
    if (request.headers.Authorization !== `Bearer ${this.accessToken}`) return reply(403, { exveErrorId: 'CU-127', exveErrorMsg: 'invalid_token' });
    if (pathname === '/customers/vehicles/mappings') return reply(200, this.mappings);
    if (pathname === '/customers/containers') {
      if (request.method === 'GET') return reply(200, { containers: this.containers });
      const container = { ...JSON.parse(request.body), containerId: `C${this.containers.length}`, state: 'ACTIVE' };
      this.containers.push(container);
      return reply(201, container);
    }
    if (request.method === 'DELETE') {
      this.containers = this.containers.filter((c) => !pathname.endsWith(c.containerId));
      return reply(204);
    }
    if (pathname.endsWith('/basicData')) return reply(200, { brand: 'MINI', modelName: 'Cooper S', driveTrain: 'CONV' });
    const known = this.containers.some((c) => c.containerId === searchParams.get('containerId'));
    return known ? reply(200, { telematicData: this.data[pathname.split('/')[3]] }) : reply(403, { exveErrorId: 'CU-105' });
  }
}

class FakeMqtt extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.topics = [];
    this.ended = false;
  }

  subscribe(topic, options, done) {
    this.topics.push(topic);
    done(null, [{ topic, qos: 0 }]);
  }

  end() {
    this.ended = true;
  }
}

function settings() {
  const values = new Map();
  return {
    get: (key) => (values.has(key) ? structuredClone(values.get(key)) : null),
    set: (key, value) => {
      values.set(key, structuredClone(value));
    },
  };
}

const entry = (value, unit = '', at = START) => ({ value, unit, timestamp: new Date(at).toISOString() });

module.exports = {
  VIN, VIN2, GCID, CLIENT, START, HOUR, Clock, FakeBmw, FakeMqtt, settings, entry,
};
