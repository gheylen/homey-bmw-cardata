'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const v = require('../lib/values');

test('numbers: only whole numeric texts count', () => {
  assert.equal(v.toNumber('42.5'), 42.5);
  assert.equal(v.toNumber('-3'), -3);
  for (const bad of ['', ' ', '-NA-', 'INVALID', '12abc', '0x10', null, undefined, NaN, {}]) assert.equal(v.toNumber(bad), undefined, String(bad));
});

test('booleans: plain and ASN_ spellings, never a guess', () => {
  assert.equal(v.toBoolean('true'), true);
  assert.equal(v.toBoolean('ASN_isTrue'), true);
  assert.equal(v.toBoolean('ASN_isFalse'), false);
  assert.equal(v.toBoolean(false), false);
  for (const bad of ['ASN_isUnknown', '', '1', null, undefined]) assert.equal(v.toBoolean(bad), undefined, String(bad));
});

test('units are converted', () => {
  assert.equal(v.kilometres('100', 'mi'), 161);
  assert.equal(v.kilometres('100', 'km'), 100);
  assert.equal(v.litres('10', 'gal'), 37.9);
  assert.equal(v.bar('240', 'kPa'), 2.4);
  assert.equal(v.kilowatts('11000', 'W'), 11);
  assert.equal(v.volts('14.44'), 14.44);
});

test('values outside their range are unknown', () => {
  assert.equal(v.percent('255'), undefined);
  assert.equal(v.percent('0'), 0);
  assert.equal(v.volts('0'), undefined);
  assert.equal(v.bar('0', 'kPa'), undefined);
  assert.deepEqual([v.bar('0.8', 'bar'), v.bar('80', 'kPa'), v.bar('0.05', 'bar')], [0.8, 0.8, undefined], 'nearly flat, in any unit');
});

test('dates: European, American and ISO; impossible ones are unknown', () => {
  for (const midnight of ['30.09.2027 22:00 UTC', '09.30.2027 22:00 UTC', '09/30/2027 22:00 UTC', '2027-09-30T22:00:00Z']) {
    assert.equal(v.dateOnly(midnight), '2027-10-01', `${midnight} is midnight in Munich`);
  }
  assert.equal(v.dateOnly('30.09.2027 12:00 UTC'), '2027-09-30');
  assert.equal(v.dateOnly('30.09.2027'), '2027-09-30');
  assert.equal(v.dateOnly('31.02.2027'), undefined);
  assert.equal(v.dateOnly('soon'), undefined);
});
