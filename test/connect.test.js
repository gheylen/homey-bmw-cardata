'use strict';

/* The sign-in page's own script, on a stand-in for the page and for Homey. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../drivers/car/pair/connect.html'), 'utf8');
const [, script] = /<script[^>]*>([\s\S]*)<\/script>/.exec(html);
const settle = () => new Promise((resolve) => {
  setImmediate(resolve);
});

async function open({ answers }) {
  const elements = {};
  const listeners = {};
  const views = [];
  let time = 0;
  let tick = () => {};
  const element = (id) => {
    elements[id] = elements[id] || {
      hidden: true,
      value: '',
      textContent: '',
      setAttribute: () => {},
      focus: () => {},
      addEventListener: (event, fn) => {
        listeners[`${id}.${event}`] = fn;
      },
    };
    return elements[id];
  };
  vm.runInNewContext(script, {
    document: { getElementById: element, addEventListener: () => {}, hidden: false },
    Date: { now: () => time },
    setInterval: (fn) => {
      tick = fn;
      return 1;
    },
    clearInterval: () => {
      tick = () => {};
    },
    Homey: {
      emit: async (name) => answers[name](),
      __: (key) => key,
      setTitle: () => {},
      showLoadingOverlay: () => {},
      hideLoadingOverlay: () => {},
      showView: (view) => views.push(view),
    },
  });
  await settle();
  const first = { field: elements.field.hidden, change: elements.change.hidden, id: elements.client.value };
  if (!elements.client.value) elements.client.value = '11111111-2222-3333-4444-555555555555';
  listeners['setup.submit']({ preventDefault: () => {} });
  await settle();
  return {
    first,
    elements,
    views,
    at: async (ms) => {
      time = ms;
      tick();
      await settle();
    },
  };
}

const answers = (progress) => ({
  status: () => ({}), sign_in: () => ({ userCode: 'ABCD', url: 'https://customer.bmwgroup.com/', expiresIn: 300000 }), cancel: () => {}, progress,
});

test('sign-in page: a phone that slept past the end still sees that it worked', async () => {
  const page = await open({ answers: answers(() => ({ state: 'done' })) });
  assert.equal(page.elements.confirm.hidden, false);
  await page.at(400000);
  assert.deepEqual(page.views, ['list_devices']);
});

test('sign-in page: an unconfirmed, forgotten or unreachable code ends with a message', async () => {
  for (const progress of [() => ({ state: 'waiting' }), () => ({ state: 'idle' }), () => {
    throw new Error('offline');
  }]) {
    const page = await open({ answers: answers(progress) });
    await page.at(400000);
    assert.deepEqual([page.views.length, page.elements.setup.hidden, page.elements.problem.textContent], [0, false, 'errors.code_expired']);
  }
});

test('signing in again asks for no client ID, unless something is wrong with it', async () => {
  const id = '11111111-2222-3333-4444-555555555556';
  const again = { ...answers(() => ({ state: 'waiting' })), status: () => ({ repair: true, clientId: id }) };
  const page = await open({ answers: again });
  assert.deepEqual(page.first, { field: true, change: false, id });
  assert.equal(page.elements.confirm.hidden, false, 'straight to BMW');
  const refused = await open({
    answers: {
      ...again,
      sign_in: () => {
        throw new Error('refused');
      },
    },
  });
  assert.deepEqual([refused.elements.field.hidden, refused.elements.steps.hidden, refused.elements.problem.textContent], [false, false, 'refused']);
  assert.deepEqual((await open({ answers: answers(() => ({ state: 'waiting' })) })).first, { field: false, change: true, id: '' });
});
