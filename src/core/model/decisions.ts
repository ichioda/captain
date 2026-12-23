// Decision-model client. One call = one POST carrying the images and a map of
// named questions; a decision model answers each question in one forward pass
// (a probability for `noul`, a box for `boxes`) and generates no tokens.
//
// Two wire formats, picked by CAPTAIN_MODEL_URL's host:
//   - OpenRouter's Decisions API v1 (POST /api/v1/decisions): the default, the
//     multi-vendor standard. openrouter.ai, and any other host, such as
//     model/server.py for local open weights.
//   - Liquid's own API (POST /decisions/v1/systemone) for api.liquid.ai,
//     where the d1 benchmarks ran.
//
// withModel() picks the address, the model and the key for everything called
// inside it (see providers.ts). Without it they come from the environment at
// call time: OPENROUTER_API_KEY or LIQUID_API_KEY by host; none for other
// hosts. The key is never written to a log line, a record or an error message.
//
// Limits:
//   - every failure is an AppError (see core/errors.ts); the retryable flag
//     is the whole retry policy, so a deterministic fault fails on the first
//     attempt
//   - the model id is pinned, never an alias such as ~vendor/model-latest
//   - Decisions v1 has one `box` per question, served by few providers, so a
//     `boxes` question gets at most one box there; Liquid's API returns many
//   - on Decisions v1 an image under MIN_SIDE px on its short side is scaled
//     up first: Jev 1.14 rejects 256 px and accepts 290 px (2026-12-18), and
//     reCAPTCHA tiles are about 100 px. Boxes are fractions, so they hold.
//   - a refused question (Decisions v1 {"type":"refusal"}) is left out of
//     the answers, so callers see it as unanswered

import { AsyncLocalStorage } from 'node:async_hooks';
import sharp from 'sharp';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { usageFrom, type Usage } from '../usage.js';

export interface Criteria {
  true: string;
  false: string;
}

export interface NoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: Criteria;
}

export interface BoxesQuestion {
  type: 'boxes';
  instructions: string;
  max?: number;
}

export type Question = NoulQuestion | BoxesQuestion;

export interface Box {
  top: number;
  bottom: number;
  left: number;
  right: number;
  found: number;
  confidence: number;
}

export interface NoulAnswer {
  type?: 'noul';
  noul: number;
}

export interface BoxesAnswer {
  type: 'boxes';
  boxes: Box[];
  count: number;
  at_least: boolean;
  presence: number[];
}

export type Answer = NoulAnswer | BoxesAnswer;

export interface DecideResult {
  answers: Record<string, Answer>;
  usage: Usage;
  latencyMs: number;
  attempts: number;
}

export interface DecideOptions {
  images: string[]; // data URLs
  questions: Record<string, Question>;
  state?: unknown; // defaults to null, as in the smoke test
  timeoutMs?: number;
  attempts?: number;
}

const BODY_LIMIT = 600;
const MIN_SIDE = 300;
const USER_AGENT = 'captain/0.1 (research)';

export interface ModelTarget {
  url: string;
  model: string;
  /** Empty for a server that needs none. Undefined: from the environment. */
  key?: string;
}

const chosen = new AsyncLocalStorage<ModelTarget | undefined>();

/** Runs fn with every model call in it going to the target. */
export const withModel = <T>(target: ModelTarget | undefined, fn: () => T): T => chosen.run(target, fn);

const target = (): ModelTarget => chosen.getStore() ?? { url: config.modelUrl, model: config.modelId };

function host(): string {
  return URL.canParse(target().url) ? new URL(target().url).hostname : '';
}

// Liquid's own API speaks its native format; every other host speaks
// Decisions v1.
export function isLiquidApi(): boolean {
  return /(^|\.)liquid\.ai$/.test(host());
}

// The env var holding the key for the configured host; undefined when the
// host needs none (a local server).
export function keyName(): string | undefined {
  if (isLiquidApi()) return 'LIQUID_API_KEY';
  if (/(^|\.)openrouter\.ai$/.test(host())) return 'OPENROUTER_API_KEY';
  return undefined;
}

// Reads the key at call time; a missing key is a call-time error, never an
// import-time one. Empty for a host that needs none.
export function apiKey(): string {
  const own = target().key;
  if (own !== undefined) return own;
  const name = keyName();
  if (!name) return '';
  const key = process.env[name];
  if (!key || key.trim() === '') {
    throw new AppError('internal', name + ' is not set; set it, or save a key on the panel\'s Models page, before calling ' + host());
  }
  return key.trim();
}

// Removes the key from anything that could reach a log or an error message.
// The env value is one shape of the secret; the pattern rules catch a key that
// reached us by another route (a stub echoing the header, a pasted log line).
function redact(text: string): string {
  let out = text;
  const own = target().key;
  if (own && own.length >= 8) out = out.split(own).join('[redacted]');
  for (const name of ['LIQUID_API_KEY', 'OPENROUTER_API_KEY']) {
    const key = process.env[name];
    if (key && key.length >= 8) out = out.split(key).join('[redacted]');
  }
  out = out.replace(/(liquid_|sk-or-)[A-Za-z0-9_-]{8,}/g, '[redacted]');
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi, 'Bearer [redacted]');
  return out;
}

function truncate(text: string, limit: number): string {
  const clean = redact(text).replace(/\s+/g, ' ').trim();
  return clean.length > limit ? clean.slice(0, limit) + '…' : clean;
}

function mimeOf(buffer: Buffer): string {
  if (buffer.length > 8 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    return 'image/png';
  }
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  throw new AppError('invalid_request', 'unsupported image buffer: expected PNG or JPEG');
}

// Builds the data URL the API expects. The prefix is ours, not the caller's.
export function toDataUrl(buffer: Buffer, mime?: string): string {
  const type = mime ?? mimeOf(buffer);
  return 'data:' + type + ';base64,' + buffer.toString('base64');
}

// Typed question builders.
export function noul(instructions: string, criteria?: Criteria): NoulQuestion {
  return criteria ? { type: 'noul', instructions, criteria } : { type: 'noul', instructions };
}

// Diagnostic only: reCAPTCHA selects tiles, so boxes add a box->tile mapping
// stage that can only add error. Kept for the Phase 2 comparison.
export function boxes(instructions: string, max?: number): BoxesQuestion {
  return max === undefined ? { type: 'boxes', instructions } : { type: 'boxes', instructions, max };
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseAnswer(raw: unknown): Answer {
  if (raw === null || typeof raw !== 'object') {
    throw new AppError('model_unavailable', 'malformed answer payload', { retryable: false });
  }
  const obj = raw as Record<string, unknown>;
  const noul = num(obj.noul);
  if (noul !== undefined) return { type: 'noul', noul };
  // Decisions v1: one box, fractions of the image, top-left origin.
  if (obj.box !== null && typeof obj.box === 'object') {
    const rect = obj.box as Record<string, unknown>;
    const confidence = num(obj.confidence) ?? 1;
    return {
      type: 'boxes',
      boxes: [{
        top: num(rect.top) ?? 0,
        bottom: num(rect.bottom) ?? 0,
        left: num(rect.left) ?? 0,
        right: num(rect.right) ?? 0,
        found: confidence,
        confidence
      }],
      count: 1,
      at_least: false,
      presence: [confidence]
    };
  }
  if (Array.isArray(obj.boxes)) {
    const boxesOut: Box[] = obj.boxes.map((entry) => {
      const b = (entry ?? {}) as Record<string, unknown>;
      const rect = (b.box ?? {}) as Record<string, unknown>;
      return {
        top: num(rect.top) ?? 0,
        bottom: num(rect.bottom) ?? 0,
        left: num(rect.left) ?? 0,
        right: num(rect.right) ?? 0,
        found: num(b.found) ?? 0,
        confidence: num(b.confidence) ?? 0
      };
    });
    const presence = Array.isArray(obj.presence)
      ? obj.presence.map((p) => num(p) ?? 0)
      : [];
    return {
      type: 'boxes',
      boxes: boxesOut,
      count: num(obj.count) ?? boxesOut.length,
      at_least: obj.at_least === true,
      presence
    };
  }
  throw new AppError('model_unavailable', 'unrecognised answer payload', { retryable: false });
}

export function parseUsage(raw: unknown): Usage {
  const obj = (raw ?? {}) as Record<string, unknown>;
  // One request reached the API; a decision model generates no output tokens.
  // OpenRouter reports its cost; Liquid's API does not, so its cost is the
  // d1.2 price estimate; a keyless (local) server bills nothing.
  return usageFrom(1, num(obj.input_tokens) ?? 0, num(obj.cost) ?? (keyName() ? undefined : 0));
}

// Probability of yes for a noul answer; undefined when the key is absent.
export function noulOf(answers: Record<string, Answer>, key: string): number | undefined {
  const answer = answers[key];
  if (!answer) return undefined;
  return 'noul' in answer ? answer.noul : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

// Jittered exponential backoff: base * 2^(attempt-1) plus a random slice.
async function backoff(attempt: number): Promise<void> {
  const base = 500 * Math.pow(2, attempt - 1);
  const jitter = Math.floor(Math.random() * 250);
  await sleep(base + jitter);
}

/** Inside Docker, this machine's own loopback has another name. */
export const reachable = (url: string): string =>
  config.publishedHost ? url.replace(/^(https?:\/\/)(localhost|127\.0\.0\.1|\[::1\])(?=[:/]|$)/i, '$1host.docker.internal') : url;

export function endpoint(): string {
  const base = reachable(target().url).replace(/\/+$/, '');
  return base + (isLiquidApi() ? '/decisions/v1/systemone' : '/api/v1/decisions');
}

// The request body in the host's format. Decisions v1 puts the images in a
// state array as image_url parts (the one placement every provider reads),
// with the caller's state after them as a string.
export function requestBody(options: DecideOptions): Record<string, unknown> {
  if (isLiquidApi()) {
    return { model: target().model, state: options.state ?? null, images: options.images, questions: options.questions };
  }
  const state: unknown[] = options.images.map((url) => ({ type: 'image_url', image_url: { url } }));
  if (options.state !== undefined && options.state !== null) {
    state.push(typeof options.state === 'string' ? options.state : JSON.stringify(options.state));
  }
  const questions: Record<string, unknown> = {};
  for (const [name, q] of Object.entries(options.questions)) {
    questions[name] = q.type === 'boxes' ? { type: 'box', instructions: q.instructions } : q;
  }
  return { model: target().model, state: state.length > 0 ? state : '', questions };
}

// Scales an image data URL up so its short side is at least MIN_SIDE.
export async function atLeastMinSide(url: string): Promise<string> {
  const comma = url.indexOf(',');
  const input = Buffer.from(url.slice(comma + 1), 'base64');
  const { width = 0, height = 0 } = await sharp(input).metadata();
  const short = Math.min(width, height);
  if (short === 0 || short >= MIN_SIDE) return url;
  const scale = MIN_SIDE / short;
  const out = await sharp(input)
    .resize(Math.round(width * scale), Math.round(height * scale))
    .png()
    .toBuffer();
  return toDataUrl(out, 'image/png');
}

// One request/response round against the API, with the abort timeout applied.
async function once(options: DecideOptions, key: string): Promise<DecideResult> {
  if (!isLiquidApi()) options = { ...options, images: await Promise.all(options.images.map(atLeastMinSide)) };
  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? config.modelTimeoutMs;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const started = Date.now();
  try {
    const response = await fetch(endpoint(), {
      method: 'POST',
      headers: {
        ...(key ? { authorization: 'Bearer ' + key } : {}),
        'content-type': 'application/json',
        'user-agent': USER_AGENT
      },
      body: JSON.stringify(requestBody(options)),
      signal: controller.signal
    });
    if (!response.ok) {
      const body = truncate(await response.text().catch(() => ''), BODY_LIMIT);
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new AppError(
        'model_unavailable',
        'model api ' + response.status + (body ? ': ' + body : ''),
        { retryable }
      );
    }
    const payload = (await response.json()) as Record<string, unknown>;
    const rawAnswers = (payload.answers ?? {}) as Record<string, unknown>;
    const answers: Record<string, Answer> = {};
    for (const [name, raw] of Object.entries(rawAnswers)) {
      if ((raw as { type?: unknown } | null)?.type === 'refusal') continue;
      answers[name] = parseAnswer(raw);
    }
    return {
      answers,
      usage: parseUsage(payload.usage),
      latencyMs: Date.now() - started,
      attempts: 1
    };
  } catch (err) {
    if (err instanceof AppError) throw err;
    const aborted = controller.signal.aborted;
    const message = aborted
      ? 'model api request timed out after ' + timeoutMs + ' ms'
      : 'model api request failed: ' + redact(err instanceof Error ? err.message : String(err));
    throw new AppError('model_unavailable', message, { retryable: true, cause: err });
  } finally {
    clearTimeout(timer);
  }
}

// The model's id is pinned: liquid/d1.2, typesafe/jev-1.14, d1.3-ultra, d1-2B.
// Aliases (~vendor/x, *-latest) would change the model under a benchmark.
export const isPinned = (id: string): boolean => /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._:-]+)?$/.test(id) && !/latest/i.test(id);

function assertModel(): void {
  const id = target().model;
  if (!isPinned(id)) {
    throw new AppError('internal', 'the model must be a pinned id like liquid/d1.2 or d1-2B, got ' + id);
  }
}

// POST one request, retrying 408 / 429 / 5xx and network failures.
export async function decide(options: DecideOptions): Promise<DecideResult> {
  assertModel();
  if (!target().url) throw new AppError('internal', 'your model server has no address; set it on the panel\'s Models page');
  const key = apiKey();
  const maxAttempts = Math.max(1, options.attempts ?? config.modelRetryAttempts);
  const started = Date.now();
  let lastError: AppError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await once(options, key);
      result.attempts = attempt;
      result.latencyMs = Date.now() - started;
      return result;
    } catch (err) {
      const error = err instanceof AppError ? err : new AppError('internal', 'model api call failed', { cause: err });
      lastError = error;
      // Only transient transport faults and retryable HTTP statuses are
      // retried; the AppError carries that decision in its retryable flag.
      if (attempt < maxAttempts && error.retryable) {
        await backoff(attempt);
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? new AppError('internal', 'model api call failed');
}
