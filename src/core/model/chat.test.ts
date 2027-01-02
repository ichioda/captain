import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { config } from '../config.js';
import { AppError } from '../errors.js';
import { openSettings } from '../settings.js';
import { decide, endpoint, openAiBase, parseChatAnswers, withModel, type Question } from './decisions.js';
import { listModels } from './providers.js';

// CAPTAIN_MODEL_API=chat: one OpenAI Chat Completions request per call, the
// questions in the prompt, the answers read back from the reply's JSON.

interface Seen {
  url?: string;
  auth?: string;
  body?: Record<string, unknown>;
}

type Reply = (res: ServerResponse, seen: Seen) => void;

const KEY = 'chat-test-key-0123456789';

const chatReply = (content: unknown, usage: Record<string, unknown> = { prompt_tokens: 1200, completion_tokens: 30 }): Reply =>
  (res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content } }], usage }));
  };

const status = (code: number, body = 'nope'): Reply => (res) => {
  res.statusCode = code;
  res.end(body);
};

/** A local chat server answering with the replies in order, the last one repeated. */
async function chatServer(t: TestContext, replies: Reply[]): Promise<{ base: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const entry: Seen = { url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined };
      seen.push(entry);
      replies[Math.min(seen.length, replies.length) - 1](res, entry);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const savedApi = config.modelApi;
  config.modelApi = 'chat';
  t.after(() => {
    config.modelApi = savedApi;
    server.closeAllConnections();
    server.close();
  });
  return { base: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, seen };
}

async function tinyImage(): Promise<string> {
  const png = await sharp({ create: { width: 10, height: 10, channels: 3, background: '#888' } }).png().toBuffer();
  return 'data:image/png;base64,' + png.toString('base64');
}

const QUESTIONS: Record<string, Question> = {
  tile_1_1: { type: 'noul', instructions: 'Is there a bus in the top-left tile?', criteria: { true: 'a bus is visible', false: 'no bus' } },
  tile_1_2: { type: 'noul', instructions: 'Is there a bus in the top-right tile?' },
  region: { type: 'boxes', instructions: 'Every bus.', max: 4 }
};

test('chat: one request to /v1/chat/completions, with the key, the images and the questions', async (t) => {
  const { base, seen } = await chatServer(t, [chatReply('{"tile_1_1": 0.92, "tile_1_2": 0.03}')]);
  const out = await withModel({ url: base, model: 'vision-model-7b', key: KEY }, async () =>
    decide({ images: [await tinyImage()], questions: QUESTIONS, attempts: 1 }));

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, '/v1/chat/completions');
  assert.equal(seen[0].auth, 'Bearer ' + KEY);
  const body = seen[0].body!;
  assert.equal(body.model, 'vision-model-7b');
  assert.equal(body.temperature, 0);
  const [system, user] = body.messages as { role: string; content: unknown }[];
  assert.equal(system.role, 'system');
  assert.equal(user.role, 'user');
  const parts = user.content as { type: string; text?: string; image_url?: { url: string } }[];
  const text = parts[0].text!;
  assert.match(text, /tile_1_1: Is there a bus in the top-left tile\?/);
  assert.match(text, /yes means: a bus is visible/);
  assert.match(text, /no means: no bus/);
  assert.match(text, /tile_1_2: /);
  assert.doesNotMatch(text, /region/, 'a boxes question is not asked');
  assert.equal(parts[1].type, 'image_url');
  const sent = await sharp(Buffer.from(parts[1].image_url!.url.split(',')[1], 'base64')).metadata();
  assert.deepEqual([sent.width, sent.height], [300, 300], 'a small image is scaled up');

  assert.deepEqual(out.answers, { tile_1_1: { type: 'noul', noul: 0.92 }, tile_1_2: { type: 'noul', noul: 0.03 } });
  assert.equal(out.answers.region, undefined, 'a boxes question stays unanswered');
  assert.deepEqual(out.usage, { requests: 1, inputTokens: 1200, cost: 0 });
  assert.equal(out.attempts, 1);
});

test('chat: a fenced or wrapped JSON reply is read, values are clamped, a missing id is unanswered', async (t) => {
  const { base } = await chatServer(t, [
    chatReply('Here you go:\n```json\n{"tile_1_1": 1.4, "tile_1_2": "0.25", "other": 1}\n```\nHope this helps.'),
    chatReply('Sure. {"tile_1_1": -0.2} That is all.'),
    chatReply([{ type: 'text', text: '{"tile_1_1": true, ' }, { type: 'text', text: '"tile_1_2": "n/a"}' }])
  ]);
  const ask = (): Promise<Awaited<ReturnType<typeof decide>>> =>
    withModel({ url: base, model: 'vision-model-7b', key: '' }, () => decide({ images: [], questions: QUESTIONS, attempts: 1 }));

  const fenced = await ask();
  assert.deepEqual(fenced.answers, { tile_1_1: { type: 'noul', noul: 1 }, tile_1_2: { type: 'noul', noul: 0.25 } });
  const partial = await ask();
  assert.deepEqual(partial.answers, { tile_1_1: { type: 'noul', noul: 0 } });
  const parts = await ask();
  assert.deepEqual(parts.answers, { tile_1_1: { type: 'noul', noul: 1 } });
});

test('chat: a reply with no JSON object fails at once, a refusal answers nothing', async (t) => {
  const { base, seen } = await chatServer(t, [chatReply('I cannot tell.')]);
  await assert.rejects(
    withModel({ url: base, model: 'vision-model-7b', key: '' }, () => decide({ images: [], questions: QUESTIONS, attempts: 3 })),
    (err: unknown) => err instanceof AppError && err.code === 'model_unavailable' && !err.retryable && /no JSON object/.test(err.message)
  );
  assert.equal(seen.length, 1, 'a malformed reply is not retried');
  assert.deepEqual(parseChatAnswers({ choices: [{ message: { content: null, refusal: 'no' } }] }, QUESTIONS), {});
  assert.deepEqual(
    parseChatAnswers({ choices: [{ message: { content: '<think>maybe {"tile_1_1": 0}?</think>\n{"tile_1_1": 0.8}' } }] }, QUESTIONS),
    { tile_1_1: { type: 'noul', noul: 0.8 } }
  );
});

test('chat: the base URL may end in /v1, and is not doubled', async (t) => {
  const { base, seen } = await chatServer(t, [chatReply('{"tile_1_2": 0.5}')]);
  for (const url of [base, base + '/', base + '/v1', base + '/v1/']) {
    await withModel({ url, model: 'vision-model-7b', key: '' }, () => decide({ images: [], questions: QUESTIONS, attempts: 1 }));
  }
  assert.deepEqual(seen.map((s) => s.url), Array(4).fill('/v1/chat/completions'));
  assert.equal(seen[0].auth, undefined, 'no key, no header');
  assert.equal(openAiBase('https://openrouter.ai'), 'https://openrouter.ai/api/v1');
  assert.equal(openAiBase('https://example.test/openai/v1'), 'https://example.test/openai/v1');
});

test('chat: 429 and 500 are retried, 400 is not', async (t) => {
  const { base, seen } = await chatServer(t, [status(429), status(500), chatReply('{"tile_1_1": 0.7}')]);
  const out = await withModel({ url: base, model: 'vision-model-7b', key: '' }, () =>
    decide({ images: [], questions: QUESTIONS, attempts: 3 }));
  assert.equal(seen.length, 3);
  assert.equal(out.attempts, 3);
  assert.deepEqual(out.answers, { tile_1_1: { type: 'noul', noul: 0.7 } });

  const bad = await chatServer(t, [status(400, 'unknown model')]);
  await assert.rejects(
    withModel({ url: bad.base, model: 'vision-model-7b', key: '' }, () => decide({ images: [], questions: QUESTIONS, attempts: 3 })),
    (err: unknown) => err instanceof AppError && !err.retryable && /model api 400: unknown model/.test(err.message)
  );
  assert.equal(bad.seen.length, 1);

  const down = await chatServer(t, [status(503)]);
  await assert.rejects(
    withModel({ url: down.base, model: 'vision-model-7b', key: '' }, () => decide({ images: [], questions: QUESTIONS, attempts: 1 })),
    (err: unknown) => err instanceof AppError && err.retryable && /model api 503/.test(err.message)
  );
});

test('chat: a call that hangs times out, and is retryable', async (t) => {
  const { base } = await chatServer(t, [() => undefined]);
  await assert.rejects(
    withModel({ url: base, model: 'vision-model-7b', key: '' }, () =>
      decide({ images: [], questions: QUESTIONS, attempts: 1, timeoutMs: 150 })),
    (err: unknown) => err instanceof AppError && err.retryable && /timed out after 150 ms/.test(err.message)
  );
});

test('chat: the key never reaches an error message', async (t) => {
  // A server that echoes the authorization header back, as some proxies do.
  const echo: Reply = (res, seen) => {
    res.statusCode = 401;
    res.end('invalid credentials: ' + seen.auth + ' (key ' + KEY + ')');
  };
  const { base } = await chatServer(t, [echo]);
  await assert.rejects(
    withModel({ url: base, model: 'vision-model-7b', key: KEY }, () => decide({ images: [], questions: QUESTIONS, attempts: 1 })),
    (err: unknown) => err instanceof AppError && /model api 401/.test(err.message) && !err.message.includes(KEY)
  );
});

test('chat: a call with only boxes questions sends nothing, and the pinned-id rule holds', async (t) => {
  const { base, seen } = await chatServer(t, [chatReply('{}')]);
  const out = await withModel({ url: base, model: 'vision-model-7b', key: '' }, () =>
    decide({ images: [], questions: { region: QUESTIONS.region }, attempts: 1 }));
  assert.deepEqual(out.answers, {});
  assert.equal(out.usage.requests, 0);
  assert.equal(seen.length, 0);
  await assert.rejects(
    withModel({ url: base, model: 'vision-model-latest', key: '' }, () => decide({ images: [], questions: QUESTIONS, attempts: 1 })),
    /pinned id/
  );
});

test('the default API still calls /api/v1/decisions', async (t) => {
  const { base, seen } = await chatServer(t, [(res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ answers: { tile_1_1: { type: 'noul', noul: 0.4 } }, usage: { input_tokens: 10 } }));
  }]);
  config.modelApi = 'decisions';
  const out = await withModel({ url: base, model: 'd1-2B', key: '' }, () => {
    assert.equal(endpoint(), base + '/api/v1/decisions');
    return decide({ images: [], questions: QUESTIONS, attempts: 1 });
  });
  assert.equal(seen[0].url, '/api/v1/decisions');
  assert.deepEqual(out.answers, { tile_1_1: { type: 'noul', noul: 0.4 } });
});

test('chat: your own server lists its models at /v1/models', async (t) => {
  const { base, seen } = await chatServer(t, [(res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'vision-model-7b', object: 'model' }, { id: 'other/model-latest', object: 'model' }] }));
  }]);
  const dir = mkdtempSync(path.join(tmpdir(), 'captain-chat-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = openSettings(path.join(dir, 'panel.json'));
  settings.setModel({ customUrl: base + '/v1' });
  const models = await listModels(settings, 'custom', true);
  assert.equal(seen[0].url, '/v1/models');
  assert.deepEqual(models, [{ id: 'vision-model-7b', price: null }]);
});
