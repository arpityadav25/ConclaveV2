import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type http from 'node:http';
import type https from 'node:https';
import { createAuthHandlers } from './auth.ts';
import { createForwardHandler } from './forward.ts';
import {
  REMEMBER_ME_TTL_MS,
  SESSION_COOKIE_NAME,
  authenticateRequest,
  createFailedAuthLimiter,
  createSessionCookieValue,
  deriveSessionSigningKey,
  verifySessionCookieValue,
} from './security.ts';

function startAuthTestServer(options: { maxAuthFailures?: number } = {}): Promise<{
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = express();
  app.set('trust proxy', 1);

  const failedAuthLimiter = createFailedAuthLimiter(options.maxAuthFailures ?? 10, 15 * 60 * 1000);
  const authHandlers = createAuthHandlers({ failedAuthLimiter });

  const fakeRequest = ((_opts: https.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
    const req = new EventEmitter() as ReturnType<typeof https.request> & { destroyed: boolean };
    req.destroyed = false;
    req.write = () => true;
    req.destroy = () => {
      req.destroyed = true;
      return req;
    };
    req.end = () => {
      const stream = new PassThrough();
      const res = stream as unknown as http.IncomingMessage;
      res.statusCode = 200;
      res.headers = { 'content-type': 'application/json' };
      cb(res);
      stream.end(JSON.stringify({ ok: true, proxied: true }));
      return req;
    };
    return req;
  }) as typeof https.request;

  app.get('/api/auth/session', authHandlers.sessionStatus);
  app.post('/api/auth/login', express.json({ limit: '64kb' }), authHandlers.login);
  app.post('/api/auth/logout', authHandlers.logout);
  app.post(
    '/api/forward',
    express.json({ limit: '5mb' }),
    createForwardHandler({
      resolveHost: async () => [{ address: '104.18.7.192', family: 4 }],
      requestFn: fakeRequest,
      failedAuthLimiter,
    })
  );
  app.use('/api', (req, res) => {
    const expectedToken = process.env.ACCESS_TOKEN;
    const auth = authenticateRequest(req, expectedToken, {
      sessionSecret: process.env.SESSION_SECRET,
    });
    if (!auth.authenticated) {
      res.status(401).json({ error: 'Unauthorized: invalid or missing access token.' });
      return;
    }
    res.status(404).json({ error: 'Endpoint not found.' });
  });

  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function extractCookiePair(setCookieHeader: string | null): { nameValue: string; raw: string } {
  assert.ok(setCookieHeader, 'Expected Set-Cookie header to be present');
  const firstSemi = setCookieHeader.indexOf(';');
  const nameValue = firstSemi === -1 ? setCookieHeader : setCookieHeader.slice(0, firstSemi);
  return { nameValue, raw: setCookieHeader };
}

test('with no valid cookie or token, every API route returns 401', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  process.env.ACCESS_TOKEN = 'super-secret-access-token';
  const server = await startAuthTestServer();
  try {
    const sessionRes = await fetch(`${server.baseUrl}/api/auth/session`);
    assert.equal(sessionRes.status, 401);

    const loginRes = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(loginRes.status, 401);

    const logoutRes = await fetch(`${server.baseUrl}/api/auth/logout`, {
      method: 'POST',
    });
    assert.equal(logoutRes.status, 401);

    const forwardRes = await fetch(`${server.baseUrl}/api/forward`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://api.openai.com/v1/models', method: 'GET' }),
    });
    assert.equal(forwardRes.status, 401);

    const unknownApiRes = await fetch(`${server.baseUrl}/api/anything-else`);
    assert.equal(unknownApiRes.status, 401);
  } finally {
    await server.close();
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});

test('valid token sets signed HttpOnly cookie and cookie alone authorizes API calls; sign out clears access', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  const prevSecret = process.env.SESSION_SECRET;
  const token = 'super-secret-token-value-123';
  const sessionSecret = 'optional-cookie-signing-secret-xyz';
  process.env.ACCESS_TOKEN = token;
  process.env.SESSION_SECRET = sessionSecret;

  const logs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => logs.push(args.map(String).join(' '));
  console.error = (...args: unknown[]) => logs.push(args.map(String).join(' '));

  const server = await startAuthTestServer();
  try {
    // 1. Invalid token is rejected and sets no cookie
    const badLogin = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'wrong-token', remember: true }),
    });
    assert.equal(badLogin.status, 401);
    assert.equal(badLogin.headers.get('set-cookie'), null);

    // 2. Valid token with Remember ON (default) sets 30-day HttpOnly, SameSite=Lax cookie (+ Secure on HTTPS)
    const loginRes = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-Proto': 'https',
      },
      body: JSON.stringify({ token, remember: true }),
    });
    assert.equal(loginRes.status, 200);
    const loginText = await loginRes.text();
    const loginJson = JSON.parse(loginText) as {
      authenticated: boolean;
      remembered: boolean;
      expiresAt: number;
    };
    assert.equal(loginJson.authenticated, true);
    assert.equal(loginJson.remembered, true);
    assert.ok(loginJson.expiresAt > Date.now() + 29 * 24 * 60 * 60 * 1000);

    const { nameValue: cookiePair, raw: rawSetCookie } = extractCookiePair(
      loginRes.headers.get('set-cookie')
    );
    assert.match(rawSetCookie, new RegExp(`^${SESSION_COOKIE_NAME}=`));
    assert.match(rawSetCookie, /HttpOnly/i);
    assert.match(rawSetCookie, /SameSite=Lax/i);
    assert.match(rawSetCookie, /Secure/i);
    assert.match(rawSetCookie, /Max-Age=2592000/i);

    // Neither raw token nor session secret may ever appear in response body, cookie, or logs
    const derivedKeyHex = deriveSessionSigningKey(token, sessionSecret).toString('hex');
    assert.equal(loginText.includes(token), false);
    assert.equal(loginText.includes(sessionSecret), false);
    assert.equal(rawSetCookie.includes(token), false);
    assert.equal(rawSetCookie.includes(sessionSecret), false);
    assert.equal(rawSetCookie.includes(derivedKeyHex), false);

    // 3. Remember OFF emits a browser-session cookie without Max-Age/Expires
    const sessionOnlyRes = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token, remember: false }),
    });
    assert.equal(sessionOnlyRes.status, 200);
    const sessionOnlySetCookie = sessionOnlyRes.headers.get('set-cookie') ?? '';
    assert.doesNotMatch(sessionOnlySetCookie, /Max-Age=/i);
    assert.doesNotMatch(sessionOnlySetCookie, /Expires=/i);

    // 4. Cookie alone (no Authorization header) authorizes GET /api/auth/session & POST /api/forward
    const sessionRes = await fetch(`${server.baseUrl}/api/auth/session`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(sessionRes.status, 200);
    const sessionBody = (await sessionRes.json()) as { authenticated: boolean; via: string };
    assert.equal(sessionBody.authenticated, true);
    assert.equal(sessionBody.via, 'cookie');

    const forwardWithCookie = await fetch(`${server.baseUrl}/api/forward`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: cookiePair,
      },
      body: JSON.stringify({
        url: 'https://api.openai.com/v1/models',
        method: 'GET',
      }),
    });
    assert.equal(forwardWithCookie.status, 200);
    assert.deepEqual(await forwardWithCookie.json(), { ok: true, proxied: true });

    // 5. Existing Bearer token header still works cleanly
    const forwardWithBearer = await fetch(`${server.baseUrl}/api/forward`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        url: 'https://api.openai.com/v1/models',
        method: 'GET',
      }),
    });
    assert.equal(forwardWithBearer.status, 200);

    // 6. Sign out clears the cookie and revokes access on the server side cleanly
    const logoutRes = await fetch(`${server.baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookiePair },
    });
    assert.equal(logoutRes.status, 200);
    const clearedSetCookie = logoutRes.headers.get('set-cookie') ?? '';
    assert.match(clearedSetCookie, new RegExp(`^${SESSION_COOKIE_NAME}=;`));
    assert.match(clearedSetCookie, /Expires=Thu, 01 Jan 1970/i);

    const combinedLogText = logs.join('\n');
    assert.equal(combinedLogText.includes(token), false);
    assert.equal(combinedLogText.includes(sessionSecret), false);
  } finally {
    console.log = origLog;
    console.error = origErr;
    await server.close();
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
    if (prevSecret === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevSecret;
  }
});

test('expired or tampered cookie is rejected across endpoints', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  const token = 'cookie-integrity-token';
  process.env.ACCESS_TOKEN = token;

  // Verify expiry & tampering at helper level first
  const issuedNow = 1_700_000_000_000;
  const issued = createSessionCookieValue(token, true, { now: issuedNow });
  assert.ok(issued);
  assert.equal(
    verifySessionCookieValue(issued.value, token, { now: issuedNow + 1_000 }).valid,
    true
  );
  assert.equal(
    verifySessionCookieValue(issued.value, token, { now: issuedNow + REMEMBER_ME_TTL_MS + 1 }).valid,
    false
  );
  // Token rotation invalidates old cookies
  assert.equal(
    verifySessionCookieValue(issued.value, 'rotated-new-token', { now: issuedNow + 1_000 }).valid,
    false
  );

  // Tampered payload or signature fails verification (flip middle char to avoid unused base64url trailing bits)
  const [payloadB64, sigB64] = issued.value.split('.');
  const flipMiddleChar = (s: string) => {
    const mid = Math.floor(s.length / 2);
    return `${s.slice(0, mid)}${s[mid] === 'A' ? 'B' : 'A'}${s.slice(mid + 1)}`;
  };
  const tamperedPayload = `${flipMiddleChar(payloadB64)}.${sigB64}`;
  const tamperedSig = `${payloadB64}.${flipMiddleChar(sigB64)}`;
  assert.equal(verifySessionCookieValue(tamperedPayload, token, { now: issuedNow + 100 }).valid, false);
  assert.equal(verifySessionCookieValue(tamperedSig, token, { now: issuedNow + 100 }).valid, false);

  const server = await startAuthTestServer();
  try {
    // Expired cookie (issued 31 days ago) rejected with 401
    const oldCookie = createSessionCookieValue(token, true, {
      now: Date.now() - (REMEMBER_ME_TTL_MS + 60_000),
    });
    assert.ok(oldCookie);

    const expiredForward = await fetch(`${server.baseUrl}/api/forward`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${SESSION_COOKIE_NAME}=${oldCookie.value}`,
      },
      body: JSON.stringify({ url: 'https://api.openai.com/v1/models', method: 'GET' }),
    });
    assert.equal(expiredForward.status, 401);

    const tamperedForward = await fetch(`${server.baseUrl}/api/forward`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${SESSION_COOKIE_NAME}=${tamperedSig}`,
      },
      body: JSON.stringify({ url: 'https://api.openai.com/v1/models', method: 'GET' }),
    });
    assert.equal(tamperedForward.status, 401);

    // Cross-origin cookie request must be blocked
    const freshCookie = createSessionCookieValue(token, true);
    assert.ok(freshCookie);
    const csrfBlocked = await fetch(`${server.baseUrl}/api/forward`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${SESSION_COOKIE_NAME}=${freshCookie.value}`,
        Origin: 'https://evil.example.com',
      },
      body: JSON.stringify({ url: 'https://api.openai.com/v1/models', method: 'GET' }),
    });
    assert.equal(csrfBlocked.status, 403);
  } finally {
    await server.close();
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});

test('failed unlock rate limit triggers after 10 failures and returns 429 lockout', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  const token = 'correct-token';
  process.env.ACCESS_TOKEN = token;
  const server = await startAuthTestServer({ maxAuthFailures: 10 });

  try {
    // 10 bad attempts return 401
    for (let i = 0; i < 10; i += 1) {
      const res = await fetch(`${server.baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: `wrong-${i}` }),
      });
      assert.equal(res.status, 401);
    }

    // 11th attempt (even with right token) is locked out with 429 + Retry-After
    const lockedRes = await fetch(`${server.baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    assert.equal(lockedRes.status, 429);
    const retryAfter = Number(lockedRes.headers.get('retry-after'));
    assert.ok(Number.isFinite(retryAfter) && retryAfter > 0);
  } finally {
    await server.close();
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});
