// The page that asks reCAPTCHA v3 for a token.
//
// Limits:
//   - v3 shows no challenge. The page calls grecaptcha.execute after a click,
//     as Google advises, and the result is read back from the DOM: page scripts
//     and page.evaluate run in separate JavaScript worlds
//   - the score is not in the token. Only the site's own check can read it

import type { Page } from 'patchright';
import { launchSession, type SessionCloseResult } from '../../../core/browser.js';
import { humanClickBox } from '../../../core/humanize.js';

// The input schema allows no quote and no angle bracket in either value, so
// neither can leave its string.
export const v3PageHtml = (siteKey: string, action?: string): string =>
  [
    '<!doctype html>',
    '<html lang="en">',
    '<head><meta charset="utf-8"><title>captain widget page</title>',
    '<style>body{font-family:system-ui,sans-serif;margin:48px;color:#222}button{font-size:16px;padding:12px 32px}</style></head>',
    '<body>',
    '<h1>captain local widget page</h1>',
    '<button id="go" disabled>Continue</button>',
    '<script src="https://www.google.com/recaptcha/api.js?render=' + siteKey + '"></script>',
    '<script>',
    'const out = document.documentElement.dataset, go = document.getElementById("go");',
    'grecaptcha.ready(() => {',
    '  go.onclick = () => {',
    '    go.disabled = true;',
    '    try {',
    '      grecaptcha.execute("' + siteKey + '", ' + JSON.stringify({ action }) + ')',
    '        .then((token) => { out.token = token; }, (err) => { out.error = String(err); });',
    '    } catch (err) { out.error = String(err); }',
    '  };',
    '  go.disabled = false;',
    '});',
    '</script>',
    '</body></html>'
  ].join('\n');

export interface V3Page {
  page: Page;
  /** Clicks the button and waits for the token. Null when the signal ends the wait. */
  execute(options: { signal: AbortSignal; timeoutMs: number; pace: number }): Promise<string | null>;
  close(): Promise<SessionCloseResult>;
}

/** Opens the page through the local proxy and waits until reCAPTCHA is ready. */
export async function openV3Page(options: {
  targetHost: string;
  proxyPort: number;
  headless?: boolean;
  viewport?: { width: number; height: number };
  userAgent?: string;
  timeoutMs: number;
}): Promise<V3Page> {
  const session = await launchSession({
    headless: options.headless,
    proxyServer: 'http://127.0.0.1:' + options.proxyPort,
    ignoreHTTPSErrors: true,
    viewport: options.viewport,
    userAgent: options.userAgent
  });
  const { page } = session;
  try {
    await page.goto('https://' + options.targetHost + '/', { waitUntil: 'domcontentloaded', timeout: options.timeoutMs });
    await page.waitForSelector('#go:enabled', { timeout: options.timeoutMs });
    return {
      page,
      async execute({ signal, timeoutMs, pace }) {
        const box = await page.locator('#go').boundingBox();
        if (!box) throw new Error('the button has no box');
        await humanClickBox(page, box, pace);
        const end = Date.now() + timeoutMs;
        while (!signal.aborted && Date.now() < end) {
          const { token, error } = await page.evaluate(() => ({ ...document.documentElement.dataset }) as { token?: string; error?: string });
          if (token) return token;
          if (error) throw new Error('reCAPTCHA refused this site key on this domain: ' + error);
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (signal.aborted) return null;
        throw new Error('reCAPTCHA gave no token in ' + timeoutMs / 1000 + ' seconds');
      },
      close: session.close
    };
  } catch (err) {
    await session.close();
    throw err;
  }
}
