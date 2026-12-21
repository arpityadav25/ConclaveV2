import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

test('main.tsx bundles Exo 2 (400, 400 italic, 700), Michroma (400), and IBM Plex Mono with no Oxanium', () => {
  const mainSrc = fs.readFileSync(path.resolve('client/src/main.tsx'), 'utf8');
  assert.match(mainSrc, /@fontsource\/exo-2\/400\.css/);
  assert.match(mainSrc, /@fontsource\/exo-2\/400-italic\.css/);
  assert.match(mainSrc, /@fontsource\/exo-2\/700\.css/);
  assert.match(mainSrc, /@fontsource\/michroma\/400\.css/);
  assert.match(mainSrc, /@fontsource\/ibm-plex-mono\/400\.css/);
  assert.equal(/oxanium/i.test(mainSrc), false);

  const pkgSrc = fs.readFileSync(path.resolve('package.json'), 'utf8');
  assert.equal(/oxanium/i.test(pkgSrc), false);
});

test('index.css defines --font-brand (Michroma), --font-ui (Exo 2), --font-weight-body (400), and --font-weight-heading (700)', () => {
  const css = fs.readFileSync(path.resolve('client/src/index.css'), 'utf8');

  assert.match(css, /--font-brand:\s*"Michroma"/);
  assert.match(css, /--font-ui:\s*"Exo 2"/);
  assert.match(css, /--font-sans:\s*var\(--font-ui\)/);
  assert.match(css, /--font-display:\s*var\(--font-ui\)/);
  assert.match(css, /--font-mono:\s*"IBM Plex Mono"/);
  assert.match(css, /--font-weight-body:\s*400/);
  assert.match(css, /--font-weight-heading:\s*700/);
  assert.equal(/oxanium/i.test(css), false);

  // Wordmark stays Michroma regular via --font-brand
  assert.match(css, /\.brand-wordmark\s*\{[^}]*font-family:\s*var\(--font-brand\);[^}]*font-weight:\s*400;/s);

  // Base UI uses --font-ui and --font-weight-body; headings/nav/md-strong use --font-weight-heading
  assert.match(css, /font-family:\s*var\(--font-ui\);/);
  assert.match(css, /font-weight:\s*var\(--font-weight-body\);/);
  assert.match(css, /nav button\s*\{[^}]*font-weight:\s*var\(--font-weight-heading\);/s);
  assert.match(css, /\.md-content strong,\s*\.md-content b\s*\{[^}]*font-weight:\s*var\(--font-weight-heading\);/s);

  // Monospace weights are preserved
  assert.match(css, /\.font-mono\.font-semibold\s*\{[^}]*font-weight:\s*600;/s);

  // Nothing outside --font-brand declaration names Michroma directly
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const withoutBrandToken = withoutComments.replace(/--font-brand:\s*"Michroma"[^;]*;/, '');
  assert.equal(/michroma/i.test(withoutBrandToken), false);
});

test('brand wordmark uses .brand-wordmark consistently across Sidebar, UnlockScreen, and App', () => {
  const sidebar = fs.readFileSync(path.resolve('client/src/components/Sidebar.tsx'), 'utf8');
  const unlock = fs.readFileSync(path.resolve('client/src/components/UnlockScreen.tsx'), 'utf8');
  const app = fs.readFileSync(path.resolve('client/src/App.tsx'), 'utf8');

  assert.match(sidebar, /className="brand-wordmark\b[^"]*">\s*Conclave\s*</);
  assert.equal(/font-bold/.test(sidebar), false);
  assert.match(unlock, /className="brand-wordmark\b[^"]*">\s*Conclave\s*</);
  assert.equal((app.match(/className="brand-wordmark\b[^"]*">Conclave</g) ?? []).length, 3);
});

test('CSP allows bundled self-hosted fonts and export formatters do not use UI fonts', () => {
  const security = fs.readFileSync(path.resolve('server/security.ts'), 'utf8');
  assert.match(security, /font-src 'self'/);

  const utilsDir = path.resolve('client/src/utils');
  for (const entry of fs.readdirSync(utilsDir)) {
    if (!entry.endsWith('.ts')) continue;
    const src = fs.readFileSync(path.join(utilsDir, entry), 'utf8');
    assert.equal(/michroma|oxanium|exo[\s-]?2/i.test(src), false, `Unexpected font ref in ${entry}`);
  }
});
