import { useCallback, useEffect, useState } from 'react';
import { useKumoToastManager } from '@cloudflare/kumo';

export type Status = 'success' | 'fail' | 'error';

export interface Summary {
  total: number;
  success: number;
  fail: number;
  error: number;
  medianMs: number | null;
  cost: number;
}
export interface RecentRun {
  id?: string;
  ts: string;
  service: string;
  status: Status;
  reason: string | null;
  latencyMs: number;
}
export interface Overview extends Summary {
  buckets: { t: number; success: number; fail: number; error: number }[];
  reasons: Record<string, number>;
  services: (Summary & { id: string })[];
  recent: RecentRun[];
  active: { id: string; service: string; phase: string; round?: number; maxRounds?: number; createdAt: number }[];
  model: string;
}
export interface Account {
  username: string | null;
  generated?: boolean;
  twoFactor?: boolean;
}
export interface ServiceInfo {
  id: string;
  enabled: boolean;
  browser: boolean;
  model: boolean;
  choice: ModelChoice | null;
}
export type Provider = 'openrouter' | 'liquid' | 'custom';
export interface ModelChoice {
  provider: Provider;
  model: string;
}
export interface ProviderInfo {
  id: Provider;
  ready: boolean;
  key: 'panel' | 'environment' | null;
  url: string;
}
export interface ModelsInfo {
  default: ModelChoice;
  providers: ProviderInfo[];
}
export interface ProxyInfo {
  enabled: boolean;
  server: string;
  username: string;
  hasPassword: boolean;
}
export type BrowserId = 'chromium' | 'fingerprint-chromium';
export interface BrowsersInfo {
  choice: BrowserId;
  browsers: { id: BrowserId; status: 'ready' | 'missing' | 'installing' | 'failed' | 'unsupported'; error: string | null }[];
}
export interface KeyInfo {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
}
export interface LogRun extends RecentRun {
  usage?: { cost?: number };
  model?: string;
  detail?: Record<string, unknown>;
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

/** Called when the session ends, so the app can show the sign-in. */
export const session = { ended: () => {} };

export async function api<T>(route: string, method = 'GET', body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch('/panel/api' + route, {
      method,
      headers: { 'X-Captain-Panel': '1', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
  } catch {
    throw new ApiError('Captain is not answering. Check that it is running.', 0);
  }
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    if (res.status === 401 && route !== '/login') session.ended();
    throw new ApiError(data?.message ?? `The request failed with status ${res.status}`, res.status, data?.code);
  }
  return data as T;
}

/** Loads a route, again every `every` ms, and keeps the last good data. */
export function useApi<T>(route: string, every?: number) {
  const [state, setState] = useState<{ route: string; data?: T; error?: string }>({ route });
  const [turn, setTurn] = useState(0);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      try {
        if (!document.hidden || turn === 0) {
          const data = await api<T>(route);
          if (live) setState({ route, data });
        }
      } catch (err) {
        if (live) setState((old) => ({ ...old, route, error: (err as Error).message }));
      }
      if (live && every) timer = setTimeout(load, every);
    };
    void load();
    return () => { live = false; clearTimeout(timer); };
  }, [route, every, turn]);
  return { ...state, loading: state.route !== route || (!state.data && !state.error), reload: useCallback(() => setTurn((n) => n + 1), []) };
}

/** Runs an action, shows how it ended and reports whether it worked. */
export function useAction() {
  const toasts = useKumoToastManager();
  const [busy, setBusy] = useState(false);
  const run = async (work: () => Promise<unknown>, done?: string): Promise<boolean> => {
    setBusy(true);
    try {
      await work();
      if (done) toasts.add({ title: done, variant: 'success' });
      return true;
    } catch (err) {
      toasts.add({ title: (err as Error).message, variant: 'error' });
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { run, busy };
}
