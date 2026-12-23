'use strict';

/* Checks BMW's three addresses and refusals with invalid credentials: no account needed, nothing personal sent. */
const mqtt = require('mqtt');
const { API, AUTH, STREAM } = require('../lib/contract');
const { httpsTransport } = require('../lib/http');
const { OAuth } = require('../lib/oauth');

const NOBODY = '00000000-0000-4000-8000-000000000000';
const transport = httpsTransport();
const say = (what, result) => process.stdout.write(`${what}: ${result}\n`);

async function main() {
  await new OAuth({ transport }).start(NOBODY).then(() => say('sign-in', 'ACCEPTED?'), (err) => say('sign-in', `${err.code} ${err.status} ${err.id}`));
  const refresh = await transport({
    method: 'POST',
    url: AUTH.tokenUrl,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=refresh_token&refresh_token=invalid&client_id=${NOBODY}`,
  });
  say('refresh', `${refresh.status} ${refresh.body.slice(0, 200)}`);
  const api = await transport({
    method: 'GET', url: `${API.baseUrl}/customers/vehicles/mappings`, headers: { ...API.headers, Authorization: 'Bearer invalid' },
  });
  say('api', `${api.status} ${api.body.slice(0, 200)}`);
  for (const protocolVersion of [4, 5]) {
    await new Promise((resolve) => {
      const client = mqtt.connect({
        protocol: 'mqtts', host: STREAM.host, port: STREAM.port, servername: STREAM.host, protocolVersion, username: NOBODY, password: 'invalid', reconnectPeriod: 0, connectTimeout: 10000,
      });
      let result = 'closed without an answer';
      client.on('connect', () => {
        result = 'ACCEPTED?';
        client.end(true);
      });
      client.on('error', (err) => {
        result = `${err.code} ${err.message}`;
        client.end(true);
      });
      client.on('close', () => {
        say(`stream, MQTT ${protocolVersion}`, result);
        resolve();
      });
    });
  }
}

main().catch((err) => {
  say('failed', err.message);
  process.exitCode = 1;
});
