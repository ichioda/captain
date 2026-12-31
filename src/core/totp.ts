// Time-based one-time codes (RFC 6238), as authenticator apps make them:
// SHA-1, six digits, a new code every 30 seconds.
//
// Limits:
//   - a code is accepted one step early or late, for clocks that differ a little
//   - this module does not remember used codes; the caller keeps the step

import { createHmac, randomBytes } from 'node:crypto';

const STEP_MS = 30_000;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** A new secret of 160 bits, in base32. */
export function newTotpSecret(): string {
  // 32 values fit a byte evenly, so no letter is more likely than another.
  return Array.from(randomBytes(32), (byte) => BASE32[byte % 32]).join('');
}

function fromBase32(text: string): Buffer {
  const bits = Array.from(text, (letter) => BASE32.indexOf(letter).toString(2).padStart(5, '0')).join('');
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
}

/** The code for one 30-second step. */
export function totpCode(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const mac = createHmac('sha1', fromBase32(secret)).update(counter).digest();
  const value = mac.readUInt32BE(mac[mac.length - 1] & 15) & 0x7fffffff;
  return String(value % 1_000_000).padStart(6, '0');
}

export const totpStep = (now: number): number => Math.floor(now / STEP_MS);

/** The step a code belongs to, or null when it is wrong, too old, or not newer than `after`. */
export function matchTotp(secret: string, code: string, now: number, after = 0): number | null {
  const current = totpStep(now);
  return [current - 1, current, current + 1].find((step) => step > after && totpCode(secret, step) === code) ?? null;
}

/** What the QR code for an authenticator app holds. */
export function totpUri(secret: string, username: string): string {
  return `otpauth://totp/Captain:${encodeURIComponent(username)}?secret=${secret}&issuer=Captain`;
}
