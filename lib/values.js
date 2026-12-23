'use strict';

/**
 * BMW sends every value as text with a unit. Each reader returns undefined
 * for anything it does not recognise: unknown never becomes 0, closed or unlocked.
 */
function toNumber(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw !== 'string' || !/^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(raw)) return undefined;
  return Number(raw);
}

function toBoolean(raw) {
  if (typeof raw === 'boolean') return raw;
  const text = String(raw).trim().toLowerCase().replace(/^asn_/, '');
  if (['true', 'istrue'].includes(text)) return true;
  if (['false', 'isfalse'].includes(text)) return false;
  return undefined;
}

/** As toBoolean, and 1 or 0. */
const toFlag = (raw) => ({ 1: true, 0: false }[toNumber(raw)] ?? toBoolean(raw));

/** Upper-case word without BMW's ASN_ prefix; undefined for its several ways of saying "no value". */
function toWord(raw) {
  if (typeof raw !== 'string') return undefined;
  const word = raw.trim().toUpperCase().replace(/^ASN_/, '');
  return ['', 'INVALID', 'UNKNOWN', 'NULL', '-NA-', 'NA', 'SIGNAL_INVALID', 'ISUNKNOWN', 'ISINVALID'].includes(word) ? undefined : word;
}

/** Doors, boot and bonnet: the catalogue promises true or false, real cars answer CLOSED (2026-12-22). */
function toOpen(raw) {
  const word = toWord(raw);
  if (word === 'OPEN' || word === 'INTERMEDIATE') return true;
  return word === 'CLOSED' ? false : toBoolean(raw);
}

const round = (n, decimals) => Math.round(n * 10 ** decimals) / 10 ** decimals;
const unitOf = (unit) => String(unit || '').trim().toLowerCase();

function ranged(raw, min, max) {
  const n = toNumber(raw);
  return n === undefined || n < min || n > max ? undefined : n;
}

const percent = (raw) => ranged(raw, 0, 100);

const toKilometres = (n, unit) => (n === undefined ? undefined : Math.round(['mi', 'mile', 'miles'].includes(unitOf(unit)) ? n * 1.609344 : n));
const kilometres = (raw, unit) => toKilometres(ranged(raw, 0, 2000000), unit);
/** To the next service: below zero when it is overdue. */
const serviceKilometres = (raw, unit) => toKilometres(ranged(raw, -200000, 200000), unit);

function litres(raw, unit) {
  const n = ranged(raw, 0, 200);
  if (n === undefined) return undefined;
  // the catalogue pairs 100 L with 26.5 gal, so its gallon is the US one
  return round(['gal', 'gallon', 'gallons'].includes(unitOf(unit)) ? n * 3.785411784 : n, 1);
}

/** 0 is taken for no reading: a flat tyre still weighs a little, a sensor that sleeps does not. */
function bar(raw, unit) {
  const n = ranged(raw, 0, 1000);
  if (n === undefined) return undefined;
  const pressure = round(n * ({ bar: 1, psi: 0.0689476 }[unitOf(unit)] || 0.01), 2);
  return pressure < 0.1 ? undefined : pressure;
}

function volts(raw) {
  const n = ranged(raw, 5, 20);
  return n === undefined ? undefined : round(n, 2);
}

function kilowatts(raw, unit) {
  const n = ranged(raw, 0, 1000000);
  if (n === undefined) return undefined;
  return round(unitOf(unit) === 'kw' ? n : n / 1000, 2);
}

const minutes = (raw) => ranged(raw, 0, 65500);

const BMW_DAY = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin', dateStyle: 'short' });

/** BMW's `dd.mm.yyyy hh:mm UTC`, the same with the month first, or ISO 8601, as YYYY-MM-DD. 23:00 UTC is the next day where BMW set it. */
function dateOnly(raw) {
  if (typeof raw !== 'string') return undefined;
  const text = raw.trim();
  const european = /^(\d{2})\.(\d{2})\.(\d{4})\b/.exec(text);
  const american = /^(\d{2})\/(\d{2})\/(\d{4})\b/.exec(text);
  let iso;
  if (european && Number(european[2]) > 12) iso = `${european[3]}-${european[1]}-${european[2]}`;
  else if (european) iso = `${european[3]}-${european[2]}-${european[1]}`;
  else if (american) iso = `${american[3]}-${american[1]}-${american[2]}`;
  else iso = (/^\d{4}-\d{2}-\d{2}/.exec(text) || [])[0];
  const parsed = iso ? new Date(`${iso}T00:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || !parsed.toISOString().startsWith(iso)) return undefined;
  const [, hours, minute] = /[ T](\d{2}):(\d{2})/.exec(text) || [];
  return hours === undefined ? iso : BMW_DAY.format(new Date(parsed.getTime() + (Number(hours) * 60 + Number(minute)) * 60000));
}

/** Milliseconds of an ISO 8601 stamp, or null. */
function timestamp(raw) {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(raw)) return null;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? null : ms;
}

module.exports = {
  toNumber, toBoolean, toFlag, toWord, toOpen, percent, kilometres, serviceKilometres, litres, bar, volts, kilowatts, minutes, dateOnly, timestamp,
};
