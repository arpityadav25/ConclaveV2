import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createRateLimiter,
  isBlockedIpAddress,
  parseAllowedHosts,
  sanitizeForwardHeaders,
  validateForwardTarget,
  verifyBearerToken,
} from './security.ts';

test('verifyBearerToken enforces constant-time exact match and fails closed when unset', () => {
  assert.equal(verifyBearerToken('Bearer secret123', undefined), false);
  assert.equal(verifyBearerToken('Bearer secret123', ''), false);
  assert.equal(verifyBearerToken(undefined, 'secret123'), false);
  assert.equal(verifyBearerToken('Basic secret123', 'secret123'), false);
  assert.equal(verifyBearerToken('Bearer wrong', 'secret123'), false);
  assert.equal(verifyBearerToken('Bearer secret123', 'secret123'), true);
});

test('isBlockedIpAddress blocks loopback, private, link-local, metadata, and IPv4-mapped ranges', () => {
  assert.equal(isBlockedIpAddress('127.0.0.1'), true);
  assert.equal(isBlockedIpAddress('10.0.0.1'), true);
  assert.equal(isBlockedIpAddress('172.16.0.5'), true);
  assert.equal(isBlockedIpAddress('172.31.255.254'), true);
  assert.equal(isBlockedIpAddress('192.168.1.10'), true);
  assert.equal(isBlockedIpAddress('169.254.169.254'), true);
  assert.equal(isBlockedIpAddress('0.0.0.0'), true);
  assert.equal(isBlockedIpAddress('100.64.0.1'), true);
  assert.equal(isBlockedIpAddress('::1'), true);
  assert.equal(isBlockedIpAddress('::'), true);
  assert.equal(isBlockedIpAddress('fe80::1'), true);
  assert.equal(isBlockedIpAddress('fc00::1'), true);
  assert.equal(isBlockedIpAddress('fd12:3456::1'), true);
  assert.equal(isBlockedIpAddress('::ffff:127.0.0.1'), true);
  assert.equal(isBlockedIpAddress('::ffff:10.0.0.1'), true);

  // Public addresses are allowed
  assert.equal(isBlockedIpAddress('104.18.7.192'), false);
  assert.equal(isBlockedIpAddress('142.250.190.46'), false);
  assert.equal(isBlockedIpAddress('2607:f8b0:4005:805::200e'), false);
});

test('validateForwardTarget allows only HTTPS URLs on allowlist', () => {
  const hosts = parseAllowedHosts('custom.llm.example, api.internal.test');
  assert.equal(validateForwardTarget('https://api.openai.com/v1/chat/completions', hosts).ok, true);
  assert.equal(validateForwardTarget('https://custom.llm.example/v1/models', hosts).ok, true);

  const httpResult = validateForwardTarget('http://api.openai.com/v1/models', hosts);
  assert.equal(httpResult.ok, false);

  const nonAllowed = validateForwardTarget('https://evil.example.com/api', hosts);
  assert.equal(nonAllowed.ok, false);

  const loopback = validateForwardTarget('https://127.0.0.1/api', hosts);
  assert.equal(loopback.ok, false);

  const creds = validateForwardTarget('https://user:pass@api.openai.com/v1/models', hosts);
  assert.equal(creds.ok, false);

  const explicit443 = validateForwardTarget('https://api.openai.com:443/v1/models', hosts);
  assert.equal(explicit443.ok, true);

  const customPort = validateForwardTarget('https://api.openai.com:8443/v1/models', hosts);
  assert.equal(customPort.ok, false);
  if (!customPort.ok) {
    assert.match(customPort.error, /443/);
  }

  const port80 = validateForwardTarget('https://api.openai.com:80/v1/models', hosts);
  assert.equal(port80.ok, false);
});

test('sanitizeForwardHeaders strips hop-by-hop and CRLF headers', () => {
  const cleaned = sanitizeForwardHeaders({
    'Authorization': 'Bearer sk-test',
    'Content-Type': 'application/json',
    'Connection': 'keep-alive, x-custom-hop',
    'X-Custom-Hop': 'remove-me',
    'Host': 'spoofed.host',
    'Content-Length': '999',
    'Transfer-Encoding': 'chunked',
    'Cookie': 'sid=abc',
    'X-Bad': 'ok\r\nInjected: evil',
  });

  assert.equal(cleaned['Authorization'], 'Bearer sk-test');
  assert.equal(cleaned['Content-Type'], 'application/json');
  assert.equal(cleaned['Connection'], undefined);
  assert.equal(cleaned['X-Custom-Hop'], undefined);
  assert.equal(cleaned['Host'], undefined);
  assert.equal(cleaned['Content-Length'], undefined);
  assert.equal(cleaned['Transfer-Encoding'], undefined);
  assert.equal(cleaned['Cookie'], undefined);
  assert.equal(cleaned['X-Bad'], undefined);
});

test('createRateLimiter enforces request limit within time window', () => {
  const limiter = createRateLimiter(2, 1000);
  assert.equal(limiter.check('1.2.3.4', 100).allowed, true);
  assert.equal(limiter.check('1.2.3.4', 200).allowed, true);
  const blocked = limiter.check('1.2.3.4', 300);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfterSec >= 1, true);
  // Resets after window
  assert.equal(limiter.check('1.2.3.4', 1200).allowed, true);
});

test('createRateLimiter caps bucket count, evicting expired entries first then oldest', () => {
  const limiter = createRateLimiter(1, 1000, 3);
  // Fill with 3 keys: ip-a expires at 1050, ip-b at 1500, ip-c at 1600
  assert.equal(limiter.check('ip-a', 50).allowed, true);
  assert.equal(limiter.check('ip-b', 500).allowed, true);
  assert.equal(limiter.check('ip-c', 600).allowed, true);

  // At t=1100, ip-a is expired; adding ip-d must evict expired ip-a (keeping ip-b and ip-c blocked)
  assert.equal(limiter.check('ip-d', 1100).allowed, true);
  assert.equal(limiter.check('ip-b', 1100).allowed, false);
  assert.equal(limiter.check('ip-c', 1100).allowed, false);

  // At t=1200, none are expired; adding ip-e must evict oldest live entry (ip-b)
  assert.equal(limiter.check('ip-e', 1200).allowed, true);
  assert.equal(limiter.check('ip-c', 1200).allowed, false);
  assert.equal(limiter.check('ip-d', 1200).allowed, false);
  // ip-b was evicted so it is allowed again (which evicts ip-c)
  assert.equal(limiter.check('ip-b', 1200).allowed, true);
});
