'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { formatTime, formatMonth } = require('../lib/time');

test('dates on tiles follow the language of Homey, and its zone', () => {
  const at = Date.parse('2026-12-22T23:30:00Z');
  assert.equal(formatTime(at, 'Europe/Brussels', 'en'), '23 Dec 2026, 00:30');
  assert.match(formatTime(at, 'Europe/Brussels', 'nl'), /^23 dec 2026,? 00:30$/);
  assert.equal(formatTime(at, 'UTC', 'sv'), formatTime(at, 'UTC', 'en'), 'an unknown language reads English');
  assert.equal(formatMonth('2028-11', 'en'), 'Nov 2028');
  assert.equal(formatMonth('2028-05', 'es'), 'may 2028');
  assert.equal(formatMonth('2028-13', 'en'), '2028-13');
  assert.equal(formatMonth('', 'en'), '');
});
