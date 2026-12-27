import {
  clearAccessToken,
  getAccessToken,
  notifyAuthInvalidated,
  setAccessToken,
  setCookieSessionAuthenticated,
} from '@/vault';

export interface AuthSessionState {
  authenticated: boolean;
  via: 'cookie' | 'bearer' | null;
  remembered: boolean;
  expiresAt: number | null;
  tokenConfigured: boolean;
  networkError?: string | null;
}

export type UnlockResult =
  | { ok: true; state: AuthSessionState }
  | {
      ok: false;
      status: number;
      error: string;
      retryAfterSec: number | null;
    };

function parseRetryAfterHeader(headerValue: string | null): number | null {
  if (!headerValue) return null;
  const n = Number(headerValue.trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.ceil(n);
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const data = (await response.json()) as { error?: unknown };
    if (typeof data?.error === 'string' && data.error.trim().length > 0) {
      return data.error.trim();
    }
  } catch {
    // Fall back to default message when response body is not JSON.
  }
  return fallback;
}

export async function checkAuthSession(): Promise<AuthSessionState> {
  const manualToken = getAccessToken();
  const headers: Record<string, string> = {};
  if (manualToken && manualToken.trim().length > 0) {
    headers['Authorization'] = `Bearer ${manualToken.trim()}`;
  }

  try {
    const response = await fetch('/api/auth/session', {
      method: 'GET',
      headers,
      credentials: 'same-origin',
    });
    const data = (await response.json().catch(() => ({}))) as {
      authenticated?: unknown;
      via?: unknown;
      remembered?: unknown;
      expiresAt?: unknown;
      tokenConfigured?: unknown;
    };

    const authenticated = response.ok && data.authenticated === true;
    const via =
      authenticated && (data.via === 'cookie' || data.via === 'bearer')
        ? data.via
        : null;
    setCookieSessionAuthenticated(authenticated && via === 'cookie');

    return {
      authenticated,
      via,
      remembered: data.remembered === true,
      expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : null,
      tokenConfigured: data.tokenConfigured !== false,
      networkError: null,
    };
  } catch (err) {
    setCookieSessionAuthenticated(false);
    return {
      authenticated: false,
      via: null,
      remembered: false,
      expiresAt: null,
      tokenConfigured: true,
      networkError:
        err instanceof Error ? err.message : 'Could not reach the server to verify access.',
    };
  }
}

export async function unlockWithToken(
  token: string,
  remember: boolean
): Promise<UnlockResult> {
  const trimmed = token.trim();
  if (!trimmed) {
    return {
      ok: false,
      status: 400,
      error: 'Enter your access token to continue.',
      retryAfterSec: null,
    };
  }

  try {
    const response = await fetch('/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      credentials: 'same-origin',
      body: JSON.stringify({
        token: trimmed,
        remember,
      }),
    });

    if (!response.ok) {
      const retryAfterSec = parseRetryAfterHeader(response.headers.get('retry-after'));
      const error = await readErrorMessage(
        response,
        response.status === 429
          ? 'Too many failed unlock attempts. Please wait and try again.'
          : 'The access token did not match.'
      );
      return {
        ok: false,
        status: response.status,
        error,
        retryAfterSec,
      };
    }

    const data = (await response.json().catch(() => ({}))) as {
      remembered?: unknown;
      expiresAt?: unknown;
    };

    // Confirm the browser actually persisted and sends the HttpOnly session cookie.
    // In cross-site iframes (or strict third-party cookie settings), browsers may
    // silently drop SameSite=Lax cookies even after a 200 login response, which
    // otherwise causes an immediate 401 logout when opening Settings.
    let cookiePersisted = true;
    try {
      const verifyRes = await fetch('/api/auth/session', {
        method: 'GET',
        credentials: 'same-origin',
      });
      if (verifyRes.status === 401) {
        cookiePersisted = false;
      }
    } catch {
      // Transient network error: assume cookie may have succeeded rather than keeping token in memory.
      cookiePersisted = true;
    }

    if (cookiePersisted) {
      // Cookie carries authorization safely in HttpOnly storage; keep no raw token in client storage.
      clearAccessToken();
      setCookieSessionAuthenticated(true);

      return {
        ok: true,
        state: {
          authenticated: true,
          via: 'cookie',
          remembered: data.remembered === true,
          expiresAt: typeof data.expiresAt === 'number' ? data.expiresAt : null,
          tokenConfigured: true,
          networkError: null,
        },
      };
    }

    // Cookie was dropped/blocked by the browser: hold the verified token strictly
    // in memory for this tab (never persisted to IndexedDB, localStorage, or backups).
    await setAccessToken(trimmed);
    setCookieSessionAuthenticated(false);

    return {
      ok: true,
      state: {
        authenticated: true,
        via: 'bearer',
        remembered: false,
        expiresAt: null,
        tokenConfigured: true,
        networkError: null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : 'Could not reach the server.',
      retryAfterSec: null,
    };
  }
}

/**
 * Settings manual fallback: validates the entered token against the server and
 * holds it in memory only for Bearer authentication without persisting it anywhere.
 */
export async function applyManualAccessTokenFallback(token: string): Promise<UnlockResult> {
  const trimmed = token.trim();
  if (!trimmed) {
    return {
      ok: false,
      status: 400,
      error: 'Enter an access token first.',
      retryAfterSec: null,
    };
  }

  try {
    const response = await fetch('/api/auth/session', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${trimmed}`,
      },
      credentials: 'same-origin',
    });

    if (!response.ok) {
      const retryAfterSec = parseRetryAfterHeader(response.headers.get('retry-after'));
      const error = await readErrorMessage(response, 'The access token did not match.');
      return {
        ok: false,
        status: response.status,
        error,
        retryAfterSec,
      };
    }

    await setAccessToken(trimmed);
    return {
      ok: true,
      state: {
        authenticated: true,
        via: 'bearer',
        remembered: false,
        expiresAt: null,
        tokenConfigured: true,
        networkError: null,
      },
    };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      error: err instanceof Error ? err.message : 'Could not reach the server.',
      retryAfterSec: null,
    };
  }
}

export async function signOutDevice(): Promise<void> {
  const manualToken = getAccessToken();
  const headers: Record<string, string> = {};
  if (manualToken && manualToken.trim().length > 0) {
    headers['Authorization'] = `Bearer ${manualToken.trim()}`;
  }

  try {
    await fetch('/api/auth/logout', {
      method: 'POST',
      headers,
      credentials: 'same-origin',
    });
  } finally {
    clearAccessToken();
    setCookieSessionAuthenticated(false);
    notifyAuthInvalidated();
  }
}
