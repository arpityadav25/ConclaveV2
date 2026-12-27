import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '@/db';
import { exportBackup, importBackup } from '@/db/backup';
import {
  applyManualAccessTokenFallback,
  checkAuthSession,
  signOutDevice,
  unlockWithToken,
} from '@/auth';
import { callModel, createModelRecord } from '@/providers';
import {
  ACCESS_TOKEN_ENTRY_ID,
  clearAccessToken,
  getAccessToken,
  isCookieSessionAuthenticated,
  loadKeyStore,
  setAccessToken,
} from '@/vault';

function installMockLocalStorage() {
  const store = new Map<string, string>();
  const orig = (globalThis as { localStorage?: unknown }).localStorage;
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
    removeItem(key: string) {
      store.delete(key);
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
  return {
    snapshot: () => Object.fromEntries(store.entries()),
    restore: () => {
      if (orig === undefined) {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      } else {
        (globalThis as { localStorage?: unknown }).localStorage = orig;
      }
    },
  };
}

function ensureWindowTimers() {
  const orig = (globalThis as { window?: unknown }).window;
  (globalThis as unknown as { window: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } }).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  return () => {
    if (orig === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = orig;
    }
  };
}

test('client unlock, session check, cookie-only callModel, and sign out never persist token to IndexedDB, localStorage, or backups', async () => {
  await db.delete();
  await db.open();

  const ls = installMockLocalStorage();
  const restoreWindow = ensureWindowTimers();
  const origFetch = globalThis.fetch;
  const secretToken = 'super-secret-client-test-token-999';
  let serverHasCookie = false;
  let lastForwardCredentials: RequestCredentials | undefined;
  let lastForwardAuthHeader: string | undefined;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const authHeader = headers.get('authorization') ?? undefined;

    if (url === '/api/auth/login') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string; remember?: boolean };
      if (body.token === secretToken) {
        serverHasCookie = true;
        return new Response(
          JSON.stringify({
            ok: true,
            authenticated: true,
            via: 'cookie',
            remembered: body.remember !== false,
            expiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Invalid access token' }), { status: 401 });
    }

    if (url === '/api/auth/session') {
      const bearerOk = authHeader === `Bearer ${secretToken}`;
      if (serverHasCookie || bearerOk) {
        return new Response(
          JSON.stringify({
            authenticated: true,
            via: bearerOk ? 'bearer' : 'cookie',
            remembered: serverHasCookie,
            expiresAt: serverHasCookie ? Date.now() + 30 * 24 * 60 * 60 * 1000 : null,
            tokenConfigured: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({ authenticated: false, tokenConfigured: true }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (url === '/api/auth/logout') {
      serverHasCookie = false;
      return new Response(JSON.stringify({ ok: true, authenticated: false }), { status: 200 });
    }

    if (url === '/api/forward') {
      lastForwardCredentials = init?.credentials;
      lastForwardAuthHeader = authHeader;
      if (!serverHasCookie && authHeader !== `Bearer ${secretToken}`) {
        return new Response(JSON.stringify({ error: 'Unauthorized: invalid or missing access token.' }), {
          status: 401,
        });
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'Unlocked response' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    return new Response('Not found', { status: 404 });
  }) as typeof fetch;

  try {
    // Legacy access_token in IndexedDB must be purged automatically on loadKeyStore()
    await db.vault_entries.put({
      id: ACCESS_TOKEN_ENTRY_ID,
      value: secretToken,
      updated_at: Date.now(),
    });
    await loadKeyStore();
    assert.equal(await db.vault_entries.get(ACCESS_TOKEN_ENTRY_ID), undefined);
    assert.equal(getAccessToken(), null);

    // Unlocking via server sets cookie session cleanly without persisting raw token anywhere on client
    const badUnlock = await unlockWithToken('wrong-token', true);
    assert.equal(badUnlock.ok, false);
    assert.equal(isCookieSessionAuthenticated(), false);

    const goodUnlock = await unlockWithToken(secretToken, true);
    assert.equal(goodUnlock.ok, true);
    assert.equal(isCookieSessionAuthenticated(), true);
    assert.equal(getAccessToken(), null);

    // Add a remote model with API key and call callModel() using cookie auth only
    const model = await createModelRecord({
      displayName: 'Remote Test Model',
      providerType: 'openai_compatible',
      baseUrl: 'https://api.openai.com/v1',
      modelId: 'gpt-4o-mini',
      apiKey: 'sk-provider-secret-5678',
      contextWindow: 128_000,
    });

    const callRes = await callModel(model.id, [{ role: 'user', content: 'Hello' }]);
    assert.equal(callRes.error, null);
    assert.equal(callRes.text, 'Unlocked response');
    assert.equal(lastForwardCredentials, 'same-origin');
    assert.equal(lastForwardAuthHeader, undefined);

    // Manual token fallback holds token strictly in memory, never IndexedDB or localStorage
    const fallbackRes = await applyManualAccessTokenFallback(secretToken);
    assert.equal(fallbackRes.ok, true);
    assert.equal(getAccessToken(), secretToken);
    assert.equal(await db.vault_entries.get(ACCESS_TOKEN_ENTRY_ID), undefined);

    // setAccessToken also keeps token strictly in memory and never exports it in backups
    await setAccessToken(secretToken);
    assert.equal(await db.vault_entries.get(ACCESS_TOKEN_ENTRY_ID), undefined);

    const exported = await exportBackup(true);
    assert.equal(exported.json.includes(secretToken), false);
    assert.equal(
      JSON.stringify(ls.snapshot()).includes(secretToken),
      false,
      'ACCESS_TOKEN must never be written to localStorage'
    );

    // Legacy backup containing access_token in vault_entries must never re-write it to IndexedDB
    await importBackup({
      ...exported.payload,
      includes_vault: true,
      data: {
        ...exported.payload.data,
        vault_entries: [
          ...(exported.payload.data.vault_entries ?? []),
          { id: ACCESS_TOKEN_ENTRY_ID, value: secretToken, updated_at: 1_000 },
        ],
      },
    });
    assert.equal(await db.vault_entries.get(ACCESS_TOKEN_ENTRY_ID), undefined);

    // Sign out clears server cookie session, in-memory token, and subsequent session check returns 401
    await signOutDevice();
    assert.equal(isCookieSessionAuthenticated(), false);
    assert.equal(getAccessToken(), null);

    const afterSignOut = await checkAuthSession();
    assert.equal(afterSignOut.authenticated, false);
  } finally {
    clearAccessToken();
    globalThis.fetch = origFetch;
    ls.restore();
    restoreWindow();
  }
});

test('when browser drops session cookie (e.g. cross-site iframe), unlock falls back to in-memory bearer so Settings status check does not log out', async () => {
  await db.delete();
  await db.open();

  const ls = installMockLocalStorage();
  const origFetch = globalThis.fetch;
  const secretToken = 'iframe-fallback-token-456';
  let statusCalls = 0;
  let lastStatusAuth: string | undefined;
  let lastStatusCreds: RequestCredentials | undefined;

  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const authHeader = headers.get('authorization') ?? undefined;

    if (url === '/api/auth/login') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { token?: string };
      if (body.token === secretToken) {
        // Simulate browser silently dropping Set-Cookie inside a cross-site iframe
        return new Response(
          JSON.stringify({ ok: true, authenticated: true, via: 'cookie', remembered: true, expiresAt: Date.now() + 86_400_000 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Invalid' }), { status: 401 });
    }

    if (url === '/api/auth/session') {
      if (authHeader === `Bearer ${secretToken}`) {
        return new Response(JSON.stringify({ authenticated: true, via: 'bearer', tokenConfigured: true }), { status: 200 });
      }
      // No cookie was stored/sent
      return new Response(JSON.stringify({ authenticated: false, tokenConfigured: true }), { status: 401 });
    }

    if (url === '/api/research/status') {
      statusCalls += 1;
      lastStatusAuth = authHeader;
      lastStatusCreds = init?.credentials;
      if (authHeader === `Bearer ${secretToken}`) {
        return new Response(
          JSON.stringify({
            serverSearchConfigured: false,
            configuredProviders: [],
            defaultProvider: 'wikipedia',
            publicFallbackAvailable: true,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    }

    return new Response('Not found', { status: 404 });
  }) as typeof fetch;

  try {
    const { fetchResearchStatus } = await import('@/engine/research');
    const { onAuthInvalidated } = await import('@/vault');
    let invalidated = false;
    const unsub = onAuthInvalidated(() => {
      invalidated = true;
    });

    try {
      const unlockRes = await unlockWithToken(secretToken, true);
      assert.equal(unlockRes.ok, true);
      assert.equal(unlockRes.state.via, 'bearer');
      assert.equal(isCookieSessionAuthenticated(), false);
      assert.equal(getAccessToken(), secretToken);
      assert.equal(await db.vault_entries.get(ACCESS_TOKEN_ENTRY_ID), undefined);
      assert.equal(JSON.stringify(ls.snapshot()).includes(secretToken), false);

      const status = await fetchResearchStatus();
      assert.equal(statusCalls, 1);
      assert.equal(lastStatusCreds, 'same-origin');
      assert.equal(lastStatusAuth, `Bearer ${secretToken}`);
      assert.ok(status);
      assert.equal(status.publicFallbackAvailable, true);
      assert.equal(invalidated, false);
    } finally {
      unsub();
    }
  } finally {
    clearAccessToken();
    globalThis.fetch = origFetch;
    ls.restore();
  }
});
