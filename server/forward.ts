import dns from 'node:dns/promises';
import https from 'node:https';
import type { Request, Response } from 'express';
import {
  HOP_BY_HOP_HEADERS,
  SESSION_COOKIE_NAME,
  authenticateRequest,
  createRateLimiter,
  isBlockedIpAddress,
  isCrossOriginRequest,
  isHttpsRequest,
  parseAllowedHosts,
  sanitizeForwardHeaders,
  validateForwardTarget,
  type FailedAuthLimiter,
} from './security.ts';

const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']);
const UPSTREAM_TIMEOUT_MS = 120_000;
const MAX_RESPONSE_BYTES = 25 * 1024 * 1024;
const FALLBACK_ERROR_CODES = new Set(['ENETUNREACH', 'ECONNREFUSED', 'ETIMEDOUT']);

export interface ForwardRequestBody {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
}

interface VerifiedAddress {
  address: string;
  family: 4 | 6;
}

async function resolveAndVerifyHost(hostname: string): Promise<VerifiedAddress[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error('Hostname did not resolve to any address.');
  }
  const verified: VerifiedAddress[] = [];
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new Error('Resolved address belongs to a blocked private or loopback range.');
    }
    verified.push({
      address: record.address,
      family: record.family === 6 ? 6 : 4,
    });
  }
  // Prefer IPv4 addresses while preserving relative order within each family.
  return verified.sort((a, b) => a.family - b.family);
}

function shouldFallbackToNextAddress(err: NodeJS.ErrnoException, isTimeout: boolean): boolean {
  if (isTimeout) return true;
  return typeof err.code === 'string' && FALLBACK_ERROR_CODES.has(err.code);
}

export interface ForwardHandlerOptions {
  resolveHost?: (hostname: string) => Promise<VerifiedAddress[]>;
  requestFn?: typeof https.request;
  failedAuthLimiter?: FailedAuthLimiter;
}

export function createForwardHandler(options: ForwardHandlerOptions = {}) {
  const limiter = createRateLimiter(60, 60_000);
  const resolveHost = options.resolveHost ?? resolveAndVerifyHost;
  const requestFn = options.requestFn ?? https.request;
  const failedAuthLimiter = options.failedAuthLimiter;

  return async function handleForward(req: Request, res: Response): Promise<void> {
    // 1. Constant-time auth check accepting either Bearer token or signed session cookie (fail closed if ACCESS_TOKEN is unset)
    const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
    const expectedToken = process.env.ACCESS_TOKEN;
    const auth = authenticateRequest(req, expectedToken, {
      sessionSecret: process.env.SESSION_SECRET,
    });
    if (!auth.authenticated) {
      if (auth.hadSessionCookie) {
        res.clearCookie(SESSION_COOKIE_NAME, {
          httpOnly: true,
          sameSite: 'lax',
          secure: isHttpsRequest(req),
          path: '/',
        });
      }
      if (auth.providedCredentials && failedAuthLimiter) {
        const lock = failedAuthLimiter.checkLocked(clientIp);
        if (!lock.allowed) {
          res.setHeader('Retry-After', String(lock.retryAfterSec));
          res.status(429).json({
            error: `Too many failed unlock attempts. Try again in ${lock.retryAfterSec}s.`,
          });
          return;
        }
        failedAuthLimiter.recordFailure(clientIp);
      }
      res.setHeader('X-Conclave-Auth', 'required');
      res.status(401).json({
        error: expectedToken && expectedToken.trim().length > 0
          ? 'Unauthorized: invalid or missing access token.'
          : 'Unauthorized: ACCESS_TOKEN is not configured on the server.',
      });
      return;
    }

    if (auth.method === 'cookie' && isCrossOriginRequest(req)) {
      res.status(403).json({
        error: 'Cross-origin requests with cookie authentication are not permitted.',
      });
      return;
    }

    // 2. Per-IP in-memory rate limiting (60 requests / minute, best-effort per instance)
    const rate = limiter.check(clientIp);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        error: `Rate limit exceeded. Retry in ${rate.retryAfterSec}s.`,
      });
      return;
    }

    // 3. Validate payload shape
    const payload = req.body as Partial<ForwardRequestBody> | undefined;
    if (!payload || typeof payload !== 'object') {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }

    const allowedHosts = parseAllowedHosts(process.env.ALLOWED_HOSTS);
    const target = validateForwardTarget(payload.url, allowedHosts);
    if (!target.ok) {
      res.status(403).json({ error: target.error });
      return;
    }

    const method = (typeof payload.method === 'string' ? payload.method : 'POST').toUpperCase();
    if (!ALLOWED_METHODS.has(method)) {
      res.status(400).json({ error: `HTTP method "${method}" is not allowed.` });
      return;
    }

    // Track client disconnects via response close BEFORE the awaited DNS lookup
    let clientClosed = false;
    let activeUpstreamReq: ReturnType<typeof https.request> | null = null;
    let activeUpstreamRes: NodeJS.ReadableStream & { destroy: (err?: Error) => void } | null = null;

    const markDisconnected = () => {
      clientClosed = true;
      if (activeUpstreamReq && !activeUpstreamReq.destroyed && !res.writableEnded) {
        activeUpstreamReq.destroy();
      }
      if (activeUpstreamRes && !res.writableEnded) {
        activeUpstreamRes.destroy();
      }
    };

    res.on('close', () => {
      if (!res.writableEnded) {
        markDisconnected();
      }
    });

    res.on('error', () => {
      markDisconnected();
    });

    // 4. Resolve DNS once and verify ALL addresses are outside private/loopback/link-local ranges
    let pinnedAddresses: VerifiedAddress[];
    try {
      pinnedAddresses = await resolveHost(target.url.hostname);
    } catch (err) {
      if (clientClosed || res.writableEnded) return;
      const msg = err instanceof Error ? err.message : 'DNS validation failed.';
      res.status(403).json({ error: msg });
      return;
    }

    // Skip upstream call if client disconnected during DNS resolution
    if (clientClosed || res.writableEnded || res.destroyed) {
      return;
    }

    // 5. Prepare sanitized headers and serialized body
    const outgoingHeaders = sanitizeForwardHeaders(payload.headers);
    let bodyBuffer: Buffer | undefined;
    if (method !== 'GET' && method !== 'HEAD' && payload.body !== undefined && payload.body !== null) {
      bodyBuffer = Buffer.isBuffer(payload.body)
        ? payload.body
        : Buffer.from(
            typeof payload.body === 'string' ? payload.body : JSON.stringify(payload.body),
            'utf8'
          );
      outgoingHeaders['Content-Length'] = String(bodyBuffer.byteLength);
    }

    // 6. Execute HTTPS request pinned to verified IPs in order (default port 443, no DNS rebinding, no auto-redirects)
    const port = 443;
    const pathWithQuery = `${target.url.pathname}${target.url.search}`;

    const attemptAddress = (index: number): void => {
      if (clientClosed || res.writableEnded) return;
      const pinned = pinnedAddresses[index];
      let settled = false;

      const upstreamReq = requestFn(
        {
          hostname: target.url.hostname,
          servername: target.url.hostname,
          port,
          path: pathWithQuery,
          method,
          headers: outgoingHeaders,
          timeout: UPSTREAM_TIMEOUT_MS,
          lookup: (_host, opts, cb) => {
            if (opts && typeof opts === 'object' && opts.all) {
              (cb as (err: null, addresses: Array<{ address: string; family: number }>) => void)(
                null,
                [{ address: pinned.address, family: pinned.family }]
              );
              return;
            }
            cb(null, pinned.address, pinned.family);
          },
        },
        (upstreamRes) => {
          settled = true;
          activeUpstreamRes = upstreamRes;
          const statusCode = upstreamRes.statusCode ?? 502;

          // Never follow redirects or leak Location headers back to the client
          if (statusCode >= 300 && statusCode < 400) {
            upstreamRes.on('error', () => {
              // Swallow upstream stream errors after rejecting redirect
            });
            upstreamRes.resume();
            if (!res.headersSent && !res.writableEnded) {
              res.status(statusCode).json({
                error: `Upstream provider returned redirect HTTP ${statusCode}, which is not allowed.`,
              });
            }
            return;
          }

          res.status(statusCode);

          // Copy safe headers back unchanged, stripping hop-by-hop headers, cookies, and Location
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            const lower = k.toLowerCase();
            if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'location' || lower === 'x-conclave-auth') continue;
            if (v !== undefined) {
              res.setHeader(k, v);
            }
          }

          // Prevent buffering so streaming responses can be forwarded directly
          res.flushHeaders?.();

          let bytesReceived = 0;
          let aborted = false;

          upstreamRes.on('data', (chunk: Buffer) => {
            if (aborted || res.writableEnded) return;
            bytesReceived += chunk.byteLength;
            if (bytesReceived > MAX_RESPONSE_BYTES) {
              aborted = true;
              upstreamRes.destroy();
              if (!upstreamReq.destroyed) upstreamReq.destroy();
              if (!res.destroyed && !res.writableEnded) {
                res.destroy();
              }
              return;
            }
            const ok = res.write(chunk);
            if (!ok) {
              upstreamRes.pause();
              res.once('drain', () => {
                if (!aborted && !res.destroyed) {
                  upstreamRes.resume();
                }
              });
            }
          });

          upstreamRes.on('end', () => {
            if (!aborted && !res.writableEnded && !res.destroyed) {
              res.end();
            }
          });

          upstreamRes.on('error', () => {
            aborted = true;
            if (!upstreamReq.destroyed) upstreamReq.destroy();
            if (!res.writableEnded && !res.destroyed) {
              res.end();
            }
          });
        }
      );

      activeUpstreamReq = upstreamReq;

      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream provider request timed out.'));
      });

      upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
        if (settled) {
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          return;
        }
        settled = true;
        const isTimeout = err.message.toLowerCase().includes('timed out');
        if (
          !res.headersSent &&
          !clientClosed &&
          index + 1 < pinnedAddresses.length &&
          shouldFallbackToNextAddress(err, isTimeout)
        ) {
          attemptAddress(index + 1);
          return;
        }
        if (!res.headersSent && !res.writableEnded) {
          res.status(isTimeout ? 504 : 502).json({
            error: isTimeout
              ? 'Upstream provider timed out after 120 seconds.'
              : 'Failed to reach upstream provider.',
          });
        } else if (!res.writableEnded && !res.destroyed) {
          res.end();
        }
      });

      if (bodyBuffer) {
        upstreamReq.write(bodyBuffer);
      }
      upstreamReq.end();
    };

    attemptAddress(0);
  };
}
