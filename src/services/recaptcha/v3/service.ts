// The reCAPTCHA v3 service: runs the score-based widget under the target
// hostname and returns its token. It asks no model.
//
// Limits:
//   - v3 always gives a token. The score behind it (0.0 to 1.0) is known only to
//     the site that checks it, so success here does not mean a good score
//   - a token works once and for two minutes
//   - Enterprise keys (enterprise.js) are not supported
//   - the token is returned in the outcome and nowhere else

import { z } from 'zod';
import type { Service, ServiceEnv, ServiceOutcome } from '../../../core/contract.js';
import { AppError } from '../../../core/errors.js';
import { isHostname, proxyAttempts, startWidgetProxy, type WidgetProxy } from '../../../core/proxy.js';
import { tokenMeta } from '../../../core/records.js';
import { emptyUsage } from '../../../core/usage.js';
import { openV3Page, v3PageHtml, type V3Page } from './page.js';

const inputSchema = z
  .object({
    siteKey: z.string().regex(/^[A-Za-z0-9_-]{20,64}$/, 'siteKey is not a valid site key'),
    domain: z.string().trim().toLowerCase().refine(isHostname, 'domain is not a valid hostname'),
    // The characters Google allows. The site checks that the name matches its own.
    action: z.string().regex(/^[A-Za-z0-9_/]{1,100}$/, 'action may hold only letters, digits, _ and /').optional(),
    proxy: z.url().optional(),
    userAgent: z.string().optional(),
    pace: z.number().positive().max(4).optional()
  })
  .strict();

export type RecaptchaV3Input = z.infer<typeof inputSchema>;

// The first line only: Playwright adds a call log below it.
const shortMessage = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0]!.slice(0, 200);

export const recaptchaV3Service: Service<RecaptchaV3Input> = {
  id: 'recaptcha-v3',
  kind: 'solve',
  requires: { browser: true, model: false },
  input: inputSchema,
  async run(input: RecaptchaV3Input, env: ServiceEnv): Promise<ServiceOutcome> {
    env.progress.phase('solving');
    const detail: Record<string, unknown> = { domain: input.domain, siteKey: input.siteKey, action: input.action ?? null };
    const timeoutMs = env.config.widgetTimeoutMs;
    let lastError: unknown;
    let used = 0;
    // No token is almost always a dead exit IP: the next proxy port gets a try.
    for (const upstreamProxy of proxyAttempts(input.proxy, env.config.widgetRetries)) {
      if (env.signal.aborted) break;
      detail.widgetAttempts = ++used;
      let proxy: WidgetProxy;
      try {
        proxy = await startWidgetProxy({
          targetHost: input.domain,
          page: v3PageHtml(input.siteKey, input.action),
          certDir: env.config.widgetCertDir,
          upstreamProxy
        });
      } catch (err) {
        throw new AppError('proxy_unreachable', 'widget proxy did not start: ' + shortMessage(err));
      }
      let widget: V3Page | null = null;
      try {
        widget = await openV3Page({
          targetHost: input.domain,
          proxyPort: proxy.port,
          headless: env.config.headless,
          viewport: env.config.viewport,
          userAgent: input.userAgent,
          timeoutMs
        });
        const token = await widget.execute({ signal: env.signal, timeoutMs, pace: input.pace ?? 1 });
        if (token) {
          detail.tokenMeta = tokenMeta(token);
          return { status: 'success', token, usage: emptyUsage(), detail };
        }
      } catch (err) {
        lastError = err;
      } finally {
        if (widget) detail.teardown = await widget.close();
        await proxy.close();
      }
    }
    if (env.signal.aborted) throw new AppError('cancelled', 'the recaptcha v3 run was cancelled');
    throw new AppError('widget_unavailable', 'no token after ' + used + ' attempt(s): ' + shortMessage(lastError));
  }
};
