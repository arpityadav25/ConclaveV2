import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAuthHandlers } from './auth.ts';
import { createForwardHandler } from './forward.ts';
import { createResearchHandler, createResearchStatusHandler } from './research.ts';
import { PRODUCTION_CSP, authenticateRequest, createFailedAuthLimiter } from './security.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const distDir = path.resolve(projectRoot, 'dist');

async function startServer(): Promise<void> {
  const app = express();
  const isProd = process.env.NODE_ENV === 'production';
  const port = Number(process.env.PORT) || 3000;

  app.disable('x-powered-by');
  // Render runs behind a single reverse proxy
  app.set('trust proxy', 1);

  // Baseline security headers; strict CSP enforced in production
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (isProd) {
      res.setHeader('Content-Security-Policy', PRODUCTION_CSP);
    }
    next();
  });

  // Health check endpoint for Render
  app.get('/healthz', (_req, res) => {
    res.status(200).json({ ok: true });
  });

  const failedAuthLimiter = createFailedAuthLimiter();
  const authHandlers = createAuthHandlers({ failedAuthLimiter });

  // Auth & signed session cookie routes
  app.get('/api/auth/session', authHandlers.sessionStatus);
  app.post('/api/auth/login', express.json({ limit: '64kb' }), authHandlers.login);
  app.post('/api/auth/logout', authHandlers.logout);

  // Stateless provider forwarder (5 MB limit, never logs headers/bodies/keys)
  app.post(
    '/api/forward',
    express.json({ limit: '5mb' }),
    createForwardHandler({ failedAuthLimiter })
  );

  // Grounded web research & safe page fetch proxy
  app.get('/api/research/status', createResearchStatusHandler({ failedAuthLimiter }));
  app.post(
    '/api/research',
    express.json({ limit: '64kb' }),
    createResearchHandler({ failedAuthLimiter })
  );

  // Any unmatched /api/* route must still fail closed with 401 when unauthenticated
  app.use('/api', (req, res) => {
    const expectedToken = process.env.ACCESS_TOKEN;
    const auth = authenticateRequest(req, expectedToken, {
      sessionSecret: process.env.SESSION_SECRET,
    });
    if (!auth.authenticated) {
      res.setHeader('X-Conclave-Auth', 'required');
      res.status(401).json({
        error: expectedToken && expectedToken.trim().length > 0
          ? 'Unauthorized: invalid or missing access token.'
          : 'Unauthorized: ACCESS_TOKEN is not configured on the server.',
      });
      return;
    }
    res.status(404).json({ error: 'Endpoint not found.' });
  });

  // Handle oversized JSON payloads and malformed JSON cleanly without leaking stack traces
  app.use((err: { status?: number; type?: string }, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === 'entity.too.large') {
      const isSmallRoute =
        req.path === '/api/auth/login' || req.path === '/api/research';
      res.status(413).json({
        error: isSmallRoute
          ? 'Request payload exceeds the 64 KB limit.'
          : 'Request payload exceeds the 5 MB limit.',
      });
      return;
    }
    if (err?.type === 'entity.parse.failed') {
      res.status(400).json({ error: 'Invalid JSON request body.' });
      return;
    }
    if (err?.status) {
      res.status(err.status).json({ error: 'Request could not be processed.' });
      return;
    }
    next(err);
  });

  if (isProd) {
    if (!fs.existsSync(distDir)) {
      console.error('Production build directory (dist/) not found. Run "npm run build" first.');
      process.exit(1);
    }
    app.use(express.static(distDir));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Endpoint not found.' });
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      root: path.resolve(projectRoot, 'client'),
      configFile: path.resolve(projectRoot, 'vite.config.ts'),
      server: {
        middlewareMode: true,
        allowedHosts: true,
        hmr: false,
        ws: false,
      },
      appType: 'spa',
    });
    // In dev middleware mode with HMR/WS disabled, Vite 8's @vite/client still
    // invokes transport.connect(...) against port 24678. Strip that single call
    // while keeping updateStyle, removeStyle, createHotContext, and ErrorOverlay intact.
    app.get('/@vite/client', async (_req, res, next) => {
      try {
        const result = await vite.transformRequest('/@vite/client');
        if (!result?.code) {
          next();
          return;
        }
        const patched = result.code.replace(
          'transport.connect(createHMRHandler(handleMessage));',
          '/* HMR WebSocket disabled in middleware mode */'
        );
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.status(200).send(patched);
      } catch {
        next();
      }
    });
    app.use(vite.middlewares);
  }

  app.listen(port, '0.0.0.0', () => {
    console.log(`Conclave server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch(() => {
  console.error('Conclave server failed to start.');
  process.exit(1);
});
