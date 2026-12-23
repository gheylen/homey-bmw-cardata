'use strict';

const Homey = require('homey');
const mqtt = require('mqtt');
const { Core } = require('./lib/core');
const { httpsTransport } = require('./lib/http');
const { redact } = require('./lib/redact');
const { widgetId } = require('./lib/widget');

const EVENTS = 30;

/** Thin SDK wiring; the logic lives in lib/. */
class CarDataApp extends Homey.App {
  async onInit() {
    this.events = [];
    const card = this.homey.flow.getTriggerCard('login_expired');
    this.core = new Core({
      settings: this.homey.settings,
      transport: httpsTransport(),
      connect: (options) => mqtt.connect(options),
      log: (text) => this.note(text),
      timers: {
        setTimeout: (fn, ms) => this.homey.setTimeout(fn, ms),
        clearTimeout: (timer) => this.homey.clearTimeout(timer),
      },
      onLoginExpired: () => {
        card.trigger().catch((err) => this.error(redact(err.message)));
        this.homey.notifications.createNotification({ excerpt: this.homey.__('login_expired') })
          .catch((err) => this.error(redact(err.message)));
      },
    });
    this.homey.dashboards.getWidget('car').registerSettingAutocompleteListener('device', async (query) => this._cars()
      .map((device) => ({ id: widgetId(device.getData().id), name: device.getName() }))
      .filter(({ name }) => name.toLowerCase().includes(String(query || '').toLowerCase())));
  }

  /** The cars; empty while the driver is not ready yet. */
  _cars() {
    try {
      return this.homey.drivers.getDriver('car').getDevices();
    } catch {
      return [];
    }
  }

  widgetData(id) {
    const cars = this._cars();
    const car = cars.find((device) => widgetId(device.getData().id) === id) || (!id && cars.length === 1 ? cars[0] : null);
    if (!car || !car.state) return { error: cars.length === 0 ? 'no_car' : 'pick_car' };
    return car.widgetData();
  }

  /** Log a line, and keep the latest for the status page. */
  note(text) {
    const line = redact(text);
    this.log(line);
    this.events = [{ at: Date.now(), text: line }, ...this.events].slice(0, EVENTS);
  }

  /** For the status page; holds no VIN, token, id or position. */
  statusReport() {
    const cars = this._cars().filter((device) => device.state).map((device) => device.statusReport());
    const report = { accounts: this.core.status(), cars, events: this.events };
    const time = (ms) => (ms ? new Date(ms).toISOString() : 'never');
    const text = [
      `App ${this.homey.manifest.version}, Homey ${this.homey.version}`,
      ...report.accounts.map((a, i) => `Account ${i + 1}: signed in ${a.signedIn}, live ${a.streaming}, `
        + `requests left ${a.requestsLeft}, last poll ${time(a.lastPoll)}${a.problem ? `, ${a.problem.code} since ${time(a.problem.since)}` : ''}`),
      ...cars.map((c) => `${c.model}: data ${time(c.dataAt)}, live ${c.live}, last live message ${time(c.liveAt)}, reports ${c.reports.join(' ')}\n  hours since each value: ${c.ages.join(', ')}`),
      ...report.events.map((e) => `${time(e.at)} ${e.text}`),
    ].join('\n');
    return { ...report, text };
  }

  async onUninit() {
    if (this.core) this.core.stop();
  }
}

module.exports = CarDataApp;
