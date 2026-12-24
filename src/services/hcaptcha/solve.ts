// The solve loop.
//
// One round is: a challenge frame is on screen and painted, its prompt is read,
// the canvas is captured, the model answers every tile of a grid over it, the
// tiles that match are clicked, and the submit button is pressed. The loop ends
// on a token, on the round cap, or when the widget stops drawing challenges.
//
// hCaptcha paints the challenge on one canvas, header included, and takes free
// positions in it. There is no per-item DOM, so the image is read as a grid and
// the model answers one question per cell — the same shape the reCAPTCHA service
// uses. A letter challenge ("click the letter that is part of this group: ZAP")
// is a wide photo with the letters anywhere in it, so it gets a 5x5 grid and a
// second, zoomed pass: each candidate cell is cut out and answered again on a
// 3x3, and only the best sub-cell is clicked. A grid challenge ("click all the
// …") gets a plain 3x3.
//
// Why not boxes: the Decisions v1 `box` question returns a single region with no
// `max`, the default OpenRouter model (liquid/d1.2) rejects `box` outright, and on
// the model that takes it the region covered a quarter of the photo. One
// positional request with N questions costs the same and answers per cell.
//
// Limits:
//   - the grid is a guess: an item off every cell centre can be missed
//   - the drag challenge ("drag TWO characters to their matching pair") has no
//     click answer; the round is skipped so a click challenge can come
//   - the canvas is read at its own resolution, which is twice its laid-out one

import { writeFileSync } from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import type { Frame, Page } from 'patchright';
import { config } from '../../core/config.js';
import type { Progress } from '../../core/contract.js';
import { humanClickBox, randomDelay } from '../../core/humanize.js';
import { decide, noul, noulOf, type Criteria } from '../../core/model/decisions.js';
import { addUsage, emptyUsage, type Usage } from '../../core/usage.js';
import {
  canvasBox,
  canvasImage,
  findChallengeFrame,
  pressSubmit,
  readPrompt,
  readToken,
  submitLabel,
  tileBox
} from './dom.js';

/** Cells per side of the plain grid ("click on all the …", icons). */
export const GRID = 3;
/** Letters are spread over a wide photo, so they get the finer grid. */
export const GRID_LETTERS = 5;
/** The "which one does not follow the pattern" boards are drawn as a 4x4 of icons. */
export const GRID_PATTERN = 4;
/** How many letter candidates get the zoomed second pass. */
export const REFINE_CANDIDATES = 3;

export interface SolveRound {
  round: number;
  prompt: string;
  grid: number;
  /** Tile indexes above the threshold, and how many of them were clicked. */
  chosen: number[];
  clicked: number;
  /** The prompt asked for a drag, which is skipped instead of answered. */
  drag: boolean;
  submitLabel: string | null;
  submitted: boolean;
  usage: Usage;
  solveMs: number;
}

export type SolveOutcome =
  | 'token'
  | 'pass_no_challenge'
  | 'rounds_exhausted'
  | 'no_challenge'
  | 'cancelled'
  | 'error';

export interface SolveResult {
  outcome: SolveOutcome;
  token?: string;
  rounds: SolveRound[];
  usage: Usage;
  latencyMs: number;
  error?: string;
}

export interface SolveOptions {
  page: Page;
  maxRounds?: number;
  pace?: number;
  signal?: AbortSignal;
  progress?: Progress;
  /** When set, each round's canvas is written there, one png per round. */
  screenshotsDir?: string;
}

// A painted canvas: a blank one is fully transparent.
async function painted(image: Buffer): Promise<boolean> {
  try {
    const stats = await sharp(image).stats();
    const alpha = stats.channels[3]?.mean ?? 255;
    return alpha > 8;
  } catch {
    return false;
  }
}

// Polls predicate until it is truthy or the budget ends. Returns the truthy
// value, or null on timeout.
async function waitFor<T>(fn: () => Promise<T | null>, budgetMs: number, pace: number): Promise<T | null> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await randomDelay(120 * Math.max(pace, 0.2), 220 * Math.max(pace, 0.2));
  }
  return null;
}

const NUMERAIS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9
};

// How many clicks the prompt asks for. The count is in the prompt when the
// board has few answers ("click on the TWO …"), a letter group wants one per
// letter, and everything else may use the whole grid.
export function maxClicksFor(prompt: string): number {
  const group = /group:\s*([A-Z0-9]{2,6})/.exec(prompt);
  if (group) return group[1].length;
  const contagem = /\b(one|two|three|four|five|six|seven|eight|nine|[1-9])\b/i.exec(prompt);
  if (contagem) return NUMERAIS[contagem[1].toLowerCase()] ?? Number(contagem[1]);
  if (/\bdifferent\b/i.test(prompt)) return 1;
  return 9;
}

export const isLetters = (prompt: string): boolean => /group:\s*[A-Z0-9]{2,6}/i.test(prompt);

// The board the prompt implies. Each family draws a different board, so the
// grid has to follow the family, not a fixed size.
export function gridFor(prompt: string): number {
  if (isLetters(prompt)) return GRID_LETTERS;
  if (/pattern|movement|sequence/i.test(prompt)) return GRID_PATTERN;
  return GRID;
}

function criteriaFor(category: string): Criteria {
  return {
    true: 'A ' + category + ' is visible, even if only part of it',
    false: 'No ' + category + ' is visible'
  };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]);
    }
  });
  await Promise.all(workers);
  return out;
}

interface Pass {
  probabilities: number[];
  usage: Usage;
}

// One positional pass: every cell of a grid over `image`, in one request.
async function askGrid(image: Buffer, size: number, category: string): Promise<Pass> {
  const questions: Record<string, ReturnType<typeof noul>> = {};
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      questions['t_' + row + '_' + col] = noul(
        'Does the tile in row ' + (row + 1) + ', column ' + (col + 1) + ' of this ' + size + 'x' + size +
          ' grid contain ' + (/^[aeiou]/i.test(category) ? 'an ' : 'a ') + category + '?',
        criteriaFor(category)
      );
    }
  }
  const result = await decide({ images: ['data:image/png;base64,' + image.toString('base64')], questions });
  const probabilities: number[] = [];
  for (let tile = 0; tile < size * size; tile++) {
    const answer = result.answers['t_' + Math.floor(tile / size) + '_' + (tile % size)];
    probabilities.push(noulOf(result.answers, 't_' + Math.floor(tile / size) + '_' + (tile % size)) ?? 0);
    if (!answer) probabilities[tile] = 0;
  }
  return { probabilities, usage: result.usage };
}

// Ranks the cells and keeps the ones above the threshold; when none reaches it,
// the most likely cell is kept because hCaptcha wants at least one selection.
export function choose(probabilities: number[], max: number): number[] {
  const ranked = probabilities
    .map((p, tile) => ({ p, tile }))
    .sort((a, b) => b.p - a.p)
    .filter((entry) => entry.p >= config.threshold)
    .map((entry) => entry.tile);
  const chosen = ranked.slice(0, max);
  return chosen.length > 0 ? chosen : probabilities.map((p, tile) => ({ p, tile })).sort((a, b) => b.p - a.p)
    .slice(0, 1)
    .map((entry) => entry.tile);
}

// The painted area of the canvas, in image pixels.
//
// hCaptcha draws the prompt in a header over the top of the canvas and the
// buttons in a footer under it, so a grid over the whole canvas clicks the
// header and the footer instead of the board. The two edges come from the DOM;
// without them the whole canvas is used.
export async function contentOf(
  frame: Frame,
  image: Buffer
): Promise<{ left: number; top: number; width: number; height: number }> {
  const meta = await sharp(image).metadata();
  const full = { left: 0, top: 0, width: meta.width ?? 0, height: meta.height ?? 0 };
  const edges = await frame
    .evaluate(() => {
      const canvas = document.querySelector('canvas') as HTMLCanvasElement | null;
      if (!canvas) return null;
      const rect = canvas.getBoundingClientRect();
      const header = document.querySelector('.challenge-header')?.getBoundingClientRect();
      const footer = (document.querySelector('.challenge-breadcrumbs') ??
        document.querySelector('.interface-challenge'))?.getBoundingClientRect();
      return {
        escala: canvas.width / rect.width,
        altura: rect.height,
        topo: header ? header.bottom - rect.top : 0,
        base: footer ? footer.top - rect.top : rect.height
      };
    })
    .catch(() => null);
  if (!edges) return full;
  const topo = Math.max(0, Math.round(edges.topo * edges.escala));
  const base = Math.min(full.height, Math.round(edges.base * edges.escala));
  if (base - topo < 8) return full;
  return { left: 0, top: topo, width: full.width, height: base - topo };
}

// Cuts one cell out of the image.
async function crop(image: Buffer, rect: { left: number; top: number; width: number; height: number }): Promise<Buffer> {
  return sharp(image).extract(rect).png().toBuffer();
}

export async function solveChallenge(options: SolveOptions): Promise<SolveResult> {
  const started = Date.now();
  const maxRounds = options.maxRounds ?? Math.min(config.maxRounds, 4);
  const pace = options.pace ?? config.pace;
  const rounds: SolveRound[] = [];
  let usage = emptyUsage();

  for (let round = 1; round <= maxRounds; round++) {
    if (options.signal?.aborted) {
      return { outcome: 'cancelled', rounds, usage, latencyMs: Date.now() - started };
    }

    const ready = await waitFor(async () => {
      if (await readToken(options.page)) return 'token';
      const frame = await findChallengeFrame(options.page);
      if (!frame) return null;
      const prompt = await readPrompt(frame);
      return prompt ? { frame, prompt } : null;
    }, config.widgetTimeoutMs, pace);

    if (ready === 'token') {
      const token = await readToken(options.page);
      if (token) {
        return {
          outcome: rounds.length === 0 ? 'pass_no_challenge' : 'token',
          token,
          rounds,
          usage,
          latencyMs: Date.now() - started
        };
      }
      continue;
    }
    if (!ready) {
      return {
        outcome: rounds.length === 0 ? 'no_challenge' : 'rounds_exhausted',
        rounds,
        usage,
        latencyMs: Date.now() - started
      };
    }

    const { frame, prompt } = ready;
    const box = await canvasBox(frame);
    if (!box) continue;

    const roundStarted = Date.now();
    // The canvas is painted a moment after the frame and the prompt appear.
    const image = await waitFor(async () => {
      const shot = await canvasImage(frame);
      return (await painted(shot)) ? shot : null;
    }, 4000, pace);
    const drag = /^\s*drag/i.test(prompt);
    const maxClicks = maxClicksFor(prompt);

    if (!image) {
      rounds.push({
        round, prompt, grid: 0, chosen: [], clicked: 0, drag,
        submitLabel: null, submitted: false, usage, solveMs: Date.now() - roundStarted
      });
      continue;
    }
    if (options.screenshotsDir) {
      writeFileSync(path.join(options.screenshotsDir, 'round-' + round + '.png'), image);
    }

    const grid = gridFor(prompt);
    const category = categoryOf(prompt, grid);
    const content = await contentOf(frame, image);
    const meta = await sharp(image).metadata();
    const escalaX = box.width / (meta.width || 1);     // image pixels -> page pixels
    const escalaY = box.height / (meta.height || 1);
    const stepX = content.width / grid;
    const stepY = content.height / grid;

    let chosen: number[] = [];
    let clicked = 0;

    if (!drag && category) {
      const pass = await askGrid(image, grid, category);
      usage = addUsage(usage, pass.usage);
      chosen = choose(pass.probabilities, maxClicks);

      // Letters land anywhere in a cell, so the candidates get a zoomed pass and
      // only the best sub-cell of each is clicked.
      const points: { x: number; y: number }[] = [];
      const refined = grid === GRID_LETTERS ? chosen.slice(0, REFINE_CANDIDATES) : [];
      const finalists = await mapLimit(refined, 3, async (tile) => {
        const rect = {
          left: Math.round(content.left + (tile % grid) * stepX),
          top: Math.round(content.top + Math.floor(tile / grid) * stepY),
          width: Math.max(1, Math.round(stepX)),
          height: Math.max(1, Math.round(stepY))
        };
        const sub = await askGrid(await crop(image, rect), GRID, category);
        return { rect, sub };
      });
      for (const { rect, sub } of finalists) {
        const best = choose(sub.probabilities, 1)[0] ?? 0;
        usage = addUsage(usage, sub.usage);
        points.push({
          x: box.x + (rect.left + ((best % GRID) + 0.5) * (rect.width / GRID)) * escalaX,
          y: box.y + (rect.top + (Math.floor(best / GRID) + 0.5) * (rect.height / GRID)) * escalaY
        });
      }
      for (const tile of grid === GRID_LETTERS ? [] : chosen) {
        points.push({
          x: box.x + (content.left + ((tile % grid) + 0.5) * stepX) * escalaX,
          y: box.y + (content.top + (Math.floor(tile / grid) + 0.5) * stepY) * escalaY
        });
      }

      for (const point of points.slice(0, maxClicks)) {
        if (options.signal?.aborted) break;
        await humanClickBox(options.page, { x: point.x, y: point.y, width: 1, height: 1 }, pace);
        await randomDelay(120 * Math.max(pace, 0.2), 300 * Math.max(pace, 0.2));
        clicked++;
      }
    }

    if (process.env.HCAP_DEBUG && options.screenshotsDir) {
      await options.page.screenshot({ path: path.join(options.screenshotsDir, 'clicked-' + round + '.png') })
        .catch(() => {});
    }
    // Clicking can make the widget re-render the board, which replaces the
    // frame; the submit is retried on a fresh one.
    let label: string | null = null;
    let pressed = false;
    for (let attempt = 0; attempt < 4 && !pressed; attempt++) {
      const current = (await findChallengeFrame(options.page)) ?? frame;
      label = label ?? (await submitLabel(current)) ?? null;
      pressed = await pressSubmit(current);
      if (!pressed) await randomDelay(300, 600);
    }

    rounds.push({
      round,
      prompt,
      grid,
      chosen,
      clicked,
      drag,
      submitLabel: label || null,
      submitted: pressed,
      usage,
      solveMs: Date.now() - roundStarted
    });
    options.progress?.round(round, maxRounds);
  }

  const token = await waitFor(() => readToken(options.page), config.widgetTimeoutMs, pace);
  if (token) {
    return { outcome: 'token', token, rounds, usage, latencyMs: Date.now() - started };
  }
  return { outcome: 'rounds_exhausted', rounds, usage, latencyMs: Date.now() - started };
}

// The thing to look for, in the prompt's own words, without the boilerplate.
export function categoryOf(prompt: string, grid: number): string {
  const group = /group:\s*([A-Z0-9]{2,6})/i.exec(prompt);
  if (group) return 'letter of the group ' + group[1].toUpperCase();
  const all = /click on all (?:the )?(.+?)(?:\s+in the image)?[.?]*$/i.exec(prompt);
  if (all) return all[1].trim();
  const find = /find (?:the )?(?:icon|item|thing|object )?(?:with )?(?:a )?(.+?)[.?]*$/i.exec(prompt);
  if (find) return find[1].trim();
  return grid === GRID_LETTERS ? 'matching item' : prompt.trim();
}
