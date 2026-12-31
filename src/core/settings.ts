// Settings the web panel changes while the server runs: the sign-in, which
// services are on, the default proxy, the models, the browser and the API keys.
//
// They live in one JSON file (config.settingsFile), readable by its owner only.
//
// Limits:
//   - the password and Captain's API keys are stored as hashes. The proxy URL
//     and the model providers' keys are stored as they are, because Captain
//     has to send them. So is the two-factor secret, which every code is made from
//   - the file is read again when it changes on disk, so `captain password`
//     works while the server runs. Two processes writing in the same moment
//     can still lose one change
//   - a file that is not valid stops the server instead of being replaced, as
//     a silent reset would turn "require a key" off

import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { matchTotp } from './totp.js';

const keySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** The first characters, so a person can tell keys apart. */
  prefix: z.string(),
  hash: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable()
});

export const PROVIDERS = ['openrouter', 'liquid', 'custom'] as const;
const choiceSchema = z.object({ provider: z.enum(PROVIDERS), model: z.string() });
export type ModelChoice = z.infer<typeof choiceSchema>;
export type Provider = ModelChoice['provider'];

export const BROWSERS = ['chromium', 'fingerprint-chromium'] as const;
export type BrowserId = (typeof BROWSERS)[number];

const modelSchema = z.object({
  /** Null: the environment's. */
  default: choiceSchema.nullable().default(null),
  byService: z.record(z.string(), choiceSchema).default({}),
  keys: z.object({ openrouter: z.string().default(''), liquid: z.string().default(''), custom: z.string().default('') }).prefault({}),
  customUrl: z.string().default('')
});

const stateSchema = z.object({
  /** `generated` is true until someone picks their own password. */
  admin: z
    .object({
      username: z.string(),
      salt: z.string(),
      hash: z.string(),
      generated: z.boolean(),
      /** Two-factor sign-in. `lastStep` is the newest code used, which cannot be used again. */
      totp: z.object({ secret: z.string(), lastStep: z.number() }).nullable().default(null)
    })
    .nullable()
    .default(null),
  disabledServices: z.array(z.string()).default([]),
  proxy: z.object({ enabled: z.boolean(), url: z.string() }).default({ enabled: false, url: '' }),
  model: modelSchema.prefault({}),
  browser: z.enum(BROWSERS).default('chromium'),
  /** Ask for a key on a loopback address too. */
  requireKey: z.boolean().default(false),
  keys: z.array(keySchema).default([])
});

type State = z.infer<typeof stateSchema>;
export type ApiKey = Omit<z.infer<typeof keySchema>, 'hash'>;

export interface Credentials {
  username: string;
  password: string;
}

export interface Settings {
  read(): Readonly<State>;
  /**
   * Creates random credentials and returns them. This is the only time the password is readable.
   * Turns two-factor sign-in off, as this is the way back in after losing the phone.
   */
  resetCredentials(): Credentials;
  setCredentials(credentials: Credentials): void;
  checkCredentials(credentials: Credentials): boolean;
  /** Turns two-factor sign-in on once a code shows that the app has the secret. */
  enableTotp(secret: string, code: string, now: number): boolean;
  disableTotp(): void;
  /** True when the code is right. Each code works once. */
  useTotp(code: string, now: number): boolean;
  setServiceEnabled(id: string, enabled: boolean): void;
  setProxy(proxy: { enabled: boolean; url: string }): void;
  setModel(change: Partial<State['model']>): void;
  setBrowser(id: BrowserId): void;
  setRequireKey(required: boolean): void;
  /** Returns the key itself, which is not stored. */
  createKey(name: string): { key: string; info: ApiKey };
  deleteKey(id: string): boolean;
  /** True when the key exists. Also notes when it was last used. */
  useKey(key: string): boolean;
}

const LAST_USED_STEP_MS = 60_000;
// No 0/o, 1/l/i: a person copies this from a terminal.
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const scrypt = (password: string, salt: string): Buffer => scryptSync(password, salt, 32);
const same = (a: string, b: string): boolean => timingSafeEqual(Buffer.from(sha256(a)), Buffer.from(sha256(b)));
const publicKey = ({ hash: _hash, ...info }: z.infer<typeof keySchema>): ApiKey => info;

function randomPassword(): string {
  const group = (): string => Array.from({ length: 5 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return [group(), group(), group(), group()].join('-');
}

export function openSettings(file: string): Settings {
  const target = path.resolve(file);
  let state: State = stateSchema.parse({});
  let seen = '';

  function read(): State {
    let stamp: string;
    try {
      const { mtimeMs, size, ino } = statSync(target);
      stamp = [mtimeMs, size, ino].join(':');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return state;
      throw err;
    }
    if (stamp !== seen) {
      const parsed = stateSchema.safeParse(JSON.parse(readFileSync(target, 'utf8')));
      if (!parsed.success) throw new Error('the settings file is not valid: ' + target);
      state = parsed.data;
      seen = stamp;
    }
    return state;
  }

  function write(change: Partial<State>): void {
    const next = { ...read(), ...change };
    mkdirSync(path.dirname(target), { recursive: true });
    const temp = target + '.' + randomBytes(4).toString('hex') + '.tmp';
    writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    renameSync(temp, target);
    state = next;
    seen = '';
  }

  type Admin = NonNullable<State['admin']>;
  function saveCredentials({ username, password }: Credentials, generated: boolean, totp: Admin['totp']): void {
    const salt = randomBytes(16).toString('hex');
    write({ admin: { username, salt, hash: scrypt(password, salt).toString('hex'), generated, totp } });
  }

  function saveTotp(totp: Admin['totp']): void {
    const { admin } = read();
    if (admin) write({ admin: { ...admin, totp } });
  }

  read();

  return {
    read,
    resetCredentials() {
      const credentials = { username: 'orca-' + randomInt(1000, 10_000), password: randomPassword() };
      saveCredentials(credentials, true, null);
      return credentials;
    },
    setCredentials: (credentials) => saveCredentials(credentials, false, read().admin?.totp ?? null),
    checkCredentials({ username, password }) {
      const { admin } = read();
      if (!admin) return false;
      // Both are always compared, so the answer's timing says nothing about the name.
      const passwordOk = timingSafeEqual(scrypt(password, admin.salt), Buffer.from(admin.hash, 'hex'));
      return same(username, admin.username) && passwordOk;
    },
    enableTotp(secret, code, now) {
      const lastStep = matchTotp(secret, code, now);
      if (lastStep === null) return false;
      saveTotp({ secret, lastStep });
      return true;
    },
    disableTotp: () => saveTotp(null),
    useTotp(code, now) {
      const totp = read().admin?.totp;
      const lastStep = totp ? matchTotp(totp.secret, code, now, totp.lastStep) : null;
      if (!totp || lastStep === null) return false;
      saveTotp({ ...totp, lastStep });
      return true;
    },
    setServiceEnabled(id, enabled) {
      const others = read().disabledServices.filter((service) => service !== id);
      write({ disabledServices: enabled ? others : [...others, id] });
    },
    setProxy: (proxy) => write({ proxy }),
    setModel: (change) => write({ model: { ...read().model, ...change } }),
    setBrowser: (browser) => write({ browser }),
    setRequireKey: (requireKey) => write({ requireKey }),
    createKey(name) {
      const key = 'cpt_' + randomBytes(24).toString('base64url');
      const entry = {
        id: randomBytes(6).toString('hex'),
        name,
        prefix: key.slice(0, 9),
        hash: sha256(key),
        createdAt: new Date().toISOString(),
        lastUsedAt: null
      };
      write({ keys: [...read().keys, entry] });
      return { key, info: publicKey(entry) };
    },
    deleteKey(id) {
      const { keys } = read();
      const left = keys.filter((key) => key.id !== id);
      if (left.length === keys.length) return false;
      write({ keys: left });
      return true;
    },
    useKey(key) {
      const { keys } = read();
      const hash = sha256(key);
      const match = keys.find((entry) => entry.hash === hash);
      if (!match) return false;
      if (Date.now() - Date.parse(match.lastUsedAt ?? '1970-01-01') > LAST_USED_STEP_MS) {
        const lastUsedAt = new Date().toISOString();
        write({ keys: keys.map((entry) => (entry === match ? { ...entry, lastUsedAt } : entry)) });
      }
      return true;
    }
  };
}
