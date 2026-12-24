// The widget page and the browser session that drives it.
//
// Part of the hcaptcha service. The page is a minimal captain-owned page that
// hosts the hCaptcha widget. It must be served under the target hostname over
// https, because the widget runs under that origin and, on enterprise site
// keys, compares it against the key.
//
// Limits:
//   - the browser is launched with certificate errors ignored, because the
//     proxy terminates TLS with a self-signed certificate
//   - the widget is the real one, so this module can drive it but cannot
//     predict what it will ask
//   - the browser lifecycle lives here, so the service that owns the page
//     also owns its teardown

import type { Frame, Page } from 'patchright';
import { launchSession, type SessionCloseResult } from '../../core/browser.js';
import { humanClickBox } from '../../core/humanize.js';

// The widget iframe. hCaptcha nests frames: the checkbox sits in a frame
// inside the widget iframe, so the checkbox is found by walking frames.
export const WIDGET_IFRAME = 'iframe[src*="hcaptcha.com"]';
export const CHECKBOX = '#checkbox';

const CHECKBOX_WAIT_MS = 10_000;

export interface OpenWidgetPageOptions {
  targetHost: string;
  proxyPort: number;
  headless?: boolean;
  viewport?: { width: number; height: number };
  userAgent?: string;
  timeoutMs?: number;
}

export interface WidgetPage {
  page: Page;
  close(): Promise<SessionCloseResult>;
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// The widget page. The site key is the only thing that varies. `hl=en` keeps
// the challenge prompts in English, the language the model is asked in.
export function widgetPageHtml(siteKey: string): string {
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<title>captain widget page</title>',
    '<style>body{font-family:system-ui,sans-serif;margin:48px;color:#222}</style>',
    '</head>',
    '<body>',
    '<h1>captain local widget page</h1>',
    '<p>Served by the captain proxy under the target hostname.</p>',
    '<div class="h-captcha" data-sitekey="' + escapeHtml(siteKey) + '"></div>',
    '<script src="https://js.hcaptcha.com/1/api.js?hl=en" async defer></script>',
    '</body>',
    '</html>'
  ].join('\n');
}

// Rewrites the user agent down to the client hints. A context `userAgent`
// alone leaves the HeadlessChrome brands in navigator.userAgentData, and
// hCaptcha reads them to decide the page is headless.
export async function applyUserAgent(page: Page, userAgent: string): Promise<void> {
  const windows = /Windows/.test(userAgent);
  const major = /Chrome\/(\d+)/.exec(userAgent)?.[1] ?? '131';
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setUserAgentOverride', {
    userAgent,
    platform: windows ? 'Win32' : 'MacIntel',
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
        { brand: 'Not_A Brand', version: '24' }
      ],
      fullVersion: major + '.0.0.0',
      platform: windows ? 'Windows' : 'macOS',
      platformVersion: windows ? '10.0.0' : '14.0.0',
      architecture: 'x86',
      model: '',
      mobile: false
    }
  });
}

// Launches the browser through the proxy and opens the widget page.
//
// The session is closed before the error is rethrown, so a failed navigation
// never leaves a browser behind.
export async function openWidgetPage(options: OpenWidgetPageOptions): Promise<WidgetPage> {
  const timeout = options.timeoutMs ?? 45_000;

  const session = await launchSession({
    headless: options.headless ?? false,
    proxyServer: 'http://127.0.0.1:' + options.proxyPort,
    viewport: options.viewport ?? { width: 1280, height: 800 },
    userAgent: options.userAgent
  });

  try {
    if (options.userAgent) await applyUserAgent(session.page, options.userAgent);
    await session.page.goto('https://' + options.targetHost + '/', {
      waitUntil: 'domcontentloaded',
      timeout
    });
    await session.page.waitForSelector(WIDGET_IFRAME, { timeout });

    return { page: session.page, close: session.close };
  } catch (err) {
    await session.close();
    throw err;
  }
}

// The innermost frame that carries the checkbox, or null while it has not
// rendered.
export async function findCheckboxFrame(page: Page): Promise<Frame | null> {
  for (const frame of page.frames()) {
    if (!/hcaptcha\.com/.test(frame.url())) continue;
    try {
      if ((await frame.locator(CHECKBOX).count()) > 0) return frame;
    } catch {
      // A frame can detach mid-iteration; the next poll reads it again.
    }
  }
  return null;
}

// Clicks the checkbox with a humanised mouse move. An invisible site key has no
// checkbox, in which case the caller keeps waiting for a token.
//
// The widget rebuilds its frames while it boots, so a frame can detach between
// the search and the measurement; the loop just looks again. A frame-locator
// boundingBox is already page-relative.
export async function clickCheckbox(page: Page, pace = 1): Promise<boolean> {
  const deadline = Date.now() + CHECKBOX_WAIT_MS;
  while (Date.now() < deadline) {
    const frame = await findCheckboxFrame(page);
    if (frame) {
      const anchor = frame.locator(CHECKBOX).first();
      const box = await anchor.boundingBox().catch(() => null);
      if (box) {
        try {
          await humanClickBox(page, box, pace);
          return true;
        } catch {
          // The page went away between measuring and moving; try again.
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}
