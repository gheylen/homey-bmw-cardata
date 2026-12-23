'use strict';

/** Error codes the app tells apart; each has a text under `errors.<code>` in /locales. */
const CODES = Object.freeze({
  BAD_CLIENT_ID: 'bad_client_id',
  ACCESS_DENIED: 'access_denied',
  CODE_EXPIRED: 'code_expired',
  LOGIN_EXPIRED: 'login_expired',
  OTHER_ACCOUNT: 'other_account',
  NO_VEHICLES: 'no_vehicles',
  NO_PERMISSION: 'no_permission',
  NO_API_SCOPE: 'no_api_scope',
  QUOTA: 'quota',
  QUOTA_KEPT: 'quota_kept',
  CONTAINERS_FULL: 'containers_full',
  NETWORK: 'network',
  HTTP: 'http',
  BAD_RESPONSE: 'bad_response',
});

/** `message` never holds a URL query, header, body or token; `id` is BMW's own error id (CU-...). */
class CarDataError extends Error {
  constructor(code, message, { status, id, transient = false } = {}) {
    super(message || code);
    this.name = 'CarDataError';
    this.code = code;
    this.status = status;
    this.id = id;
    this.transient = transient;
  }
}

/** The sentence a user reads for an error; `t` is Homey's __. */
function userMessage(err, t) {
  const known = err instanceof CarDataError;
  const text = t(`errors.${known ? err.code : 'unknown'}`);
  return known && /^CU-\d+$/.test(err.id || '') ? `${text} (${err.id})` : text;
}

module.exports = { CODES, CarDataError, userMessage };
