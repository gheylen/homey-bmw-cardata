'use strict';

const crypto = require('crypto');
const { AUTH } = require('./contract');
const { CODES, CarDataError } = require('./errors');
const { parseJson } = require('./http');

const CLIENT_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function form(fields) {
  return new URLSearchParams(fields).toString();
}

/** BMW decides whether a confirmation in the last seconds still counts. */
const GRACE_MS = 15 * 1000;

/** The refusals that end a sign-in. Anything else is tried again: tokens that do not come back run out by themselves after two weeks. */
const FINAL = ['invalid_grant', 'invalid_token', 'expired_token', 'access_denied', 'invalid_client', 'unauthorized_client', 'invalid_request'];

/** BMW's own word for a refusal, for the log: a plain word only, never a value. */
const wordOf = ({ error }) => (/^[a-z_]{1,40}$/.test(error) ? ` ${error}` : '');

/** BMW's sign-in: the OAuth device code flow with PKCE, and token refresh. The user never types a password here. */
class OAuth {
  constructor({ transport, now = Date.now, randomBytes = crypto.randomBytes }) {
    this._transport = transport;
    this._now = now;
    this._randomBytes = randomBytes;
  }

  async _post(url, fields) {
    const { status, body } = await this._transport({
      method: 'POST', url, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: form(fields),
    });
    return { status, json: parseJson(body) || {} };
  }

  /** Start signing in. `scopes` says which CarData services the client ID is subscribed to. */
  async start(clientId, scopes = [AUTH.apiScope, AUTH.streamScope]) {
    const id = String(clientId || '').trim();
    if (!CLIENT_ID.test(id)) throw new CarDataError(CODES.BAD_CLIENT_ID);
    const verifier = this._randomBytes(32).toString('base64url');
    const { status, json } = await this._post(AUTH.deviceCodeUrl, {
      client_id: id,
      response_type: 'device_code',
      scope: [...AUTH.baseScopes, ...scopes].join(' '),
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
    });
    if (status >= 500 || status === 429) throw new CarDataError(CODES.HTTP, `Sign-in start: HTTP ${status}`, { status, transient: true });
    if (status !== 200) throw new CarDataError(CODES.BAD_CLIENT_ID, `Sign-in start refused: HTTP ${status}${wordOf(json)}`, { status, id: json.error });
    if (!json.device_code || !json.user_code) throw new CarDataError(CODES.BAD_RESPONSE, 'Sign-in start: fields missing');
    return {
      clientId: id,
      verifier,
      deviceCode: json.device_code,
      userCode: String(json.user_code),
      url: OAuth.signInUrl(json.verification_uri, json.user_code),
      intervalMs: Math.max(5, Number(json.interval) || 5) * 1000,
      expiresAt: this._now() + (Number(json.expires_in) || 300) * 1000,
    };
  }

  /** The page to open, only ever on BMW's own domain. */
  static signInUrl(uri, userCode) {
    let url;
    try {
      url = new URL(uri);
    } catch {
      throw new CarDataError(CODES.BAD_RESPONSE, 'Sign-in start: no usable link');
    }
    if (url.protocol !== 'https:' || !/(^|\.)bmwgroup\.com$/.test(url.hostname)) {
      throw new CarDataError(CODES.BAD_RESPONSE, 'Sign-in start: the link is not BMW\'s');
    }
    url.searchParams.set('user_code', userCode);
    return url.toString();
  }

  /** Ask once whether the user confirmed: `{ tokens }`, or `{ pending: true, slowDown }`. */
  async poll(flow) {
    if (this._now() >= flow.expiresAt + GRACE_MS) throw new CarDataError(CODES.CODE_EXPIRED);
    const { status, json } = await this._post(AUTH.tokenUrl, {
      client_id: flow.clientId, device_code: flow.deviceCode, grant_type: AUTH.deviceGrant, code_verifier: flow.verifier,
    });
    if (status === 200) return { tokens: this._tokens(json) };
    if (json.error === 'authorization_pending' || json.error === 'slow_down' || status >= 500 || status === 429) {
      return { pending: true, slowDown: json.error === 'slow_down' || status === 429 };
    }
    if (json.error === 'access_denied') throw new CarDataError(CODES.ACCESS_DENIED);
    if (json.error === 'expired_token') throw new CarDataError(CODES.CODE_EXPIRED);
    if (json.error === 'invalid_client') throw new CarDataError(CODES.BAD_CLIENT_ID);
    throw new CarDataError(CODES.HTTP, `Sign-in: HTTP ${status}${wordOf(json)}`, { status });
  }

  async refresh(clientId, refreshToken) {
    const { status, json } = await this._post(AUTH.tokenUrl, {
      grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId,
    });
    if (status === 200) return this._tokens(json);
    if ([400, 401, 403].includes(status) && FINAL.includes(json.error)) {
      throw new CarDataError(CODES.LOGIN_EXPIRED, `Refresh refused: HTTP ${status}${wordOf(json)}`, { status });
    }
    throw new CarDataError(CODES.HTTP, `Refresh: HTTP ${status}${wordOf(json)}`, { status, transient: true });
  }

  _tokens(json) {
    if (!json.access_token || !json.refresh_token || !json.gcid) throw new CarDataError(CODES.BAD_RESPONSE, 'Tokens: fields missing');
    const now = this._now();
    return {
      gcid: json.gcid,
      accessToken: json.access_token,
      idToken: json.id_token || null,
      refreshToken: json.refresh_token,
      scopes: String(json.scope || '').split(/\s+/).filter(Boolean),
      expiresAt: now + (Number(json.expires_in) || 3600) * 1000,
      refreshExpiresAt: now + AUTH.refreshTokenMs,
    };
  }
}

module.exports = { OAuth };
