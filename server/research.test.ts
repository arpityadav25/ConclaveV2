import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type https from 'node:https';
import {
  createResearchHandler,
  createResearchStatusHandler,
  extractReadableTextFromHtml,
  parseResearchPayload,
  validatePublicHttpsUrl,
} from './research.ts';
import { createSessionCookieValue, SESSION_COOKIE_NAME } from './security.ts';

function startTestServer(options: {
  research: express.RequestHandler;
  status: express.RequestHandler;
}): Promise<{ port: number; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.get('/api/research/status', options.status);
  app.post('/api/research', options.research);
  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const addr = server.address() as { port: number };
      resolve({
        port: addr.port,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

function makeFakeHttpsRequest(
  handler: (opts: https.RequestOptions) => {
    status: number;
    headers?: Record<string, string>;
    body: string;
  }
): typeof https.request {
  return ((opts: https.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
    const req = new EventEmitter() as ReturnType<typeof https.request> & { destroyed: boolean };
    req.destroyed = false;
    req.write = () => true;
    req.destroy = () => {
      req.destroyed = true;
      return req;
    };
    req.end = () => {
      setTimeout(() => {
        if (req.destroyed) return;
        const reply = handler(opts);
        const stream = new PassThrough();
        const res = stream as unknown as http.IncomingMessage;
        res.statusCode = reply.status;
        res.headers = reply.headers ?? { 'content-type': 'text/html; charset=utf-8' };
        cb(res);
        stream.end(reply.body);
      }, 5);
      return req;
    };
    return req;
  }) as typeof https.request;
}

test('validatePublicHttpsUrl enforces public HTTPS port 443 and blocks internal/private hosts', () => {
  assert.equal(validatePublicHttpsUrl('https://example.com/report').ok, true);
  assert.equal(validatePublicHttpsUrl('http://example.com/report').ok, false);
  assert.equal(validatePublicHttpsUrl('https://example.com:8443/report').ok, false);
  assert.equal(validatePublicHttpsUrl('https://user:pass@example.com/').ok, false);
  assert.equal(validatePublicHttpsUrl('https://localhost/admin').ok, false);
  assert.equal(validatePublicHttpsUrl('https://127.0.0.1/').ok, false);
  assert.equal(validatePublicHttpsUrl('https://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(validatePublicHttpsUrl('https://10.0.0.5/internal').ok, false);
});

test('extractReadableTextFromHtml removes scripts, styles, and tags cleanly', () => {
  const html = `
    <html>
      <head>
        <title>Annual Market &amp; Policy Report</title>
        <style>.secret{display:none}</style>
        <script>alert("xss")</script>
      </head>
      <body>
        <h1>Headline</h1>
        <p>Adopted by <b>12 cities</b> in 2025 &amp; expanding.</p>
      </body>
    </html>
  `;
  const extracted = extractReadableTextFromHtml(html, 500);
  assert.equal(extracted.title, 'Annual Market & Policy Report');
  assert.match(extracted.text, /Headline/);
  assert.match(extracted.text, /Adopted by 12 cities in 2025 & expanding\./);
  assert.doesNotMatch(extracted.text, /alert|display:none|<script|<p>/i);
});

test('parseResearchPayload validates actions, queries, and URLs', () => {
  assert.equal(parseResearchPayload({ action: 'other' }).ok, false);
  assert.equal(parseResearchPayload({ action: 'search_web', query: '   ' }).ok, false);
  assert.equal(
    parseResearchPayload({ action: 'search_web', query: 'solar storage costs 2025' }).ok,
    true
  );
  assert.equal(
    parseResearchPayload({ action: 'fetch_page', url: 'http://example.com' }).ok,
    false
  );
  assert.equal(
    parseResearchPayload({ action: 'fetch_page', url: 'https://example.com/docs' }).ok,
    true
  );
});

test('research routes fail closed without auth and block cross-origin cookie POSTs', async () => {
  const env = { ACCESS_TOKEN: 'secret-token-123' } as NodeJS.ProcessEnv;
  const server = await startTestServer({
    status: createResearchStatusHandler({ env }),
    research: createResearchHandler({
      env,
      resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      requestFn: makeFakeHttpsRequest(() => ({ status: 200, body: '{}' })),
    }),
  });

  try {
    const unauthStatus = await fetch(`http://127.0.0.1:${server.port}/api/research/status`);
    assert.equal(unauthStatus.status, 401);

    const unauthPost = await fetch(`http://127.0.0.1:${server.port}/api/research`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'search_web', query: 'test' }),
    });
    assert.equal(unauthPost.status, 401);

    const cookie = createSessionCookieValue('secret-token-123', false)!;
    const crossOriginPost = await fetch(`http://127.0.0.1:${server.port}/api/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(cookie.value)}`,
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ action: 'search_web', query: 'test' }),
    });
    assert.equal(crossOriginPost.status, 403);
  } finally {
    await server.close();
  }
});

test('search_web returns normalized results from configured Tavily/Brave provider without leaking keys', async () => {
  const env = {
    ACCESS_TOKEN: 'secret-token-123',
    BRAVE_API_KEY: 'brave-super-secret',
  } as NodeJS.ProcessEnv;

  let requestedHost = '';
  let sentBraveHeader = '';
  const server = await startTestServer({
    status: createResearchStatusHandler({ env }),
    research: createResearchHandler({
      env,
      resolveHost: async () => [{ address: '104.18.12.34', family: 4 }],
      requestFn: makeFakeHttpsRequest((opts) => {
        requestedHost = String(opts.hostname ?? '');
        sentBraveHeader = String((opts.headers as Record<string, string>)['X-Subscription-Token'] ?? '');
        return {
          status: 200,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            web: {
              results: [
                {
                  title: 'IEA Grid Storage <b>2025</b>',
                  url: 'https://www.iea.org/reports/grid-storage-2025',
                  description: 'Utility-scale battery deployments grew 35% year over year.',
                },
                {
                  title: 'Blocked HTTP Result',
                  url: 'http://insecure.example.com/bad',
                  description: 'Should be filtered out',
                },
              ],
            },
          }),
        };
      }),
    }),
  });

  try {
    const statusRes = await fetch(`http://127.0.0.1:${server.port}/api/research/status`, {
      headers: { Authorization: 'Bearer secret-token-123' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      serverSearchConfigured: boolean;
      configuredProviders: string[];
    };
    assert.equal(statusJson.serverSearchConfigured, true);
    assert.deepEqual(statusJson.configuredProviders, ['brave']);

    const searchRes = await fetch(`http://127.0.0.1:${server.port}/api/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token-123',
      },
      body: JSON.stringify({ action: 'search_web', query: 'utility battery storage 2025' }),
    });
    assert.equal(searchRes.status, 200);
    assert.equal(requestedHost, 'api.search.brave.com');
    assert.equal(sentBraveHeader, 'brave-super-secret');
    const json = (await searchRes.json()) as {
      provider: string;
      results: Array<{ title: string; url: string; snippet: string }>;
    };
    assert.equal(json.provider, 'brave');
    assert.equal(json.results.length, 1);
    assert.equal(json.results[0].title, 'IEA Grid Storage 2025');
    assert.equal(json.results[0].url, 'https://www.iea.org/reports/grid-storage-2025');
  } finally {
    await server.close();
  }
});

test('fetch_page sanitizes HTML and blocks redirects to private hosts or DNS SSRF', async () => {
  const env = { ACCESS_TOKEN: 'secret-token-123' } as NodeJS.ProcessEnv;

  const server = await startTestServer({
    status: createResearchStatusHandler({ env }),
    research: createResearchHandler({
      env,
      resolveHost: async (hostname) => {
        if (hostname === 'rebind.example') {
          throw new Error('Resolved address belongs to a blocked private or loopback range.');
        }
        return [{ address: '93.184.216.34', family: 4 }];
      },
      requestFn: makeFakeHttpsRequest((opts): {
        status: number;
        headers?: Record<string, string>;
        body: string;
      } => {
        if (opts.hostname === 'redir-private.example') {
          return {
            status: 302,
            headers: { location: 'https://127.0.0.1/secret' },
            body: '',
          };
        }
        return {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: '<html><head><title>Safe Page</title></head><body><script>evil()</script><p>Verified metric: 42 GW.</p></body></html>',
        };
      }),
    }),
  });

  try {
    const blockedDns = await fetch(`http://127.0.0.1:${server.port}/api/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token-123',
      },
      body: JSON.stringify({ action: 'fetch_page', url: 'https://rebind.example/page' }),
    });
    assert.equal(blockedDns.status, 403);

    const blockedRedirect = await fetch(`http://127.0.0.1:${server.port}/api/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token-123',
      },
      body: JSON.stringify({ action: 'fetch_page', url: 'https://redir-private.example/start' }),
    });
    assert.equal(blockedRedirect.status, 403);

    const safeRes = await fetch(`http://127.0.0.1:${server.port}/api/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token-123',
      },
      body: JSON.stringify({ action: 'fetch_page', url: 'https://example.org/verified' }),
    });
    assert.equal(safeRes.status, 200);
    const safeJson = (await safeRes.json()) as { title: string; text: string; url: string };
    assert.equal(safeJson.title, 'Safe Page');
    assert.match(safeJson.text, /Verified metric: 42 GW\./);
    assert.doesNotMatch(safeJson.text, /evil\(\)/);
  } finally {
    await server.close();
  }
});

test('fetch_page preserves angle brackets for text/plain and JSON and rejects control chars in research headers', async () => {
  const env = { ACCESS_TOKEN: 'secret-token-123' } as NodeJS.ProcessEnv;
  const handler = createResearchHandler({
    env,
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    requestFn: makeFakeHttpsRequest((opts) => {
      if (String(opts.path ?? '').includes('plain')) {
        return {
          status: 200,
          headers: { 'content-type': 'text/plain; charset=utf-8' },
          body: 'Use Array<string> when x < 5 &amp; y > 2.',
        };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: '{"expr":"a < b && c > d","type":"List<Item>"}',
      };
    }),
  });
  const server = await startTestServer({
    status: createResearchStatusHandler({ env }),
    research: handler,
  });

  try {
    const plainRes = await fetch(`http://127.0.0.1:${server.port}/api/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token-123',
      },
      body: JSON.stringify({ action: 'fetch_page', url: 'https://example.org/plain.txt' }),
    });
    assert.equal(plainRes.status, 200);
    const plainJson = (await plainRes.json()) as { text: string };
    assert.equal(plainJson.text, 'Use Array<string> when x < 5 &amp; y > 2.');

    const jsonRes = await fetch(`http://127.0.0.1:${server.port}/api/research`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token-123',
      },
      body: JSON.stringify({ action: 'fetch_page', url: 'https://example.org/data.json' }),
    });
    assert.equal(jsonRes.status, 200);
    const dataJson = (await jsonRes.json()) as { text: string };
    assert.equal(dataJson.text, '{"expr":"a < b && c > d","type":"List<Item>"}');

    let statusCode = 0;
    let bodyOut: unknown = null;
    await handler(
      {
        headers: {
          authorization: 'Bearer secret-token-123',
          'x-research-api-key': 'good\r\ninjected',
        },
        body: { action: 'search_web', query: 'climate change', provider: 'brave' },
        ip: '127.0.0.1',
        socket: { remoteAddress: '127.0.0.1' },
      } as never,
      {
        setHeader: () => undefined,
        clearCookie: () => undefined,
        status(code: number) {
          statusCode = code;
          return this;
        },
        json(payload: unknown) {
          bodyOut = payload;
          return this;
        },
      } as never
    );
    assert.equal(statusCode, 400);
    assert.match(String((bodyOut as { error?: string })?.error ?? ''), /control characters/i);
  } finally {
    await server.close();
  }
});

