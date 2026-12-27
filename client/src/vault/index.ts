import { db } from '@/db';

export const ACCESS_TOKEN_ENTRY_ID = 'access_token';

const cache = new Map<string, string>();
let inMemoryAccessToken: string | null = null;
let cookieSessionAuthenticated = false;
let loaded = false;

const authInvalidatedListeners = new Set<(reason?: string) => void>();

export function onAuthInvalidated(listener: (reason?: string) => void): () => void {
  authInvalidatedListeners.add(listener);
  return () => {
    authInvalidatedListeners.delete(listener);
  };
}

export function notifyAuthInvalidated(reason?: string): void {
  for (const listener of authInvalidatedListeners) {
    try {
      listener(reason);
    } catch {
      // Ignore listener errors.
    }
  }
}

/**
 * Loads locally stored provider API keys from IndexedDB into memory so callModel()
 * can read them synchronously. Any legacy access_token record is purged from IndexedDB
 * so the server access token never persists in browser storage or exported backups.
 */
export async function loadKeyStore(): Promise<void> {
  const entries = await db.vault_entries.toArray();
  cache.clear();
  let hadLegacyAccessToken = false;
  for (const entry of entries) {
    if (entry.id === ACCESS_TOKEN_ENTRY_ID) {
      hadLegacyAccessToken = true;
      continue;
    }
    if (typeof entry.value === 'string') {
      cache.set(entry.id, entry.value);
    }
  }
  if (hadLegacyAccessToken) {
    await db.vault_entries.delete(ACCESS_TOKEN_ENTRY_ID);
  }
  loaded = true;
}

export function isVaultUnlocked(): boolean {
  return loaded;
}

export function modelVaultEntryId(modelId: string): string {
  return `model:${modelId}`;
}

export function getAccessToken(): string | null {
  return inMemoryAccessToken;
}

/**
 * Holds an optional manual access token strictly in memory (never written to
 * IndexedDB, localStorage, sessionStorage, or exported backups).
 */
export async function setAccessToken(accessToken: string): Promise<void> {
  const trimmed = accessToken.trim();
  inMemoryAccessToken = trimmed.length > 0 ? trimmed : null;
  await db.vault_entries.delete(ACCESS_TOKEN_ENTRY_ID);
}

export function clearAccessToken(): void {
  inMemoryAccessToken = null;
}

export function isCookieSessionAuthenticated(): boolean {
  return cookieSessionAuthenticated;
}

export function setCookieSessionAuthenticated(authenticated: boolean): void {
  cookieSessionAuthenticated = authenticated;
}

export function getModelKey(modelId: string): string | null {
  return cache.get(modelVaultEntryId(modelId)) ?? null;
}

export async function setModelKey(modelId: string, apiKey: string): Promise<string> {
  const trimmed = apiKey.trim();
  const id = modelVaultEntryId(modelId);
  if (!trimmed) {
    await db.vault_entries.delete(id);
    cache.delete(id);
    return '';
  }
  await db.vault_entries.put({
    id,
    value: trimmed,
    updated_at: Date.now(),
  });
  cache.set(id, trimmed);
  return trimmed.slice(-4);
}

export async function deleteModelKey(modelId: string): Promise<void> {
  const id = modelVaultEntryId(modelId);
  await db.vault_entries.delete(id);
  cache.delete(id);
}

export function researchKeyVaultEntryId(provider: string): string {
  return `research_key:${provider}`;
}

export const RESEARCH_CSE_ID_ENTRY_ID = 'research_cse_id';

export function getResearchApiKey(provider: string): string | null {
  if (!provider || provider === 'auto' || provider === 'wikipedia' || provider === 'duckduckgo') {
    return null;
  }
  return cache.get(researchKeyVaultEntryId(provider)) ?? null;
}

export async function setResearchApiKey(provider: string, apiKey: string): Promise<string> {
  const id = researchKeyVaultEntryId(provider);
  const trimmed = apiKey.trim();
  if (!trimmed) {
    await db.vault_entries.delete(id);
    cache.delete(id);
    return '';
  }
  await db.vault_entries.put({
    id,
    value: trimmed,
    updated_at: Date.now(),
  });
  cache.set(id, trimmed);
  return trimmed.slice(-4);
}

export function getResearchCseId(): string | null {
  return cache.get(RESEARCH_CSE_ID_ENTRY_ID) ?? null;
}

export async function setResearchCseId(cseId: string): Promise<void> {
  const trimmed = cseId.trim();
  if (!trimmed) {
    await db.vault_entries.delete(RESEARCH_CSE_ID_ENTRY_ID);
    cache.delete(RESEARCH_CSE_ID_ENTRY_ID);
    return;
  }
  await db.vault_entries.put({
    id: RESEARCH_CSE_ID_ENTRY_ID,
    value: trimmed,
    updated_at: Date.now(),
  });
  cache.set(RESEARCH_CSE_ID_ENTRY_ID, trimmed);
}

