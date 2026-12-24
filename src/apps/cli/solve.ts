// One end-to-end solve from the command line.
//
//   node dist/apps/cli/solve.js --host solvecaptcha.com --sitekey <key> \
//     [--method positional|perTile|ensemble|boxes] [--out <jsonl>] \
//     [--screenshots <dir>] [--token-out <path>] [--cert-dir <dir>] [--headless] \
//     [--proxy <url>] [--user-agent <string>]
//
// stdout carries one JSON summary, the human-readable summary goes to stderr,
// and one self-describing JSONL record is appended per run. The token is
// written to disk only when --token-out is given; it is never recorded in the
// JSONL. The API key is never printed or written.

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { noopProgress, type ServiceEnv, type ServiceOutcome } from '../../core/contract.js';
import { config, withConfig, type SolverMethod } from '../../core/config.js';
import { toAppError, type ErrorCode } from '../../core/errors.js';
import { appendRecord, runRecord } from '../../core/records.js';
import { emptyUsage } from '../../core/usage.js';
import {
  recaptchaService,
  type RecaptchaInput,
  type SolveResult
} from '../../services/recaptcha/v2/index.js';
import { hcaptchaService, type HcaptchaInput } from '../../services/hcaptcha/index.js';
import type { Service } from '../../core/contract.js';

type SolveType = 'recaptcha-v2' | 'hcaptcha';

interface Options {
  type: SolveType;
  host: string;
  siteKey: string;
  method: SolverMethod;
  out: string;
  screenshots: string | null;
  tokenOut: string | null;
  certDir: string;
  headless: boolean;
  maxRounds: number;
  proxy: string | null;
  userAgent: string | null;
}

// What the teardown left behind, as the service reported it.
interface Teardown {
  browserClosed: boolean;
  contextClosed: boolean;
  error: string | null;
  openHandles: string[];
}

const METHODS: SolverMethod[] = ['positional', 'perTile', 'ensemble', 'boxes'];

// The error codes that are also reasons in the service vocabulary.
const ERROR_REASONS: Partial<Record<ErrorCode, string>> = {
  model_unavailable: 'model_unavailable',
  widget_unavailable: 'widget_unavailable',
  proxy_unreachable: 'proxy_unreachable'
};

function usage(): string {
  return [
    'usage: node dist/apps/cli/solve.js --host <host> --sitekey <key> [--type recaptcha-v2|hcaptcha]',
    '         [--method positional|perTile|ensemble|boxes] [--out <jsonl>]',
    '         [--screenshots <dir>] [--token-out <path>] [--cert-dir <dir>]',
    '         [--headless] [--max-rounds <n>] [--proxy <url>]',
    '         [--user-agent <string>]',
    '',
    '  --type        captcha the widget belongs to (default recaptcha-v2)',
    '  --host        target hostname the widget page is served under',
    '  --sitekey     reCAPTCHA site key of the widget',
    '  --method      solver method (default ' + config.modelMethod + ')',
    '  --out         JSONL file for the run record (default ' + config.solveOutDir + '/runs.jsonl)',
    '  --screenshots directory for the per-round grid crops',
    '  --token-out   file to write the response token to (nothing else writes it)',
    '  --cert-dir    directory for the generated certificate (default ' + config.widgetCertDir + ')',
    '  --headless    run the browser headless',
    '  --max-rounds  maximum number of challenge rounds (default ' + config.maxRounds + ')',
    '  --proxy       upstream http proxy for everything but the target host',
    '  --user-agent  user agent of the browser session'
  ].join('\n');
}

function fail(message: string): never {
  process.stderr.write('error: ' + message + '\n');
  process.stderr.write(usage() + '\n');
  process.exit(1);
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    type: 'recaptcha-v2',
    host: '',
    siteKey: '',
    method: config.modelMethod,
    out: path.join(config.solveOutDir, 'runs.jsonl'),
    screenshots: null,
    tokenOut: null,
    certDir: config.widgetCertDir,
    headless: config.headless,
    maxRounds: config.maxRounds,
    proxy: null,
    userAgent: null
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const value = argv[++i];
      if (value === undefined) fail('missing value for ' + arg);
      return value;
    };
    if (arg === '--type') opts.type = next() as SolveType;
    else if (arg === '--host') opts.host = next();
    else if (arg === '--sitekey') opts.siteKey = next();
    else if (arg === '--method') opts.method = next() as SolverMethod;
    else if (arg === '--out') opts.out = next();
    else if (arg === '--screenshots') opts.screenshots = next();
    else if (arg === '--token-out') opts.tokenOut = next();
    else if (arg === '--cert-dir') opts.certDir = next();
    else if (arg === '--headless') opts.headless = true;
    else if (arg === '--proxy') opts.proxy = next();
    else if (arg === '--user-agent') opts.userAgent = next();
    else if (arg === '--max-rounds') {
      const value = Number(next());
      if (!Number.isFinite(value) || value < 1) fail('--max-rounds must be a positive number');
      opts.maxRounds = value;
    } else if (arg === '--help' || arg === '-h') {
      process.stdout.write(usage() + '\n');
      process.exit(0);
    } else fail('unknown argument ' + arg);
  }

  if (opts.type !== 'recaptcha-v2' && opts.type !== 'hcaptcha') {
    fail('--type must be one of recaptcha-v2, hcaptcha');
  }
  if (!opts.host) fail('missing required --host');
  if (!opts.siteKey) fail('missing required --sitekey');
  if (!METHODS.includes(opts.method)) {
    fail('--method must be one of ' + METHODS.join(', '));
  }
  return opts;
}

// The rounds of the solve, as the service reported them.
function roundsOf(detail: Record<string, unknown>): SolveResult['rounds'] {
  const rounds = detail.rounds;
  return Array.isArray(rounds) ? (rounds as SolveResult['rounds']) : [];
}

function summarise(
  rounds: SolveResult['rounds'],
  opts: Options,
  outcome: ServiceOutcome,
  token: string,
  latencyMs: number
): void {
  const usage = outcome.usage;
  const lines: string[] = [];
  lines.push(
    'summary  host=' + opts.host + '  method=' + opts.method + '  status=' + outcome.status +
      (outcome.reason ? '  reason=' + outcome.reason : '')
  );
  lines.push(
    'rounds=' +
      rounds.length +
      '  requests=' +
      usage.requests +
      '  tokens=' +
      usage.inputTokens +
      '  cost=' +
      usage.cost.toExponential(3) +
      '  latency=' +
      latencyMs +
      'ms'
  );
  for (const round of rounds) {
    const before = round.beforeVerify;
    const registered = round.clicks.filter((c) => c.selectedAfter).length;
    lines.push(
      'round ' +
        round.round +
        '  ' +
        round.grid +
        '  dynamic=' +
        round.dynamic +
        '  passes=' +
        round.passes.length +
        (round.capReached ? '  cap-reached' : '') +
        '  target=' +
        JSON.stringify(round.target) +
        '  clicked=[' +
        round.clicked.join(',') +
        ']  left-selected=[' +
        round.leftSelected.join(',') +
        ']' +
        '  verify-before=' +
        JSON.stringify(before?.verifyLabel ?? null) +
        '  selected-before-verify=' +
        (before ? before.selectedCount + '/' + before.selected.length : 'n/a') +
        '  registered=' +
        registered +
        '/' +
        round.clicks.length +
        '  boxes-delta=' +
        (before ? before.boxesMaxDeltaPx + 'px' : 'n/a') +
        (round.afterVerify?.errors.length ? '  errors=' + JSON.stringify(round.afterVerify.errors) : '')
    );
    // One line per button press: what was pressed, with what selected, and
    // what the widget answered. A continuation stays in this round.
    for (const press of round.presses) {
      lines.push(
        '  press ' +
          press.press +
          '  ' +
          (press.label ?? 'n/a') +
          '  selected=' +
          press.selectedBefore +
          '  clicked-since=' +
          press.clickedSinceLastPress +
          '  -> ' +
          press.outcome +
          (press.errors.length ? '  errors=' + JSON.stringify(press.errors) : '')
      );
    }
  }
  if (token) lines.push('token: ' + token.length + ' characters (not printed)');
  process.stderr.write(lines.join('\n') + '\n');
}

interface HcaptchaRound {
  round: number;
  prompt: string;
  grid: number;
  chosen: number[];
  clicked: number;
  drag: boolean;
  submitLabel: string | null;
  submitted: boolean;
  solveMs: number;
}

// The hCaptcha rounds carry a prompt and the clicked tiles, nothing more yet.
function summariseHcaptcha(
  rounds: HcaptchaRound[],
  opts: Options,
  outcome: ServiceOutcome,
  token: string,
  latencyMs: number
): void {
  const usage = outcome.usage;
  const lines: string[] = [];
  lines.push(
    'summary  host=' + opts.host + '  status=' + outcome.status +
      (outcome.reason ? '  reason=' + outcome.reason : '')
  );
  lines.push(
    'rounds=' + rounds.length + '  requests=' + usage.requests + '  cost=' +
      usage.cost.toExponential(3) + '  latency=' + latencyMs + 'ms'
  );
  for (const round of rounds) {
    lines.push(
      'round ' + round.round + '  prompt=' + JSON.stringify(round.prompt) +
        '  grid=' + round.grid + '  chosen=[' + round.chosen.join(',') + ']  clicked=' + round.clicked +
        '  submit=' + (round.submitLabel ?? 'n/a') +
        (round.drag ? '  drag-skipped' : '') + (round.submitted ? '' : '  not-pressed') +
        '  solve=' + round.solveMs + 'ms'
    );
  }
  if (token) lines.push('token: ' + token.length + ' characters (not printed)');
  process.stderr.write(lines.join('\n') + '\n');
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const started = Date.now();

  // --screenshots becomes the service's screenshots root: each run writes its
  // crops, overlays and raw corpus into its own subfolder there.
  const workDir = opts.screenshots
    ? path.resolve(opts.screenshots)
    : mkdtempSync(path.join(os.tmpdir(), 'captain-solve-'));
  if (opts.screenshots) mkdirSync(workDir, { recursive: true });

  const service: Service<RecaptchaInput | HcaptchaInput> =
    opts.type === 'hcaptcha' ? hcaptchaService : recaptchaService;

  const env: ServiceEnv = {
    signal: new AbortController().signal,
    progress: noopProgress,
    workDir,
    config: withConfig({
      headless: opts.headless,
      widgetCertDir: opts.certDir,
      ...(opts.screenshots ? { solveScreenshotsDir: workDir } : {})
    })
  };

  const common = {
    siteKey: opts.siteKey,
    domain: opts.host,
    maxRounds: opts.maxRounds,
    proxy: opts.proxy ?? undefined,
    userAgent: opts.userAgent ?? undefined
  };
  const input = (opts.type === 'hcaptcha' ? common : { ...common, method: opts.method }) as
    | RecaptchaInput
    | HcaptchaInput;

  let outcome: ServiceOutcome;
  try {
    outcome = await service.run(input, env);
  } catch (err) {
    // The run failed before it produced an outcome: the record says so too.
    const error = toAppError(err);
    const record = runRecord({
      service: opts.type,
      status: 'error',
      reason: ERROR_REASONS[error.code] ?? 'internal',
      usage: emptyUsage(),
      latencyMs: Date.now() - started,
      detail: { error: error.message },
      extra: {
        out: path.resolve(opts.out),
        tokenOut: opts.tokenOut ? path.resolve(opts.tokenOut) : null
      }
    });
    appendRecord(opts.out, record);
    process.stderr.write('error: ' + error.message + '\n');
    process.exitCode = 1;
    return;
  }

  const detail = outcome.detail;
  const rounds = roundsOf(detail);
  const teardown = (detail.teardown as Teardown | null) ?? null;
  const coDecoded = (detail.coDecoded as string | null) ?? null;
  const token = outcome.token ?? '';

  const record = runRecord({
    service: opts.type,
    status: outcome.status,
    reason: outcome.reason,
    token: outcome.token,
    usage: outcome.usage,
    latencyMs: Date.now() - started,
    detail,
    extra: {
      out: path.resolve(opts.out),
      tokenOut: opts.tokenOut ? path.resolve(opts.tokenOut) : null
    }
  });
  appendRecord(opts.out, record);

  if (token && opts.tokenOut) {
    const tokenPath = path.resolve(opts.tokenOut);
    mkdirSync(path.dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, token);
  }

  process.stdout.write(
    JSON.stringify(
      {
        ts: record.ts,
        host: opts.host,
        siteKey: opts.siteKey,
        method: opts.method,
        coDecoded,
        status: outcome.status,
        reason: outcome.reason ?? null,
        rounds: rounds.length,
        tokenLength: token.length,
        tokenSha256Prefix: record.tokenSha256Prefix,
        requests: outcome.usage.requests,
        usage: outcome.usage,
        latencyMs: record.latencyMs,
        // The handles are sampled again, now that the record is written.
        teardown: teardown ? { ...teardown, openHandles: process.getActiveResourcesInfo() } : null,
        out: path.resolve(opts.out),
        tokenOut: token && opts.tokenOut ? path.resolve(opts.tokenOut) : null
      },
      null,
      2
    ) + '\n'
  );

  if (opts.type === 'recaptcha-v2') {
    summarise(rounds as SolveResult['rounds'], opts, outcome, token, Number(record.latencyMs));
  } else {
    summariseHcaptcha(rounds as unknown as HcaptchaRound[], opts, outcome, token, Number(record.latencyMs));
  }

  if (outcome.status !== 'success') {
    process.exitCode = 1;
  }

  // A clean run leaves nothing behind and exits on its own; a run with a
  // leaked handle is cut off instead of hanging forever. The timer is
  // unref'd, so it never keeps the process alive by itself.
  const watchdog = setTimeout(() => {
    const handles = process.getActiveResourcesInfo();
    process.stderr.write(
      'error: the process was still alive after the teardown; open handles: ' +
        (handles.length ? handles.join(', ') : 'none') +
        '\n'
    );
    process.exit(process.exitCode ?? 0);
  }, 3000);
  (watchdog as unknown as { unref?: () => void }).unref?.();
}

await main().catch((err) => {
  process.stderr.write('error: ' + (err instanceof Error ? err.message : String(err)) + '\n');
  process.exit(1);
});
