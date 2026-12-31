// Tests for core/totp.ts.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchTotp, newTotpSecret, totpCode, totpStep, totpUri } from './totp.js';

// The SHA-1 secret of RFC 6238, "12345678901234567890", in base32.
const SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

test('codes match the test vectors of RFC 6238', () => {
  // The RFC lists eight digits; an app shows the last six.
  for (const [seconds, code] of [
    [59, '287082'], [1111111109, '081804'], [1111111111, '050471'],
    [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130']
  ] as const) {
    assert.equal(totpCode(SECRET, totpStep(seconds * 1000)), code, String(seconds));
  }
});

test('a code works one step early or late, and only after the last used step', () => {
  const now = 2_000_000_000_000;
  const step = totpStep(now);
  for (const offset of [-1, 0, 1]) assert.equal(matchTotp(SECRET, totpCode(SECRET, step + offset), now), step + offset);
  for (const offset of [-2, 2]) assert.equal(matchTotp(SECRET, totpCode(SECRET, step + offset), now), null);
  assert.equal(matchTotp(SECRET, totpCode(SECRET, step), now, step), null);
  assert.equal(matchTotp(SECRET, totpCode(SECRET, step + 1), now, step), step + 1);
});

test('a secret is random base32, and the address escapes the username', () => {
  assert.match(newTotpSecret(), /^[A-Z2-7]{32}$/);
  assert.notEqual(newTotpSecret(), newTotpSecret());
  assert.equal(totpUri('ABC', 'a b?&'), 'otpauth://totp/Captain:a%20b%3F%26?secret=ABC&issuer=Captain');
});
