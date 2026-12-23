// The HTTP API server: one process, one store, one bound port.
//
//   node dist/apps/api.js
//
// The store and the service registry are wired here; the routes live in
// core/http.ts. A bearer token is required whenever the bind address is not
// a loopback one, and the process refuses to start without it.
//
// Limits:
//   - one process, in-memory store: a restart loses every task
//   - one browser at a time: the store's queue is the only concurrency
//   - the token and the API key stay in the environment; nothing here prints
//     or writes either of them

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { config } from '../core/config.js';
import type { Service } from '../core/contract.js';
import { createApp } from '../core/http.js';
import { targetFor } from '../core/model/providers.js';
import { createPanel } from '../core/panel.js';
import { openSettings } from '../core/settings.js';
import { createTaskStore } from '../core/tasks.js';
import { services } from '../services/index.js';

const LOOPBACK_HOSTS = ['127.0.0.1', '::1', 'localhost'];

/** Where a service's run records are appended. */
function recordPathFor(service: Service): string {
  if (service.id === 'recaptcha-v2') return path.join(config.solveOutDir, 'runs.jsonl');
  return path.join(config.outDir, service.id, 'runs.jsonl');
}

function usage(): string {
  return [
    'usage: node dist/apps/api.js',
    '',
    '  CAPTAIN_API_HOST    bind address (default ' + config.apiHost + ')',
    '  CAPTAIN_API_PORT    bind port (default ' + config.apiPort + ')',
    '  CAPTAIN_API_TOKEN   bearer token, required when the host is not loopback',
    '',
    '  --help           print this and exit'
  ].join('\n');
}

function main(): void {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    process.stdout.write(usage() + '\n');
    process.exit(0);
  }

  const requireAuth = !LOOPBACK_HOSTS.includes(config.publishedHost || config.apiHost);
  const settings = openSettings(config.settingsFile);
  if (requireAuth && !config.apiToken && settings.read().keys.length === 0) {
    process.stderr.write(
      'error: CAPTAIN_API_TOKEN is required when the API host is not a loopback address\n'
    );
    process.exit(1);
  }

  if (!settings.read().admin) {
    const { username, password } = settings.resetCredentials();
    process.stdout.write(`panel sign-in, shown once:\n  username  ${username}\n  password  ${password}\n`);
  }

  const recordFiles = services.map(recordPathFor);
  const store = createTaskStore({
    services,
    recordPathFor,
    modelFor: (service) => targetFor(settings, service.id),
    // Every browser service takes an optional proxy.
    withDefaults(service, input) {
      const { enabled, url } = settings.read().proxy;
      const own = (input as { proxy?: unknown }).proxy !== undefined;
      return enabled && url && service.requires.browser && !own ? { ...(input as object), proxy: url } : input;
    }
  });
  const app = createApp({
    services,
    store,
    token: config.apiToken,
    requireAuth,
    settings,
    statsFiles: [...recordFiles, path.join(config.outDir, 'slide', 'runs.jsonl')],
    panel: createPanel({
      settings,
      store,
      services,
      recordFiles,
      assetsDir: fileURLToPath(new URL('../panel', import.meta.url)),
      keysAlwaysRequired: requireAuth
    })
  });

  const server = serve(
    { fetch: app.fetch, hostname: config.apiHost, port: config.apiPort },
    (info) => {
      const address = config.publishedHost || info.address;
      const port = config.publishedPort || info.port;
      const host = address.includes(':') ? '[' + address + ']' : address;
      process.stdout.write('captain api listening on http://' + host + ':' + port + '\n');
      const local = address === '0.0.0.0' || address === '::' ? '127.0.0.1' : host;
      process.stdout.write('panel: http://' + local + ':' + port + '/panel/\n');
    }
  );

  // Stop taking work, give running tasks a bounded moment to write their
  // records, then close the listener.
  const shutdown = (): void => {
    void store.close().then(() => server.close(() => process.exit(0)));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main();
