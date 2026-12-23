'use strict';

const https = require('https');
const { CODES, CarDataError } = require('./errors');

const TIMEOUT_MS = 30000;
const MAX_BYTES = 4 * 1024 * 1024;

/**
 * The transport every module takes: `{ method, url, headers, body }` in,
 * `{ status, body, date }` out: the text, and the server's clock in ms or null. Rejects only when no whole answer arrived.
 */
function httpsTransport({ send = https.request, timeoutMs = TIMEOUT_MS } = {}) {
  return ({
    method, url, headers = {}, body,
  }) => new Promise((resolve, reject) => {
    const { protocol, host, pathname } = new URL(url);
    const fail = (why) => reject(new CarDataError(CODES.NETWORK, `${why} on ${method} ${host}${pathname}`, { transient: true }));
    if (protocol !== 'https:') {
      reject(new CarDataError(CODES.NETWORK, 'Only https is allowed'));
      return;
    }
    const all = { 'User-Agent': 'homey-bmw-cardata', Accept: 'application/json', ...headers };
    if (body !== undefined) all['Content-Length'] = Buffer.byteLength(body);
    const req = send(url, { method, headers: all, signal: AbortSignal.timeout(timeoutMs) }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) req.destroy(new Error('too large'));
        else chunks.push(chunk);
      });
      res.on('error', () => fail('Connection dropped'));
      res.on('end', () => resolve({
        status: res.statusCode, body: Buffer.concat(chunks).toString('utf8'), date: Date.parse((res.headers || {}).date) || null,
      }));
    });
    req.on('error', (err) => fail(err.name === 'AbortError' || err.name === 'TimeoutError' ? 'Timeout' : `Network error ${err.code || ''}`.trim()));
    req.end(body);
  });
}

/** Parsed JSON, or null for anything else. */
function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

module.exports = { httpsTransport, parseJson };
