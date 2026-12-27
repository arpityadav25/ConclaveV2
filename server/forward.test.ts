import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type https from 'node:https';
import { createForwardHandler } from './forward.ts';

function startTestServer(handler: express.RequestHandler): Promise<{
  port: number;
  close: () => Promise<void>;
}> {
  const app = express();
  app.use(express.json());
  app.post('/api/forward', handler);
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

test('forward handler completes a normal request without premature req.close abort', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  process.env.ACCESS_TOKEN = 'test-secret-token';
  try {
    let upstreamDestroyed = false;
    let upstreamPort: number | undefined;

    const fakeRequest = ((opts: https.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
      upstreamPort = Number(opts.port);
      const req = new EventEmitter() as ReturnType<typeof https.request> & { destroyed: boolean };
      req.destroyed = false;
      req.write = () => true;
      req.destroy = () => {
        req.destroyed = true;
        upstreamDestroyed = true;
        return req;
      };
      req.end = () => {
        setTimeout(() => {
          if (req.destroyed) return;
          const stream = new PassThrough();
          const res = stream as unknown as http.IncomingMessage;
          res.statusCode = 200;
          res.headers = { 'content-type': 'application/json' };
          cb(res);
          stream.end(JSON.stringify({ ok: true, echoed: true }));
        }, 20);
        return req;
      };
      return req;
    }) as typeof https.request;

    const server = await startTestServer(
      createForwardHandler({
        resolveHost: async () => [{ address: '104.18.7.192', family: 4 }],
        requestFn: fakeRequest,
      })
    );

    try {
      const resp = await fetch(`http://127.0.0.1:${server.port}/api/forward`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-secret-token',
        },
        body: JSON.stringify({
          url: 'https://api.openai.com/v1/models',
          method: 'GET',
        }),
      });
      assert.equal(resp.status, 200);
      const data = await resp.json() as { ok: boolean; echoed: boolean };
      assert.deepEqual(data, { ok: true, echoed: true });
      assert.equal(upstreamDestroyed, false);
      assert.equal(upstreamPort, 443);
    } finally {
      await server.close();
    }
  } finally {
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});

test('forward handler destroys upstream request when client aborts mid-flight', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  process.env.ACCESS_TOKEN = 'test-secret-token';
  try {
    let upstreamDestroyed!: () => void;
    const destroyedPromise = new Promise<void>((resolve) => {
      upstreamDestroyed = resolve;
    });
    let upstreamStarted!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      upstreamStarted = resolve;
    });

    const fakeRequest = (() => {
      const req = new EventEmitter() as ReturnType<typeof https.request> & { destroyed: boolean };
      req.destroyed = false;
      req.write = () => true;
      req.destroy = () => {
        if (!req.destroyed) {
          req.destroyed = true;
          upstreamDestroyed();
        }
        return req;
      };
      req.end = () => {
        upstreamStarted();
        // Intentionally never respond so the client abort triggers cleanup
        return req;
      };
      return req;
    }) as typeof https.request;

    const server = await startTestServer(
      createForwardHandler({
        resolveHost: async () => [{ address: '104.18.7.192', family: 4 }],
        requestFn: fakeRequest,
      })
    );

    try {
      const body = JSON.stringify({
        url: 'https://api.openai.com/v1/chat/completions',
        method: 'POST',
        body: { model: 'test' },
      });
      const clientReq = http.request({
        hostname: '127.0.0.1',
        port: server.port,
        path: '/api/forward',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: 'Bearer test-secret-token',
        },
      });
      clientReq.on('error', () => {
        // Expected on abort
      });
      clientReq.write(body);
      clientReq.end();

      await startedPromise;
      clientReq.destroy();

      await Promise.race([
        destroyedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Upstream request was not destroyed after client abort')), 2000)
        ),
      ]);
    } finally {
      await server.close();
    }
  } finally {
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});

test('forward handler skips upstream call when client disconnects during DNS resolution', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  process.env.ACCESS_TOKEN = 'test-secret-token';
  try {
    let upstreamCalled = false;
    let releaseDns!: () => void;
    let dnsStarted!: () => void;
    const dnsStartedPromise = new Promise<void>((resolve) => {
      dnsStarted = resolve;
    });

    const fakeRequest = (() => {
      upstreamCalled = true;
      throw new Error('Upstream should not be called');
    }) as typeof https.request;

    const server = await startTestServer(
      createForwardHandler({
        resolveHost: async () => {
          dnsStarted();
          await new Promise<void>((resolve) => {
            releaseDns = resolve;
          });
          return [{ address: '104.18.7.192', family: 4 }];
        },
        requestFn: fakeRequest,
      })
    );

    try {
      const body = JSON.stringify({
        url: 'https://api.openai.com/v1/models',
        method: 'GET',
      });
      const clientReq = http.request({
        hostname: '127.0.0.1',
        port: server.port,
        path: '/api/forward',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: 'Bearer test-secret-token',
        },
      });
      clientReq.on('error', () => {
        // Expected on abort
      });
      clientReq.write(body);
      clientReq.end();

      await dnsStartedPromise;
      clientReq.destroy();
      // Give the server socket close event a tick to arrive, then resolve DNS
      await new Promise((r) => setTimeout(r, 40));
      releaseDns();
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(upstreamCalled, false);
    } finally {
      await server.close();
    }
  } finally {
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});

test('forward handler rejects 3xx redirects without leaking Location and strips upstream errors safely', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  process.env.ACCESS_TOKEN = 'test-secret-token';
  try {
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
        res.statusCode = 302;
        res.headers = { location: 'https://evil.example.com/secret' };
        cb(res);
        stream.end();
        return req;
      };
      return req;
    }) as typeof https.request;

    const server = await startTestServer(
      createForwardHandler({
        resolveHost: async () => [{ address: '104.18.7.192', family: 4 }],
        requestFn: fakeRequest,
      })
    );

    try {
      const resp = await fetch(`http://127.0.0.1:${server.port}/api/forward`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-secret-token',
        },
        body: JSON.stringify({
          url: 'https://api.openai.com/v1/models',
          method: 'GET',
        }),
        redirect: 'manual',
      });
      assert.equal(resp.status, 302);
      assert.equal(resp.headers.get('location'), null);
      const data = await resp.json() as { error: string };
      assert.match(data.error, /redirect/i);
    } finally {
      await server.close();
    }
  } finally {
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});

test('forward handler custom DNS lookup supports both opts.all=true (Node 20+/22 autoSelectFamily) and single-address calls', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  process.env.ACCESS_TOKEN = 'test-secret-token';
  try {
    let capturedLookup: https.RequestOptions['lookup'];
    const fakeRequest = ((opts: https.RequestOptions, cb: (res: http.IncomingMessage) => void) => {
      capturedLookup = opts.lookup;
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
        stream.end('{"data":[]}');
        return req;
      };
      return req;
    }) as typeof https.request;

    const server = await startTestServer(
      createForwardHandler({
        resolveHost: async () => [{ address: '104.18.38.236', family: 4 }],
        requestFn: fakeRequest,
      })
    );

    try {
      const resp = await fetch(`http://127.0.0.1:${server.port}/api/forward`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-secret-token',
        },
        body: JSON.stringify({
          url: 'https://api.groq.com/openai/v1/models',
          method: 'GET',
        }),
      });
      assert.equal(resp.status, 200);
      assert.ok(capturedLookup, 'expected lookup function to be provided');

      await new Promise<void>((resolve, reject) => {
        capturedLookup!('api.groq.com', { all: true }, (err, addresses) => {
          if (err) return reject(err);
          assert.deepEqual(addresses, [{ address: '104.18.38.236', family: 4 }]);
          resolve();
        });
      });

      await new Promise<void>((resolve, reject) => {
        capturedLookup!('api.groq.com', { all: false }, (err, address, family) => {
          if (err) return reject(err);
          assert.equal(address, '104.18.38.236');
          assert.equal(family, 4);
          resolve();
        });
      });
    } finally {
      await server.close();
    }
  } finally {
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});

test('forward handler marks only its own 401 with X-Conclave-Auth and strips spoofed upstream header', async () => {
  const prevToken = process.env.ACCESS_TOKEN;
  process.env.ACCESS_TOKEN = 'test-secret-token';
  try {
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
        res.statusCode = 401;
        res.headers = {
          'content-type': 'application/json',
          'x-conclave-auth': 'required',
        };
        cb(res);
        stream.end(JSON.stringify({ error: { message: 'Incorrect API key provided.' } }));
        return req;
      };
      return req;
    }) as typeof https.request;

    const server = await startTestServer(
      createForwardHandler({
        resolveHost: async () => [{ address: '104.18.7.192', family: 4 }],
        requestFn: fakeRequest,
      })
    );

    try {
      // Conclave's own 401 sets X-Conclave-Auth: required
      const proxyUnauth = await fetch(`http://127.0.0.1:${server.port}/api/forward`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://api.openai.com/v1/models', method: 'GET' }),
      });
      assert.equal(proxyUnauth.status, 401);
      assert.equal(proxyUnauth.headers.get('x-conclave-auth'), 'required');

      // Upstream 401 strips spoofed X-Conclave-Auth header
      const upstreamUnauth = await fetch(`http://127.0.0.1:${server.port}/api/forward`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-secret-token',
        },
        body: JSON.stringify({ url: 'https://api.openai.com/v1/models', method: 'GET' }),
      });
      assert.equal(upstreamUnauth.status, 401);
      assert.equal(upstreamUnauth.headers.get('x-conclave-auth'), null);
    } finally {
      await server.close();
    }
  } finally {
    if (prevToken === undefined) delete process.env.ACCESS_TOKEN;
    else process.env.ACCESS_TOKEN = prevToken;
  }
});
