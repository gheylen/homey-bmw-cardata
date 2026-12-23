'use strict';

/** Second line of defence for logs: code here never logs a token, body or VIN on purpose. */
const PATTERNS = [
  [/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, '[jwt]'],
  [/\bBearer\s+\S+/gi, 'Bearer [redacted]'],
  [/\b((?:access|refresh|id)_token|device_code|user_code|code_verifier|client_id)(["']?\s*[=:]\s*["']?)[^&\s"',}]+/gi, '$1$2[redacted]'],
  [/\b(?=[A-HJ-NPR-Z0-9]*\d)[A-HJ-NPR-Z0-9]{17}\b/g, '[vin]'],
  [/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, '[id]'],
];

function redact(text) {
  return PATTERNS.reduce((out, [re, to]) => out.replace(re, to), String(text));
}

module.exports = { redact };
