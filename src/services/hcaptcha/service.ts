// The hCaptcha service: one captcha, one folder, one contract.
//
// The service owns the whole solve: it starts the local widget proxy, opens
// the widget page through the proxy, clicks the checkbox, runs the solve loop,
// and tears everything down. It writes no record and prints nothing: the CLI
// and the API own those.
//
// Limits:
//   - the token is returned in the outcome and nowhere else; the detail
//     carries only the token's length and hash prefix
//   - the widget page is served under the target hostname over https, because
//     an enterprise site key compares the widget origin against it
//   - the browser session and the proxy are torn down in a finally block
//   - "the challenge was attempted and not solved" is a fail with a reason;
//     infrastructure faults are thrown AppErrors

import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type {
  Service,
  ServiceEnv,
  ServiceOutcome,
  OutcomeStatus,
  Reason
} from '../../core/contract.js';
import { AppError } from '../../core/errors.js';
import { isHostname, proxyAttempts, startWidgetProxy, type WidgetProxy } from '../../core/proxy.js';
import { tokenMeta } from '../../core/records.js';
import { clickCheckbox, openWidgetPage, widgetPageHtml, type WidgetPage } from './page.js';
import { solveChallenge, type SolveResult } from './solve.js';

function hostOf(url: string): string {
  return new URL(url).hostname.toLowerCase();
}

const hcaptchaInputBase = z
  .object({
    siteKey: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/, 'siteKey is not a valid site key'),
    domain: z.string().trim().toLowerCase().optional(),
    // An alias for domain: the hostname of the url becomes the domain.
    url: z.url({ protocol: /^https?$/ }).optional(),
    maxRounds: z.number().int().min(1).optional(),
    proxy: z.url().optional(),
    userAgent: z.string().optional(),
    pace: z.number().positive().max(4).optional()
  })
  .strict();

const hcaptchaInputSchema = hcaptchaInputBase
  .superRefine((value, ctx) => {
    const bad = (path: string, message: string): void => {
      ctx.addIssue({ code: 'custom', path: [path], message });
    };
    const fromUrl = value.url ? hostOf(value.url) : undefined;
    if (value.domain === undefined && fromUrl === undefined) bad('domain', 'domain or url is required');
    else if (value.domain !== undefined && fromUrl !== undefined && value.domain !== fromUrl) {
      bad('url', 'url does not match domain');
    }
    const domain = value.domain ?? fromUrl;
    if (domain !== undefined && !isHostname(domain)) bad('domain', 'domain is not a valid hostname');
  })
  .transform(({ url, domain, ...rest }) => ({ ...rest, domain: (domain ?? hostOf(url as string)) as string }));

export type HcaptchaInput = z.infer<typeof hcaptchaInputSchema>;

interface Teardown {
  browserClosed: boolean;
  contextClosed: boolean;
  error: string | null;
}

function shortMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.length > 200 ? message.slice(0, 200) + '...' : message;
}

export const hcaptchaService: Service<HcaptchaInput> = {
  id: 'hcaptcha',
  kind: 'solve',
  requires: { browser: true, model: true },
  input: hcaptchaInputSchema,
  async run(input: HcaptchaInput, env: ServiceEnv): Promise<ServiceOutcome> {
    if (env.signal.aborted) throw new AppError('cancelled', 'the hcaptcha run was cancelled');
    env.progress.phase('solving');

    const detail: Record<string, unknown> = {
      domain: input.domain,
      siteKey: input.siteKey,
      rounds: [],
      teardown: null
    };

    const screenshotsDir = env.config.solveScreenshotsDir
      ? path.join(
          env.config.solveScreenshotsDir,
          new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomBytes(4).toString('hex')
        )
      : undefined;
    if (screenshotsDir) mkdirSync(screenshotsDir, { recursive: true });

    let proxy: WidgetProxy | null = null;
    let widget: WidgetPage | null = null;
    const teardown: Teardown = { browserClosed: false, contextClosed: false, error: null };
    let solved: SolveResult;

    try {
      const attempts = proxyAttempts(input.proxy, env.config.widgetRetries);
      let lastError: unknown;
      for (const upstream of attempts) {
        if (env.signal.aborted) throw new AppError('cancelled', 'the hcaptcha run was cancelled');
        try {
          proxy = await startWidgetProxy({
            targetHost: input.domain,
            page: widgetPageHtml(input.siteKey),
            port: 0,
            certDir: env.config.widgetCertDir,
            upstreamProxy: upstream
          });
        } catch (err) {
          throw new AppError('proxy_unreachable', 'widget proxy did not start: ' + shortMessage(err));
        }
        try {
          widget = await openWidgetPage({
            targetHost: input.domain,
            proxyPort: proxy.port,
            headless: env.config.headless,
            viewport: env.config.viewport,
            userAgent: input.userAgent,
            timeoutMs: env.config.widgetTimeoutMs
          });
          break;
        } catch (err) {
          lastError = err;
          if (proxy) {
            await proxy.close();
            proxy = null;
          }
        }
      }
      if (!widget) {
        throw new AppError('widget_unavailable', 'widget page did not load: ' + shortMessage(lastError));
      }

      await clickCheckbox(widget.page, input.pace);
      solved = await solveChallenge({
        page: widget.page,
        maxRounds: input.maxRounds,
        pace: input.pace,
        signal: env.signal,
        progress: env.progress,
        screenshotsDir
      });
    } finally {
      if (widget) {
        const closed = await widget.close();
        teardown.browserClosed = closed.browserClosed;
        teardown.contextClosed = closed.contextClosed;
        teardown.error = closed.error;
      }
      if (proxy) await proxy.close();
      detail.teardown = teardown;
    }

    detail.rounds = solved.rounds;
    if (solved.error) detail.error = solved.error;

    const token: string | null = solved.token ?? null;
    let status: OutcomeStatus;
    let reason: Reason | undefined;
    if (solved.outcome === 'token' || solved.outcome === 'pass_no_challenge') {
      status = token ? 'success' : 'error';
      if (!token) reason = 'widget_unavailable';
    } else if (solved.outcome === 'no_challenge') {
      status = 'fail';
      reason = 'no_grid';
    } else if (solved.outcome === 'rounds_exhausted') {
      status = 'fail';
      reason = 'rounds_exhausted';
    } else if (solved.outcome === 'cancelled') {
      status = 'error';
      reason = 'cancelled';
    } else {
      status = 'error';
      reason = 'internal';
    }

    detail.tokenMeta = tokenMeta(token);

    return { status, token, reason, usage: solved.usage, detail };
  }
};
