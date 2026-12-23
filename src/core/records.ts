// Run records: one self-describing JSONL line per run, plus the redaction the
// records depend on.
//
// Nothing here ever writes a token, an API key, a proxy credential or a URL
// query string. A record carries the token's length and a 12-character sha256
// prefix instead, which is enough to tell two runs apart without being able to
// replay one.
//
// Limits:
//   - redaction is best effort over strings: it masks the model API keys from the
//     environment, proxy credentials and bearer headers. A secret placed in a
//     field name, or in a structure the walker does not reach, defeats it.

import { appendFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { Usage } from './usage.js';

export interface TokenMeta {
  tokenLength: number;
  tokenSha256Prefix: string | null;
}

/** What a record may say about a token. Never the token itself. */
export function tokenMeta(token: string | null | undefined): TokenMeta {
  if (!token) return { tokenLength: 0, tokenSha256Prefix: null };
  return {
    tokenLength: token.length,
    tokenSha256Prefix: createHash('sha256').update(token).digest('hex').slice(0, 12)
  };
}

/** A page URL without its query string or fragment, so nothing from either can land in a record. */
export function pageLabel(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname;
  } catch {
    return null;
  }
}

const secrets = new Set<string>();

/** Keeps a key that is not in the environment out of every record too. */
export function rememberSecret(secret: string): void {
  if (secret.length >= 8) secrets.add(secret);
}

export function redactSecrets(text: string): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join('[redacted-key]');
  for (const name of ['LIQUID_API_KEY', 'OPENROUTER_API_KEY']) {
    const key = process.env[name];
    if (key && key.length >= 8) out = out.split(key).join('[redacted-key]');
  }
  out = out.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/@\s]+:[^/@\s]+@/gi, '$1[redacted]@');
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [redacted]');
  return out;
}

export interface RunRecordInput {
  /** The service id, for example "recaptcha-v2" or "geetest-v4-slider-analysis". */
  service: string;
  status: 'success' | 'fail' | 'error';
  reason?: string | null;
  /** Only its length and hash prefix reach the record. */
  token?: string | null;
  usage: Usage;
  latencyMs: number;
  /** Service-specific detail. */
  detail?: Record<string, unknown>;
  /** Anything an entrypoint wants to add, for example the output paths. */
  extra?: Record<string, unknown>;
}

/**
 * The one record shape every entrypoint writes, so a run from a CLI and a run
 * from the API are comparable field by field.
 */
export function runRecord(input: RunRecordInput): Record<string, unknown> {
  return {
    ts: new Date().toISOString(),
    service: input.service,
    status: input.status,
    reason: input.reason ?? null,
    ...tokenMeta(input.token),
    requests: input.usage.requests,
    usage: input.usage,
    latencyMs: input.latencyMs,
    ...(input.detail ? { detail: input.detail } : {}),
    ...(input.extra ?? {})
  };
}

const MAX_DEPTH = 12;

/** Walks a record and redacts every string it reaches. Depth-bounded. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return null;
  if (typeof value === 'string') return redactSecrets(value);
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, depth + 1));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(entry, depth + 1);
    }
    return out;
  }
  return value;
}

/** Appends one redacted record and returns the resolved path. */
export function appendRecord(outFile: string, record: Record<string, unknown>): string {
  const resolved = path.resolve(outFile);
  mkdirSync(path.dirname(resolved), { recursive: true });
  appendFileSync(resolved, JSON.stringify(redactValue(record)) + '\n');
  return resolved;
}
