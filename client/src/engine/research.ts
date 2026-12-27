import { SETTING_KEYS, getSetting } from '@/db';
import type {
  AgentRecord,
  ResearchProviderId,
  ResearchRequestItem,
  ResearchRoleMode,
  ResearchSourceRecord,
} from '@/db/types';
import {
  clearAccessToken,
  getAccessToken,
  getResearchApiKey,
  getResearchCseId,
  notifyAuthInvalidated,
  setCookieSessionAuthenticated,
} from '@/vault';

export const DEFAULT_RESEARCH_MAX_PER_RUN = 6;
export const MAX_RESEARCH_MAX_PER_RUN = 25;
export const DEFAULT_RESEARCH_MAX_PER_ROUND = 3;
export const MAX_RESEARCH_REQUESTS_PER_TURN = 2;

export const RESEARCH_DEFAULT_TAGS = new Set<string>([
  'researcher',
  'fact-checker',
  'source-evaluator',
  'market-analyst',
  'competitive-analyst',
  'legal-compliance-reviewer',
]);

export interface ResearchBackendStatus {
  serverSearchConfigured: boolean;
  configuredProviders: string[];
  defaultProvider: string;
  publicFallbackAvailable: boolean;
}

export interface ResearchConfig {
  enabled: boolean;
  maxPerRun: number;
  maxPerRound: number;
  roleMode: ResearchRoleMode;
}

export function clampResearchConfig(input?: {
  enabled?: boolean;
  maxPerRun?: number;
  maxPerRound?: number;
  roleMode?: ResearchRoleMode;
}): ResearchConfig {
  const enabled = Boolean(input?.enabled);
  const rawPerRun =
    typeof input?.maxPerRun === 'number' && Number.isFinite(input.maxPerRun)
      ? Math.round(input.maxPerRun)
      : DEFAULT_RESEARCH_MAX_PER_RUN;
  const maxPerRun = Math.max(1, Math.min(MAX_RESEARCH_MAX_PER_RUN, rawPerRun));
  const rawPerRound =
    typeof input?.maxPerRound === 'number' && Number.isFinite(input.maxPerRound)
      ? Math.round(input.maxPerRound)
      : Math.min(DEFAULT_RESEARCH_MAX_PER_ROUND, maxPerRun);
  const maxPerRound = Math.max(1, Math.min(maxPerRun, rawPerRound));
  const roleMode: ResearchRoleMode = input?.roleMode === 'all' ? 'all' : 'tagged';
  return {
    enabled,
    maxPerRun,
    maxPerRound,
    roleMode,
  };
}

/**
 * Validates that a URL uses strict HTTPS before storing, displaying, or linking in UI.
 * Rejects javascript:, data:, http:, file:, and malformed URLs.
 */
export function sanitizeResearchUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

export function extractDomainFromUrl(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

export function isAgentResearchAllowed(
  agent: Pick<AgentRecord, 'kind' | 'primary_tag' | 'secondary_tags' | 'research_permission'>,
  roleMode: ResearchRoleMode,
  allReadyAgents: ReadonlyArray<
    Pick<AgentRecord, 'kind' | 'primary_tag' | 'secondary_tags' | 'research_permission'>
  > = []
): boolean {
  if (agent.kind === 'orchestrator') return true;
  if (agent.research_permission === 'deny') return false;
  if (agent.research_permission === 'allow') return true;
  if (roleMode === 'all') return true;

  const hasResearchTag = (
    a: Pick<AgentRecord, 'primary_tag' | 'secondary_tags' | 'research_permission'>
  ): boolean => {
    if (a.research_permission === 'allow') return true;
    if (a.research_permission === 'deny') return false;
    if (a.primary_tag && RESEARCH_DEFAULT_TAGS.has(a.primary_tag)) return true;
    return (a.secondary_tags ?? []).some((t) => RESEARCH_DEFAULT_TAGS.has(t));
  };

  if (hasResearchTag(agent)) return true;

  // Fallback: if tagged mode has zero eligible agents at all, allow non-denied specialists
  if (allReadyAgents.length > 0 && !allReadyAgents.some(hasResearchTag)) {
    return true;
  }
  return false;
}

export function getRemainingResearchBudget(options: {
  enabled?: boolean;
  maxPerRun?: number;
  maxPerRound?: number;
  searchesUsedInRun?: number;
  searchesUsedInRound?: number;
}): number {
  if (!options.enabled) return 0;
  const maxRun = Math.max(0, options.maxPerRun ?? DEFAULT_RESEARCH_MAX_PER_RUN);
  const usedRun = Math.max(0, options.searchesUsedInRun ?? 0);
  const remainingRun = Math.max(0, maxRun - usedRun);
  if (remainingRun <= 0) return 0;

  if (typeof options.maxPerRound === 'number') {
    const maxRound = Math.max(0, options.maxPerRound);
    const usedRound = Math.max(0, options.searchesUsedInRound ?? 0);
    return Math.min(remainingRun, Math.max(0, maxRound - usedRound));
  }
  return remainingRun;
}

export function formatResearchSourcesForContext(
  sources: ReadonlyArray<ResearchSourceRecord>,
  maxSources = 12
): string {
  if (!sources || sources.length === 0) {
    return 'No external web sources have been fetched yet in this run.';
  }
  const recent = sources.slice(-maxSources);
  return recent
    .map((s) => {
      const header = `[${s.id}] ${s.title || s.domain || 'Source'} (${s.url}) · via ${s.provider}`;
      const queryLine = s.query ? `  Query: ${s.query}` : '';
      const excerpt = s.snippet.replace(/\s+/g, ' ').trim();
      const clipped = excerpt.length > 480 ? `${excerpt.slice(0, 477)}...` : excerpt;
      return [header, ...(queryLine ? [queryLine] : []), `  Excerpt: ${clipped}`].join('\n');
    })
    .join('\n\n');
}

export function formatResearchSourceShort(source: ResearchSourceRecord): string {
  return `[${source.id}] ${source.title || source.domain} (${source.url})`;
}

export function deduplicateAndAssignSourceIds(
  existing: ReadonlyArray<ResearchSourceRecord>,
  incoming: ReadonlyArray<Omit<ResearchSourceRecord, 'id'>>
): ResearchSourceRecord[] {
  const result = [...existing];
  const existingKeys = new Set(
    existing.map((s) => `${s.action}:${s.url.toLowerCase()}:${(s.query ?? '').toLowerCase()}`)
  );
  let nextNum = 1;
  for (const s of existing) {
    const m = /^S-(\d+)$/i.exec(s.id);
    if (m) {
      const n = Number.parseInt(m[1], 10);
      if (Number.isFinite(n) && n >= nextNum) nextNum = n + 1;
    }
  }
  for (const item of incoming) {
    const safeUrl = sanitizeResearchUrl(item.url);
    if (!safeUrl) continue;
    const key = `${item.action}:${safeUrl.toLowerCase()}:${(item.query ?? '').toLowerCase()}`;
    if (existingKeys.has(key)) continue;
    existingKeys.add(key);
    const id = `S-${String(nextNum).padStart(3, '0')}`;
    nextNum += 1;
    result.push({
      ...item,
      id,
      url: safeUrl,
      domain: item.domain || extractDomainFromUrl(safeUrl),
    });
  }
  return result;
}

export function generateTestResearchSources(input: {
  requests: ReadonlyArray<ResearchRequestItem>;
  agentId?: string | null;
  agentName?: string | null;
  roundNumber?: number | null;
  startingIndex?: number;
  now?: number;
}): ResearchSourceRecord[] {
  const now = input.now ?? Date.now();
  const baseIdx = Math.max(1, input.startingIndex ?? 1);
  const out: ResearchSourceRecord[] = [];
  let seq = baseIdx;

  for (const req of input.requests) {
    const id = `S-${String(seq).padStart(3, '0')}`;
    seq += 1;
    if (req.action === 'fetch_page' && req.url) {
      const safeUrl = sanitizeResearchUrl(req.url) ?? 'https://example.org/reference-brief';
      out.push({
        id,
        action: 'fetch_page',
        url: safeUrl,
        title: `Verified Reference Page (${extractDomainFromUrl(safeUrl) || 'example.org'})`,
        snippet:
          'Practice-mode fetched excerpt confirming published baseline specifications, operational constraints, and audit traceability.',
        domain: extractDomainFromUrl(safeUrl) || 'example.org',
        provider: 'test_standin',
        requested_by_agent_id: input.agentId ?? null,
        requested_by_name: input.agentName ?? null,
        round: input.roundNumber ?? null,
        retrieved_at: now,
      });
    } else {
      const q = (req.query ?? 'project baseline verification').trim();
      const slug = encodeURIComponent(q.toLowerCase().replace(/\s+/g, '_').slice(0, 48));
      const url = `https://en.wikipedia.org/wiki/${slug || 'Documentation'}`;
      out.push({
        id,
        action: 'search_web',
        query: q,
        url,
        title: `Reference overview for "${q}"`,
        snippet: `Practice-mode search summary for "${q}": primary public benchmarks emphasize explicit SLA thresholds, staged rollout verification, and documented source attribution.`,
        domain: 'en.wikipedia.org',
        provider: 'test_standin',
        requested_by_agent_id: input.agentId ?? null,
        requested_by_name: input.agentName ?? null,
        round: input.roundNumber ?? null,
        retrieved_at: now,
      });
    }
  }
  return out;
}

function findFirstUsableVaultProvider(): {
  provider: 'tavily' | 'brave' | 'serper' | 'google_cse';
  apiKey: string;
  cseId?: string;
} | null {
  for (const p of ['tavily', 'brave', 'serper', 'google_cse'] as const) {
    const key = getResearchApiKey(p);
    if (!key) continue;
    if (p === 'google_cse') {
      const cseId = getResearchCseId();
      if (!cseId) continue;
      return { provider: p, apiKey: key, cseId };
    }
    return { provider: p, apiKey: key };
  }
  return null;
}

function buildResearchHeaders(providerHint?: ResearchProviderId): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const accessToken = getAccessToken();
  if (accessToken) {
    headers['Authorization'] = `Bearer ${accessToken}`;
  }
  if (providerHint && providerHint !== 'auto') {
    const key = getResearchApiKey(providerHint);
    if (key) {
      headers['X-Research-Api-Key'] = key;
    }
    if (providerHint === 'google_cse') {
      const cseId = getResearchCseId();
      if (cseId) {
        headers['X-Research-Cse-Id'] = cseId;
      }
    }
  } else {
    const vaultFallback = findFirstUsableVaultProvider();
    if (vaultFallback) {
      headers['X-Research-Vault-Provider'] = vaultFallback.provider;
      headers['X-Research-Api-Key'] = vaultFallback.apiKey;
      if (vaultFallback.cseId) {
        headers['X-Research-Cse-Id'] = vaultFallback.cseId;
      }
    }
  }
  return headers;
}

export async function resolvePreferredResearchProvider(): Promise<ResearchProviderId> {
  const saved = await getSetting(SETTING_KEYS.RESEARCH_PROVIDER).catch(() => null);
  if (
    saved === 'tavily' ||
    saved === 'brave' ||
    saved === 'serper' ||
    saved === 'google_cse' ||
    saved === 'wikipedia' ||
    saved === 'duckduckgo' ||
    saved === 'auto'
  ) {
    return saved;
  }
  return 'auto';
}

export async function fetchResearchStatus(): Promise<ResearchBackendStatus | null> {
  try {
    const headers: Record<string, string> = {};
    const accessToken = getAccessToken();
    if (accessToken) {
      headers['Authorization'] = `Bearer ${accessToken}`;
    }
    const res = await fetch('/api/research/status', {
      method: 'GET',
      credentials: 'same-origin',
      headers,
    });
    if (res.status === 401) {
      setCookieSessionAuthenticated(false);
      if (accessToken && accessToken.trim().length > 0) {
        clearAccessToken();
      }
      notifyAuthInvalidated(
        'Your session expired or browser cookies were blocked. Enter your access token again to continue.'
      );
      return null;
    }
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<ResearchBackendStatus>;
    return {
      serverSearchConfigured: Boolean(data.serverSearchConfigured),
      configuredProviders: Array.isArray(data.configuredProviders) ? data.configuredProviders : [],
      defaultProvider: typeof data.defaultProvider === 'string' ? data.defaultProvider : 'wikipedia',
      publicFallbackAvailable: Boolean(data.publicFallbackAvailable ?? true),
    };
  } catch {
    return null;
  }
}

export type ResearchErrorKind = 'auth' | 'quota' | 'rate_limit' | 'network' | 'other';

/**
 * Classifies a research error message/status into auth, quota, rate_limit, network, or other.
 */
export function classifyResearchErrorKind(
  error?: string | null,
  httpStatus?: number | null
): ResearchErrorKind {
  if (httpStatus === 401 || httpStatus === 403) return 'auth';
  if (httpStatus === 402) return 'quota';
  if (httpStatus === 429) return 'rate_limit';
  const msg = (error ?? '').toLowerCase();
  if (
    /\b(401|403|unauthorized|forbidden|invalid api key|authentication required|auth failed|bad api key|key rejected)\b/.test(
      msg
    )
  ) {
    return 'auth';
  }
  if (
    /\b(402|payment required|quota|billing|credits? exhausted|usage limit|monthly limit|exceeded your current quota|out of credits|insufficient balance)\b/.test(
      msg
    )
  ) {
    return 'quota';
  }
  if (/\b(429|rate limit|rate-limit|too many requests|throttl\w*)\b/.test(msg)) {
    return 'rate_limit';
  }
  if (/\b(network|fetch failed|econn|etimedout|timeout|timed out|abort\w*|offline|dns)\b/.test(msg)) {
    return 'network';
  }
  return 'other';
}

export function isCircuitBreakerResearchError(kind: ResearchErrorKind): boolean {
  return kind === 'auth' || kind === 'quota' || kind === 'rate_limit';
}

export interface ExecuteResearchResult {
  ok: boolean;
  provider: string;
  sources: Array<Omit<ResearchSourceRecord, 'id'>>;
  error?: string;
  errorKind?: ResearchErrorKind;
}

export interface ExecuteResearchOptions {
  provider?: ResearchProviderId;
  agentId?: string | null;
  agentName?: string | null;
  roundNumber?: number | null;
  step?: string | null;
  signal?: AbortSignal;
  maxResults?: number;
  fetchImpl?: typeof fetch;
}

type ResearchExecutorFn = (
  request: ResearchRequestItem,
  options: ExecuteResearchOptions
) => Promise<ExecuteResearchResult>;

let researchExecutorOverride: ResearchExecutorFn | null = null;

/**
 * Installs a deterministic research executor (used by fixture replay and tests).
 * Pass null to restore default /api/research proxy behavior.
 */
export function setResearchRequestExecutorForTests(fn: ResearchExecutorFn | null): void {
  researchExecutorOverride = fn;
}

export async function executeResearchRequest(
  request: ResearchRequestItem,
  options: ExecuteResearchOptions = {}
): Promise<ExecuteResearchResult> {
  if (researchExecutorOverride) {
    return researchExecutorOverride(request, options);
  }
  if (request.action === 'search_web') {
    const q = (request.query ?? '').trim();
    if (!q) {
      return { ok: false, provider: 'none', sources: [], error: 'Search query is empty.' };
    }
  } else {
    const safeTarget = sanitizeResearchUrl(request.url);
    if (!safeTarget) {
      return { ok: false, provider: 'none', sources: [], error: 'Target URL must be valid HTTPS.' };
    }
  }

  const providerPayload = options.provider ?? (await resolvePreferredResearchProvider());
  const headers = buildResearchHeaders(providerPayload);
  const cseId = getResearchCseId();
  const body =
    request.action === 'search_web'
      ? {
          action: 'search_web',
          query: (request.query ?? '').trim().slice(0, 400),
          provider: providerPayload,
          maxResults: options.maxResults ?? 4,
          ...(providerPayload === 'google_cse' && cseId ? { cseId } : {}),
        }
      : {
          action: 'fetch_page',
          url: sanitizeResearchUrl(request.url)!,
          maxChars: 3500,
        };

  try {
    const fetchFn = options.fetchImpl ?? fetch;
    const res = await fetchFn('/api/research', {
      method: 'POST',
      credentials: 'same-origin',
      headers,
      body: JSON.stringify(body),
      signal: options.signal,
    });

    if (res.status === 401) {
      setCookieSessionAuthenticated(false);
      if (getAccessToken()) {
        clearAccessToken();
      }
      notifyAuthInvalidated(
        'Your session expired or browser cookies were blocked. Enter your access token again to continue.'
      );
      return {
        ok: false,
        provider: 'none',
        sources: [],
        error: 'Authentication required for /api/research.',
        errorKind: 'auth',
      };
    }

    const payload = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
      provider?: string;
      results?: Array<{ url?: string; title?: string; snippet?: string; domain?: string }>;
      page?: { url?: string; title?: string; content?: string; domain?: string };
      url?: string;
      title?: string;
      text?: string;
    } | null;

    if (!res.ok || !payload || payload.ok !== true) {
      const errorMsg = payload?.error ?? `Research proxy failed with HTTP ${res.status}.`;
      return {
        ok: false,
        provider: payload?.provider ?? 'error',
        sources: [],
        error: errorMsg,
        errorKind: classifyResearchErrorKind(errorMsg, res.status),
      };
    }

    const now = Date.now();
    const sources: Array<Omit<ResearchSourceRecord, 'id'>> = [];
    if (request.action === 'search_web' && Array.isArray(payload.results)) {
      for (const r of payload.results) {
        const safeUrl = sanitizeResearchUrl(r.url);
        if (!safeUrl) continue;
        sources.push({
          action: 'search_web',
          query: (request.query ?? '').trim(),
          url: safeUrl,
          title: typeof r.title === 'string' && r.title.trim() ? r.title.trim() : extractDomainFromUrl(safeUrl),
          snippet: typeof r.snippet === 'string' ? r.snippet.trim() : '',
          domain: typeof r.domain === 'string' && r.domain.trim() ? r.domain.trim() : extractDomainFromUrl(safeUrl),
          provider: payload.provider ?? providerPayload,
          requested_by_agent_id: options.agentId ?? null,
          requested_by_name: options.agentName ?? null,
          round: options.roundNumber ?? null,
          retrieved_at: now,
        });
      }
    } else if (request.action === 'fetch_page') {
      const pageUrl = payload.page?.url ?? payload.url;
      const pageTitle = payload.page?.title ?? payload.title;
      const pageContent = payload.page?.content ?? payload.text;
      const safeUrl = sanitizeResearchUrl(pageUrl);
      if (safeUrl) {
        sources.push({
          action: 'fetch_page',
          url: safeUrl,
          title:
            typeof pageTitle === 'string' && pageTitle.trim()
              ? pageTitle.trim()
              : extractDomainFromUrl(safeUrl),
          snippet: typeof pageContent === 'string' ? pageContent.trim() : '',
          domain:
            typeof payload.page?.domain === 'string' && payload.page.domain.trim()
              ? payload.page.domain.trim()
              : extractDomainFromUrl(safeUrl),
          provider: 'fetch_page',
          requested_by_agent_id: options.agentId ?? null,
          requested_by_name: options.agentName ?? null,
          round: options.roundNumber ?? null,
          retrieved_at: now,
        });
      }
    }

    return {
      ok: true,
      provider: payload.provider ?? providerPayload,
      sources,
    };
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : 'Research request failed.';
    return {
      ok: false,
      provider: 'error',
      sources: [],
      error: errorMsg,
      errorKind: classifyResearchErrorKind(errorMsg, null),
    };
  }
}
