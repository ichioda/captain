// The web panel: its files, its sign-in and the routes only it uses.
//
// Limits:
//   - one admin account. Sessions are in memory, so a restart signs everyone out,
//     and so does a new password or a change of two-factor sign-in
//   - every changing request needs the X-Captain-Panel header. A page on another
//     origin cannot send it without a CORS preflight, which nothing here answers.
//     SameSite alone would let another port on localhost through
//   - wrong passwords are limited for everyone together, so someone who keeps
//     guessing can also keep the admin out for that time. Wrong codes have a longer
//     limit of their own, which only someone with the password can reach
//   - the overview and the logs read whole record files, once per change
// ponytail: whole-file reads; move to an index if the records reach hundreds of MB

import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { Browsers } from './browsers.js';
import { AppError } from './errors.js';
import type { Service } from './contract.js';
import { isPinned } from './model/decisions.js';
import { checkKey, defaultChoice, isReady, keySource, listModels, providerUrl } from './model/providers.js';
import { upstreamAuthHeader } from './proxy.js';
import { BROWSERS, PROVIDERS, type Provider, type Settings } from './settings.js';
import { readRecords } from './stats.js';
import { describeIssues, type TaskStore } from './tasks.js';
import { newTotpSecret, totpUri } from './totp.js';

export interface PanelOptions {
  settings: Settings;
  store: TaskStore;
  services: Service[];
  browsers: Browsers;
  recordFiles: string[];
  /** The built panel. */
  assetsDir: string;
  /** True when every API request already needs a key because of the bind address. */
  keysAlwaysRequired: boolean;
  now?: () => number;
}

const COOKIE = 'captain_session';
const SESSION_MS = 7 * 24 * 3_600_000;
const MAX_FAILURES = 5;
const LOCK_MS = 30_000;
const CODE_LOCK_MS = 15 * 60_000;
/** How long a new two-factor secret waits for its first code. */
const SETUP_MS = 10 * 60_000;
const RECENT_RUNS = 240;
const HOUR = 3_600_000;
const RANGES = {
  '24h': { span: 24 * HOUR, bucket: HOUR },
  '7d': { span: 7 * 24 * HOUR, bucket: 6 * HOUR },
  '30d': { span: 30 * 24 * HOUR, bucket: 24 * HOUR }
} as const;

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2'
};

const SECURITY_HEADERS = {
  'Content-Security-Policy':
    "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer'
};

// Apps show codes as "123 456".
const codeSchema = z.string().max(20).transform((code) => code.replace(/\s/g, ''));
const loginSchema = z.object({ username: z.string().max(200), password: z.string().max(200), code: codeSchema.optional() }).strict();
const setupSchema = z.object({ currentPassword: z.string().max(200) }).strict();
const confirmSchema = z.object({ code: codeSchema }).strict();
const disableSchema = z.object({ currentPassword: z.string().max(200), code: codeSchema }).strict();
const credentialsSchema = z
  .object({
    currentPassword: z.string().max(200),
    username: z.string().trim().min(1).max(64),
    password: z.string().min(10).max(200)
  })
  .strict();
const enabledSchema = z.object({ enabled: z.boolean() }).strict();
const browserSchema = z.object({ id: z.enum(BROWSERS) }).strict();
const keyNameSchema = z.object({ name: z.string().trim().min(1).max(60) }).strict();
const proxySchema = z
  .object({
    enabled: z.boolean(),
    server: z.string().trim().max(300),
    username: z.string().max(300),
    /** Left out: keep the stored one. */
    password: z.string().max(300).optional()
  })
  .strict();

const choiceSchema = z
  .object({ provider: z.enum(PROVIDERS), model: z.string().trim().max(200).refine(isPinned) })
  .strict();
const servicePatchSchema = z.object({ enabled: z.boolean().optional(), choice: choiceSchema.nullable().optional() }).strict();
const providerSchema = z
  .object({
    /** Left out: keep the stored one. Empty: remove it. */
    key: z.string().trim().max(500).regex(/^[\x21-\x7e]*$/).optional(),
    url: z.string().trim().max(300).optional()
  })
  .strict();

type Run = Record<string, unknown> & { ts: string };

/** The files of the built panel, read once, by their path under /panel/. */
function loadAssets(dir: string): Map<string, { body: Uint8Array<ArrayBuffer>; type: string }> {
  const files = new Map<string, { body: Uint8Array<ArrayBuffer>; type: string }>();
  let names: string[] = [];
  try {
    names = readdirSync(dir, { recursive: true }) as string[];
  } catch {
    // Not built. The page then says how to build it.
  }
  for (const name of names) {
    const file = path.join(dir, name);
    const type = TYPES[path.extname(name)];
    if (type && statSync(file).isFile()) files.set(name.split(path.sep).join('/'), { body: new Uint8Array(readFileSync(file)), type });
  }
  return files;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length / 2) - 1];
}

/** Splits the stored URL for the form. The password never leaves the server. */
function proxyView(proxy: { enabled: boolean; url: string }): Record<string, unknown> {
  if (!proxy.url) return { enabled: false, server: '', username: '', hasPassword: false };
  const url = new URL(proxy.url);
  return {
    enabled: proxy.enabled,
    server: url.host,
    username: decodeURIComponent(url.username),
    hasPassword: url.password !== ''
  };
}

/** Builds the stored URL from the form. */
function proxyUrl(input: z.infer<typeof proxySchema>, stored: string): string {
  if (!input.server) {
    if (input.enabled) throw new AppError('invalid_request', 'Enter a proxy server first');
    return '';
  }
  let url: URL;
  try {
    // The scheme is fixed: Captain speaks HTTP to its proxies.
    url = new URL('http://' + input.server.replace(/^http:\/\//i, ''));
  } catch {
    throw new AppError('invalid_request', 'Enter the server as host:port');
  }
  if (!/:\d+$/.test(input.server) || url.username || url.pathname !== '/' || url.search) {
    throw new AppError('invalid_request', 'Enter the server as host:port');
  }
  // A kept password belongs to the server it was entered for.
  const old = stored ? new URL(stored) : null;
  if (input.password === undefined && old?.password && old.host !== url.host) {
    throw new AppError('invalid_request', 'Enter the password again for the new server');
  }
  url.username = encodeURIComponent(input.username);
  url.password = input.password === undefined ? (old?.password ?? '') : encodeURIComponent(input.password);
  return url.toString();
}

/** Fetches a tiny page through the proxy. */
function testProxy(proxy: string): Promise<{ ok: boolean; ms: number; message: string }> {
  const { hostname, port } = new URL(proxy);
  const started = Date.now();
  return new Promise((resolve) => {
    const done = (ok: boolean, message: string): void => resolve({ ok, ms: Date.now() - started, message });
    const auth = upstreamAuthHeader(proxy);
    const target = 'http://www.gstatic.com/generate_204';
    const req = http.get(
      {
        // A fresh connection, or an old one could answer for a proxy that is gone.
        agent: false,
        host: hostname.replace(/^\[|\]$/g, ''),
        port: port || 80,
        path: target,
        headers: { Host: 'www.gstatic.com', ...(auth ? { 'Proxy-Authorization': auth } : {}) },
        signal: AbortSignal.timeout(15_000)
      },
      (res) => {
        res.resume();
        if (res.statusCode === 204) done(true, 'The proxy works');
        else if (res.statusCode === 407) done(false, 'The proxy rejected the username or password');
        else done(false, `The proxy answered with status ${res.statusCode}`);
      }
    );
    req.on('error', (err: NodeJS.ErrnoException) =>
      done(false, err.name === 'AbortError' || err.name === 'TimeoutError' ? 'The proxy did not answer in 15 seconds' : `Could not reach the proxy (${err.code ?? err.name})`)
    );
  });
}

/** Counts wrong tries, and refuses more of them for a while after five. */
function limiter(now: () => number, lockMs: number, message: string) {
  let failures = 0;
  let lockedUntil = 0;
  return (check: () => boolean): boolean => {
    if (now() < lockedUntil) throw new AppError('rate_limited', message, { retryable: true });
    if (check()) {
      failures = 0;
      return true;
    }
    if (++failures >= MAX_FAILURES) {
      failures = 0;
      lockedUntil = now() + lockMs;
    }
    return false;
  };
}

export function createPanel(options: PanelOptions): Hono {
  const { settings, store, services, browsers } = options;
  const now = options.now ?? Date.now;
  const assets = loadAssets(options.assetsDir);
  // A session belongs to the sign-in it was opened with: that password's salt and the two-factor secret.
  const sessions = new Map<string, { until: number; signIn: string }>();
  const signIn = (): string => {
    const { admin } = settings.read();
    return `${admin?.salt}:${admin?.totp?.secret}`;
  };
  const limitPasswords = limiter(now, LOCK_MS, 'Too many wrong passwords. Try again in 30 seconds');
  const limitCodes = limiter(now, CODE_LOCK_MS, 'Too many wrong codes. Try again in 15 minutes');
  let setup: { secret: string; until: number } | null = null;

  const cache = new Map<string, { stamp: string; runs: Run[] }>();
  /** Every recorded run, newest first. */
  function runs(): Run[] {
    const all: Run[] = [];
    for (const file of options.recordFiles) {
      let stamp: string;
      try {
        const { mtimeMs, size } = statSync(file);
        stamp = mtimeMs + ':' + size;
      } catch {
        continue; // no run of this service yet
      }
      let entry = cache.get(file);
      if (entry?.stamp !== stamp) {
        const records = readRecords([file]).records.filter((run): run is Run => typeof run.ts === 'string');
        entry = { stamp, runs: records };
        cache.set(file, entry);
      }
      all.push(...entry.runs);
    }
    return all.sort((a, b) => (a.ts < b.ts ? 1 : -1));
  }

  async function body<T>(c: Context, schema: z.ZodType<T>): Promise<T> {
    const parsed = schema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) throw new AppError('invalid_request', describeIssues(parsed.error));
    return parsed.data;
  }

  function startSession(c: Context): void {
    for (const [id, session] of sessions) if (session.until < now()) sessions.delete(id);
    const id = randomBytes(32).toString('base64url');
    sessions.set(id, { until: now() + SESSION_MS, signIn: signIn() });
    setCookie(c, COOKIE, id, {
      httpOnly: true,
      sameSite: 'Strict',
      path: '/panel',
      // A proxy in front ends HTTPS and says so. Someone who fakes the header only loses their own cookie.
      secure: new URL(c.req.url).protocol === 'https:' || c.req.header('X-Forwarded-Proto') === 'https',
      maxAge: SESSION_MS / 1000
    });
  }

  function signedIn(c: Context): boolean {
    const session = sessions.get(getCookie(c, COOKIE) ?? '');
    return session !== undefined && session.until > now() && session.signIn === signIn();
  }

  function account(): Record<string, unknown> {
    const { admin } = settings.read();
    return { username: admin?.username, generated: admin?.generated, twoFactor: Boolean(admin?.totp) };
  }

  const checkPassword = (credentials: { username: string; password: string }): boolean =>
    limitPasswords(() => settings.checkCredentials(credentials));
  const checkCode = (code: string): boolean => limitCodes(() => settings.useTotp(code, now()));

  function requireCurrentPassword(password: string): void {
    if (!checkPassword({ username: settings.read().admin?.username ?? '', password })) {
      throw new AppError('invalid_request', 'The current password is wrong');
    }
  }

  const api = new Hono();

  api.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (c.req.method !== 'GET' && c.req.header('X-Captain-Panel') !== '1') {
      throw new AppError('invalid_request', 'the X-Captain-Panel header is missing');
    }
    const open = c.req.path.endsWith('/api/login') || c.req.path.endsWith('/api/session');
    if (!open && !signedIn(c)) throw new AppError('unauthorized', 'Sign in first');
    return next();
  });

  api.get('/session', (c) => c.json(signedIn(c) ? account() : { username: null }));

  api.post('/login', async (c) => {
    const { code, ...credentials } = await body(c, loginSchema);
    if (!checkPassword(credentials)) throw new AppError('unauthorized', 'Wrong username or password');
    if (settings.read().admin?.totp) {
      if (!code) throw new AppError('code_required', 'Enter the code from your authenticator app');
      if (!checkCode(code)) throw new AppError('unauthorized', 'Wrong code, or one that was already used');
    }
    startSession(c);
    return c.json(account());
  });

  api.post('/logout', (c) => {
    sessions.delete(getCookie(c, COOKIE) ?? '');
    deleteCookie(c, COOKIE, { path: '/panel' });
    return c.body(null, 204);
  });

  api.put('/credentials', async (c) => {
    const input = await body(c, credentialsSchema);
    requireCurrentPassword(input.currentPassword);
    settings.setCredentials({ username: input.username, password: input.password });
    // This ends every session, so open a new one for this browser.
    startSession(c);
    return c.json(account());
  });

  // Two-factor sign-in is turned on in two steps, so that a secret no app holds cannot lock anyone out.
  api.post('/two-factor', async (c) => {
    requireCurrentPassword((await body(c, setupSchema)).currentPassword);
    const { admin } = settings.read();
    if (!admin || admin.totp) throw new AppError('conflict', 'Two-factor sign-in is already on');
    setup = { secret: newTotpSecret(), until: now() + SETUP_MS };
    return c.json({ secret: setup.secret, uri: totpUri(setup.secret, admin.username) });
  });

  api.put('/two-factor', async (c) => {
    const { code } = await body(c, confirmSchema);
    if (!setup || setup.until < now()) throw new AppError('invalid_request', 'This took too long. Start again');
    if (!settings.enableTotp(setup.secret, code, now())) throw new AppError('invalid_request', 'Wrong code');
    setup = null;
    // This ends every session, so open a new one for this browser.
    startSession(c);
    return c.json(account());
  });

  api.delete('/two-factor', async (c) => {
    const { currentPassword, code } = await body(c, disableSchema);
    requireCurrentPassword(currentPassword);
    if (!checkCode(code)) throw new AppError('invalid_request', 'Wrong code, or one that was already used');
    settings.disableTotp();
    startSession(c);
    return c.json(account());
  });

  api.get('/overview', (c) => {
    const name = c.req.query('range') ?? '24h';
    if (!Object.hasOwn(RANGES, name)) throw new AppError('invalid_request', 'unknown range');
    const range = RANGES[name as keyof typeof RANGES];
    const all = runs();
    const last = Math.floor(now() / range.bucket) * range.bucket;
    const first = last - range.span + range.bucket;
    const inRange = all.filter((run) => Date.parse(run.ts) >= first);

    const buckets = Array.from({ length: range.span / range.bucket }, (_, i) => ({
      t: first + i * range.bucket,
      success: 0,
      fail: 0,
      error: 0
    }));
    const count = (list: Run[], status: string): number => list.filter((run) => run.status === status).length;
    const cost = (list: Run[]): number =>
      list.reduce((sum, run) => sum + (Number((run.usage as { cost?: unknown } | undefined)?.cost) || 0), 0);
    const latency = (list: Run[]): number | null =>
      median(list.filter((run) => run.status === 'success').map((run) => Number(run.latencyMs)).filter(Number.isFinite));
    const reasons: Record<string, number> = {};
    for (const run of inRange) {
      const bucket = buckets[Math.floor((Date.parse(run.ts) - first) / range.bucket)];
      const status = run.status as 'success' | 'fail' | 'error';
      if (bucket && status in bucket) bucket[status] += 1;
      if (status !== 'success' && typeof run.reason === 'string') reasons[run.reason] = (reasons[run.reason] ?? 0) + 1;
    }
    const summary = (list: Run[]): Record<string, number | null> => ({
      total: list.length,
      success: count(list, 'success'),
      fail: count(list, 'fail'),
      error: count(list, 'error'),
      medianMs: latency(list),
      cost: cost(list)
    });

    return c.json({
      ...summary(inRange),
      buckets,
      reasons,
      services: services.map(({ id }) => ({ id, ...summary(inRange.filter((run) => run.service === id)) })),
      recent: all.slice(0, RECENT_RUNS).map(({ id, ts, service, status, reason, latencyMs }) => ({ id, ts, service, status, reason, latencyMs })),
      active: store.active(),
      model: defaultChoice(settings).model
    });
  });

  api.get('/logs', (c) => {
    const { service, status } = c.req.query();
    const offset = Math.max(0, Number(c.req.query('offset')) || 0);
    const matching = runs().filter((run) => (!service || run.service === service) && (!status || run.status === status));
    return c.json({ total: matching.length, runs: matching.slice(offset, offset + 50) });
  });

  api.get('/services', (c) => {
    const { disabledServices, model } = settings.read();
    return c.json(
      services.map(({ id, requires }) => ({
        id,
        enabled: !disabledServices.includes(id),
        browser: requires.browser,
        model: requires.model,
        choice: model.byService[id] ?? null
      }))
    );
  });

  api.put('/services/:id', async (c) => {
    const id = c.req.param('id');
    const service = services.find((candidate) => candidate.id === id);
    if (!service) throw new AppError('not_found', 'no such service');
    const { enabled, choice } = await body(c, servicePatchSchema);
    if (choice && !service.requires.model) throw new AppError('invalid_request', 'this service uses no model');
    if (enabled !== undefined) settings.setServiceEnabled(id, enabled);
    if (choice !== undefined) {
      const { [id]: _old, ...others } = settings.read().model.byService;
      settings.setModel({ byService: choice ? { ...others, [id]: choice } : others });
    }
    return c.body(null, 204);
  });

  // The keys themselves never leave the server.
  const modelView = (): Record<string, unknown> => ({
    default: defaultChoice(settings),
    providers: PROVIDERS.map((id) => ({
      id,
      ready: isReady(settings, id),
      key: keySource(settings, id),
      url: id === 'custom' ? providerUrl(settings, id) : ''
    }))
  });
  const provider = (c: Context): Provider => {
    const id = PROVIDERS.find((name) => name === c.req.param('provider'));
    if (!id) throw new AppError('not_found', 'no such provider');
    return id;
  };

  api.get('/models', (c) => c.json(modelView()));

  api.put('/models/default', async (c) => {
    settings.setModel({ default: await body(c, choiceSchema) });
    return c.json(modelView());
  });

  api.get('/models/:provider/list', async (c) => {
    const id = provider(c);
    if (!isReady(settings, id)) return c.json([]);
    return c.json(await listModels(settings, id, c.req.query('refresh') === '1'));
  });

  api.put('/models/:provider', async (c) => {
    const id = provider(c);
    const { key, url } = await body(c, providerSchema);
    const { keys, customUrl } = settings.read().model;
    if (url !== undefined && id !== 'custom') throw new AppError('invalid_request', 'this provider has a fixed address');
    if (url) {
      const { protocol, username, password, search } = URL.canParse(url) ? new URL(url) : new URL('none:');
      if (!/^https?:$/.test(protocol) || username || password || search) {
        throw new AppError('invalid_request', 'Enter the address as http://host:port');
      }
    }
    // A kept key belongs to the server it was entered for.
    if (url !== undefined && url !== customUrl && keys.custom && key === undefined) {
      throw new AppError('invalid_request', 'Enter the key again for the new server');
    }
    if (key) await checkKey(id, url || providerUrl(settings, id), key);
    settings.setModel({
      ...(url === undefined ? {} : { customUrl: url }),
      // Read again: the check above takes a while.
      ...(key === undefined ? {} : { keys: { ...settings.read().model.keys, [id]: key } })
    });
    return c.json(modelView());
  });

  api.get('/proxy', (c) => c.json(proxyView(settings.read().proxy)));

  api.put('/proxy', async (c) => {
    const input = await body(c, proxySchema);
    settings.setProxy({ enabled: input.enabled, url: proxyUrl(input, settings.read().proxy.url) });
    return c.json(proxyView(settings.read().proxy));
  });

  api.post('/proxy/test', async (c) => {
    const input = await body(c, proxySchema);
    return c.json(await testProxy(proxyUrl({ ...input, enabled: true }, settings.read().proxy.url)));
  });

  const browserView = (): Record<string, unknown> => ({ choice: settings.read().browser, browsers: browsers.list() });

  api.get('/browser', (c) => c.json(browserView()));

  api.put('/browser', async (c) => {
    const { id } = await body(c, browserSchema);
    if (browsers.list().find((browser) => browser.id === id)?.status === 'unsupported') {
      throw new AppError('invalid_request', 'This browser has no build for this system');
    }
    settings.setBrowser(id);
    // Takes a few minutes at worst; the page asks again until it is done.
    void browsers.install(id);
    return c.json(browserView());
  });

  api.get('/keys', (c) => {
    const { keys, requireKey } = settings.read();
    return c.json({
      required: options.keysAlwaysRequired || requireKey,
      alwaysRequired: options.keysAlwaysRequired,
      keys: keys.map(({ hash: _hash, ...key }) => key)
    });
  });

  api.post('/keys', async (c) => c.json(settings.createKey((await body(c, keyNameSchema)).name), 201));

  api.put('/keys/required', async (c) => {
    const { enabled } = await body(c, enabledSchema);
    settings.setRequireKey(enabled);
    return c.json({ required: options.keysAlwaysRequired || enabled });
  });

  api.delete('/keys/:id', (c) => {
    if (!settings.deleteKey(c.req.param('id'))) throw new AppError('not_found', 'no such key');
    return c.body(null, 204);
  });

  const panel = new Hono();
  panel.route('/api', api);
  panel.get('/*', (c) => {
    if (c.req.path === '/panel') return c.redirect('/panel/');
    const name = c.req.path.slice('/panel/'.length) || 'index.html';
    const file = assets.get(name);
    if (!file) {
      if (name !== 'index.html') throw new AppError('not_found', 'no such file');
      return c.text('The panel is not built. Run: npm run build:panel\n', 503);
    }
    // Vite puts a content hash in the names under assets/.
    const cache = name.startsWith('assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    return c.body(file.body, 200, { ...SECURITY_HEADERS, 'Content-Type': file.type, 'Cache-Control': cache });
  });
  return panel;
}
