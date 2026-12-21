import crypto from 'node:crypto';
import net from 'node:net';

export const DEFAULT_ALLOWED_HOSTS: readonly string[] = [
  'api.openai.com',
  'api.anthropic.com',
  'generativelanguage.googleapis.com',
  'api.deepseek.com',
  'api.groq.com',
  'api.together.xyz',
  'api.mistral.ai',
  'openrouter.ai',
];

export const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'accept-encoding',
  'cookie',
  'set-cookie',
]);

export const PRODUCTION_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "font-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self' http://localhost:* http://127.0.0.1:* https://localhost:* https://127.0.0.1:*",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

export function parseAllowedHosts(extraHostsEnv?: string): Set<string> {
  const hosts = new Set<string>(DEFAULT_ALLOWED_HOSTS.map((h) => h.toLowerCase()));
  if (!extraHostsEnv) {
    return hosts;
  }
  for (const raw of extraHostsEnv.split(',')) {
    const trimmed = raw.trim().toLowerCase().replace(/\.$/, '');
    if (trimmed.length > 0 && !trimmed.includes('/') && !trimmed.includes(':') && !trimmed.includes(' ')) {
      hosts.add(trimmed);
    }
  }
  return hosts;
}

export const SESSION_COOKIE_NAME = 'conclave_session';
export const REMEMBER_ME_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const SESSION_ONLY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours max lifetime for browser-session cookies
export const AUTH_FAILURE_MAX_ATTEMPTS = 10;
export const AUTH_FAILURE_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

/**
 * Constant-time token comparison.
 * Hashing both strings guarantees equal byte lengths for timingSafeEqual
 * without leaking the secret length via early return.
 */
export function verifySecretToken(
  providedToken: string | undefined,
  expectedToken: string | undefined
): boolean {
  if (!expectedToken || expectedToken.trim().length === 0) {
    return false;
  }
  if (typeof providedToken !== 'string') {
    return false;
  }
  const provided = providedToken.trim();
  if (provided.length === 0) {
    return false;
  }
  const providedDigest = crypto.createHash('sha256').update(provided, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedToken.trim(), 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Constant-time bearer token check.
 */
export function verifyBearerToken(
  authHeader: string | undefined,
  expectedToken: string | undefined
): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  return verifySecretToken(authHeader.slice('Bearer '.length), expectedToken);
}

export interface VerifiedSessionCookie {
  valid: true;
  remembered: boolean;
  issuedAt: number;
  expiresAt: number;
}

export type SessionCookieVerification =
  | VerifiedSessionCookie
  | { valid: false };

interface SessionCookiePayload {
  v: 1;
  iat: number;
  exp: number;
  rem: boolean;
  jti: string;
}

/**
 * Derives an HMAC-SHA256 signing key for session cookies.
 * Uses optional SESSION_SECRET when configured, or derives directly from ACCESS_TOKEN.
 * Always binds the derived key to sha256(ACCESS_TOKEN) so rotating ACCESS_TOKEN
 * invalidates all previously issued session cookies automatically.
 */
export function deriveSessionSigningKey(
  accessToken: string,
  sessionSecret?: string
): Buffer {
  const trimmedToken = accessToken.trim();
  const baseSecret =
    sessionSecret && sessionSecret.trim().length > 0
      ? sessionSecret.trim()
      : trimmedToken;
  const tokenFingerprint = crypto
    .createHash('sha256')
    .update(trimmedToken, 'utf8')
    .digest('hex');
  return crypto
    .createHmac('sha256', baseSecret)
    .update(`conclave-session-v1:${tokenFingerprint}`, 'utf8')
    .digest();
}

export function createSessionCookieValue(
  accessToken: string | undefined,
  remember: boolean,
  options: { sessionSecret?: string; now?: number } = {}
): { value: string; expiresAt: number; maxAgeMs?: number } | null {
  if (!accessToken || accessToken.trim().length === 0) {
    return null;
  }
  const now = options.now ?? Date.now();
  const ttlMs = remember ? REMEMBER_ME_TTL_MS : SESSION_ONLY_TTL_MS;
  const expiresAt = now + ttlMs;
  const payload: SessionCookiePayload = {
    v: 1,
    iat: now,
    exp: expiresAt,
    rem: remember,
    jti: crypto.randomBytes(16).toString('base64url'),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const key = deriveSessionSigningKey(accessToken, options.sessionSecret);
  const sigB64 = crypto
    .createHmac('sha256', key)
    .update(payloadB64, 'utf8')
    .digest('base64url');
  return {
    value: `${payloadB64}.${sigB64}`,
    expiresAt,
    ...(remember ? { maxAgeMs: REMEMBER_ME_TTL_MS } : {}),
  };
}

export function verifySessionCookieValue(
  cookieValue: string | undefined,
  accessToken: string | undefined,
  options: { sessionSecret?: string; now?: number } = {}
): SessionCookieVerification {
  if (!accessToken || accessToken.trim().length === 0) {
    return { valid: false };
  }
  if (!cookieValue || typeof cookieValue !== 'string') {
    return { valid: false };
  }
  const dotIdx = cookieValue.indexOf('.');
  if (dotIdx <= 0 || dotIdx === cookieValue.length - 1) {
    return { valid: false };
  }
  const payloadB64 = cookieValue.slice(0, dotIdx);
  const sigB64 = cookieValue.slice(dotIdx + 1);
  if (!payloadB64 || !sigB64 || sigB64.includes('.')) {
    return { valid: false };
  }

  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigB64, 'base64url');
  } catch {
    return { valid: false };
  }
  const key = deriveSessionSigningKey(accessToken, options.sessionSecret);
  const expectedSig = crypto
    .createHmac('sha256', key)
    .update(payloadB64, 'utf8')
    .digest();

  if (providedSig.byteLength !== expectedSig.byteLength) {
    return { valid: false };
  }
  if (!crypto.timingSafeEqual(providedSig, expectedSig)) {
    return { valid: false };
  }

  let parsed: Partial<SessionCookiePayload>;
  try {
    const json = Buffer.from(payloadB64, 'base64url').toString('utf8');
    parsed = JSON.parse(json) as Partial<SessionCookiePayload>;
  } catch {
    return { valid: false };
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    parsed.v !== 1 ||
    typeof parsed.iat !== 'number' ||
    !Number.isFinite(parsed.iat) ||
    typeof parsed.exp !== 'number' ||
    !Number.isFinite(parsed.exp) ||
    typeof parsed.rem !== 'boolean'
  ) {
    return { valid: false };
  }

  const now = options.now ?? Date.now();
  if (now >= parsed.exp) {
    return { valid: false };
  }
  if (parsed.iat > now + 60_000) {
    return { valid: false };
  }

  return {
    valid: true,
    remembered: parsed.rem,
    issuedAt: parsed.iat,
    expiresAt: parsed.exp,
  };
}

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') {
    return cookies;
  }
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(rawVal);
    } catch {
      cookies[name] = rawVal;
    }
  }
  return cookies;
}

export interface RequestLikeForAuth {
  headers: Record<string, string | string[] | undefined>;
  secure?: boolean;
  protocol?: string;
}

function getFirstHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string
): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw) && typeof raw[0] === 'string') return raw[0];
  return undefined;
}

export function isHttpsRequest(req: RequestLikeForAuth): boolean {
  if (req.secure === true || req.protocol === 'https') {
    return true;
  }
  const forwardedProto = getFirstHeaderValue(req.headers, 'x-forwarded-proto');
  if (forwardedProto) {
    const first = forwardedProto.split(',')[0]?.trim().toLowerCase();
    if (first === 'https') return true;
  }
  return false;
}

/**
 * Checks whether a browser request appears to come from a different origin.
 * Allows non-browser requests (no Origin and no Sec-Fetch-Site) so API clients
 * and Node tests using Cookie headers directly are not blocked.
 */
export function isCrossOriginRequest(req: RequestLikeForAuth): boolean {
  const secFetchSite = getFirstHeaderValue(req.headers, 'sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return true;
  }
  const origin = getFirstHeaderValue(req.headers, 'origin')?.trim();
  if (!origin) {
    return false;
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    return true;
  }
  const expectedHost = (
    getFirstHeaderValue(req.headers, 'x-forwarded-host') ||
    getFirstHeaderValue(req.headers, 'host') ||
    ''
  )
    .split(',')[0]
    ?.trim()
    .toLowerCase();
  if (!expectedHost) {
    return false;
  }
  return parsedOrigin.host.toLowerCase() !== expectedHost;
}

export type AuthCheckResult =
  | {
      authenticated: true;
      method: 'bearer' | 'cookie';
      remembered: boolean;
      expiresAt: number | null;
    }
  | {
      authenticated: false;
      hadSessionCookie: boolean;
      providedCredentials: boolean;
    };

export function authenticateRequest(
  req: RequestLikeForAuth,
  expectedToken: string | undefined,
  options: { sessionSecret?: string; now?: number } = {}
): AuthCheckResult {
  const authHeader = getFirstHeaderValue(req.headers, 'authorization');
  const cookies = parseCookies(getFirstHeaderValue(req.headers, 'cookie'));
  const sessionCookie = cookies[SESSION_COOKIE_NAME];
  const hasBearerHeader = typeof authHeader === 'string' && authHeader.trim().length > 0;
  const hasSessionCookie = typeof sessionCookie === 'string' && sessionCookie.trim().length > 0;

  if (verifyBearerToken(authHeader, expectedToken)) {
    return {
      authenticated: true,
      method: 'bearer',
      remembered: false,
      expiresAt: null,
    };
  }

  const cookieRes = verifySessionCookieValue(sessionCookie, expectedToken, options);
  if (cookieRes.valid) {
    return {
      authenticated: true,
      method: 'cookie',
      remembered: cookieRes.remembered,
      expiresAt: cookieRes.expiresAt,
    };
  }

  return {
    authenticated: false,
    hadSessionCookie: hasSessionCookie,
    providedCredentials: hasBearerHeader || hasSessionCookie,
  };
}

function parseIpv4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isBlockedIpv4(octets: number[]): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8 ("this host")
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF / TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6(ip: string): number[] | null {
  const cleaned = ip.toLowerCase().split('%')[0];
  let work = cleaned;

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = work.lastIndexOf(':');
  if (lastColon !== -1 && work.includes('.')) {
    const v4Part = work.slice(lastColon + 1);
    const v4 = parseIpv4(v4Part);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    work = `${work.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const sides = work.split('::');
  if (sides.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const parts = segment.split(':');
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  const left = parseGroups(sides[0]);
  if (!left) return null;

  if (sides.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseGroups(sides[1]);
  if (!right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Returns true if the given IPv4 or IPv6 address belongs to a private,
 * loopback, link-local, unspecified, multicast, or otherwise non-routable range.
 */
export function isBlockedIpAddress(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(ip);
  if (version === 4) {
    const octets = parseIpv4(ip);
    return !octets || isBlockedIpv4(octets);
  }
  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true;

    const allZero = groups.every((g) => g === 0);
    if (allZero) return true; // ::

    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true; // ::1

    const first = groups[0];
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
    if (first === 0x2001 && groups[1] === 0x0db8) return true; // documentation

    // IPv4-mapped IPv6 (::ffff:a.b.c.d) or IPv4-compatible (::a.b.c.d)
    const isV4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
    if (isV4Mapped) {
      const octets = [
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ];
      return isBlockedIpv4(octets);
    }

    // NAT64 well-known prefix 64:ff9b::/96
    if (groups[0] === 0x0064 && groups[1] === 0xff9b) {
      const octets = [
        (groups[6] >> 8) & 0xff,
        groups[6] & 0xff,
        (groups[7] >> 8) & 0xff,
        groups[7] & 0xff,
      ];
      return isBlockedIpv4(octets);
    }

    return false;
  }

  // Reject unparseable addresses (fail closed)
  return true;
}

export function validateForwardTarget(
  rawUrl: unknown,
  allowedHosts: Set<string>
): { ok: true; url: URL } | { ok: false; error: string } {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, error: 'Missing or invalid target URL.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, error: 'Target URL could not be parsed.' };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS targets are permitted.' };
  }
  if (parsed.port && parsed.port !== '443') {
    return { ok: false, error: `Only default HTTPS port 443 is permitted (got port ${parsed.port}).` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Target URL must not contain embedded credentials.' };
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) {
    return { ok: false, error: 'Target URL is missing a hostname.' };
  }

  // Reject raw IP addresses explicitly unless explicitly added AND non-private
  if (net.isIP(host.replace(/^\[|\]$/g, '')) !== 0 && isBlockedIpAddress(host)) {
    return { ok: false, error: 'Private, loopback, and link-local addresses are blocked.' };
  }

  if (!allowedHosts.has(host)) {
    return { ok: false, error: `Host "${host}" is not on the server allowlist.` };
  }

  return { ok: true, url: parsed };
}

export function sanitizeForwardHeaders(
  input: unknown
): Record<string, string> {
  const sanitized: Record<string, string> = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return sanitized;
  }

  // Collect connection-nominated hop-by-hop headers as well
  const dynamicHop = new Set<string>();
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (k.toLowerCase() === 'connection' && typeof v === 'string') {
      for (const token of v.split(',')) {
        const cleaned = token.trim().toLowerCase();
        if (cleaned) dynamicHop.add(cleaned);
      }
    }
  }

  for (const [rawKey, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (typeof rawValue !== 'string') continue;
    const key = rawKey.trim();
    const lower = key.toLowerCase();
    if (!key || !/^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/.test(key)) continue;
    if (HOP_BY_HOP_HEADERS.has(lower) || dynamicHop.has(lower)) continue;
    if (/[\r\n]/.test(rawValue)) continue;
    sanitized[key] = rawValue;
  }
  return sanitized;
}

export interface RateLimiter {
  check(key: string, now?: number): { allowed: boolean; retryAfterSec: number };
}

/**
 * In-memory per-IP rate limiter.
 * Note: limiting is best-effort per server instance (not shared across replicas).
 */
export function createRateLimiter(
  maxRequests = 60,
  windowMs = 60_000,
  maxEntries = 10_000
): RateLimiter {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  let ops = 0;

  function evictExpired(now: number): void {
    for (const [k, b] of buckets.entries()) {
      if (b.resetAt <= now) {
        buckets.delete(k);
      }
    }
  }

  return {
    check(key: string, now = Date.now()) {
      ops += 1;
      if (ops % 200 === 0) {
        evictExpired(now);
      }

      const existing = buckets.get(key);
      if (existing && existing.resetAt > now) {
        if (existing.count >= maxRequests) {
          return {
            allowed: false,
            retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
          };
        }
        existing.count += 1;
        return { allowed: true, retryAfterSec: 0 };
      }

      if (existing) {
        // Delete before re-inserting so insertion order reflects recency.
        buckets.delete(key);
      }

      if (buckets.size >= maxEntries) {
        evictExpired(now);
      }
      while (buckets.size >= maxEntries) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey === undefined) break;
        buckets.delete(oldestKey);
      }

      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

export interface FailedAuthLimiter {
  checkLocked(key: string, now?: number): { allowed: boolean; retryAfterSec: number };
  recordFailure(key: string, now?: number): { locked: boolean; failures: number; retryAfterSec: number };
  reset(key: string): void;
}

/**
 * In-memory per-IP failed authentication attempt tracker.
 * Locks out further attempts for the remainder of the window after `maxFailures`
 * failed credential checks (default: 10 failures per 15 minutes).
 */
export function createFailedAuthLimiter(
  maxFailures = AUTH_FAILURE_MAX_ATTEMPTS,
  windowMs = AUTH_FAILURE_WINDOW_MS,
  maxEntries = 10_000
): FailedAuthLimiter {
  const buckets = new Map<string, { failures: number; resetAt: number }>();
  let ops = 0;

  function evictExpired(now: number): void {
    for (const [k, b] of buckets.entries()) {
      if (b.resetAt <= now) {
        buckets.delete(k);
      }
    }
  }

  return {
    checkLocked(key: string, now = Date.now()) {
      const existing = buckets.get(key);
      if (!existing) {
        return { allowed: true, retryAfterSec: 0 };
      }
      if (existing.resetAt <= now) {
        buckets.delete(key);
        return { allowed: true, retryAfterSec: 0 };
      }
      if (existing.failures >= maxFailures) {
        return {
          allowed: false,
          retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        };
      }
      return { allowed: true, retryAfterSec: 0 };
    },

    recordFailure(key: string, now = Date.now()) {
      ops += 1;
      if (ops % 200 === 0) {
        evictExpired(now);
      }

      const existing = buckets.get(key);
      if (existing && existing.resetAt > now) {
        existing.failures += 1;
        return {
          locked: existing.failures >= maxFailures,
          failures: existing.failures,
          retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
        };
      }

      if (existing) {
        buckets.delete(key);
      }
      if (buckets.size >= maxEntries) {
        evictExpired(now);
      }
      while (buckets.size >= maxEntries) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey === undefined) break;
        buckets.delete(oldestKey);
      }

      buckets.set(key, { failures: 1, resetAt: now + windowMs });
      return {
        locked: 1 >= maxFailures,
        failures: 1,
        retryAfterSec: Math.max(1, Math.ceil(windowMs / 1000)),
      };
    },

    reset(key: string) {
      buckets.delete(key);
    },
  };
}
