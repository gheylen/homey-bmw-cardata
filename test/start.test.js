'use strict';

/* app.js as Homey starts it, with stand-ins for Homey and MQTT, and the way out to BMW. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');
const { Core } = require('../lib/core');
const { httpsTransport } = require('../lib/http');
const { widgetId } = require('../lib/widget');
const { VIN, VIN2, settings } = require('./helpers');

const load = Module._load;
const connections = [];
Module._load = (name, ...rest) => {
  if (name === 'homey') return { App: class {}, Device: class {}, Driver: class {} };
  if (name === 'mqtt') return { connect: (options) => connections.push(options) };
  return load(name, ...rest);
};
const CarDataApp = require('../app');
const api = require('../api');
const widgetApi = require('../widgets/car/api');

async function start(cars) {
  const seen = { triggered: [], notes: [], autocomplete: null };
  const app = new CarDataApp();
  const device = ([vin, name]) => ({
    getData: () => ({ id: vin }),
    getName: () => name,
    state: {},
    widgetData: () => ({ name }),
    statusReport: () => ({
      name, model: 'MINI', dataAt: null, live: true, reports: ['car_lock'], ages: ['cabin.door.status 3'],
    }),
  });
  Object.assign(app, {
    log: () => {},
    error: () => {},
    homey: {
      __: (key) => key,
      version: '13.0.0',
      manifest: { version: '1.0.0' },
      settings: settings(),
      setTimeout: () => 1,
      clearTimeout: () => {},
      flow: { getTriggerCard: (id) => ({ trigger: async () => seen.triggered.push(id) }) },
      notifications: { createNotification: async ({ excerpt }) => seen.notes.push(excerpt) },
      drivers: { getDriver: () => ({ getDevices: () => cars.map(device) }) },
      dashboards: {
        getWidget: () => ({
          registerSettingAutocompleteListener: (id, fn) => {
            seen.autocomplete = fn;
          },
        }),
      },
      app,
    },
  });
  await app.onInit();
  return { app, seen };
}

test('the app starts the real core, connects through MQTT and reports an expired sign-in', async () => {
  const { app, seen } = await start([]);
  assert.ok(app.core instanceof Core);
  app.core._connect({ host: 'x' });
  assert.deepEqual(connections, [{ host: 'x' }]);
  app.core._onLoginExpired();
  assert.deepEqual([seen.triggered, seen.notes], [['login_expired'], ['login_expired']]);
  await app.onUninit();
});

test('the widget finds its car, or says what to do', async () => {
  const ask = async (cars, device) => widgetApi.get({ homey: (await start(cars)).app.homey, query: { device } });
  const two = [[VIN, 'One'], [VIN2, 'Two']];
  assert.deepEqual(await ask([], ''), { error: 'no_car' });
  assert.deepEqual(await ask([two[0]], ''), { name: 'One' });
  assert.deepEqual(await ask(two, ''), { error: 'pick_car' });
  assert.deepEqual(await ask([two[0]], widgetId(two[1][0])), { error: 'pick_car' }, 'its car was removed: never another one in its place');
  assert.deepEqual(await ask(two, widgetId(VIN2)), { name: 'Two' });
  const { seen } = await start(two);
  assert.deepEqual(await seen.autocomplete('tw'), [{ id: widgetId(VIN2), name: 'Two' }]);
});

test('the status page gets facts, and no VIN', async () => {
  const { app } = await start([[VIN, 'One']]);
  app.note(`Update: failed for ${VIN}`);
  const status = await api.getStatus({ homey: app.homey });
  assert.match(status.text, /hours since each value: cabin\.door\.status 3/);
  assert.ok(!JSON.stringify(status).includes(VIN));
});

/** One request through the real transport, with the socket played by `play(res, req)`. */
async function send(play, request = {}) {
  const sent = {};
  const transport = httpsTransport({
    send: (url, options, onAnswer) => {
      const req = new EventEmitter();
      Object.assign(sent, { url, options });
      req.end = (body) => {
        sent.body = body;
        const res = new EventEmitter();
        res.statusCode = 200;
        play({ req, res, answer: () => onAnswer(res) });
      };
      req.destroy = (err) => req.emit('error', err);
      return req;
    },
  });
  const answer = await transport({
    method: 'POST', url: 'https://example.test/a?secret=1', body: 'é', ...request,
  });
  return { sent, answer };
}

test('requests: what goes out and what comes back', async () => {
  const { sent, answer } = await send(({ res, answer: reply }) => {
    reply();
    const bytes = Buffer.from('{"a":"é"}');
    res.emit('data', bytes.subarray(0, 7));
    res.emit('data', bytes.subarray(7));
    res.emit('end');
  }, { headers: { Authorization: 'x' } });
  assert.deepEqual(answer, { status: 200, body: '{"a":"é"}', date: null });
  assert.deepEqual([sent.options.method, sent.options.headers.Authorization, sent.options.headers['Content-Length'], sent.body], ['POST', 'x', 2, 'é']);
  assert.ok(sent.options.signal instanceof AbortSignal);
  assert.ok(!('rejectUnauthorized' in sent.options));
});

test('requests: a broken connection may pass, and its message holds no query', async () => {
  const network = (err) => {
    assert.ok(!err.message.includes('secret'), err.message);
    return err.code === 'network' && err.transient;
  };
  await assert.rejects(send(({ req }) => req.emit('error', Object.assign(new Error('x'), { code: 'ECONNRESET' }))), network);
  await assert.rejects(send(({ req }) => req.emit('error', Object.assign(new Error('x'), { name: 'TimeoutError' }))), /Timeout/);
  await assert.rejects(send(({ res, answer }) => {
    answer();
    res.emit('error', new Error('x'));
  }), network);
  await assert.rejects(send(({ res, answer }) => {
    answer();
    res.emit('data', Buffer.alloc(5 * 1024 * 1024));
  }), network);
  await assert.rejects(send(() => {}, { url: 'http://example.test/' }), /Only https/);
});
