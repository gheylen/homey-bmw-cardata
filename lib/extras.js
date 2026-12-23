'use strict';

/**
 * What BMW does not send as single values: lists of service items and warnings, and the answers about
 * tyres and past charges. Shapes from real answers of 2026-12-22, except for warnings and charges (docs/cardata.md).
 */
const v = require('./values');

const MAX_TEXT = 100;

/** BMW writes "-" where it has nothing to say. */
function text(raw) {
  const found = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT) : '';
  return found === '-' ? '' : found;
}

const object = (raw) => (raw && typeof raw === 'object' ? raw : {});

/** The objects of a list that BMW sends as JSON in a text; undefined when it is not that. */
function list(raw) {
  let found = raw;
  try {
    if (typeof raw === 'string') found = JSON.parse(raw);
  } catch {
    return undefined;
  }
  return Array.isArray(found) ? found : undefined;
}

/** `[{ id, title, month, left, ok }]`: `month` is YYYY-MM or null, `left` BMW's own number or null, `ok` null when BMW does not say. */
function services(raw) {
  const items = list(raw);
  return items && items.map(object).map((item) => {
    const status = v.toWord(item.status);
    return {
      id: String(item.id ?? text(item.title)),
      title: text(item.title) || text(item.description),
      month: (/^\d{4}-(0[1-9]|1[0-2])/.exec(text(item.date)) || [null])[0],
      left: v.toNumber(item.unitOfLengthRemaining) ?? null,
      ok: status === undefined || status === '-' ? null : status === 'OK',
    };
  }).filter(({ id, title }) => id && title);
}

/** `[{ id, title }]`. BMW does not document this one: a plain text counts as a warning, and what cannot be read is not "no warning". */
function warnings(raw) {
  const items = list(raw);
  if (items) {
    const active = items.filter((item) => v.toWord(object(item).status) !== 'OK');
    const titles = active.map((item) => text(item) || text(object(item).title) || text(object(item).description) || text(object(item).text)).filter(Boolean);
    if (titles.length === 0 && active.length > 0) return undefined;
    return [...new Set(titles)].map((title) => ({ id: title, title }));
  }
  if (v.toWord(raw) === undefined || v.toNumber(raw) !== undefined || v.toBoolean(raw) !== undefined || !/^[^[{]/.test(raw.trim())) return undefined;
  return text(raw) ? [{ id: text(raw), title: text(raw) }] : [];
}

function season(raw) {
  const word = v.toWord(raw) || '';
  if (word.startsWith('ALL')) return 'all_season';
  return { SUMMER: 'summer', WINTER: 'winter' }[word] || null;
}

/** The tiles of BMW's tyre diagnosis; null for what it does not know. A car without the sensors answers with zeros and no colours. */
function tyreTiles(json) {
  const mounted = object(object(object(json).passengerCar).mountedTyres);
  const wheels = ['frontLeft', 'frontRight', 'rearLeft', 'rearRight'].map((name) => object(mounted[name]));
  const seasons = [...new Set(wheels.map((wheel) => season(object(wheel.season).season)))];
  const left = wheels.map(({ tyreWear }) => object(tyreWear)).filter(({ statusColor, dueMileage }) => statusColor && statusColor !== 'GREY' && dueMileage !== null)
    .map(({ dueMileage, unit }) => v.kilometres(dueMileage, unit)).filter((km) => km !== undefined);
  const colours = wheels.flatMap((wheel) => [wheel.tyreWear, wheel.tyreDefect, wheel.tyreProductionDate].map((part) => object(part).statusColor));
  const attention = colours.some((colour) => colour === 'RED' || colour === 'YELLOW');
  return {
    car_tyre_season: seasons.length === 1 ? seasons[0] : null,
    car_tyre_distance: left.length > 0 ? Math.min(...left) : null,
    car_tyres_worn: attention || (colours.includes('GREEN') ? false : null),
  };
}

/** BMW does not say whether its times are in seconds or milliseconds. */
const moment = (raw) => (Number.isFinite(raw) && raw > 0 ? raw * (raw < 1e11 ? 1000 : 1) : null);

/**
 * The charges that ended after `after`, the oldest first: `[{ endedAt, energy, from, to, minutes }]`. Addresses and positions stay behind here.
 * `complete`: only those with their energy; BMW may still have to work that out.
 */
function chargesSince(json, after, { complete = true } = {}) {
  const { data } = object(json);
  const percent = (raw) => v.percent(raw) ?? 0;
  return (Array.isArray(data) ? data : []).map(object)
    .map((charge) => ({
      endedAt: moment(charge.endTime),
      energy: Math.round((v.toNumber(charge.energyConsumedFromPowerGridKwh) ?? 0) * 100) / 100,
      from: percent(charge.displayedStartSoc),
      to: percent(charge.displayedSoc),
      minutes: Math.round((v.toNumber(charge.totalChargingDurationSec) ?? 0) / 60),
    }))
    .filter(({ endedAt, energy }) => endedAt !== null && endedAt > after && (energy > 0 || !complete) && energy < 1000)
    .sort((a, b) => a.endedAt - b.endedAt);
}

module.exports = {
  services, warnings, tyreTiles, chargesSince,
};
