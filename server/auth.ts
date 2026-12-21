import type { Request, Response } from 'express';
import {
  SESSION_COOKIE_NAME,
  authenticateRequest,
  createFailedAuthLimiter,
  createSessionCookieValue,
  isCrossOriginRequest,
  isHttpsRequest,
  verifySecretToken,
  type FailedAuthLimiter,
} from './security.ts';

export interface AuthHandlersOptions {
  failedAuthLimiter?: FailedAuthLimiter;
}

function getClientIp(req: Request): string {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

function baseCookieOptions(req: Request) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: isHttpsRequest(req),
    path: '/',
  };
}

export function createAuthHandlers(options: AuthHandlersOptions = {}) {
  const failedAuthLimiter = options.failedAuthLimiter ?? createFailedAuthLimiter();

  function sessionStatus(req: Request, res: Response): void {
    const expectedToken = process.env.ACCESS_TOKEN;
    const tokenConfigured = Boolean(expectedToken && expectedToken.trim().length > 0);
    const auth = authenticateRequest(req, expectedToken, {
      sessionSecret: process.env.SESSION_SECRET,
    });

    if (!auth.authenticated) {
      if (auth.hadSessionCookie) {
        res.clearCookie(SESSION_COOKIE_NAME, baseCookieOptions(req));
      }
      res.status(401).json({
        authenticated: false,
        tokenConfigured,
        error: tokenConfigured
          ? 'Unauthorized: invalid or missing access token.'
          : 'Unauthorized: ACCESS_TOKEN is not configured on the server.',
      });
      return;
    }

    res.status(200).json({
      authenticated: true,
      via: auth.method,
      remembered: auth.remembered,
      expiresAt: auth.expiresAt,
      tokenConfigured,
    });
  }

  function login(req: Request, res: Response): void {
    if (isCrossOriginRequest(req)) {
      res.status(403).json({ error: 'Cross-origin unlock requests are not permitted.' });
      return;
    }

    const clientIp = getClientIp(req);
    const lock = failedAuthLimiter.checkLocked(clientIp);
    if (!lock.allowed) {
      res.setHeader('Retry-After', String(lock.retryAfterSec));
      res.status(429).json({
        error: `Too many failed unlock attempts. Try again in ${lock.retryAfterSec}s.`,
      });
      return;
    }

    const expectedToken = process.env.ACCESS_TOKEN;
    if (!expectedToken || expectedToken.trim().length === 0) {
      res.status(401).json({
        error: 'Unauthorized: ACCESS_TOKEN is not configured on the server.',
      });
      return;
    }

    const body = req.body as { token?: unknown; remember?: unknown } | undefined;
    const candidateToken = typeof body?.token === 'string' ? body.token : undefined;

    if (!verifySecretToken(candidateToken, expectedToken)) {
      const failure = failedAuthLimiter.recordFailure(clientIp);
      if (failure.locked) {
        res.setHeader('Retry-After', String(failure.retryAfterSec));
      }
      res.status(401).json({
        error: 'Unauthorized: invalid or missing access token.',
      });
      return;
    }

    failedAuthLimiter.reset(clientIp);
    const remember = body?.remember !== false;
    const issued = createSessionCookieValue(expectedToken, remember, {
      sessionSecret: process.env.SESSION_SECRET,
    });
    if (!issued) {
      res.status(401).json({
        error: 'Unauthorized: ACCESS_TOKEN is not configured on the server.',
      });
      return;
    }

    res.cookie(SESSION_COOKIE_NAME, issued.value, {
      ...baseCookieOptions(req),
      ...(issued.maxAgeMs ? { maxAge: issued.maxAgeMs } : {}),
    });

    res.status(200).json({
      ok: true,
      authenticated: true,
      via: 'cookie',
      remembered: remember,
      expiresAt: issued.expiresAt,
    });
  }

  function logout(req: Request, res: Response): void {
    const expectedToken = process.env.ACCESS_TOKEN;
    const auth = authenticateRequest(req, expectedToken, {
      sessionSecret: process.env.SESSION_SECRET,
    });

    if (!auth.authenticated) {
      if (auth.hadSessionCookie) {
        res.clearCookie(SESSION_COOKIE_NAME, baseCookieOptions(req));
      }
      res.status(401).json({
        error: 'Unauthorized: invalid or missing access token.',
      });
      return;
    }

    if (auth.method === 'cookie' && isCrossOriginRequest(req)) {
      res.status(403).json({ error: 'Cross-origin sign-out requests are not permitted.' });
      return;
    }

    res.clearCookie(SESSION_COOKIE_NAME, baseCookieOptions(req));
    res.status(200).json({
      ok: true,
      authenticated: false,
    });
  }

  return {
    sessionStatus,
    login,
    logout,
    failedAuthLimiter,
  };
}
