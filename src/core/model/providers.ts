// Which model answers for a service, where it is served and with which key.
//
// The panel's settings come first (default model, one per service, keys), then
// the environment (CAPTAIN_MODEL_URL, CAPTAIN_MODEL, *_API_KEY).
//
// Limits:
//   - the lists come from each provider and hold decision models that read
//     images. That a model is listed does not mean it solves captchas well
//   - a list is kept for ten minutes
//   - with CAPTAIN_MODEL_API=chat, your own server's list comes from the
//     OpenAI-compatible GET /v1/models, and holds every model it serves

import { config } from '../config.js';
import { AppError } from '../errors.js';
import { rememberSecret } from '../records.js';
import type { ModelChoice, Provider, Settings } from '../settings.js';
import { isChatApi, isPinned, openAiBase, reachable, type ModelTarget } from './decisions.js';

export interface ListedModel {
  id: string;
  /** USD per million input tokens, when the provider says. */
  price: number | null;
}

const URLS: Record<Provider, string> = { openrouter: 'https://openrouter.ai', liquid: 'https://api.liquid.ai', custom: '' };
const ENV_KEYS = { openrouter: 'OPENROUTER_API_KEY', liquid: 'LIQUID_API_KEY', custom: '' };
const LIST_PATHS = {
  openrouter: '/api/v1/models?output_modalities=all',
  liquid: '/decisions/v1/models',
  custom: '/api/v1/models'
};
const LIST_MS = 10 * 60_000;

// Where a provider's model list is. Your own server speaking the chat format
// lists its models at {base}/v1/models.
function listRoute(provider: Provider, base: string): { base: string; route: string } {
  if (provider === 'custom' && isChatApi()) return { base: openAiBase(base), route: '/models' };
  return { base, route: LIST_PATHS[provider] };
}

function envProvider(): Provider {
  const host = new URL(config.modelUrl).hostname;
  if (/(^|\.)liquid\.ai$/.test(host)) return 'liquid';
  return /(^|\.)openrouter\.ai$/.test(host) ? 'openrouter' : 'custom';
}

export const defaultChoice = (settings: Settings): ModelChoice =>
  settings.read().model.default ?? { provider: envProvider(), model: config.modelId };

export function providerUrl(settings: Settings, provider: Provider): string {
  if (provider === 'custom' && settings.read().model.customUrl) return settings.read().model.customUrl;
  return envProvider() === provider ? config.modelUrl : URLS[provider];
}

/** Where the key comes from. A key saved in the panel wins over the environment. */
export function keySource(settings: Settings, provider: Provider): 'panel' | 'environment' | null {
  if (settings.read().model.keys[provider]) return 'panel';
  return process.env[ENV_KEYS[provider]]?.trim() ? 'environment' : null;
}

function keyFor(settings: Settings, provider: Provider): string {
  const key = settings.read().model.keys[provider] || process.env[ENV_KEYS[provider]]?.trim() || '';
  rememberSecret(key);
  return key;
}

/** True when the provider can be called: it has its key, or is a server with an address. */
export const isReady = (settings: Settings, provider: Provider): boolean =>
  provider === 'custom' ? providerUrl(settings, provider) !== '' : keySource(settings, provider) !== null;

/** What a service's calls use. Without a service, the default. */
export function targetFor(settings: Settings, service?: string): ModelTarget {
  const { byService } = settings.read().model;
  const { provider, model } = (service !== undefined && Object.hasOwn(byService, service) && byService[service]) || defaultChoice(settings);
  // A missing key only matters once a call is made: many GeeTest slides need none.
  const key = isReady(settings, provider) ? keyFor(settings, provider) : undefined;
  return { url: providerUrl(settings, provider), model, key };
}

async function get(base: string, route: string, key: string): Promise<Response> {
  try {
    return await fetch(reachable(base).replace(/\/+$/, '') + route, {
      headers: key ? { authorization: 'Bearer ' + key } : {},
      signal: AbortSignal.timeout(15_000)
    });
  } catch {
    throw new AppError('model_unavailable', `Could not reach ${new URL(base).host}`, { retryable: true });
  }
}

/** Refuses a key that the provider refuses. A provider that is down does not block saving. */
export async function checkKey(provider: Provider, url: string, key: string): Promise<void> {
  // OpenRouter's model list is public, so it says nothing about the key.
  const list = listRoute(provider, url);
  const res = await (provider === 'openrouter' ? get(url, '/api/v1/key', key) : get(list.base, list.route, key)).catch(() => null);
  await res?.body?.cancel();
  if (res?.status === 401 || res?.status === 403) throw new AppError('invalid_request', 'The provider refused this key');
}

interface Entry {
  id?: unknown;
  name?: unknown;
  endpoints?: unknown;
  input_modalities?: unknown;
  architecture?: { input_modalities?: unknown };
  pricing?: { prompt?: unknown };
}

/** Reads the three list formats, and keeps what Captain can use. */
export function parseModels(payload: unknown): ListedModel[] {
  const { data, models } = (payload ?? {}) as { data?: unknown; models?: unknown };
  const entries = (Array.isArray(data) ? data : Array.isArray(models) ? models : []) as (Entry | null)[];
  const lacks = (list: unknown, value: string): boolean => Array.isArray(list) && !list.includes(value);
  return entries
    .flatMap((entry) => {
      const id = entry?.id ?? entry?.name;
      if (!entry || typeof id !== 'string' || !isPinned(id)) return [];
      if (lacks(entry.endpoints, '/api/v1/decisions') || lacks(entry.architecture?.input_modalities ?? entry.input_modalities, 'image')) return [];
      const price = Number(entry.pricing?.prompt ?? NaN) * 1e6;
      return [{ id, price: Number.isFinite(price) && price >= 0 ? Number(price.toPrecision(6)) : null }];
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

const lists = new Map<string, { at: number; models: ListedModel[] }>();

export async function listModels(settings: Settings, provider: Provider, refresh = false): Promise<ListedModel[]> {
  const base = providerUrl(settings, provider);
  const key = keyFor(settings, provider);
  const id = base + '\n' + key;
  const known = lists.get(id);
  if (known && !refresh && Date.now() - known.at < LIST_MS) return known.models;
  const list = listRoute(provider, base);
  const res = await get(list.base, list.route, key);
  if (!res.ok) {
    await res.body?.cancel();
    throw new AppError('model_unavailable', res.status === 401 || res.status === 403
      ? 'The provider refused the key' : `The provider has no model list (status ${res.status})`);
  }
  const models = parseModels(await res.json().catch(() => null));
  lists.set(id, { at: Date.now(), models });
  return models;
}
