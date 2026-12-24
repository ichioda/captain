// hCaptcha challenge DOM access.
//
// Part of the hcaptcha service. Unlike reCAPTCHA, hCaptcha draws its challenge
// on a canvas and only the chrome around it (prompt, buttons, breadcrumbs) is
// DOM. So the grid image is a screenshot of that canvas, the tiles are cropped
// from it here, and a click is a click on canvas coordinates.
//
// Known DOM facts, verified against the live widget (2026-12-24):
//   - the checkbox widget iframe and the challenge iframe share the host; the
//     challenge is the frame that holds a canvas[role="img"]
//   - the prompt text is .prompt-text
//   - the submit button is .button-submit; it reads "Skip" until a tile is
//     selected and "Verify" after that
//   - the response lands in a textarea[name="h-captcha-response"] in the
//     captain page
//
// Limits: the selectors are hCaptcha's, not a contract; a redesign breaks the
// service as `widget_unavailable` or `no_grid`, never as a wrong answer.

import type { Frame, Page } from 'patchright';
import type { Box2D } from '../../core/humanize.js';

export const PROMPT = '.prompt-text';
export const CANVAS = 'canvas[role="img"]';
export const SUBMIT = '.button-submit';
export const TOKEN_FIELD = 'textarea[name="h-captcha-response"], input[name="h-captcha-response"]';

// The challenge frame, or null while the widget has not drawn one.
export async function findChallengeFrame(page: Page): Promise<Frame | null> {
  for (const frame of page.frames()) {
    if (!/hcaptcha\.com/.test(frame.url())) continue;
    try {
      if ((await frame.locator(CANVAS).count()) > 0) return frame;
    } catch {
      // A frame can detach mid-iteration; the next poll reads it again.
    }
  }
  return null;
}

// The challenge prompt as one line. Empty when the prompt has not rendered.
export async function readPrompt(frame: Frame): Promise<string> {
  try {
    const text = await frame.locator(PROMPT).first().innerText({ timeout: 3000 });
    return text.replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

export async function canvasBox(frame: Frame): Promise<Box2D | null> {
  try {
    const box = await frame.locator(CANVAS).first().boundingBox();
    return box;
  } catch {
    return null;
  }
}

// The painted canvas, as a png, at its own resolution. A layout screenshot is
// smaller (the element is laid out at half size) and can catch the page behind
// a canvas that has not painted yet, so the canvas is read directly.
export async function canvasImage(frame: Frame): Promise<Buffer> {
  const url = await frame
    .evaluate((selector) => {
      const canvas = document.querySelector(selector) as HTMLCanvasElement | null;
      return canvas ? canvas.toDataURL('image/png') : '';
    }, CANVAS)
    .catch(() => '');
  const comma = url.indexOf(',');
  return Buffer.from(comma >= 0 ? url.slice(comma + 1) : '', 'base64');
}

export async function submitLabel(frame: Frame): Promise<string> {
  try {
    return (await frame.locator(SUBMIT).first().innerText({ timeout: 3000 })).trim();
  } catch {
    return '';
  }
}

// Presses the submit button. True when the press landed on a node.
//
// The button is pressed by mouse coordinates: right after a tile click the
// widget keeps animating (the "Move" hint, the button appearing), and a
// locator click waits for stability that the animation keeps resetting.
export async function pressSubmit(frame: Frame): Promise<boolean> {
  const button = frame.locator(SUBMIT).first();
  try {
    await button.waitFor({ state: 'visible', timeout: 3000 });
  } catch {
    return false;
  }
  const box = await button.boundingBox().catch(() => null);
  if (!box) return false;
  await frame.page().mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  return true;
}

// The issued token, from the host page, or null.
export async function readToken(page: Page): Promise<string | null> {
  try {
    return await page.evaluate((selector) => {
      const field = document.querySelector(selector) as HTMLTextAreaElement | HTMLInputElement | null;
      return field && field.value ? field.value : null;
    }, TOKEN_FIELD);
  } catch {
    return null;
  }
}

// The box of one tile of a 3x3 grid over the canvas.
export function tileBox(box: Box2D, tile: number): Box2D {
  const width = box.width / 3;
  const height = box.height / 3;
  return {
    x: box.x + (tile % 3) * width,
    y: box.y + Math.floor(tile / 3) * height,
    width,
    height
  };
}
