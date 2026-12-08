/**
 * The development email routes that must answer only this machine (job list, test sends): behind a
 * reverse proxy every connection is loopback, so a request carrying proxy headers must be refused.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';

let server: Server;
let base = '';

before(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: 'mongodb://127.0.0.1:1/insuraa_devroutes_test',
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  });
  const { emailDevRoutes } = await import('../../src/modules/platform/email/email.dev.routes.js');
  const app = express();
  app.use(express.json());
  app.use('/api/dev', emailDevRoutes());
  server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/dev`;
});

after(async () => {
  await new Promise((r) => server.close(r));
});

const send = (headers: Record<string, string> = {}) =>
  fetch(`${base}/emails/email_verification/send`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ to: 'not-an-email' }) });

test('a request that came through a proxy (nginx, Cloudflare) is refused, even on a loopback connection', async () => {
  for (const h of [{ 'X-Forwarded-For': '203.0.113.7' }, { 'X-Real-IP': '203.0.113.7' }, { Forwarded: 'for=203.0.113.7' }, { 'CF-Connecting-IP': '203.0.113.7' }]) {
    assert.equal((await send(h)).status, 403, JSON.stringify(h));
    assert.equal((await fetch(`${base}/emails/jobs`, { headers: h })).status, 403, `jobs ${JSON.stringify(h)}`);
  }
});

test('a request really made on this machine still reaches the route', async () => {
  const r = await send();
  assert.equal(r.status, 400, 'passes the local check, then the "to" address is rejected');
});
