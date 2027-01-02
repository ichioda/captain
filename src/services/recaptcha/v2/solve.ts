// The solve loop.
//
// Everything here is driven by what the widget does, not by how long we wait:
//
//   - a button press is bound to the widget's own response (`userverify` for
//     the final submit, `payload` for the next image of a sequence). No response
//     means the press did not register, so it is pressed again - never treated
//     as "no verdict".
//   - the dynamic variant is tracked per tile: a clicked tile the widget marks
//     as dynamic is remembered by its image url, and the loop keeps answering
//     those tiles until none is waiting for a replacement.
//   - the grid pass reads the rendered grid (the payload url is not fetched; it
//     comes back degraded). A replaced tile is fetched from its own url, so a
//     tile that is still fading cannot be mistaken for an empty one; a failed
//     fetch falls back to a screenshot.
//   - a challenge is dropped for a fresh one with the widget's reload button,
//     bound to its `reload` response, when the widget asks for more images
//     ("also check the new images") or when any tile of the grid answer is
//     still inside the uncertainty band (config.reloadUncertain). A reload
//     spends one round; an unacked reload ends the attempt as stalled.
//   - after a submit the verdict is read from named states (solved, try again,
//     check the new images, rate limit, frame detached) on a short poll.
//
// The caps that remain are safety nets. When one expires the loop re-reads or
// re-presses; it does not end a round on "nothing happened".
//
// Limits:
//   - the grid is a screenshot, so it is at the rendered resolution
//   - the token is taken from the userverify response body, with the textarea
//     as a fallback

import { writeFile } from 'node:fs/promises';
import sharp from 'sharp';
import type { Frame, Page, Response } from 'patchright';
import { config, type GridSize, type SolverMethod } from '../../../core/config.js';
import type { Progress } from '../../../core/contract.js';
import { humanClickBox, randomDelay } from '../../../core/humanize.js';
import { addUsage, emptyUsage, type Usage } from '../../../core/usage.js';
import { isChatApi, isLiquidApi } from '../../../core/model/decisions.js';
import {
  bframe,
  buttonKind,
  cropGrid,
  fetchTileImage,
  resolveTileUrl,
  hashImageSrc,
  hashTiles,
  isDynamicChallenge,
  isFrameDetached,
  isSolved,
  pressButtonDom,
  pressReloadDom,
  readChallenge,
  readRoundState,
  readTileState,
  readTileStates,
  readWidgetSnapshot,
  reloadBox,
  readToken,
  resetDynamicTile,
  tileBoxes,
  verifyBox,
  waitForGridReady,
  type RoundState,
  type TileBox,
  type TileState
} from './dom.js';
import { clickCheckbox } from './page.js';
import { renderDecisionOverlay } from './overlay.js';
import { classifyPress, localRejection, waitForNewImages, type PressEvidence, type PressRecord } from './press.js';
import { gridDim, solveTileImage, solveTiles } from './tiles.js';
import { saveRaw, watchWidget, type WidgetMeta } from './widget.js';

export type SolveOutcome =
  | 'token'
  | 'pass_no_challenge'
  | 'blocked'
  | 'no_grid'
  | 'rounds_exhausted'
  | 'cancelled'
  | 'error';

export interface RoundDecision {
  tile: number;
  p: number;
  click: boolean;
  source: string;
}

export interface RoundAfterVerify {
  errors: string[];
  verifyLabel: string | null;
  tileCount: number;
  selectedCount: number;
  target: string;
  bodyText: string;
  tableClass: string | null;
  imageHash: string | null;
}

// One click the loop actually made, with the state of that tile right after
// the click. selectedAfter false means the click did not register, except on a
// dynamic tile, whose class is reset on purpose after its click.
export interface RoundClick {
  tile: number;
  x: number;
  y: number;
  selectedAfter: boolean;
}

// The state of the challenge frame immediately before the verify click.
export interface RoundBeforeVerify {
  verifyLabel: string | null;
  verifyDisabled: boolean | null;
  selected: boolean[];
  selectedCount: number;
  tableClass: string | null;
  imageHash: string | null;
  boxesMaxDeltaPx: number;
}

// One pass of a round: the model answered the grid, the tiles it asked for
// were clicked, and the grid was read back.
export interface RoundPass {
  pass: number;
  target: string;
  // The hash of the payload image of this pass, the same 8-character sha256
  // prefix beforeVerify uses. The image src itself is never stored.
  imageHash: string | null;
  // Where the image the model was shown came from: the grid's payload image, a
  // single tile's image, that tile's background, or a crop of the grid.
  imageSource: 'payload' | 'tile' | 'background' | 'crop' | null;
  // The size of that image, which tells a fragment from a whole grid.
  imageSize: { width: number; height: number } | null;
  selectedBefore: boolean[];
  decisions: RoundDecision[];
  clicked: number[];
  clicks: RoundClick[];
  leftSelected: number[];
  // The selection state of every tile right after the clicks of this pass.
  selectedAfterClicks: boolean[];
  band: { low: number; high: number; inBand: number[]; reasked: number[] };
  requests: number;
  usage: Usage;
  solveMs: number;
  // 'grid' is the whole grid answered at once; 'tile' is one replaced tile
  // answered on its own during the dynamic loop.
  kind: 'grid' | 'tile';
  // The tile index for a 'tile' pass, null for a 'grid' pass.
  tile: number | null;
  // True when the widget answered this pass with a replacement for the tile.
  replaced: boolean | null;
  replaceWaitMs: number | null;
}

// The round level fields of a multi-pass round:
//   - clicked, clicks and leftSelected are the concatenation of the passes in
//     order
//   - requests, usage and solveMs are the sums over the passes
//   - decisions and band come from the last grid pass
//   - selectedBefore is the selection read at the start of the round
//   - beforeVerify and afterVerify describe the last button press; presses
//     carries every press of the round with its outcome
export interface SolveRound {
  round: number;
  target: string;
  grid: GridSize;
  tileCount: number;
  decisions: RoundDecision[];
  selectedBefore: boolean[];
  clicks: RoundClick[];
  clicked: number[];
  leftSelected: number[];
  band: { low: number; high: number; inBand: number[]; reasked: number[] };
  requests: number;
  usage: Usage;
  solveMs: number;
  beforeVerify: RoundBeforeVerify | null;
  afterVerify: RoundAfterVerify | null;
  // Whether the round was treated as the dynamic variant.
  dynamic: boolean;
  // What the widget's reload/userverify responses said about this challenge.
  widget: WidgetMeta | null;
  // One entry per pass, in order.
  passes: RoundPass[];
  // One entry per button press, in order, with what the widget answered.
  presses: PressRecord[];
  // True when the pass loop stopped because of config.maxDynamicPasses.
  capReached: boolean;
  // Set when the round ended by reloading the challenge instead of (or after) a
  // verdict: why, the in-band tiles for 'reload_uncertain', and whether the
  // widget acked the reload.
  reload?: { reason: 'reload_uncertain' | 'reload_continuation' | 'reload_multicaptcha' | 'reload_select_more' | 'reload_unanswered'; tiles: number[]; acked: boolean };
  // Kept for the record shape: a round that never got a readable grid.
  gridNotReady: boolean;
}

export interface SolveResult {
  outcome: SolveOutcome;
  token?: string;
  rounds: SolveRound[];
  requests: number;
  usage: Usage;
  latencyMs: number;
  // True when the attempt ended because the widget never answered, not because
  // the answers were wrong.
  stalled?: boolean;
  // True when the widget ended the challenge and said it had issued a token,
  // but none reached us.
  tokenLost?: boolean;
  // The message of an unexpected failure, for the record.
  error?: string;
}

export interface SolveOptions {
  page: Page;
  method?: SolverMethod;
  maxRounds?: number;
  // Directory for the per-round grid crops. No crop is written when unset.
  screenshotsDir?: string;
  // How long a button press waits for the widget's response before it is
  // treated as not registered. Default config.verifyWaitMs.
  verifyWaitMs?: number;
  // Scales the humanisation and wait delays. Default config.pace.
  pace?: number;
  // Progress sink. Optional, so the loop can run without one.
  progress?: Progress;
  // Checked at the top of each round and in the dynamic loop's wait; an
  // aborted signal ends the attempt as 'cancelled'.
  signal?: AbortSignal;
}

// The endpoints that acknowledge a button press.
const SUBMIT_ACK = /\/recaptcha\/(api2|enterprise)\/userverify/;
const RELOAD_ACK = /\/recaptcha\/(api2|enterprise)\/reload/;
const ADVANCE_ACK = /\/recaptcha\/(api2|enterprise)\/(payload|userverify)/;

function gridFor(tileCount: number): GridSize {
  return tileCount > 9 ? '4x4' : '3x3';
}

function isBlocked(text: string): boolean {
  return /try again later/i.test(text);
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// A delay in the solve path, scaled by the run's pace. A pace that is not a
// positive finite number falls back to 1.
export function pacedDelay(minMs: number, maxMs: number, pace: number): Promise<void> {
  const factor = Number.isFinite(pace) && pace > 0 ? pace : 1;
  return randomDelay(Math.round(minMs * factor), Math.round(maxMs * factor));
}

// True when the widget has answered a button press. A cleared selection or a
// changed button label is part of the transition, not an answer: reading the
// frame on those is what makes a round start on a half-loaded image.
export function frameAnswered(before: RoundState | null, after: RoundState): boolean {
  if (!before) return true;
  if (before.errors.join('|') !== after.errors.join('|')) return true;
  if (before.imageSrc !== after.imageSrc) return true;
  if (before.target !== after.target) return true;
  if (before.tileCount !== after.tileCount) return true;
  return hashTiles(before.tileSrcs) !== hashTiles(after.tileSrcs);
}

// The tracked tiles whose image the widget has replaced. An empty src is not a
// replacement: mid-fade the tile has no image yet.
export function replacedTiles(pending: ReadonlyMap<number, string>, states: TileState[]): TileState[] {
  return states.filter((tile) => {
    const previous = pending.get(tile.index);
    return previous !== undefined && tile.src !== '' && tile.src !== previous;
  });
}

// True when every clicked tile came back with a different image than the one
// the model was asked about. An empty src counts as not replaced: during the
// fade the tile has no image yet.
export function tilesReplaced(beforeSrcs: string[], afterSrcs: string[], clicked: number[]): boolean {
  if (clicked.length === 0) return true;
  return clicked.every((tile) => {
    const after = afterSrcs[tile] ?? '';
    return after !== '' && after !== (beforeSrcs[tile] ?? '');
  });
}

// Sequences reloaded per attempt before one is answered.
const MULTICAPTCHA_RELOADS = 2;

// How long the token is waited for after the widget said it had issued one.
const TOKEN_WAIT_MS = 5000;

/**
 * Reads the token until the widget writes it or the wait runs out. The widget
 * fills the textarea after the response that carries the token, so a single
 * read right after the acknowledgement is usually too early.
 */
export async function readTokenBounded(page: Page, timeoutMs: number): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await readToken(page).catch(() => '');
    if (value) return value;
    if (Date.now() >= deadline) return '';
    await randomDelay(200, 300);
  }
}

// The largest movement of any tile between two measurements, as the sum of
// the absolute deltas of x, y, width and height. 0 means nothing moved, so
// the clicks were aimed with fresh coordinates.
function boxesMaxDeltaPx(before: TileBox[], after: TileBox[]): number {
  let max = 0;
  for (const box of before) {
    const other = after.find((b) => b.index === box.index);
    if (!other) continue;
    const delta =
      Math.abs(other.x - box.x) +
      Math.abs(other.y - box.y) +
      Math.abs(other.width - box.width) +
      Math.abs(other.height - box.height);
    if (delta > max) max = delta;
  }
  return Math.round(max * 100) / 100;
}

/**
 * Clicks a button and waits for the widget's own response to it. A missing
 * response means the press did not register; the caller presses again rather
 * than treating the silence as a verdict.
 */
async function clickWithAck(
  page: Page,
  click: () => Promise<void>,
  ack: RegExp,
  timeoutMs: number
): Promise<{ acked: boolean; response: Response | null }> {
  const waiter = page.waitForResponse((response) => ack.test(response.url()), { timeout: timeoutMs });
  const settled = waiter.then(
    (response) => response as Response | null,
    () => null
  );
  await click();
  const response = await settled;
  return { acked: response !== null, response };
}

// The tiles whose final p is still inside [low, high]: too close to call, so
// the round reloads instead of guessing.
export function uncertainTiles(decisions: ReadonlyArray<{ tile: number; p: number }>, low: number, high: number): number[] {
  return decisions.filter((d) => d.p >= low && d.p <= high).map((d) => d.tile);
}

/**
 * Presses the widget's reload button, bound to its own `reload` response, and
 * waits for the new grid. The mouse press that is not acked is retried once as
 * a DOM click. Returns whether the widget answered.
 */
async function pressReload(page: Page, frame: Frame, pace: number, ackTimeout: number): Promise<boolean> {
  for (const method of ['mouse', 'dom'] as const) {
    const target = await reloadBox(frame).catch(() => null);
    const { acked } = await clickWithAck(
      page,
      async () => {
        if (method === 'dom') await pressReloadDom(frame);
        else if (target) await humanClickBox(page, target, pace);
      },
      RELOAD_ACK,
      ackTimeout
    );
    if (acked) {
      await waitForGridReady(frame);
      return true;
    }
  }
  return false;
}

// A tile the widget will replace, registered at the moment of its own click
// with the image the model was asked about.
export interface TrackedTile {
  tile: number;
  src: string;
}

interface PassResult {
  pass: RoundPass;
  boxes: TileBox[];
  afterClicks: RoundState;
  preSrcs: string[];
  tracked: TrackedTile[];
  // Tiles still in the band: the pass clicked nothing and the round reloads.
  uncertain: number[];
}

// One pass over the whole grid: ask the model, click the tiles it asks for
// that are not selected yet, and read the grid back.
async function runGridPass(params: {
  page: Page;
  frame: Frame;
  grid: GridSize;
  target: string;
  method: SolverMethod;
  round: number;
  pass: number;
  selectedBefore: boolean[];
  screenshotsDir: string | undefined;
  pace: number;
}): Promise<PassResult> {
  const { page, frame, grid, target, method, round, pass, selectedBefore, screenshotsDir, pace } = params;
  const imagePath = screenshotsDir
    ? screenshotsDir + '/grid-round' + round + (pass === 1 ? '' : '-pass' + pass) + '.png'
    : undefined;

  const pre = await readRoundState(frame);
  // The grid exactly as the browser renders it. The payload url is not fetched:
  // a second request for it comes back degraded, with tiles dithered into noise,
  // and the model then answers "no object" on a perfectly readable grid.
  await waitForGridReady(frame);
  const image = await cropGrid(frame, imagePath);
  const imageSource: RoundPass['imageSource'] = 'crop';
  const meta = await sharp(image).metadata().catch(() => null);
  const imageSize = meta && meta.width && meta.height ? { width: meta.width, height: meta.height } : null;
  const imageHash = hashImageSrc(pre.imageSrc);
  const solved = await solveTiles({ image, grid, target, method });
  // The model's answer drawn on the image it was shown, next to the crop.
  if (screenshotsDir) {
    const overlay = await renderDecisionOverlay({
      image,
      cells: gridDim(grid),
      decisions: solved.decisions,
      boxes: solved.boxes,
      caption: method + ' · ' + target
    }).catch(() => null);
    if (overlay) {
      const overlayPath =
        screenshotsDir + '/grid-round' + round + (pass === 1 ? '' : '-pass' + pass) + '-overlay.png';
      await writeFile(overlayPath, overlay).catch(() => {});
    }
  }

  const uncertain = config.reloadUncertain
    ? uncertainTiles(solved.decisions, config.modelBandLow, config.modelBandHigh)
    : [];
  // Nothing is clicked on an uncertain grid; the caller reloads.
  const toClick = uncertain.length > 0 ? [] : solved.decisions;

  const boxes = await tileBoxes(frame);
  // The selection is read now, not at the start of the round: the widget clears
  // it while the next image of a sequence loads, and a stale read would make
  // the loop skip tiles the model asked for.
  const fresh = await readRoundState(frame).catch(() => null);
  const alreadySelected = fresh ? fresh.selected : selectedBefore;
  const clicked: number[] = [];
  const leftSelected: number[] = [];
  const clicks: RoundClick[] = [];
  const tracked: TrackedTile[] = [];
  for (const decision of toClick) {
    if (!decision.click) continue;
    if (alreadySelected[decision.tile]) {
      // Already selected right now: clicking again would toggle it off.
      leftSelected.push(decision.tile);
      continue;
    }
    const box = boxes.find((b) => b.index === decision.tile);
    if (!box) continue;
    const point = await humanClickBox(page, box, pace);
    await pacedDelay(180, 420, pace);
    // Read the tile back right after its own click: a click that did not
    // register is what makes the verify button fall back to SKIP.
    const afterClick = await readRoundState(frame);
    clicks.push({
      tile: decision.tile,
      x: round2(point.x),
      y: round2(point.y),
      selectedAfter: afterClick.selected[decision.tile] === true
    });
    clicked.push(decision.tile);
    // Registered here, at the click: the widget replaces a dynamic tile about
    // a second later, so a read taken after the whole pass would already hold
    // the new image and the replacement would never be seen.
    const afterTile = await readTileState(frame, decision.tile).catch(() => null);
    if (afterTile?.dynamicSelected) {
      tracked.push({ tile: decision.tile, src: pre.tileSrcs[decision.tile] ?? '' });
      await resetDynamicTile(frame, decision.tile).catch(() => {});
    }
  }
  // A tile the model asked for that is not selected afterwards was cleared by
  // the widget or the click never registered. One more click is the repair,
  // bounded to a single attempt per tile.
  for (const decision of toClick) {
    if (!decision.click) continue;
    // A dynamic tile reads unselected by design: its class is reset so the next
    // click selects it instead of toggling it off.
    if (tracked.some((t) => t.tile === decision.tile)) continue;
    const now = await readRoundState(frame).catch(() => null);
    if (!now || now.selected[decision.tile] === true) continue;
    const box = (await tileBoxes(frame)).find((b) => b.index === decision.tile);
    if (!box) continue;
    const point = await humanClickBox(page, box, pace);
    await pacedDelay(180, 420, pace);
    const afterRepair = await readRoundState(frame).catch(() => null);
    clicks.push({
      tile: decision.tile,
      x: round2(point.x),
      y: round2(point.y),
      selectedAfter: afterRepair?.selected[decision.tile] === true
    });
    const left = leftSelected.indexOf(decision.tile);
    if (left >= 0) leftSelected.splice(left, 1);
    if (!clicked.includes(decision.tile)) clicked.push(decision.tile);
    const afterTile = await readTileState(frame, decision.tile).catch(() => null);
    if (afterTile?.dynamicSelected && !tracked.some((t) => t.tile === decision.tile)) {
      tracked.push({ tile: decision.tile, src: pre.tileSrcs[decision.tile] ?? '' });
      await resetDynamicTile(frame, decision.tile).catch(() => {});
    }
  }
  await pacedDelay(400, 900, pace);
  const afterClicks = await readRoundState(frame);

  return {
    boxes,
    afterClicks,
    preSrcs: pre.tileSrcs,
    tracked,
    uncertain,
    pass: {
      pass,
      target,
      imageHash,
      imageSource,
      imageSize,
      selectedBefore: selectedBefore.slice(),
      decisions: solved.decisions.map((d) => ({
        tile: d.tile,
        p: Number(d.p.toFixed(4)),
        click: d.click,
        source: d.source
      })),
      clicked,
      clicks,
      leftSelected,
      selectedAfterClicks: afterClicks.selected.slice(),
      band: solved.band,
      requests: solved.requests,
      usage: solved.usage,
      solveMs: solved.latencyMs,
      kind: 'grid',
      tile: null,
      replaced: null,
      replaceWaitMs: null
    }
  };
}

// Runs the whole solve. The returned token, when there is one, is the widget's
// response token; it is never written anywhere by this module.
export async function solveChallenge(options: SolveOptions): Promise<SolveResult> {
  const started = Date.now();
  options.progress?.phase('solving');
  const maxRounds = options.maxRounds ?? config.maxRounds;
  const ackTimeout = options.verifyWaitMs ?? config.verifyWaitMs;
  const pace = options.pace ?? config.pace;
  const rounds: SolveRound[] = [];
  let requests = 0;
  let usage = emptyUsage();
  let outcome: SolveOutcome = 'error';
  let token: string | undefined;
  let stalled = false;
  let multicaptchaReloads = 0;
  let tokenLost = false;
  const watch = watchWidget(options.page);

  try {
    await clickCheckbox(options.page);

    // The widget's first move: a token, or a challenge grid.
    // Generous: through a slow proxy the challenge frame took 10 s to load.
    const firstDeadline = Date.now() + 30_000;
    let challengeUp = false;
    while (Date.now() < firstDeadline && !challengeUp) {
      if (await isSolved(options.page)) {
        const value = await readToken(options.page);
        outcome = 'pass_no_challenge';
        if (value) token = value;
        return { outcome, token, rounds, requests, usage, latencyMs: Date.now() - started };
      }
      const candidate = bframe(options.page);
      if (candidate && !isFrameDetached(candidate)) {
        const state = await readChallenge(candidate).catch(() => null);
        if (state && state.hasTable && state.tileCount > 0) challengeUp = true;
      }
      if (!challengeUp) await randomDelay(200, 300);
    }

    if (!challengeUp) {
      // The challenge iframe appears a moment after the checkbox click.
      await options.page.waitForFunction(
        () => {
          const el = document.querySelector('iframe[title^="recaptcha challenge"]');
          return !!el && el.getBoundingClientRect().width > 50;
        },
        { timeout: 25_000 }
      );
      await pacedDelay(400, 700, pace);
    }

    for (let round = 1; round <= maxRounds; round++) {
      if (options.signal?.aborted) {
        outcome = 'cancelled';
        break;
      }
      options.progress?.round(round, maxRounds);
      const frame = bframe(options.page);
      if (!frame || isFrameDetached(frame)) {
        outcome = 'no_grid';
        break;
      }
      const state = await readChallenge(frame);
      if (!state.hasTable || state.tileCount === 0) {
        outcome = 'no_grid';
        break;
      }
      if (isBlocked(state.bodyText)) {
        outcome = 'blocked';
        break;
      }

      const grid = gridFor(state.tileCount);
      await watch.idle();
      const widget = watch.meta;
      const dynamic = widget?.challengeType
        ? widget.challengeType === 'dynamic'
        : isDynamicChallenge(state.target, state.tileCount);
      // A 4x4 "squares" round asks for every square holding part of an object,
      // which is a region question. Without an explicit method the round picks
      // the variant's default: config.method4x4, boxes by default.
      // Decisions v1 answers one box per question and the chat format none,
      // so boxes falls back to positional there.
      const default4x4 = config.method4x4 === 'boxes' && (!isLiquidApi() || isChatApi()) ? 'positional' : config.method4x4;
      const roundMethod = options.method ?? (grid === '4x4' ? default4x4 : config.modelMethod);

      const passes: RoundPass[] = [];
      const presses: PressRecord[] = [];
      const allClicks: RoundClick[] = [];
      const allClicked: number[] = [];
      const allLeftSelected: number[] = [];
      let roundRequests = 0;
      let roundUsage = emptyUsage();
      let roundSolveMs = 0;
      let lastDecisions: RoundDecision[] = [];
      let lastBand: RoundPass['band'] = { low: 0, high: 0, inBand: [], reasked: [] };
      let lastBoxes: TileBox[] = [];
      let beforeVerify: RoundBeforeVerify | null = null;
      let afterVerify: RoundAfterVerify | null = null;
      let capReached = false;
      let pressCount = 0;
      let pressed = false;

      const addPass = (result: PassResult): void => {
        passes.push(result.pass);
        allClicks.push(...result.pass.clicks);
        allClicked.push(...result.pass.clicked);
        allLeftSelected.push(...result.pass.leftSelected);
        roundRequests += result.pass.requests;
        roundUsage = addUsage(roundUsage, result.pass.usage);
        roundSolveMs += result.pass.solveMs;
        requests += result.pass.requests;
        usage = addUsage(usage, result.pass.usage);
        lastDecisions = result.pass.decisions;
        lastBand = result.pass.band;
        lastBoxes = result.boxes;
      };

      let reload: SolveRound['reload'];
      const pushRound = (): void => {
        rounds.push({
          round,
          target: state.target,
          grid,
          tileCount: state.tileCount,
          decisions: lastDecisions,
          selectedBefore: state.selected.slice(),
          clicks: allClicks,
          clicked: allClicked,
          leftSelected: allLeftSelected,
          band: lastBand,
          requests: roundRequests,
          usage: roundUsage,
          solveMs: roundSolveMs,
          beforeVerify,
          afterVerify,
          dynamic,
          widget,
          passes,
          presses,
          capReached,
          gridNotReady: false,
          ...(reload ? { reload } : {})
        });
      };

      // ---- a 4x4 sequence: measured 0/6 accepted, so take a fresh challenge ----
      // At most MULTICAPTCHA_RELOADS times: a session Google keeps serving
      // sequences to would otherwise spend every round reloading and never
      // ask the model anything (3 of 8 failures on 2026-12-19).
      if (
        config.reloadMulticaptcha &&
        widget?.challengeType === 'multicaptcha' &&
        multicaptchaReloads < MULTICAPTCHA_RELOADS
      ) {
        multicaptchaReloads += 1;
        await watch.idle();
        if (options.screenshotsDir && watch.grid) {
          // Kept for labelling even though it is not answered.
          await saveRaw(options.screenshotsDir, 'r' + round + '-grid', watch.grid, {
            round,
            kind: 'grid',
            tile: null,
            pass: 1,
            objectIds: widget.objectIds,
            challengeType: widget.challengeType,
            target: state.target,
            decisions: [],
            p: null,
            clicked: []
          });
        }
        const ok = await pressReload(options.page, frame, pace, ackTimeout);
        reload = { reason: 'reload_multicaptcha', tiles: [], acked: ok };
        pushRound();
        if (!ok) {
          stalled = true;
          outcome = 'rounds_exhausted';
          break;
        }
        await pacedDelay(600, 1000, pace);
        continue;
      }

      // ---- the grid pass: answer the whole grid at once ----
      const first = await runGridPass({
        page: options.page,
        frame,
        grid,
        target: state.target,
        method: roundMethod,
        round,
        pass: 1,
        selectedBefore: state.selected.slice(),
        screenshotsDir: options.screenshotsDir,
        pace
      });
      addPass(first);
      await watch.idle();
      if (options.screenshotsDir && watch.grid) {
        await saveRaw(options.screenshotsDir, 'r' + round + '-grid', watch.grid, {
          round,
          kind: 'grid',
          tile: null,
          pass: 1,
          objectIds: widget?.objectIds ?? [],
          challengeType: widget?.challengeType ?? null,
          target: state.target,
          decisions: first.pass.decisions,
          p: null,
          clicked: first.pass.clicked
        });
      }

      // ---- too close to call: a fresh challenge beats a guess ----
      if (first.uncertain.length > 0) {
        const ok = await pressReload(options.page, frame, pace, ackTimeout);
        reload = { reason: 'reload_uncertain', tiles: first.uncertain, acked: ok };
        pushRound();
        if (!ok) {
          stalled = true;
          outcome = 'rounds_exhausted';
          break;
        }
        await pacedDelay(600, 1000, pace);
        continue;
      }

      // ---- the dynamic loop: answer every tile the widget replaces ----
      // A tile the widget marked as dynamic when it was clicked is tracked by
      // the image it had then. When that url changes the new image is fetched
      // and answered on its own, and a tile that was clicked again stays
      // tracked until its image stops changing. The loop ends when nothing is
      // waiting for a replacement; the cap is a safety net.
      const pending = new Map<number, string>();
      for (const entry of first.tracked) pending.set(entry.tile, entry.src);

      const dynamicDeadline = Date.now() + config.maxDynamicPasses * 10_000;
      while (pending.size > 0) {
        if (options.signal?.aborted) break;
        if (Date.now() > dynamicDeadline) {
          capReached = true;
          break;
        }
        await randomDelay(200, 300);
        if (isFrameDetached(frame)) break;
        const current = await readTileStates(frame).catch(() => []);
        const replaced = replacedTiles(pending, current);
        for (const tile of replaced) pending.delete(tile.index);
        await watch.idle();
        // Every replaced tile is answered at once; only the clicks below stay
        // one at a time. The image is the payload the widget already
        // downloaded; a second download through the proxy cost ~2 s a tile.
        const answers = await Promise.all(
          replaced.map(async (tile) => {
            try {
              const seen = watch.images.get(resolveTileUrl(tile.src, frame.url()));
              const { image, source } = seen
                ? { image: seen, source: 'payload' as const }
                : await fetchTileImage(options.page, frame, tile.index, tile.src);
              const answered = await solveTileImage({ image, target: state.target });
              return { tile, tileImage: image, tileSource: source as RoundPass['imageSource'], answered };
            } catch {
              // An image we cannot fetch or answer is dropped from the loop; the
              // next press is what tells us whether that mattered.
              return null;
            }
          })
        );
        for (const result of answers) {
          if (!result) continue;
          const { tile, tileImage, tileSource, answered } = result;
          if (options.screenshotsDir && tileImage) {
            const overlay = await renderDecisionOverlay({
              image: tileImage,
              cells: 1,
              decisions: [
                {
                  tile: tile.index,
                  row: 0,
                  col: 0,
                  p: answered.p,
                  pMethod: answered.p,
                  click: answered.p >= config.threshold,
                  source: 'perTile'
                }
              ],
              caption: 'tile ' + tile.index + ' · ' + state.target
            }).catch(() => null);
            if (overlay) {
              const overlayPath =
                options.screenshotsDir + '/tile-round' + round + '-' + tile.index + '-pass' + (passes.length + 1) + '-overlay.png';
              await writeFile(overlayPath, overlay).catch(() => {});
            }
          }
          roundRequests += answered.requests;
          roundUsage = addUsage(roundUsage, answered.usage);
          roundSolveMs += answered.latencyMs;
          requests += answered.requests;
          usage = addUsage(usage, answered.usage);
          const click = answered.p >= config.threshold;
          if (options.screenshotsDir && tileImage) {
            await saveRaw(options.screenshotsDir, 'r' + round + '-t' + tile.index + '-p' + (passes.length + 1), tileImage, {
              round,
              kind: 'tile',
              tile: tile.index,
              pass: passes.length + 1,
              objectIds: widget?.objectIds ?? [],
              challengeType: widget?.challengeType ?? null,
              target: state.target,
              decisions: null,
              p: Number(answered.p.toFixed(4)),
              clicked: click
            });
          }
          passes.push({
            pass: passes.length + 1,
            target: state.target,
            imageHash: hashImageSrc(tile.src),
            imageSource: tileSource,
            imageSize: null,
            selectedBefore: [],
            decisions: [{ tile: tile.index, p: Number(answered.p.toFixed(4)), click, source: 'perTile' }],
            clicked: [],
            clicks: [],
            leftSelected: [],
            selectedAfterClicks: [],
            band: { low: config.modelBandLow, high: config.modelBandHigh, inBand: [], reasked: [] },
            requests: answered.requests,
            usage: answered.usage,
            solveMs: answered.latencyMs,
            kind: 'tile',
            tile: tile.index,
            replaced: true,
            replaceWaitMs: null
          });
          if (!click) continue;
          const box = (await tileBoxes(frame)).find((b) => b.index === tile.index);
          if (!box) continue;
          const point = await humanClickBox(options.page, box, pace);
          await pacedDelay(180, 420, pace);
          allClicks.push({
            tile: tile.index,
            x: round2(point.x),
            y: round2(point.y),
            selectedAfter: true
          });
          allClicked.push(tile.index);
          // Read the class before the reset clears it. Only a tile the widget
          // marked dynamic will be replaced again; once replacements run out
          // the click is a normal selection and waiting on it would only burn
          // the deadline.
          const afterTile = await readTileState(frame, tile.index).catch(() => null);
          if (afterTile?.dynamicSelected) {
            pending.set(tile.index, tile.src);
            await resetDynamicTile(frame, tile.index).catch(() => {});
          }
        }
      }

      if (options.signal?.aborted) {
        pushRound();
        outcome = 'cancelled';
        break;
      }

      // ---- the press, bound to the widget's own response ----
      const before = await readRoundState(frame).catch(() => null);
      if (before) {
        const currentBoxes = await tileBoxes(frame);
        beforeVerify = {
          verifyLabel: before.verifyLabel,
          verifyDisabled: before.verifyDisabled,
          selected: before.selected,
          selectedCount: before.selected.filter(Boolean).length,
          tableClass: before.tableClass,
          imageHash: hashImageSrc(before.imageSrc),
          boxesMaxDeltaPx: boxesMaxDeltaPx(lastBoxes, currentBoxes)
        };
      }
      const kind = buttonKind(before?.verifyLabel ?? null);
      const isAdvance = kind === 'next' || kind === 'skip';
      // The last step of a sequence submits on SKIP/NEXT too, so an advance
      // press is acked by either the next image or the server's verdict.
      const ackPattern = isAdvance ? ADVANCE_ACK : SUBMIT_ACK;

      watch.verdict = null;
      let acked = false;
      let attempts = 0;
      let pressMethod: 'mouse' | 'dom' | null = null;
      let unackedSnapshot: unknown = null;
      while (!acked && attempts < 3) {
        attempts += 1;
        if (attempts === 3) {
          // A third press only when the widget asked to see the new images
          // first: give the fade-in time to finish, then press again.
          const shown = await readWidgetSnapshot(frame).catch(() => null);
          if (!shown || !waitForNewImages(shown.errors)) break;
          await randomDelay(1500, 2000);
        }
        // The first press is a humanised mouse click. A widget that ignores it
        // gets a click in the DOM, which is what reaches its handler.
        const method = attempts === 1 ? 'mouse' : 'dom';
        const target = await verifyBox(frame);
        const result = await clickWithAck(
          options.page,
          async () => {
            if (method === 'dom') {
              await pressButtonDom(frame);
            } else if (target) {
              await humanClickBox(options.page, target, pace);
            }
          },
          ackPattern,
          ackTimeout
        );
        acked = result.acked;
        if (acked) {
          pressCount += 1;
          pressed = true;
          pressMethod = method;
        }
      }

      if (!acked) {
        // What the widget looked like when it ignored the press.
        const snapshot = await readWidgetSnapshot(frame).catch(() => null);
        unackedSnapshot = snapshot;
        // An unanswered press is not the end of the attempt while the widget
        // still answers a reload. A dynamic grid with too few tiles is refused
        // on the page ("Please select all matching images."), a press during a
        // fade-in can be refused ("Please also check the new images."), and
        // some presses are dropped silently. Answering the same grid again
        // repeats the miss, so take a fresh challenge; only a reload that is
        // ignored too ends the attempt as stalled.
        {
          const rejected = !!snapshot && localRejection(snapshot.errors);
          presses.push({
            snapshot,
            press: pressCount + 1,
            label: before?.verifyLabel ?? null,
            selectedBefore: beforeVerify?.selectedCount ?? 0,
            clickedSinceLastPress: allClicked.length,
            outcome: rejected ? 'rejection' : 'unknown',
            signal: null,
            pressMethod: 'mouse',
            errors: snapshot?.errors ?? [],
            targetAfter: null,
            imageHashBefore: beforeVerify?.imageHash ?? null,
            imageHashAfter: null,
            serverVerdict: null,
            verdictSource: 'dom'
          });
          const ok = await pressReload(options.page, frame, pace, ackTimeout);
          reload = { reason: rejected ? 'reload_select_more' : 'reload_unanswered', tiles: [], acked: ok };
          pushRound();
          if (!ok) {
            stalled = true;
            outcome = 'rounds_exhausted';
            break;
          }
          await pacedDelay(600, 1000, pace);
          continue;
        }
      }

      // ---- the verdict, read from named states on a short poll ----
      const verdictDeadline = Date.now() + 15_000;
      let verdict: 'solved' | 'rejection' | 'continuation' | 'sequence-advance' | 'blocked' | 'gone' | 'unknown' =
        'unknown';
      let signal: 'anchor' | 'gone' | null = null;
      let afterState: RoundState | null = null;
      // The server's own verdict wins when it was read. A rejection still
      // yields to the page when it says the same challenge wants more images.
      let serverVerdict: 0 | 1 | null = null;
      let rejectedAt = 0;
      while (Date.now() < verdictDeadline) {
        // Reset before the press, so a verdict here came from this press.
        await watch.idle();
        serverVerdict = watch.verdict;
        if (serverVerdict === 1) {
          verdict = 'solved';
          break;
        }
        if (serverVerdict === 0) {
          rejectedAt ||= Date.now();
          // Give the page a moment to show "also check the new images".
          if (Date.now() - rejectedAt > 2000) {
            verdict = 'rejection';
            break;
          }
        }
        // Only the widget's own verdict counts: the anchor has to come back
        // checked. A token in the response body is not a verdict, and a frame
        // that disappeared is not one either.
        if (serverVerdict !== 0 && (await isSolved(options.page))) {
          verdict = 'solved';
          signal = 'anchor';
          break;
        }
        const current = bframe(options.page);
        if (!current || isFrameDetached(current)) {
          verdict = 'gone';
          signal = 'gone';
          break;
        }
        const read = await readRoundState(current).catch(() => null);
        if (!read) {
          await randomDelay(200, 300);
          continue;
        }
        afterState = read;
        if (isBlocked(read.bodyText)) {
          verdict = 'blocked';
          break;
        }
        const evidence: PressEvidence = {
          framePresent: true,
          errors: read.errors,
          targetBefore: state.target,
          targetAfter: read.target,
          imageHashBefore: beforeVerify?.imageHash ?? null,
          imageHashAfter: hashImageSrc(read.imageSrc)
        };
        const classified = classifyPress(evidence);
        if (classified === 'rejection' || classified === 'continuation') {
          verdict = classified;
          break;
        }
        if (isAdvance) {
          // The next image of the sequence arrived: that is the answer.
          verdict = 'sequence-advance';
          break;
        }
        await randomDelay(200, 300);
      }

      if (afterState) {
        afterVerify = {
          errors: afterState.errors,
          verifyLabel: afterState.verifyLabel,
          tileCount: afterState.tileCount,
          selectedCount: afterState.selected.filter(Boolean).length,
          target: afterState.target,
          bodyText: afterState.bodyText.slice(0, 220),
          tableClass: afterState.tableClass,
          imageHash: hashImageSrc(afterState.imageSrc)
        };
      }

      presses.push({
        press: pressCount,
        label: before?.verifyLabel ?? null,
        selectedBefore: beforeVerify?.selectedCount ?? 0,
        clickedSinceLastPress: allClicked.length,
        outcome: verdict === 'gone' ? 'unknown' : verdict,
        signal,
        pressMethod,
        errors: afterState ? afterState.errors : [],
        targetAfter: afterState ? afterState.target : null,
        imageHashBefore: beforeVerify?.imageHash ?? null,
        imageHashAfter: afterState ? hashImageSrc(afterState.imageSrc) : null,
        serverVerdict,
        verdictSource: serverVerdict !== null ? 'server' : 'dom'
      });


      // "Also check the new images": drop the challenge for a fresh one.
      let reloadStalled = false;
      if (verdict === 'continuation') {
        const current = bframe(options.page);
        const ok = !!current && !isFrameDetached(current) && (await pressReload(options.page, current, pace, ackTimeout));
        reload = { reason: 'reload_continuation', tiles: [], acked: ok };
        reloadStalled = !ok;
      }
      pushRound();
      if (reloadStalled) {
        stalled = true;
        outcome = 'rounds_exhausted';
        break;
      }

      if (verdict === 'solved') {
        // The widget writes the token into the textarea after the anchor comes
        // back checked, so the value is polled instead of read once.
        const value = await readTokenBounded(options.page, TOKEN_WAIT_MS);
        if (value) {
          token = value;
          outcome = 'token';
        } else {
          // The widget said solved but no token reached the page: the token was
          // lost, not the answer rejected.
          outcome = 'error';
          tokenLost = true;
        }
        break;
      }
      if (verdict === 'blocked') {
        outcome = 'blocked';
        break;
      }

      // A rejection, a reloaded continuation, a vanished frame and an unanswered press
      // all leave the challenge to the widget: the next round reads whatever it
      // shows now.
      await pacedDelay(600, 1000, pace);
    }

    if (outcome === 'error' && !stalled && !tokenLost) outcome = 'rounds_exhausted';
  } catch (err) {
    const result: SolveResult = {
      outcome: 'error',
      rounds,
      requests,
      usage,
      latencyMs: Date.now() - started
    };
    result.error = (err instanceof Error ? err.message : String(err)).slice(0, 200);
    return result;
  } finally {
    // The session belongs to the caller; only the response listener is ours.
    watch.dispose();
  }

  return { outcome, token, rounds, requests, usage, latencyMs: Date.now() - started, stalled, tokenLost };
}
