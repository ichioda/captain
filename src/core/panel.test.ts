// Tests for core/panel.ts and core/settings.ts, through the whole app.
//
// No browser and no port. The one network call, the proxy test, goes to a
// server this file starts on 127.0.0.1.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { openBrowsers } from './browsers.js';
import type { Service, ServiceOutcome } from './contract.js';
import { createApp } from './http.js';
import { createPanel } from './panel.js';
import { decide, noul } from './model/decisions.js';
import { parseModels, targetFor } from './model/providers.js';
import { openSettings } from './settings.js';
import { createTaskStore } from './tasks.js';
import { totpCode, totpStep } from './totp.js';

function harness(t: TestContext, requireAuth = false) {
  const dir = mkdtempSync(path.join(tmpdir(), 'captain-panel-test-'));
  const recordFile = path.join(dir, 'runs.jsonl');
  const settingsFile = path.join(dir, 'panel.json');
  mkdirSync(path.join(dir, 'assets'));
  writeFileSync(path.join(dir, 'index.html'), '<p>panel</p>');
  const inputs: unknown[] = [];
  const service: Service<{ proxy?: string }> = {
    id: 'fake',
    kind: 'solve',
    requires: { browser: true, model: false },
    input: z.object({ proxy: z.string().optional() }).strict(),
    async run(input): Promise<ServiceOutcome> {
      inputs.push(input);
      return { status: 'success', token: 'secret-token', usage: { requests: 1, inputTokens: 1, cost: 0.5 }, detail: {} };
    }
  };
  const settings = openSettings(settingsFile);
  const credentials = settings.resetCredentials();
  const services = [service as Service];
  const store = createTaskStore({
    services,
    recordPathFor: () => recordFile,
    closeTimeoutMs: 50,
    withDefaults: (_service, input) => ({ proxy: settings.read().proxy.url || undefined, ...(input as object) })
  });
  let clock = Date.now();
  const panel = createPanel({
    settings, store, services, recordFiles: [recordFile], assetsDir: dir,
    // Nothing listens there, so a download fails at once.
    browsers: openBrowsers(path.join(dir, 'browsers'), { url: 'http://127.0.0.1:1/', sha256: '' }, true),
    keysAlwaysRequired: requireAuth, now: () => clock
  });
  const app = createApp({ services, store, settings, panel, requireAuth, token: requireAuth ? 'env-token' : undefined });
  t.after(async () => {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let cookie = '';
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request('/panel/api' + route, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: { 'X-Captain-Panel': '1', Cookie: cookie, ...headers }
    });
    const set = res.headers.get('Set-Cookie');
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null, setCookie: set };
  };
  const solve = (body: object = {}, headers: Record<string, string> = {}) =>
    app.request('/v1/tasks?wait=2', { method: 'POST', body: JSON.stringify({ type: 'fake', ...body }), headers });
  return {
    app, call, solve, settings, credentials, settingsFile, inputs,
    login: () => call('POST', '/login', credentials),
    advance: (ms: number) => { clock += ms; },
    /** Turns two-factor sign-in on and returns what makes its codes. */
    async twoFactor() {
      await call('POST', '/login', credentials);
      const { secret } = (await call('POST', '/two-factor', { currentPassword: credentials.password })).body;
      const code = () => totpCode(secret, totpStep(clock));
      assert.equal((await call('PUT', '/two-factor', { code: code() })).status, 200);
      clock += 30_000;
      return { secret: secret as string, code };
    },
    setCookie: (value: string) => { cookie = value; },
    getCookie: () => cookie
  };
}

test('every panel route but login and session needs a session', async (t) => {
  const h = harness(t);
  for (const [method, route] of [
    ['GET', '/overview'], ['GET', '/logs'], ['GET', '/services'], ['PUT', '/services/fake'], ['GET', '/proxy'],
    ['PUT', '/proxy'], ['POST', '/proxy/test'], ['GET', '/keys'], ['POST', '/keys'], ['PUT', '/keys/required'],
    ['DELETE', '/keys/x'], ['PUT', '/credentials'], ['POST', '/two-factor'],
    ['PUT', '/two-factor'], ['DELETE', '/two-factor'], ['POST', '/logout'], ['GET', '/nope']
  ]) {
    assert.equal((await h.call(method, route, method === 'GET' ? undefined : {})).status, 401, method + ' ' + route);
  }
  assert.deepEqual((await h.call('GET', '/session')).body, { username: null });
});

test('login sets a strict cookie, and logout, age and a new password end the session', async (t) => {
  const h = harness(t);
  const login = await h.login();
  assert.equal(login.status, 200);
  assert.deepEqual(login.body, { username: h.credentials.username, generated: true, twoFactor: false });
  assert.match(login.setCookie ?? '', /HttpOnly/);
  assert.match(login.setCookie ?? '', /SameSite=Strict/);
  const cookie = h.getCookie();
  assert.equal((await h.call('GET', '/services')).status, 200);
  await h.call('POST', '/logout');
  h.setCookie(cookie);
  assert.equal((await h.call('GET', '/services')).status, 401);

  await h.login();
  h.advance(8 * 24 * 3_600_000);
  assert.equal((await h.call('GET', '/services')).status, 401);

  await h.login();
  // As `captain password` does it, from another process.
  openSettings(h.settingsFile).resetCredentials();
  assert.equal((await h.call('GET', '/services')).status, 401);
  assert.equal((await h.login()).status, 401);
});

test('a changing request without the panel header is refused', async (t) => {
  const h = harness(t);
  await h.login();
  assert.equal((await h.call('PUT', '/services/fake', { enabled: false }, { 'X-Captain-Panel': '' })).status, 400);
  assert.equal((await h.call('POST', '/login', h.credentials, { 'X-Captain-Panel': '' })).status, 400);
});

test('five wrong passwords lock the sign-in for a while', async (t) => {
  const h = harness(t);
  const wrong = { ...h.credentials, password: 'nope' };
  for (let i = 0; i < 5; i++) assert.equal((await h.call('POST', '/login', wrong)).status, 401);
  assert.equal((await h.login()).status, 429);
  h.advance(31_000);
  assert.equal((await h.login()).status, 200);
});

test('credentials can be changed, with the current password', async (t) => {
  const h = harness(t);
  await h.login();
  const next = { username: 'aya', password: 'a-long-password' };
  assert.equal((await h.call('PUT', '/credentials', { ...next, currentPassword: 'nope' })).status, 400);
  assert.equal((await h.call('PUT', '/credentials', { ...next, password: 'short', currentPassword: h.credentials.password })).status, 400);
  const changed = await h.call('PUT', '/credentials', { ...next, currentPassword: h.credentials.password });
  assert.deepEqual(changed.body, { username: 'aya', generated: false, twoFactor: false });
  assert.equal((await h.call('GET', '/services')).status, 200);
  assert.equal((await h.login()).status, 401);
  assert.equal((await h.call('POST', '/login', next)).status, 200);
});

test('two-factor sign-in asks for a code, and each code works once', async (t) => {
  const h = harness(t);
  const { code } = await h.twoFactor();
  assert.equal((await h.call('GET', '/session')).body.twoFactor, true);
  h.setCookie('');
  const asked = await h.login();
  assert.deepEqual([asked.status, asked.body.code, asked.setCookie], [401, 'code_required', null]);
  assert.equal((await h.call('GET', '/services')).status, 401);
  // Without the right password, nothing says that a code is needed.
  assert.equal((await h.call('POST', '/login', { ...h.credentials, password: 'nope' })).body.code, 'unauthorized');
  assert.equal((await h.call('POST', '/login', { ...h.credentials, password: 'nope', code: code() })).status, 401);

  const spaced = code().replace(/^.../, '$& ');
  assert.equal((await h.call('POST', '/login', { ...h.credentials, code: spaced })).status, 200);
  assert.equal((await h.call('POST', '/login', { ...h.credentials, code: code() })).status, 401, 'used before');
  h.advance(30_000);
  assert.equal((await h.call('POST', '/login', { ...h.credentials, code: code() })).status, 200);
});

test('five wrong codes lock the codes, and the right password does not reset that', async (t) => {
  const h = harness(t);
  const { code } = await h.twoFactor();
  const wrong = () => String((Number(code()) + 1) % 1_000_000).padStart(6, '0');
  for (let i = 0; i < 5; i++) {
    assert.equal((await h.call('POST', '/login', { ...h.credentials, code: wrong() })).status, 401);
    assert.equal((await h.login()).body.code, 'code_required');
  }
  assert.equal((await h.call('POST', '/login', { ...h.credentials, code: code() })).status, 429);
  h.advance(14 * 60_000);
  assert.equal((await h.call('POST', '/login', { ...h.credentials, code: code() })).status, 429);
  h.advance(2 * 60_000);
  assert.equal((await h.call('POST', '/login', { ...h.credentials, code: code() })).status, 200);
});

test('two-factor sign-in needs the password and a first code to turn on', async (t) => {
  const h = harness(t);
  await h.login();
  const other = h.getCookie();
  await h.login();
  assert.equal((await h.call('PUT', '/two-factor', { code: '123456' })).status, 400, 'not started');
  assert.equal((await h.call('POST', '/two-factor', { currentPassword: 'nope' })).status, 400);
  const start = async () => (await h.call('POST', '/two-factor', { currentPassword: h.credentials.password })).body.secret as string;
  const late = await start();
  h.advance(11 * 60_000);
  assert.equal((await h.call('PUT', '/two-factor', { code: totpCode(late, totpStep(Date.now() + 11 * 60_000)) })).status, 400, 'too late');
  assert.equal((await h.call('PUT', '/two-factor', { code: 'x' })).status, 400);
  assert.equal((await h.call('GET', '/session')).body.twoFactor, false);

  await h.twoFactor();
  assert.equal((await h.call('POST', '/two-factor', { currentPassword: h.credentials.password })).status, 409, 'already on');
  h.setCookie(other);
  assert.equal((await h.call('GET', '/services')).status, 401, 'other browsers are signed out');
});

test('two-factor sign-in survives a new password, and turns off with a code or from the machine', async (t) => {
  const h = harness(t);
  const { secret, code } = await h.twoFactor();
  const next = { username: 'aya', password: 'a-long-password' };
  assert.equal((await h.call('PUT', '/credentials', { ...next, currentPassword: h.credentials.password })).body.twoFactor, true);
  assert.equal((await h.call('POST', '/login', next)).body.code, 'code_required');
  assert.equal((await h.call('DELETE', '/two-factor', { currentPassword: 'nope', code: code() })).status, 400);
  assert.equal((await h.call('DELETE', '/two-factor', { currentPassword: next.password, code: 'x' })).status, 400);
  assert.ok(!JSON.stringify((await h.call('GET', '/session')).body).includes(secret));
  assert.equal((await h.call('DELETE', '/two-factor', { currentPassword: next.password, code: code() })).body.twoFactor, false);
  assert.equal((await h.call('POST', '/login', next)).status, 200);

  const again = harness(t);
  await again.twoFactor();
  // As `captain password` does it, after the phone is lost.
  const fresh = openSettings(again.settingsFile).resetCredentials();
  assert.equal((await again.call('POST', '/login', fresh)).body.twoFactor, false);
});

test('a settings file from before two-factor sign-in still opens', async (t) => {
  const h = harness(t);
  const old = JSON.parse(readFileSync(h.settingsFile, 'utf8'));
  delete old.admin.totp;
  writeFileSync(h.settingsFile, JSON.stringify(old));
  assert.equal((await h.login()).body.twoFactor, false);
});

test('the cookie is secure behind a proxy that ends HTTPS', async (t) => {
  const h = harness(t);
  assert.doesNotMatch((await h.login()).setCookie ?? '', /Secure/);
  assert.match((await h.call('POST', '/login', h.credentials, { 'X-Forwarded-Proto': 'https' })).setCookie ?? '', /Secure/);
});

test('nothing readable is stored for passwords and keys', (t) => {
  const h = harness(t);
  const { key } = h.settings.createKey('ci');
  const file = readFileSync(h.settingsFile, 'utf8');
  assert.ok(!file.includes(key) && !file.includes(h.credentials.password));
  assert.notEqual(harness(t).credentials.password, h.credentials.password);
});

test('a key opens the API until it is deleted, but never the panel', async (t) => {
  const h = harness(t, true);
  assert.equal((await h.solve()).status, 401);
  assert.equal((await h.solve({}, { Authorization: 'Bearer env-token' })).status, 200);
  await h.login();
  const { body } = await h.call('POST', '/keys', { name: 'ci' });
  const auth = { Authorization: 'Bearer ' + body.key };
  assert.equal((await h.solve({}, auth)).status, 200);
  assert.equal((await h.solve({}, { Authorization: body.key })).status, 401);
  const listed = (await h.call('GET', '/keys')).body;
  assert.equal(listed.required, true);
  assert.equal(typeof listed.keys[0].lastUsedAt, 'string');
  assert.equal(listed.keys[0].hash, undefined);
  h.setCookie('');
  assert.equal((await h.call('GET', '/keys', undefined, auth)).status, 401);
  await h.login();
  assert.equal((await h.call('DELETE', '/keys/' + body.info.id)).status, 204);
  assert.equal((await h.solve({}, auth)).status, 401);
});

test('a loopback server asks for a key once that is turned on', async (t) => {
  const h = harness(t);
  assert.equal((await h.solve()).status, 200);
  await h.login();
  await h.call('PUT', '/keys/required', { enabled: true });
  assert.equal((await h.solve()).status, 401);
  assert.equal((await h.app.request('/v1/health')).status, 200);
});

test('a disabled service refuses tasks and leaves the health list', async (t) => {
  const h = harness(t);
  await h.login();
  assert.equal((await h.call('PUT', '/services/nope', { enabled: false })).status, 404);
  await h.call('PUT', '/services/fake', { enabled: false });
  const refused = await h.solve();
  assert.equal(refused.status, 403);
  assert.equal(((await refused.json()) as { code: string }).code, 'service_disabled');
  assert.deepEqual(((await (await h.app.request('/v1/health')).json()) as { services: string[] }).services, []);
  await h.call('PUT', '/services/fake', { enabled: true });
  assert.equal((await h.solve()).status, 200);
});

test('the proxy is applied to tasks, and its password is never sent back', async (t) => {
  const h = harness(t);
  await h.login();
  const saved = await h.call('PUT', '/proxy', { enabled: true, server: 'proxy.example:10001', username: 'us@er', password: 'p:w/d' });
  assert.deepEqual(saved.body, { enabled: true, server: 'proxy.example:10001', username: 'us@er', hasPassword: true });
  await h.solve();
  await h.solve({ proxy: 'http://own.example:1' });
  assert.deepEqual(h.inputs, [{ proxy: 'http://us%40er:p%3Aw%2Fd@proxy.example:10001/' }, { proxy: 'http://own.example:1' }]);

  const kept = { enabled: true, server: 'proxy.example:10001', username: 'other' };
  assert.equal((await h.call('PUT', '/proxy', kept)).body.hasPassword, true);
  // Otherwise a session could send the stored password to a server of its choice.
  assert.equal((await h.call('POST', '/proxy/test', { ...kept, server: 'evil.example:1' })).status, 400);
  for (const server of ['', 'no-port', 'http://a:b@c:1', 'socks5://x:1', 'x:1/path']) {
    assert.equal((await h.call('PUT', '/proxy', { ...kept, server, password: '' })).status, 400, server);
  }
});

test('the proxy test reports a working proxy, a bad login and no answer', async (t) => {
  const h = harness(t);
  await h.login();
  const server = http.createServer((req, res) => {
    const ok = req.headers['proxy-authorization'] === 'Basic ' + Buffer.from('u:p').toString('base64');
    res.writeHead(ok && req.url === 'http://www.gstatic.com/generate_204' ? 204 : 407).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const input = { enabled: false, server: '127.0.0.1:' + (server.address() as AddressInfo).port, username: 'u' };
  assert.equal((await h.call('POST', '/proxy/test', { ...input, password: 'p' })).body.ok, true);
  assert.match((await h.call('POST', '/proxy/test', { ...input, password: 'x' })).body.message, /rejected/);
  await new Promise((resolve) => server.close(resolve));
  assert.match((await h.call('POST', '/proxy/test', { ...input, password: 'p' })).body.message, /ECONNREFUSED/);
});

test('the overview and the logs count recorded runs', async (t) => {
  const h = harness(t);
  await h.login();
  await h.solve();
  await h.solve();
  for (const range of ['24h', '7d', '30d']) {
    const { body } = await h.call('GET', '/overview?range=' + range);
    assert.equal(body.total, 2, range);
    assert.equal(body.cost, 1);
    assert.equal(body.buckets.at(-1).success, 2, range);
    assert.equal(body.recent.length, 2);
    assert.match(body.recent[0].id, /^tsk_/);
    assert.deepEqual(body.active, []);
  }
  assert.equal((await h.call('GET', '/overview?range=toString')).status, 400);
  const logs = (await h.call('GET', '/logs?service=fake&status=success')).body;
  assert.equal(logs.total, 2);
  assert.ok(!JSON.stringify(logs).includes('secret-token'));
  assert.equal((await h.call('GET', '/logs?status=fail')).body.total, 0);
});

test('the panel files are served without a session, and nothing beside them', async (t) => {
  const h = harness(t, true);
  const page = await h.app.request('/panel/');
  assert.equal(await page.text(), '<p>panel</p>');
  assert.match(page.headers.get('Content-Security-Policy') ?? '', /default-src 'self'/);
  assert.equal((await h.app.request('/panel')).headers.get('Location'), '/panel/');
  assert.equal((await h.app.request('/')).headers.get('Location'), '/panel/');
  for (const url of ['/panel/panel.json', '/panel/..%2Fpanel.json', '/panel/runs.jsonl']) {
    assert.equal((await h.app.request(url)).status, 404, url);
  }
  assert.equal((await h.app.request('/panel/%2e%2e/v1/stats')).status, 401);
  assert.equal((await h.app.request('/v1/stats')).status, 401);
});

test('the browser stays the default one until someone picks another', async (t) => {
  const h = harness(t);
  // A settings file from before the choice existed.
  const old = JSON.parse(readFileSync(h.settingsFile, 'utf8'));
  delete old.browser;
  writeFileSync(h.settingsFile, JSON.stringify(old));
  await h.call('POST', '/login', h.credentials);
  assert.equal((await h.call('GET', '/browser')).body.choice, 'chromium');
  assert.equal((await h.call('PUT', '/browser', { id: 'fingerprint-chromium' })).body.choice, 'fingerprint-chromium');
  assert.equal(h.settings.read().browser, 'fingerprint-chromium');
  assert.equal((await h.call('PUT', '/browser', { id: 'firefox' })).status, 400);
});

test('a settings file that is not valid stops the server', (t) => {
  const h = harness(t);
  writeFileSync(h.settingsFile, '{"requireKey":"yes"}');
  assert.throws(() => openSettings(h.settingsFile), /not valid/);
});

test('model lists keep pinned decision models that read images', () => {
  const entry = (id: string, more: object = {}) => ({
    id, endpoints: ['/api/v1/decisions'], architecture: { input_modalities: ['text', 'image'] }, pricing: { prompt: '0.000000042' }, ...more
  });
  assert.deepEqual(
    parseModels({ data: [
      entry('z/ok'), entry('~z/ok-latest'), entry('z/chat', { endpoints: ['/api/v1/chat/completions'] }),
      entry('z/text', { architecture: { input_modalities: ['text'] } }), null, {}
    ] }),
    [{ id: 'z/ok', price: 0.042 }]
  );
  assert.deepEqual(parseModels({ models: [{ name: 'd1.3', input_modalities: ['text', 'image'] }, { name: 'x', input_modalities: ['text'] }] }), [{ id: 'd1.3', price: null }]);
  assert.deepEqual(parseModels('nonsense'), []);
});

test('each service calls its own model, with a key the panel never shows', async (t) => {
  const seen: { url?: string; auth?: string; model?: string }[] = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => {
      const auth = req.headers.authorization;
      if (req.method === 'POST') seen.push({ url: req.url, auth, model: JSON.parse(text).model });
      res.statusCode = auth === 'Bearer good-key-123' ? 200 : 401;
      res.setHeader('Content-Type', 'application/json');
      res.end(req.method === 'POST' ? '{"answers":{"q":{"noul":1}},"usage":{}}' : '{"data":[{"id":"one"},{"id":"two"}]}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const dir = mkdtempSync(path.join(tmpdir(), 'captain-models-test-'));
  const settings = openSettings(path.join(dir, 'panel.json'));
  const credentials = settings.resetCredentials();
  const make = (id: string, model: boolean): Service => ({
    id, kind: 'solve', requires: { browser: false, model }, input: z.object({}).strict(),
    async run(): Promise<ServiceOutcome> {
      const { usage } = await decide({ images: [], questions: { q: noul('?') }, attempts: 1 });
      return { status: 'success', token: 't', usage, detail: { note: 'good-key-123' } };
    }
  });
  const services = [make('a', true), make('b', true), make('c', false)];
  const store = createTaskStore({
    services, recordPathFor: () => path.join(dir, 'runs.jsonl'), closeTimeoutMs: 50, analyzeConcurrency: 2,
    modelFor: (service) => targetFor(settings, service.id)
  });
  t.after(async () => { await store.close(); rmSync(dir, { recursive: true, force: true }); });
  const panel = createPanel({ settings, store, services, recordFiles: [], browsers: openBrowsers('unused'), assetsDir: dir, keysAlwaysRequired: false });
  const app = createApp({ services, store, settings, panel, requireAuth: false });
  let cookie = '';
  const call = async (method: string, route: string, body?: unknown) => {
    const res = await app.request('/panel/api' + route, { method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'X-Captain-Panel': '1', Cookie: cookie } });
    cookie = res.headers.get('Set-Cookie')?.split(';')[0] ?? cookie;
    return { status: res.status, text: await res.text() };
  };

  assert.equal((await call('GET', '/models')).status, 401);
  await call('POST', '/login', credentials);
  assert.equal((await call('PUT', '/models/custom', { url: 'file:///etc' })).status, 400);
  assert.equal((await call('PUT', '/models/liquid', { url })).status, 400);
  assert.equal((await call('PUT', '/models/custom', { url, key: 'wrong-key' })).status, 400, 'a refused key is not saved');
  assert.equal((await call('PUT', '/models/custom', { url, key: 'good-key-123' })).status, 200);
  assert.equal((await call('PUT', '/models/custom', { url: 'http://127.0.0.1:9' })).status, 400, 'a key does not follow to another server');
  assert.deepEqual(JSON.parse((await call('GET', '/models/custom/list')).text).map((m: { id: string }) => m.id), ['one', 'two']);
  assert.equal((await call('GET', '/models/nope/list')).status, 404);

  assert.equal((await call('PUT', '/models/default', { provider: 'custom', model: 'x-latest' })).status, 400);
  await call('PUT', '/models/default', { provider: 'custom', model: 'one' });
  assert.equal((await call('PUT', '/services/b', { choice: { provider: 'custom', model: 'two' } })).status, 204);
  assert.equal((await call('PUT', '/services/c', { choice: { provider: 'custom', model: 'two' } })).status, 400);

  const [a, b] = await Promise.all(['a', 'b'].map((id) => store.wait(store.create(id, {}).id, 5000)));
  assert.deepEqual([a.status, b.status], ['success', 'success']);
  assert.deepEqual(seen.map(({ model }) => model).sort(), ['one', 'two'], 'at the same time, without mixing');
  assert.deepEqual([store.record(a.id).model, store.record(b.id).model], ['one', 'two']);
  assert.ok(seen.every(({ auth }) => auth === 'Bearer good-key-123'));

  settings.setModel({ keys: { openrouter: '', liquid: '', custom: '' }, customUrl: '' });
  const c = await store.wait(store.create('a', {}).id, 5000);
  assert.deepEqual([c.status, c.reason], ['error', 'internal'], 'fails at the call, not before the service runs');
  assert.match(JSON.stringify(store.record(c.id)), /no address/);

  await call('PUT', '/services/b', { choice: null });
  assert.equal(targetFor(settings, 'b').model, 'one');
  const shown = (await call('GET', '/models')).text + (await call('GET', '/services')).text + readFileSync(path.join(dir, 'runs.jsonl'), 'utf8');
  assert.ok(!shown.includes('good-key-123'), 'neither the panel nor a record holds the key');
});
