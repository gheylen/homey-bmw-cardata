'use strict';

/** Locales for dates on tiles, by Homey language; any other language gets the English one. */
const LOCALES = Object.freeze({
  en: 'en-GB', nl: 'nl', de: 'de', fr: 'fr', es: 'es',
});

const locale = (language) => (Object.hasOwn(LOCALES, language) ? LOCALES[language] : LOCALES.en);

/** An instant in Homey's zone, as "22 Dec 2026, 15:04". */
function formatTime(ms, timeZone, language) {
  return new Intl.DateTimeFormat(locale(language), {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false, timeZone,
  }).format(new Date(ms));
}

/** A month as BMW gives it, "2028-11", as "Nov 2028"; anything else as it is. */
function formatMonth(month, language) {
  const [, year, number] = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month) || [];
  if (!year) return month;
  return new Intl.DateTimeFormat(locale(language), { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(Date.UTC(year, number - 1));
}

module.exports = { formatTime, formatMonth };
