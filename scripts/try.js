'use strict';

/*
 * The app's own sign-in, polling and stream against a real account, without a
 * Homey: node scripts/try.js <state file outside the repo> [client ID] [stream minutes]
 * Prints no VIN, token or position, but it does print the sign-in code. The state file holds the tokens: delete it afterwards.
 */
const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const mqtt = require('mqtt');
const { ALL_KEYS, LOCATION_KEYS } = require('../lib/contract');
const { Core } = require('../lib/core');
const { httpsTransport } = require('../lib/http');
const { redact } = require('../lib/redact');
const { VehicleState } = require('../lib/state');

const [, , file, clientId, minutes = '0'] = process.argv;
const say = (text) => process.stdout.write(`${redact(text)}\n`);
const age = (at) => `${((Date.now() - at) / 86400000).toFixed(1)} days old`;

function store() {
  if (!file || path.resolve(file).startsWith(path.resolve(__dirname, '..'))) throw new Error('Give a state file outside the repository');
  const read = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {});
  return {
    get: (key) => read()[key] || null,
    set: (key, value) => fs.writeFileSync(file, JSON.stringify({ ...read(), [key]: value }), { mode: 0o600 }),
  };
}

async function main() {
  const settings = store();
  const core = new Core({
    settings, transport: httpsTransport(), connect: (options) => mqtt.connect(options), log: say,
  });
  let [gcid] = Object.keys(settings.get('accounts') || {});
  if (!gcid) {
    const flow = await core.signIn(clientId);
    process.stdout.write(`Confirm at ${flow.url}\n`);
    gcid = await core.waitForSignIn(flow);
    say('Signed in');
  }
  const { account } = core._run(gcid);
  say(`Stream allowed: ${account.canStream}`);
  for (const { vin, basic } of await core.vehicles(gcid)) {
    say(`Car: ${basic.brand} ${basic.modelName}, ${basic.driveTrain}, ${basic.propulsionType}, head unit ${basic.headUnit}, SIM ${basic.simStatus}`);
    const data = await account.telematicData(vin);
    const state = new VehicleState();
    state.merge(data);
    say(`${Object.keys(data).length} of ${ALL_KEYS.length} keys answered, ${Object.keys(state.toJSON()).length} usable besides the position`);
    for (const [key, entry] of Object.entries(data)) {
      const at = Date.parse(entry.timestamp);
      say(`  ${key} = ${LOCATION_KEYS.includes(key) ? '(hidden)' : JSON.stringify(entry.value)} ${entry.unit || ''} ${at ? age(at) : `no stamp ${entry.timestamp}`}`);
    }
    say(`Tiles: ${JSON.stringify(state.capabilities(), null, 1)}`);
    say(`Requests left today: ${account.quota.remaining}`);
    if (Number(minutes) > 0) {
      core.add({
        vin, gcid, live: true, onData: (live) => say(`Poll or stream: ${Object.keys(live).join(', ')}`), onError: (err) => say(err.message), onLoginExpired: () => say('expired'), onLogin: () => {},
      });
    }
  }
  await sleep(Number(minutes) * 60000);
  if (Number(minutes) > 0) say(`Stream connected: ${core.status()[0].streaming}`);
  core.stop();
}

main().catch((err) => {
  say(`Failed: ${err.code || ''} ${err.message} ${err.id || ''}`);
  process.exitCode = 1;
});
