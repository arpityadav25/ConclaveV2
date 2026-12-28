import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';
import type { Request, Response } from 'express';
import {
  SESSION_COOKIE_NAME,
  authenticateRequest,
  createRateLimiter,
  isBlockedIpAddress,
  isCrossOriginRequest,
  isHttpsRequest,
  type FailedAuthLimiter,
} from './security.ts';

export type ResearchAction = 'search_web' | 'fetch_page';
export type ResearchProviderId =
  | 'auto'
  | 'tavily'
  | 'brave'
  | 'serper'
  | 'google_cse'
  | 'wikipedia'
  | 'duckduckgo';

export interface ResearchVerifiedAddress {
  address: string;
  family: 4 | 6;
}

export interface NormalizedSearchResult {
  title: string;
  url: string;
  snippet: string;
  domain: string;
}

export interface ResearchRequestPayload {
  action: ResearchAction;
  query?: string;
  url?: string;
  provider?: ResearchProviderId;
  maxResults?: number;
  maxChars?: number;
  cseId?: string;
}

export interface ResearchHandlerOptions {
  resolveHost?: (hostname: string) => Promise<ResearchVerifiedAddress[]>;
  requestFn?: typeof https.request;
  failedAuthLimiter?: FailedAuthLimiter;
  env?: NodeJS.ProcessEnv;
}

const VALID_PROVIDERS = new Set<ResearchProviderId>([
  'auto',
  'tavily',
  'brave',
  'serper',
  'google_cse',
  'wikipedia',
  'duckduckgo',
]);

const RESEARCH_TIMEOUT_MS = 15_000;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const MAX_API_JSON_BYTES = 1 * 1024 * 1024;
const MAX_REDIRECTS = 2;
const FALLBACK_ERROR_CODES = new Set(['ENETUNREACH', 'ECONNREFUSED', 'ETIMEDOUT']);

export async function resolveAndVerifyPublicHost(
  hostname: string
): Promise<ResearchVerifiedAddress[]> {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  if (!records || records.length === 0) {
    throw new Error('Hostname did not resolve to any address.');
  }
  const verified: ResearchVerifiedAddress[] = [];
  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new Error('Resolved address belongs to a blocked private or loopback range.');
    }
    verified.push({
      address: record.address,
      family: record.family === 6 ? 6 : 4,
    });
  }
  return verified.sort((a, b) => a.family - b.family);
}

/**
 * Validates that a user- or search-supplied URL is strictly public HTTPS on port 443
 * without embedded credentials or private/loopback IP literals.
 */
export function validatePublicHttpsUrl(
  rawUrl: unknown
): { ok: true; url: URL } | { ok: false; error: string } {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { ok: false, error: 'Missing or invalid target URL.' };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, error: 'Target URL could not be parsed.' };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Only HTTPS targets are permitted.' };
  }
  if (parsed.port && parsed.port !== '443') {
    return {
      ok: false,
      error: `Only default HTTPS port 443 is permitted (got port ${parsed.port}).`,
    };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Target URL must not contain embedded credentials.' };
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) {
    return { ok: false, error: 'Target URL is missing a hostname.' };
  }
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return { ok: false, error: 'Local and internal hostnames are not permitted.' };
  }
  if (net.isIP(host.replace(/^\[|\]$/g, '')) !== 0 && isBlockedIpAddress(host)) {
    return { ok: false, error: 'Private, loopback, and link-local addresses are blocked.' };
  }
  return { ok: true, url: parsed };
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 32 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : ' ';
    });
}

/**
 * Strips scripts, styles, comments, and markup into safe, plain readable text.
 */
export function extractReadableTextFromHtml(
  html: string,
  maxChars = 3500
): { title: string; text: string } {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200)
    : '';

  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|object|embed)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<\/?(?:p|div|section|article|header|footer|aside|li|ul|ol|tr|h[1-6]|br|hr|blockquote|pre)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const decoded = decodeHtmlEntities(stripped)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const limit = Math.max(200, Math.min(8000, maxChars));
  const text =
    decoded.length > limit ? `${decoded.slice(0, limit - 3).trimEnd()}...` : decoded;

  return { title, text };
}

export function normalizeSnippet(raw: string, maxChars = 420): string {
  const cleaned = decodeHtmlEntities(String(raw ?? '').replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
}

function normalizePlainText(raw: string, maxChars = 3500): string {
  const cleaned = String(raw ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
}

function hasHeaderControlChars(value: string | undefined): boolean {
  return typeof value === 'string' && /[\x00-\x1f\x7f]/.test(value);
}

export function parseResearchPayload(
  body: unknown
): { ok: true; payload: ResearchRequestPayload } | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Invalid JSON request body.' };
  }
  const obj = body as Record<string, unknown>;
  const action = obj.action;
  if (action !== 'search_web' && action !== 'fetch_page') {
    return { ok: false, error: 'action must be "search_web" or "fetch_page".' };
  }

  let provider: ResearchProviderId = 'auto';
  if (obj.provider !== undefined) {
    if (typeof obj.provider !== 'string' || !VALID_PROVIDERS.has(obj.provider as ResearchProviderId)) {
      return { ok: false, error: 'Unsupported search provider.' };
    }
    provider = obj.provider as ResearchProviderId;
  }

  const maxResults =
    typeof obj.maxResults === 'number' && Number.isFinite(obj.maxResults)
      ? Math.max(1, Math.min(8, Math.floor(obj.maxResults)))
      : 5;
  const maxChars =
    typeof obj.maxChars === 'number' && Number.isFinite(obj.maxChars)
      ? Math.max(200, Math.min(8000, Math.floor(obj.maxChars)))
      : 3500;
  const cseId =
    typeof obj.cseId === 'string' && obj.cseId.trim().length > 0
      ? obj.cseId.trim().slice(0, 128)
      : undefined;

  if (action === 'search_web') {
    const query = typeof obj.query === 'string' ? obj.query.trim() : '';
    if (!query || query.length > 400) {
      return { ok: false, error: 'query must be a non-empty string up to 400 characters.' };
    }
    return {
      ok: true,
      payload: { action, query, provider, maxResults, maxChars, cseId },
    };
  }

  const url = typeof obj.url === 'string' ? obj.url.trim() : '';
  const checkedUrl = validatePublicHttpsUrl(url);
  if (!checkedUrl.ok) {
    return { ok: false, error: checkedUrl.error };
  }
  return {
    ok: true,
    payload: { action, url: checkedUrl.url.toString(), provider, maxResults, maxChars, cseId },
  };
}

interface PinnedFetchResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  finalUrl: string;
}

async function fetchPinnedHttps(
  initialUrl: URL,
  options: {
    method: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    maxBytes: number;
    allowRedirects: boolean;
    resolveHost: (hostname: string) => Promise<ResearchVerifiedAddress[]>;
    requestFn: typeof https.request;
  }
): Promise<PinnedFetchResult> {
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const urlCheck = validatePublicHttpsUrl(currentUrl.toString());
    if (!urlCheck.ok) {
      throw new Error(urlCheck.error);
    }

    const pinnedAddresses = await options.resolveHost(currentUrl.hostname);
    if (!pinnedAddresses || pinnedAddresses.length === 0) {
      throw new Error('Hostname did not resolve to any permitted address.');
    }

    const pathWithQuery = `${currentUrl.pathname}${currentUrl.search}`;
    const result = await new Promise<
      | { kind: 'ok'; res: PinnedFetchResult }
      | { kind: 'redirect'; location: string; status: number }
    >((resolve, reject) => {
      const attemptAddress = (index: number): void => {
        const pinned = pinnedAddresses[index];
        let settled = false;
        const reqHeaders: Record<string, string> = {
          'User-Agent': 'Conclave-Research/1.0',
          ...(options.headers ?? {}),
        };
        if (options.body && hop === 0) {
          reqHeaders['Content-Length'] = String(Buffer.byteLength(options.body, 'utf8'));
        }

        const upstreamReq = options.requestFn(
          {
            hostname: currentUrl.hostname,
            servername: currentUrl.hostname,
            port: 443,
            path: pathWithQuery,
            method: hop === 0 ? options.method : 'GET',
            headers: reqHeaders,
            timeout: RESEARCH_TIMEOUT_MS,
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
            const status = upstreamRes.statusCode ?? 502;
            const rawLocation = upstreamRes.headers.location;
            const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;

            if (status >= 300 && status < 400 && location) {
              settled = true;
              upstreamRes.on('error', () => undefined);
              upstreamRes.resume();
              resolve({ kind: 'redirect', location, status });
              return;
            }

            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let tooLarge = false;

            upstreamRes.on('data', (chunk: Buffer) => {
              if (tooLarge) return;
              totalBytes += chunk.byteLength;
              if (totalBytes > options.maxBytes) {
                tooLarge = true;
                settled = true;
                upstreamRes.destroy();
                if (!upstreamReq.destroyed) upstreamReq.destroy();
                reject(new Error(`Response exceeded maximum size limit (${options.maxBytes} bytes).`));
                return;
              }
              chunks.push(chunk);
            });

            upstreamRes.on('end', () => {
              if (tooLarge || settled) return;
              settled = true;
              resolve({
                kind: 'ok',
                res: {
                  status,
                  headers: upstreamRes.headers,
                  body: Buffer.concat(chunks).toString('utf8'),
                  finalUrl: currentUrl.toString(),
                },
              });
            });

            upstreamRes.on('error', (err) => {
              if (settled) return;
              settled = true;
              reject(err);
            });
          }
        );

        upstreamReq.on('timeout', () => {
          upstreamReq.destroy(new Error('Research request timed out.'));
        });

        upstreamReq.on('error', (err: NodeJS.ErrnoException) => {
          if (settled) return;
          settled = true;
          const isTimeout = err.message.toLowerCase().includes('timed out');
          if (
            index + 1 < pinnedAddresses.length &&
            (isTimeout || (typeof err.code === 'string' && FALLBACK_ERROR_CODES.has(err.code)))
          ) {
            attemptAddress(index + 1);
            return;
          }
          reject(err);
        });

        if (options.body && hop === 0 && options.method === 'POST') {
          upstreamReq.write(options.body);
        }
        upstreamReq.end();
      };

      attemptAddress(0);
    });

    if (result.kind === 'ok') {
      return result.res;
    }

    if (!options.allowRedirects) {
      throw new Error(`Upstream returned redirect HTTP ${result.status}, which is not allowed.`);
    }
    if (hop >= MAX_REDIRECTS) {
      throw new Error('Too many redirects returned while fetching page.');
    }

    let nextUrl: URL;
    try {
      nextUrl = new URL(result.location, currentUrl);
    } catch {
      throw new Error('Redirect location URL could not be parsed.');
    }
    const check = validatePublicHttpsUrl(nextUrl.toString());
    if (!check.ok) {
      throw new Error(`Redirect target rejected: ${check.error}`);
    }
    currentUrl = check.url;
  }

  throw new Error('Too many redirects.');
}

const KEYED_PROVIDERS = new Set<Exclude<ResearchProviderId, 'auto' | 'wikipedia' | 'duckduckgo'>>([
  'tavily',
  'brave',
  'serper',
  'google_cse',
]);

function resolveConfiguredProviders(
  env: NodeJS.ProcessEnv,
  headerKey?: string,
  requestedProvider: ResearchProviderId = 'auto',
  cseIdOverride?: string,
  vaultProvider?: string
): {
  configuredServerProviders: string[];
  chosenProvider: Exclude<ResearchProviderId, 'auto'>;
  apiKey?: string;
  cseId?: string;
} {
  const configured: string[] = [];
  if (env.TAVILY_API_KEY?.trim()) configured.push('tavily');
  if (env.BRAVE_API_KEY?.trim()) configured.push('brave');
  if (env.SERPER_API_KEY?.trim()) configured.push('serper');
  if (env.GOOGLE_CSE_API_KEY?.trim() && env.GOOGLE_CSE_ID?.trim()) configured.push('google_cse');

  const trimmedHeaderKey = headerKey?.trim() || undefined;
  const effectiveCseId = cseIdOverride?.trim() || env.GOOGLE_CSE_ID?.trim();

  if (requestedProvider !== 'auto') {
    if (requestedProvider === 'tavily') {
      return {
        configuredServerProviders: configured,
        chosenProvider: 'tavily',
        apiKey: trimmedHeaderKey || env.TAVILY_API_KEY?.trim(),
      };
    }
    if (requestedProvider === 'brave') {
      return {
        configuredServerProviders: configured,
        chosenProvider: 'brave',
        apiKey: trimmedHeaderKey || env.BRAVE_API_KEY?.trim(),
      };
    }
    if (requestedProvider === 'serper') {
      return {
        configuredServerProviders: configured,
        chosenProvider: 'serper',
        apiKey: trimmedHeaderKey || env.SERPER_API_KEY?.trim(),
      };
    }
    if (requestedProvider === 'google_cse') {
      return {
        configuredServerProviders: configured,
        chosenProvider: 'google_cse',
        apiKey: trimmedHeaderKey || env.GOOGLE_CSE_API_KEY?.trim(),
        cseId: effectiveCseId,
      };
    }
    return {
      configuredServerProviders: configured,
      chosenProvider: requestedProvider,
    };
  }

  // Auto order: 1) Server env keys -> 2) User Vault key -> 3) Public Wikipedia fallback
  if (env.TAVILY_API_KEY?.trim()) {
    return { configuredServerProviders: configured, chosenProvider: 'tavily', apiKey: env.TAVILY_API_KEY.trim() };
  }
  if (env.BRAVE_API_KEY?.trim()) {
    return { configuredServerProviders: configured, chosenProvider: 'brave', apiKey: env.BRAVE_API_KEY.trim() };
  }
  if (env.SERPER_API_KEY?.trim()) {
    return { configuredServerProviders: configured, chosenProvider: 'serper', apiKey: env.SERPER_API_KEY.trim() };
  }
  if (env.GOOGLE_CSE_API_KEY?.trim() && env.GOOGLE_CSE_ID?.trim()) {
    return {
      configuredServerProviders: configured,
      chosenProvider: 'google_cse',
      apiKey: env.GOOGLE_CSE_API_KEY.trim(),
      cseId: env.GOOGLE_CSE_ID.trim(),
    };
  }
  const normalizedVaultProvider = vaultProvider?.trim() as
    | Exclude<ResearchProviderId, 'auto' | 'wikipedia' | 'duckduckgo'>
    | undefined;
  if (
    trimmedHeaderKey &&
    normalizedVaultProvider &&
    KEYED_PROVIDERS.has(normalizedVaultProvider) &&
    (normalizedVaultProvider !== 'google_cse' || Boolean(effectiveCseId))
  ) {
    return {
      configuredServerProviders: configured,
      chosenProvider: normalizedVaultProvider,
      apiKey: trimmedHeaderKey,
      ...(normalizedVaultProvider === 'google_cse' ? { cseId: effectiveCseId } : {}),
    };
  }
  return { configuredServerProviders: configured, chosenProvider: 'wikipedia' };
}

const LOW_TRUST_SEARCH_DOMAINS = [
  'grokipedia.com',
  'everipedia.org',
  'wikitia.com',
  'fandom.com',
  'wikihow.com',
  'answers.com',
  'ask.com',
  'ehow.com',
  'buzzle.com',
];

const HIGH_TRUST_SEARCH_DOMAINS = [
  'un.org',
  'ipcc.ch',
  'fao.org',
  'worldbank.org',
  'who.int',
  'globalforestwatch.org',
  'nature.com',
  'science.org',
  'oecd.org',
  'imf.org',
  'iea.org',
  'wmo.int',
  'arxiv.org',
  'doi.org',
  'pubmed.ncbi.nlm.nih.gov',
];

function hostMatchesDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

export function scoreSearchResultDomain(url: URL): number {
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();
  if (LOW_TRUST_SEARCH_DOMAINS.some((d) => hostMatchesDomain(host, d))) {
    return -2;
  }
  const isOfficialTld =
    host.endsWith('.gov') ||
    /\.gov\.[a-z]{2,3}$/.test(host) ||
    host.endsWith('.nic.in') ||
    host.endsWith('.mil') ||
    host.endsWith('.edu') ||
    /\.edu\.[a-z]{2,3}$/.test(host) ||
    /\.ac\.[a-z]{2,3}$/.test(host) ||
    host.endsWith('.int');
  if (isOfficialTld || HIGH_TRUST_SEARCH_DOMAINS.some((d) => hostMatchesDomain(host, d))) {
    return 2;
  }
  if (host.endsWith('.org') || /\.org\.[a-z]{2,3}$/.test(host) || path.endsWith('.pdf')) {
    return 1;
  }
  return 0;
}

export function filterValidSearchResults(
  rawResults: Array<{ title?: unknown; url?: unknown; snippet?: unknown }>,
  maxResults: number
): NormalizedSearchResult[] {
  const ranked: Array<{ result: NormalizedSearchResult; score: number; index: number }> = [];
  const seenUrls = new Set<string>();
  for (let i = 0; i < rawResults.length; i++) {
    const item = rawResults[i];
    const urlCheck = validatePublicHttpsUrl(item.url);
    if (!urlCheck.ok) continue;
    const normalizedUrl = urlCheck.url.toString();
    if (seenUrls.has(normalizedUrl)) continue;
    seenUrls.add(normalizedUrl);
    const title = normalizeSnippet(String(item.title ?? urlCheck.url.hostname), 160) || urlCheck.url.hostname;
    const snippet = normalizeSnippet(String(item.snippet ?? ''), 420);
    if (!snippet && !title) continue;
    ranked.push({
      result: { title, url: normalizedUrl, snippet, domain: urlCheck.url.hostname },
      score: scoreSearchResultDomain(urlCheck.url),
      index: i,
    });
  }
  ranked.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.index - b.index));
  return ranked.slice(0, maxResults).map((entry) => entry.result);
}

async function runProviderSearch(
  provider: Exclude<ResearchProviderId, 'auto'>,
  query: string,
  maxResults: number,
  options: {
    apiKey?: string;
    cseId?: string;
    resolveHost: (hostname: string) => Promise<ResearchVerifiedAddress[]>;
    requestFn: typeof https.request;
  }
): Promise<{ provider: string; results: NormalizedSearchResult[] }> {
  const { apiKey, cseId, resolveHost, requestFn } = options;
  const fetchCount = Math.min(10, Math.max(maxResults, maxResults + 3));

  if (provider === 'tavily') {
    if (!apiKey) throw new Error('Tavily API key is required for Tavily search.');
    const res = await fetchPinnedHttps(new URL('https://api.tavily.com/search'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        query,
        search_depth: 'basic',
        max_results: fetchCount,
        include_answer: false,
      }),
      maxBytes: MAX_API_JSON_BYTES,
      allowRedirects: false,
      resolveHost,
      requestFn,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Tavily search failed with HTTP ${res.status}.`);
    }
    const parsed = JSON.parse(res.body) as { results?: Array<{ title?: string; url?: string; content?: string }> };
    return {
      provider: 'tavily',
      results: filterValidSearchResults(
        (parsed.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.content })),
        maxResults
      ),
    };
  }

  if (provider === 'brave') {
    if (!apiKey) throw new Error('Brave Search API key is required for Brave search.');
    const url = new URL('https://api.search.brave.com/res/v1/web/search');
    url.searchParams.set('q', query);
    url.searchParams.set('count', String(fetchCount));
    const res = await fetchPinnedHttps(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'X-Subscription-Token': apiKey,
      },
      maxBytes: MAX_API_JSON_BYTES,
      allowRedirects: false,
      resolveHost,
      requestFn,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Brave search failed with HTTP ${res.status}.`);
    }
    const parsed = JSON.parse(res.body) as {
      web?: { results?: Array<{ title?: string; url?: string; description?: string }> };
    };
    return {
      provider: 'brave',
      results: filterValidSearchResults(
        (parsed.web?.results ?? []).map((r) => ({ title: r.title, url: r.url, snippet: r.description })),
        maxResults
      ),
    };
  }

  if (provider === 'serper') {
    if (!apiKey) throw new Error('Serper API key is required for Serper search.');
    const res = await fetchPinnedHttps(new URL('https://google.serper.dev/search'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-API-KEY': apiKey,
      },
      body: JSON.stringify({ q: query, num: fetchCount }),
      maxBytes: MAX_API_JSON_BYTES,
      allowRedirects: false,
      resolveHost,
      requestFn,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Serper search failed with HTTP ${res.status}.`);
    }
    const parsed = JSON.parse(res.body) as {
      organic?: Array<{ title?: string; link?: string; snippet?: string }>;
    };
    return {
      provider: 'serper',
      results: filterValidSearchResults(
        (parsed.organic ?? []).map((r) => ({ title: r.title, url: r.link, snippet: r.snippet })),
        maxResults
      ),
    };
  }

  if (provider === 'google_cse') {
    if (!apiKey || !cseId) {
      throw new Error('Google Custom Search API key and Engine ID (cx) are required.');
    }
    const url = new URL('https://www.googleapis.com/customsearch/v1');
    url.searchParams.set('key', apiKey);
    url.searchParams.set('cx', cseId);
    url.searchParams.set('q', query);
    url.searchParams.set('num', String(fetchCount));
    const res = await fetchPinnedHttps(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      maxBytes: MAX_API_JSON_BYTES,
      allowRedirects: false,
      resolveHost,
      requestFn,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`Google Custom Search failed with HTTP ${res.status}.`);
    }
    const parsed = JSON.parse(res.body) as {
      items?: Array<{ title?: string; link?: string; snippet?: string }>;
    };
    return {
      provider: 'google_cse',
      results: filterValidSearchResults(
        (parsed.items ?? []).map((r) => ({ title: r.title, url: r.link, snippet: r.snippet })),
        maxResults
      ),
    };
  }

  if (provider === 'duckduckgo') {
    const url = new URL('https://api.duckduckgo.com/');
    url.searchParams.set('q', query);
    url.searchParams.set('format', 'json');
    url.searchParams.set('no_html', '1');
    url.searchParams.set('skip_disambig', '1');
    const res = await fetchPinnedHttps(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      maxBytes: MAX_API_JSON_BYTES,
      allowRedirects: true,
      resolveHost,
      requestFn,
    });
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`DuckDuckGo instant lookup failed with HTTP ${res.status}.`);
    }
    const parsed = JSON.parse(res.body) as {
      Heading?: string;
      AbstractText?: string;
      AbstractURL?: string;
      RelatedTopics?: Array<{
        Text?: string;
        FirstURL?: string;
        Topics?: Array<{ Text?: string; FirstURL?: string }>;
      }>;
    };
    const rawItems: Array<{ title?: string; url?: string; snippet?: string }> = [];
    if (parsed.AbstractURL && parsed.AbstractText) {
      rawItems.push({
        title: parsed.Heading || query,
        url: parsed.AbstractURL,
        snippet: parsed.AbstractText,
      });
    }
    for (const topic of parsed.RelatedTopics ?? []) {
      if (topic.FirstURL && topic.Text) {
        rawItems.push({ title: topic.Text.split(' - ')[0], url: topic.FirstURL, snippet: topic.Text });
      }
      for (const nested of topic.Topics ?? []) {
        if (nested.FirstURL && nested.Text) {
          rawItems.push({ title: nested.Text.split(' - ')[0], url: nested.FirstURL, snippet: nested.Text });
        }
      }
    }
    return {
      provider: 'duckduckgo',
      results: filterValidSearchResults(rawItems, maxResults),
    };
  }

  // Default public Wikipedia fallback (zero API keys needed)
  const wikiUrl = new URL('https://en.wikipedia.org/w/api.php');
  wikiUrl.searchParams.set('action', 'query');
  wikiUrl.searchParams.set('list', 'search');
  wikiUrl.searchParams.set('srsearch', query);
  wikiUrl.searchParams.set('srlimit', String(fetchCount));
  wikiUrl.searchParams.set('format', 'json');
  wikiUrl.searchParams.set('utf8', '1');
  const wikiRes = await fetchPinnedHttps(wikiUrl, {
    method: 'GET',
    headers: { Accept: 'application/json' },
    maxBytes: MAX_API_JSON_BYTES,
    allowRedirects: false,
    resolveHost,
    requestFn,
  });
  if (wikiRes.status < 200 || wikiRes.status >= 300) {
    throw new Error(`Wikipedia search failed with HTTP ${wikiRes.status}.`);
  }
  const parsedWiki = JSON.parse(wikiRes.body) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };
  const items = (parsedWiki.query?.search ?? []).map((entry) => {
    const title = String(entry.title ?? '').trim();
    return {
      title,
      url: title
        ? `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/\s+/g, '_'))}`
        : '',
      snippet: entry.snippet ?? '',
    };
  });
  return {
    provider: 'wikipedia',
    results: filterValidSearchResults(items, maxResults),
  };
}

function authenticateResearchRequest(
  req: Request,
  res: Response,
  env: NodeJS.ProcessEnv,
  failedAuthLimiter?: FailedAuthLimiter
): { ok: true; clientIp: string } | { ok: false } {
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  const expectedToken = env.ACCESS_TOKEN;
  const auth = authenticateRequest(req, expectedToken, {
    sessionSecret: env.SESSION_SECRET,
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
        return { ok: false };
      }
      failedAuthLimiter.recordFailure(clientIp);
    }
    res.setHeader('X-Conclave-Auth', 'required');
    res.status(401).json({
      error:
        expectedToken && expectedToken.trim().length > 0
          ? 'Unauthorized: invalid or missing access token.'
          : 'Unauthorized: ACCESS_TOKEN is not configured on the server.',
    });
    return { ok: false };
  }

  if (auth.method === 'cookie' && isCrossOriginRequest(req)) {
    res.status(403).json({
      error: 'Cross-origin requests with cookie authentication are not permitted.',
    });
    return { ok: false };
  }

  return { ok: true, clientIp };
}

export function createResearchStatusHandler(options: ResearchHandlerOptions = {}) {
  const env = options.env ?? process.env;
  const failedAuthLimiter = options.failedAuthLimiter;

  return function handleResearchStatus(req: Request, res: Response): void {
    const authRes = authenticateResearchRequest(req, res, env, failedAuthLimiter);
    if (!authRes.ok) return;

    const resolved = resolveConfiguredProviders(env, undefined, 'auto');
    res.status(200).json({
      serverSearchConfigured: resolved.configuredServerProviders.length > 0,
      configuredProviders: resolved.configuredServerProviders,
      defaultProvider: resolved.chosenProvider,
      publicFallbackAvailable: true,
    });
  };
}

export function createResearchHandler(options: ResearchHandlerOptions = {}) {
  const limiter = createRateLimiter(60, 60_000);
  const resolveHost = options.resolveHost ?? resolveAndVerifyPublicHost;
  const requestFn = options.requestFn ?? https.request;
  const failedAuthLimiter = options.failedAuthLimiter;
  const env = options.env ?? process.env;

  return async function handleResearch(req: Request, res: Response): Promise<void> {
    const authRes = authenticateResearchRequest(req, res, env, failedAuthLimiter);
    if (!authRes.ok) return;

    const rate = limiter.check(authRes.clientIp);
    if (!rate.allowed) {
      res.setHeader('Retry-After', String(rate.retryAfterSec));
      res.status(429).json({
        error: `Rate limit exceeded. Retry in ${rate.retryAfterSec}s.`,
      });
      return;
    }

    const parsed = parseResearchPayload(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    const { payload } = parsed;

    try {
      if (payload.action === 'fetch_page') {
        const target = validatePublicHttpsUrl(payload.url);
        if (!target.ok) {
          res.status(400).json({ error: target.error });
          return;
        }
        const fetched = await fetchPinnedHttps(target.url, {
          method: 'GET',
          headers: {
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8',
          },
          maxBytes: MAX_HTML_BYTES,
          allowRedirects: true,
          resolveHost,
          requestFn,
        });
        if (fetched.status < 200 || fetched.status >= 300) {
          res.status(502).json({
            error: `Upstream page returned HTTP ${fetched.status}.`,
          });
          return;
        }
        const rawCt = fetched.headers['content-type'];
        const ct = (Array.isArray(rawCt) ? rawCt[0] : rawCt ?? '').toLowerCase();
        if (
          ct &&
          !ct.includes('text/html') &&
          !ct.includes('text/plain') &&
          !ct.includes('application/xhtml+xml') &&
          !ct.includes('application/json')
        ) {
          res.status(415).json({ error: `Unsupported content type "${ct.split(';')[0]}".` });
          return;
        }

        const isHtml = !ct || ct.includes('html');
        const extracted = isHtml
          ? extractReadableTextFromHtml(fetched.body, payload.maxChars ?? 3500)
          : {
              title: new URL(fetched.finalUrl).hostname,
              text: normalizePlainText(fetched.body, payload.maxChars ?? 3500),
            };
        const finalHost = new URL(fetched.finalUrl).hostname;
        const pageTitle = extracted.title || finalHost;
        res.status(200).json({
          ok: true,
          action: 'fetch_page',
          provider: 'fetch_page',
          url: fetched.finalUrl,
          title: pageTitle,
          text: extracted.text,
          page: {
            url: fetched.finalUrl,
            title: pageTitle,
            content: extracted.text,
            domain: finalHost,
          },
        });
        return;
      }

      const rawHeaderKey = req.headers['x-research-api-key'];
      const headerKey = Array.isArray(rawHeaderKey) ? rawHeaderKey[0] : rawHeaderKey;
      const rawCseId = req.headers['x-research-cse-id'];
      const headerCseId = Array.isArray(rawCseId) ? rawCseId[0] : rawCseId;
      const rawVaultProvider = req.headers['x-research-vault-provider'];
      const vaultProvider = Array.isArray(rawVaultProvider) ? rawVaultProvider[0] : rawVaultProvider;

      if (
        hasHeaderControlChars(headerKey) ||
        hasHeaderControlChars(headerCseId) ||
        hasHeaderControlChars(vaultProvider)
      ) {
        res.status(400).json({ error: 'Invalid control characters in research header.' });
        return;
      }

      const resolved = resolveConfiguredProviders(
        env,
        headerKey,
        payload.provider ?? 'auto',
        payload.cseId ?? headerCseId,
        vaultProvider
      );

      const searchResult = await runProviderSearch(
        resolved.chosenProvider,
        payload.query!,
        payload.maxResults ?? 5,
        {
          apiKey: resolved.apiKey,
          cseId: resolved.cseId,
          resolveHost,
          requestFn,
        }
      );

      res.status(200).json({
        ok: true,
        action: 'search_web',
        query: payload.query!,
        provider: searchResult.provider,
        results: searchResult.results,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Research request failed.';
      const status =
        msg.toLowerCase().includes('blocked') ||
        msg.toLowerCase().includes('redirect') ||
        msg.toLowerCase().includes('permitted') ||
        msg.toLowerCase().includes('private') ||
        msg.toLowerCase().includes('loopback')
          ? 403
          : 502;
      res.status(status).json({ error: msg });
    }
  };
}
