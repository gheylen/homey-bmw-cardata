'use strict';

const EARTH_METRES = 6371008.8;
const rad = (deg) => (deg * Math.PI) / 180;

/** Great-circle distance between two `{ latitude, longitude }` points. */
function distanceMetres(a, b) {
  const h = Math.sin(rad(b.latitude - a.latitude) / 2) ** 2
    + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(rad(b.longitude - a.longitude) / 2) ** 2;
  return 2 * EARTH_METRES * Math.asin(Math.min(1, Math.sqrt(h)));
}

module.exports = { distanceMetres };
