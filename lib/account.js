'use strict';

const crypto = require('crypto');
const {
  API, ENDPOINTS, ERROR_IDS, ALL_KEYS, LOCATION_KEYS, AUTH,
} = require('./contract');
const { CODES, CarDataError } = require('./errors');
const { parseJson } = require('./http');
const { Quota } = require('./quota');

const VIN = /^[A-HJ-NPR-Z0-9]{17}$/;
const EARLY_MS = 5 * 60 * 1000;
/** A refusal BMW does not explain ends a sign-in only after so many, each this long after the one before. */
const REFUSALS = 24;
const REFUSAL_MS = 55 * 60 * 1000;
const CONTAINER_PREFIX = 'homey-cardata-';
const KEYS_WITHOUT_LOCATION = ALL_KEYS.filter((key) => !LOCATION_KEYS.includes(key));
/** Changes with the list of keys, so a new app version that reads more asks BMW for more. */
const containerName = (keys) => `${CONTAINER_PREFIX}${crypto.createHash('sha256').update(keys.join('\n')).digest('hex').slice(0, 10)}`;

/**
 * One BMW account: its tokens, its daily quota and its container. `store` is
 * `{ get(), set(value) }` for the account's saved record.
 */
class Account {
  constructor({
    store, oauth, transport, now = Date.now, onExpired = () => {}, wantsLocation = () => false,
  }) {
    this._store = store;
    this._oauth = oauth;
    this._transport = transport;
    this._now = now;
    this._onExpired = onExpired;
    this._wantsLocation = wantsLocation;
    this._refreshing = null;
    this._ensuring = null;
    this.quota = new Quota({ now, load: () => this._record().quota, save: (quota) => this._save({ quota }) });
  }

  _record() {
    return this._store.get() || {};
  }

  /** Only a sign-in may create the record: a request that ends after the last car was deleted must not bring it back. */
  _save(part, { create = false } = {}) {
    if (!create && !this._store.get()) return;
    this._store.set({ ...this._record(), ...part });
  }

  get gcid() {
    return (this._record().tokens || {}).gcid || null;
  }

  /** Only BMW ends a sign-in: Homey's clock may be wrong, and is after a long power cut. */
  get expired() {
    const { tokens, expired } = this._record();
    return !tokens || expired === true;
  }

  get canStream() {
    const { tokens } = this._record();
    return !this.expired && Boolean(tokens.idToken) && tokens.scopes.includes(AUTH.streamScope);
  }

  /** A fresh sign-in, from pairing or repair. */
  adopt(clientId, tokens) {
    this._save({
      clientId, tokens, expired: false, refusals: null,
    }, { create: true });
  }

  /** Whether a car ever used this sign-in; until then it may be the rest of an abandoned pairing. */
  get inUse() {
    return this._record().inUse !== false;
  }

  set inUse(inUse) {
    if (this.inUse !== inUse) this._save({ inUse });
  }

  /** Valid tokens, refreshed at most once at a time: each refresh replaces the refresh token. */
  async tokens({ force = false } = {}) {
    const { tokens } = this._record();
    if (this.expired) throw this._expire();
    if (!force && this._now() < tokens.expiresAt - EARLY_MS) return tokens;
    if (!this._refreshing) {
      this._refreshing = this._refresh(tokens).finally(() => {
        this._refreshing = null;
      });
    }
    return this._refreshing;
  }

  async _refresh(old) {
    try {
      const fresh = await this._oauth.refresh(this._record().clientId, old.refreshToken);
      const { tokens: current } = this._record();
      // a repair finished meanwhile: its tokens are newer than these
      if (current && current.refreshToken !== old.refreshToken) return current;
      if (fresh.scopes.length === 0) fresh.scopes = old.scopes;
      this._save({ tokens: fresh, expired: false, refusals: null });
      return fresh;
    } catch (err) {
      const { tokens: current } = this._record();
      if (current && current.refreshToken !== old.refreshToken) return current;
      // a refusal in words the app does not know: the end too, when it is past its two weeks and BMW keeps saying so
      const refused = err.status >= 400 && err.status < 500 && err.status !== 429;
      let { count = 0, at = 0 } = this._record().refusals || {};
      if (refused && Math.abs(this._now() - at) >= REFUSAL_MS) {
        count += 1;
        at = this._now();
        this._save({ refusals: { count, at } });
      }
      const over = refused && count >= REFUSALS && this._now() >= old.refreshExpiresAt;
      if (err.code === CODES.LOGIN_EXPIRED || over) throw this._expire();
      throw err;
    }
  }

  _expire() {
    if (this._store.get() && this._record().expired !== true) {
      this._save({ expired: true });
      this._onExpired();
    }
    return new CarDataError(CODES.LOGIN_EXPIRED);
  }

  async _call(name, params = {}, payload = undefined, retry = true) {
    const endpoint = ENDPOINTS[name];
    if (params.vin !== undefined && !VIN.test(params.vin)) throw new CarDataError(CODES.BAD_RESPONSE, 'Not a VIN');
    const { accessToken } = await this.tokens();
    const day = this.quota.take();
    if (!day) throw new CarDataError(CODES.QUOTA);
    const headers = { ...API.headers, Authorization: `Bearer ${accessToken}` };
    if (payload !== undefined) headers['Content-Type'] = 'application/json';
    const { status, body, date } = await this._transport({
      method: endpoint.method,
      url: `${API.baseUrl}${endpoint.path(params)}`,
      headers,
      body: payload === undefined ? undefined : JSON.stringify(payload),
    });
    this.quota.sync(date);
    const json = parseJson(body);
    if (status >= 200 && status < 300) {
      if (json === null && status !== 204) throw new CarDataError(CODES.BAD_RESPONSE, `${name}: not JSON`, { transient: true });
      return json;
    }
    const id = json && typeof json.exveErrorId === 'string' ? json.exveErrorId : undefined;
    // BMW's guide says CU-102 for a stale token; its server answers 403 CU-127 invalid_token (2026-12-22)
    const stale = ERROR_IDS.auth.includes(id) || (json && json.exveErrorMsg === 'invalid_token') || (status === 401 && !id);
    if (retry && stale) {
      await this.tokens({ force: true });
      return this._call(name, params, payload, false);
    }
    throw this._error(name, status, id, day);
  }

  _error(name, status, id, day) {
    const extra = { status, id, transient: status >= 500 || status === 429 };
    // a 429 without BMW's own id is about the pace, not the day
    if (id === ERROR_IDS.quota) {
      const { used } = this.quota;
      const closed = this.quota.exhaust(day);
      return new CarDataError(CODES.QUOTA, `${name}: BMW's daily limit, after ${used} requests by this app's count`, { ...extra, transient: !closed });
    }
    if (id === ERROR_IDS.scope) return new CarDataError(CODES.NO_API_SCOPE, `${name}: scope`, extra);
    if (id === ERROR_IDS.vin) return new CarDataError(CODES.NO_PERMISSION, `${name}: no permission`, extra);
    if (id === ERROR_IDS.containersFull) return new CarDataError(CODES.CONTAINERS_FULL, `${name}: 10 containers`, extra);
    return new CarDataError(CODES.HTTP, `${name}: HTTP ${status}`, extra);
  }

  /** VINs this account is the main user of; BMW gives nobody else the data. */
  async primaryVins() {
    const json = await this._call('mappings');
    // the Swagger shows one object; accept a list too
    const list = Array.isArray(json) ? json : [json];
    return list.filter((m) => m && m.mappingType === 'PRIMARY' && VIN.test(m.vin)).map((m) => m.vin);
  }

  async basicData(vin) {
    return (await this._call('basicData', { vin })) || {};
  }

  /** BMW's tyre diagnosis, as it comes. */
  async tyres(vin) {
    return this._call('tyres', { vin });
  }

  /** The charges between two moments in ms, as they come. */
  async charges(vin, from, to) {
    return this._call('charges', { vin, from: new Date(from).toISOString(), to: new Date(to).toISOString() });
  }

  /** The latest value of every key the app reads. */
  async telematicData(vin) {
    try {
      return await this._telematicData(vin);
    } catch (err) {
      if (!ERROR_IDS.container.includes(err.id)) throw err;
      // the container was removed in BMW's portal or by another program
      this._save({ container: null });
      return this._telematicData(vin);
    }
  }

  async _telematicData(vin) {
    const json = await this._call('telematicData', { vin, containerId: await this._container() });
    if (!json || typeof json.telematicData !== 'object' || json.telematicData === null) {
      throw new CarDataError(CODES.BAD_RESPONSE, 'telematicData: no data object');
    }
    return json.telematicData;
  }

  async _container() {
    const { container } = this._record();
    if (container && container.name === containerName(this._keys())) return container.id;
    if (!this._ensuring) {
      this._ensuring = this._ensureContainer().finally(() => {
        this._ensuring = null;
      });
    }
    return this._ensuring;
  }

  /** BMW is asked for a position only while a car of this account uses it. */
  _keys() {
    return this._wantsLocation() ? ALL_KEYS : KEYS_WITHOUT_LOCATION;
  }

  async _ensureContainer() {
    const technicalDescriptors = [...this._keys()];
    const name = containerName(technicalDescriptors);
    const create = () => this._call('createContainer', {}, { name, purpose: 'Homey', technicalDescriptors });
    const json = await this._call('listContainers');
    const ours = ((json && json.containers) || []).filter((c) => c.state === 'ACTIVE' && String(c.name).startsWith(CONTAINER_PREFIX));
    let current = ours.find((c) => c.name === name);
    if (!current) {
      try {
        current = await create();
      } catch (err) {
        // another Homey may use the other lists, so they go only when BMW has no room; foreign ones are never touched
        if (err.code !== CODES.CONTAINERS_FULL || ours.length === 0) throw err;
        for (const old of ours) await this._call('deleteContainer', { containerId: old.containerId });
        current = await create();
      }
    }
    if (!current || !current.containerId) throw new CarDataError(CODES.BAD_RESPONSE, 'Container: no id');
    this._save({ container: { id: current.containerId, name } });
    return current.containerId;
  }
}

module.exports = { Account, CONTAINER_PREFIX };
