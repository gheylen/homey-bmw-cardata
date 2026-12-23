'use strict';

const Homey = require('homey');
const { CODES, CarDataError, userMessage } = require('../../lib/errors');
const { LIMITS, passedBelow } = require('../../lib/rules');
const { dateOnly } = require('../../lib/values');

const MINUTE = 60 * 1000;

class CarDriver extends Homey.Driver {
  async onInit() {
    const { flow } = this.homey;
    // "no" would let the inverted card pass, so what the car did not say is an error
    const condition = (id, listener) => flow.getConditionCard(id).registerRunListener(async (args) => {
      const answer = listener((capability) => (args.device.hasCapability(capability) ? args.device.getCapabilityValue(capability) : undefined), args);
      if (answer === null || answer === undefined) throw new Error(this.homey.__('errors.not_known'));
      return answer;
    });
    condition('is_locked', (get, { device }) => device.state && device.state.locked);
    condition('is_secure', (get, { device }) => device.state && device.state.secure);
    condition('is_open', (get, { part }) => get(part));
    condition('service_is_due', (get, { device }) => device.state && device.state.services && device.state.services.some(({ due }) => due));
    condition('has_warning', (get, { device }) => device.state && device.state.hasWarning);
    condition('has_tyres', (get, { season }) => {
      const mounted = get('car_tyre_season');
      return mounted ? mounted === season : null;
    });
    condition('is_home', (get) => get('car_at_home'));
    condition('is_silent', (get, { device, hours }) => (!device.state || device.state.dataAt === null ? null : device.silentFor(hours)));
    for (const id of Object.values(LIMITS)) {
      flow.getDeviceTriggerCard(id).registerRunListener(async ({ limit }, state) => passedBelow(limit, state));
    }
    flow.getActionCard('refresh').registerRunListener(async ({ device }) => device.refresh());
    // sign-ins of pairings that a restart cut off
    this.homey.setTimeout(() => this.homey.app.core.dropUnused(), 5 * MINUTE);
  }

  /** Signing in again, by account. */
  get _repairs() {
    this._running = this._running || new Map();
    return this._running;
  }

  _text(err, what) {
    this.homey.app.note(`${what}: ${err.message}`);
    return userMessage(err, (key) => this.homey.__(key));
  }

  /**
   * Pairing and repair share one page (pair/connect.html). It asks for
   * `progress` itself, so a phone that was away at BMW's page catches up.
   */
  _handleSignIn(session, { device = null, onAccounts = () => {}, onEnd = () => {} } = {}) {
    const { core } = this.homey.app;
    const gcid = device ? device.getStoreValue('gcid') : null;
    // signing in again outlives its page, so a page that is opened again finds it
    const flow = (device && this._repairs.get(gcid)) || { round: 0, progress: { state: 'idle' }, start: null };
    if (device) this._repairs.set(gcid, flow);
    const shown = ({ userCode, url, expiresAt }) => ({ userCode, url, expiresIn: expiresAt - Date.now() });
    const cancel = async () => {
      flow.round += 1;
      flow.progress = { state: 'idle' };
    };
    session.setHandler('status', async () => {
      const accounts = core.accounts();
      const mine = accounts.find((account) => account.gcid === gcid) || (device ? null : accounts[0]);
      const waiting = flow.progress.state === 'waiting' && flow.start.expiresAt > Date.now();
      return {
        repair: device !== null,
        clientId: mine ? mine.clientId : null,
        signedIn: accounts.some((account) => account.signedIn),
        waiting: waiting ? shown(flow.start) : null,
      };
    });
    session.setHandler('sign_in', async ({ clientId }) => {
      await cancel();
      const mine = flow.round;
      let start;
      try {
        start = await core.signIn(clientId);
      } catch (err) {
        throw new Error(this._text(err, 'Sign-in'));
      }
      if (mine === flow.round) Object.assign(flow, { progress: { state: 'waiting' }, start });
      core.waitForSignIn(start, { gcid, isCancelled: () => mine !== flow.round })
        .then((account) => {
          if (account === null || mine !== flow.round) return;
          onAccounts([account]);
          flow.progress = { state: 'done' };
        })
        .catch((err) => {
          const message = this._text(err, 'Sign-in');
          if (mine === flow.round) flow.progress = { state: 'failed', message };
        });
      return shown(start);
    });
    session.setHandler('progress', async () => flow.progress);
    session.setHandler('cancel', cancel);
    session.setHandler('disconnect', async () => {
      // a phone may drop this page while its owner confirms at BMW: signing in again still counts then
      if (!device) await cancel();
      onEnd();
    });
  }

  async onPair(session) {
    const { core } = this.homey.app;
    let accounts = [];
    const held = [];
    // Homey starts the added cars around the moment this window closes
    const release = () => this.homey.setTimeout(() => held.splice(0).forEach((gcid) => core.release(gcid)), 10 * MINUTE);
    this._handleSignIn(session, {
      onAccounts: (gcids) => {
        held.push(...gcids);
        accounts = gcids;
      },
      onEnd: release,
    });
    session.setHandler('use_known', async () => {
      accounts = core.accounts().filter(({ signedIn }) => signedIn).map(({ gcid }) => gcid);
      accounts.forEach((gcid) => core.hold(gcid));
      held.push(...accounts);
    });
    session.setHandler('list_devices', async () => {
      const known = this.getDevices().map((device) => device.getData().id);
      const found = [];
      let problem = new CarDataError(CODES.NO_VEHICLES);
      for (const gcid of accounts) {
        try {
          const cars = await core.vehicles(gcid, { known: [...known, ...found.map(({ data }) => data.id)] });
          found.push(...cars.map((car) => this._offer(car, gcid)));
        } catch (err) {
          if (err.code === CODES.NO_VEHICLES) continue;
          problem = err;
          this.homey.app.note(`Pairing: ${err.message}`);
        }
      }
      if (found.length === 0) throw new Error(this._text(problem, 'Pairing'));
      return found;
    });
  }

  _offer({ vin, name, basic }, gcid) {
    return {
      name,
      data: { id: vin },
      store: { gcid, drivetrain: basic ? basic.driveTrain || '' : null },
      settings: this.facts(basic || {}),
    };
  }

  /** The labels in the car's settings. */
  facts(basic) {
    const key = `drivetrain.${basic.driveTrain}`;
    const drivetrain = this.homey.__(key);
    return {
      model: [basic.brand, basic.modelName].filter(Boolean).join(' ') || '-',
      drivetrain: (drivetrain && drivetrain !== key ? drivetrain : basic.driveTrain) || '-',
      built: (dateOnly(basic.constructionDate) || '-').slice(0, 7),
    };
  }

  async onRepair(session, device) {
    this._handleSignIn(session, { device });
  }
}

module.exports = CarDriver;
