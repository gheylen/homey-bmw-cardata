'use strict';

const Homey = require('homey');
const { CODES, userMessage } = require('../../lib/errors');
const { chargesSince, tyreTiles } = require('../../lib/extras');
const { redact } = require('../../lib/redact');
const {
  events, isSilent, newItems, remember, staleCapabilities, unknownCapabilities,
} = require('../../lib/rules');
const { CHARGE_ONLY, VehicleState } = require('../../lib/state');
const { widgetPayload } = require('../../lib/widget');
const { formatTime, formatMonth } = require('../../lib/time');

/** How often the values are written down when nothing changed that a Flow card depends on. */
const SAVE_MS = 60 * 1000;
/** An outage this long is no hiccup any more: the owner gets to see it. */
const OUTAGE_MS = 24 * 60 * 60 * 1000;
/** BMW may put the end of a charge a little before the car said it, and its start a little after. */
const CHARGE_SLACK_MS = 10 * 60 * 1000;
/** A battery this much fuller, in percent, was charged, also when nobody heard it begin; less may be a drive downhill. */
const CHARGED_BY = 5;
/** From here on any charge since this one began will do: the car's own words about the end may have come late, or BMW may never know the energy. */
const CHARGE_LATE_MS = 4 * 60 * 60 * 1000;

class CarDevice extends Homey.Device {
  async onInit() {
    this.state = new VehicleState({
      entries: this.getStoreValue('entries'), drivetrain: this.getStoreValue('drivetrain'), charges: this.getStoreValue('charges') === true,
    });
    // tiles that come from other answers than the car's own values
    this._extras = { ...this.getStoreValue('extras') };
    this._lost = '';
    this._saving = null;
    this._settling = null;
    this._gone = false;
    this._queue = Promise.resolve();
    this._warned = true;
    this._unpublished = true;
    this._heardAt = null;
    this._startedAt = Date.now();
    this._liveAt = this.getStoreValue('liveAt') || null;
    this.car = {
      vin: this.getData().id,
      gcid: this.getStoreValue('gcid'),
      live: this.getSetting('live') !== false,
      location: this.getSetting('location') === true,
      isNew: this.state.dataAt === null,
      needsBasics: typeof this.getStoreValue('drivetrain') !== 'string',
      onBasics: (basic) => this._enqueue(() => this._onBasics(basic)),
      tyresAt: this.getStoreValue('tyresAt') || 0,
      onTyres: (json) => this._enqueue(() => this._onTyres(json)),
      chargedAt: this.getStoreValue('chargedAt') || null,
      asked: this.getStoreValue('asked') || null,
      onAsked: (asked) => this._enqueue(() => this.setStoreValue('asked', { ...asked })),
      onCharges: (json) => this._enqueue(() => this._onCharges(json)),
      onData: (data, options) => this._enqueue(() => this._onData(data, options)),
      onError: (err) => this._enqueue(() => this._onError(err)),
      onLoginExpired: () => this._enqueue(() => this.setUnavailable(this.homey.__('login_expired'))),
      onLogin: () => this._enqueue(() => this.setAvailable()),
    };
    this.homey.app.core.add(this.car);
    this._enqueue(async () => {
      for (const id of unknownCapabilities(this.getCapabilities(), this.homey.manifest)) await this.removeCapability(id);
    });
    // tiles left behind by a stop halfway an update
    this._enqueue(() => this._publish());
  }

  /** One update at a time, so a poll and a live message never interleave. */
  _enqueue(work) {
    this._queue = this._queue.then(() => (this._gone ? undefined : work())).catch((err) => this.error(redact(err.message)));
    return this._queue;
  }

  _home() {
    if (!this.getSetting('location')) return null;
    const { geolocation } = this.homey;
    return { latitude: geolocation.getLatitude(), longitude: geolocation.getLongitude(), radius: this.getSetting('home_radius') };
  }

  async _onData(data, options) {
    // first: a live message comes only once, whatever fails below
    if (this.state.merge(data, options).length > 0) this._unpublished = true;
    this._heardAt = Date.now();
    if (!(options && options.polled)) this._liveAt = this._heardAt;
    // an answer that was still under way when the login ended does not bring it back
    if (!this.getAvailable() && !this.homey.app.core.isExpired(this.car.gcid)) await this.setAvailable();
    // Homey keeps a warning across a restart and has no way to ask for it
    if (this._warned) await this.unsetWarning();
    this._warned = false;
    if (this._unpublished) await this._publish();
    await this._checkSilence();
  }

  async _onBasics(basic) {
    this.state.drivetrain = basic.driveTrain || '';
    await this.setStoreValue('drivetrain', this.state.drivetrain);
    await this.setSettings(this.driver.facts(basic));
    await this._publish();
  }

  async _keep(extras) {
    Object.assign(this._extras, extras);
    await this.setStoreValue('extras', this._extras);
  }

  async _onTyres(json) {
    await this._keep(tyreTiles(json));
    await this.setStoreValue('tyresAt', this.car.tyresAt);
    await this._publish();
  }

  async _onCharges(json) {
    const { chargedAt } = this.car;
    if (!chargedAt) return;
    const late = Date.now() - chargedAt >= CHARGE_LATE_MS;
    // another charge may have ended before BMW had this one
    const first = Math.min(this.getStoreValue('chargedFirst') || chargedAt, chargedAt);
    const began = Math.min(this.getStoreValue('chargeBegan') || first, first);
    const after = Math.max(this.getStoreValue('lastCharge') || 0, (late ? began : first) - CHARGE_SLACK_MS);
    const charges = chargesSince(json, after, { complete: !late });
    if (charges.length === 0) return;
    const last = charges[charges.length - 1];
    await this.setStoreValue('lastCharge', last.endedAt);
    if (late || last.endedAt > chargedAt - CHARGE_SLACK_MS) {
      await this.setStoreValue('chargedAt', null);
      this.car.chargedAt = null;
    }
    await this._keep({ car_charge_energy: last.energy || null });
    try {
      await this._publish();
    } finally {
      // a tile that fails is tried again; this card has no second chance
      for (const { endedAt, ...tokens } of charges) await this._fire('charge_details', tokens);
    }
  }

  /** How a service item reads in its tile. */
  _service({ month, due, ...item }) {
    return `${this._serviceName(item)}${due ? `: ${this.homey.__('service.due')}` : ` ${formatMonth(month || '', this.homey.i18n.getLanguage())}`}`.trim();
  }

  /** BMW names them in English; those seen so far have a translation. */
  _serviceName({ id, title }) {
    const key = `services.${id}`;
    const name = this.homey.__(key);
    return name && name !== key ? name : title;
  }

  /** `quiet`: values that changed because a setting did, which is nothing the car did. */
  async _publish({ quiet = [] } = {}) {
    this._unpublished = true;
    if (!this.getSetting('location')) this.state.forgetLocation();
    if (this.state.dataAt === null) return;
    const values = {
      ...this.state.capabilities({
        home: this._home(), words: { service: (item) => this._service(item), none: this.homey.__('service.no_warnings') },
      }),
      ...this._extras,
    };
    values.car_data_time = this._localTime(this.state.dataAt);
    const { charges } = this.state;
    if (charges && this.getStoreValue('charges') !== true) await this.setStoreValue('charges', true);
    if (!charges) for (const id of CHARGE_ONLY) if (this.hasCapability(id)) await this.removeCapability(id);
    let failure = null;
    for (const [id, value] of Object.entries(values)) {
      try {
        await this._show(id, value);
      } catch (err) {
        failure = err;
      }
    }
    const last = { ...this.getStoreValue('last') };
    for (const id of quiet) if (typeof values[id] === 'boolean') last[id] = values[id];
    const outcome = this.state.chargingOutcome;
    const { chargeOverAt } = this.state;
    // a charge that began and ended between two answers
    const missed = !last.charging && chargeOverAt > last.ended && values.measure_battery - last.measure_battery >= CHARGED_BY;
    if (missed) last.charging = true;
    const cards = events(last, values, outcome, { newAlarm: this.state.newAlarm });
    const { services, warnings } = this.state;
    const due = newItems((last.seen || {}).services, services && services.filter((item) => item.due));
    // a car mentions its warnings only once it has one; before BMW was asked, one that is there may be old
    const warned = newItems((last.seen || {}).warnings, warnings, { first: last.polled === true });
    cards.push(...due.fresh.map((item) => ['service_due', { service: this._serviceName(item), month: item.month || '', distance: item.km ?? 0 }]));
    cards.push(...warned.fresh.map(({ title }) => ['warning_shown', { warning: title }]));
    const next = {
      ...remember(last, values, outcome || this.state.chargeOver),
      ended: chargeOverAt ?? last.ended ?? 0,
      polled: last.polled === true || this.state.polled,
      seen: { services: due.seen, warnings: warned.seen },
    };
    if (!last.charging && next.charging && !this.car.chargedAt) await this.setStoreValue('chargeBegan', this.state.chargeBeganAt ?? Date.now());
    if (last.charging && !next.charging) {
      const waiting = this.car.chargedAt;
      this.car.chargedAt = Math.min(Date.now(), this.state.chargeEndedAt ?? Infinity);
      if (!waiting) await this.setStoreValue('chargedFirst', this.car.chargedAt);
      await this.setStoreValue('chargedAt', this.car.chargedAt);
    }
    // what became unknown must not come back as known after a restart
    const lost = Object.keys(next).filter((id) => values[id] === null).join();
    if (lost === this._lost && JSON.stringify(next) === JSON.stringify(this.getStoreValue('last'))) {
      this._saveLater();
    } else {
      // the values first: a stop in between must not leave a `last` that is ahead of them
      await this._save();
      await this.setStoreValue('last', next);
      this._lost = lost;
    }
    this._settle();
    for (const [id, tokens, state] of cards) await this._fire(id, { ...tokens, ...this._which(id) }, state);
    if (failure) throw failure;
    this._unpublished = false;
  }

  /** A chatty stream sends a value every few seconds; Homey's storage need not follow. */
  _saveLater() {
    if (this._saving) return;
    this._saving = this.homey.setTimeout(() => {
      this._saving = null;
      this._enqueue(() => this._save());
    }, SAVE_MS);
  }

  async _save() {
    await this.setStoreValue('entries', this.state.toJSON());
    if (this._liveAt !== (this.getStoreValue('liveAt') || null)) await this.setStoreValue('liveAt', this._liveAt);
  }

  /** Look again once it is clear whether a charge that stopped was finished or unplugged. */
  _settle() {
    const { settleMs } = this.state;
    if (settleMs === 0 || this._settling) return;
    this._settling = this.homey.setTimeout(() => {
      this._settling = null;
      this._enqueue(() => this._publish());
    }, settleMs);
  }

  /** The doors or windows that are open now, by name, for the cards about them. */
  _which(id) {
    const kind = { door_opened: 'door_', window_opened: 'window' }[id];
    if (!kind) return {};
    return { part: this.state.openings.open.filter((name) => name.includes(kind)).map((name) => this.homey.__(`parts.${name}`)).join(', ') };
  }

  widgetData() {
    return { name: this.getName(), available: this.getAvailable(), ...widgetPayload(this.state) };
  }

  /** A car gets a tile only for what it reports, so a petrol car shows no charging. */
  async _show(id, value) {
    if (!this.hasCapability(id)) {
      if (value === null) return;
      await this.addCapability(id);
    }
    // each time: an app that stopped right after the tile was added would never join Homey Energy
    if (id === 'measure_battery' && !(this.getEnergy() || {}).electricCar) await this.setEnergy({ electricCar: true });
    if (this.getCapabilityValue(id) !== value) await this.setCapabilityValue(id, value);
  }

  async _fire(id, tokens = {}, state = {}) {
    try {
      await this.homey.flow.getDeviceTriggerCard(id).trigger(this, tokens, state);
    } catch (err) {
      this.homey.app.note(`Flow card ${id}: ${err.message}`);
    }
  }

  _localTime(ms) {
    return formatTime(ms, this.homey.clock.getTimezone(), this.homey.i18n.getLanguage());
  }

  async _onError(err) {
    this.homey.app.note(`Update: ${err.message}`);
    const lasting = Date.now() - (this._heardAt || this._startedAt) >= OUTAGE_MS;
    if ((err.transient && !lasting) || err.code === CODES.LOGIN_EXPIRED) return;
    this._warned = true;
    await this.setWarning(userMessage(err, (key) => this.homey.__(key)));
  }

  statusReport() {
    return {
      name: this.getName(),
      model: this.getSetting('model'),
      live: this.car.live,
      canStream: this.homey.app.core.canStream(this.car.gcid),
      dataAt: this.state.dataAt,
      liveAt: this._liveAt,
      reports: this.getCapabilities(),
      ages: this.state.ages,
    };
  }

  silentFor(hours) {
    return isSilent(this.state.dataAt, hours, Date.now());
  }

  /**
   * Once per silence, also across a restart. Judged at the moment BMW last
   * answered: when BMW or the sign-in is what failed, the car is not to blame.
   */
  async _checkSilence() {
    if (this._heardAt === null) return;
    const hours = this.getSetting('silent_hours');
    const silent = hours > 0 && isSilent(this.state.dataAt, hours, this._heardAt);
    if (silent === (this.getStoreValue('silent') === true)) return;
    await this.setStoreValue('silent', silent);
    if (silent) await this._fire('went_silent', { hours });
  }

  async refresh() {
    try {
      await this.homey.app.core.refresh(this.car);
    } catch (err) {
      throw new Error(userMessage(err, (key) => this.homey.__(key)));
    }
  }

  async onSettings({ newSettings, changedKeys }) {
    // Homey stores the new settings only after this returns
    this.homey.setTimeout(() => this._enqueue(async () => {
      if (changedKeys.includes('live')) {
        this.car.live = newSettings.live;
        this.homey.app.core.settingsChanged(this.car);
      }
      if (changedKeys.includes('location') && !newSettings.location) {
        this.state.forgetLocation();
        const gone = staleCapabilities(this.getCapabilities());
        for (const id of gone) await this.removeCapability(id);
        const last = this.getStoreValue('last') || {};
        await this.setStoreValue('last', Object.fromEntries(Object.entries(last).filter(([id]) => !gone.includes(id))));
      }
      if (changedKeys.includes('location')) {
        this.car.location = newSettings.location;
        this.homey.app.core.settingsChanged(this.car, { reread: newSettings.location });
      }
      await this._publish({ quiet: changedKeys.includes('home_radius') ? ['car_at_home'] : [] });
      await this._checkSilence();
    }), 500);
  }

  /** Nothing may run on for a car that is gone. */
  _leave() {
    this._gone = true;
    for (const timer of [this._saving, this._settling]) if (timer) this.homey.clearTimeout(timer);
    this.homey.app.core.remove(this.car);
  }

  async onUninit() {
    if (this._gone) return;
    this._leave();
    await this._save();
  }

  async onDeleted() {
    this._leave();
    const { gcid } = this.car;
    const shared = this.driver.getDevices().some((device) => device !== this && device.getStoreValue('gcid') === gcid);
    if (!shared) this.homey.app.core.leave(gcid);
  }
}

module.exports = CarDevice;
