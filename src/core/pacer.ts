/**
 * Paint-aware pacing: how a chunked loop yields between slices.
 *
 * `scheduler.yield()` is the best plain yield there is — its continuation
 * resumes ahead of other queued work, and input is handled promptly — but
 * in Chromium "ahead of other queued work" includes rendering. A loop that
 * yields only through it keeps the page from painting until the browser's
 * own starvation guard steps in, about every 100 ms. A click still gets its
 * frame quickly, because Chromium prioritizes rendering after input; it is
 * everything else on screen — a progress bar, a counter, a JavaScript-driven
 * animation — that drops to around 10 frames a second for as long as the
 * work runs.
 *
 * Firefox goes further: its continuations also run ahead of ordinary tasks
 * — timers, network callbacks, messages — even while frames keep painting,
 * so those waited about 100 ms behind a running task, measured in real
 * Firefox 155 (39 ms in Chromium).
 *
 * So a pacer uses that fast yield only while the page has painted recently
 * *and* the loop has made way for ordinary tasks recently, both within
 * `paintIntervalMs`. Otherwise it yields through an ordinary task, which
 * queues behind a frame that is due and behind tasks already waiting,
 * rather than in front of them: they run, then the work resumes.
 *
 * Which ordinary task depends on whether the page is rendering. While it
 * is (a frame within the last 100 ms), a `setTimeout`: Firefox runs
 * `MessageChannel` messages ahead of input, so yielding through them held
 * real clicks for up to ~100 ms, against ~17 ms through timers. When it
 * isn't — a hidden tab, a throttled iframe — nobody is clicking, and
 * timers there are throttled to as little as once a second, so a
 * `MessageChannel` message, which isn't. A forced `yieldStrategy` of
 * `'set-timeout'` or `'message-channel'` is used as given.
 *
 * A fast yield is also never trusted to come back. Firefox 155 was measured
 * leaving one `scheduler.yield()` unresolved for over seven seconds, with
 * rendering stopped, while the page kept a delayed user-blocking
 * `scheduler.postTask()` chain going and the thread sat mostly idle. So each
 * fast yield races a timer of `paintIntervalMs`; if the timer wins, the work
 * resumes anyway and the rest of the task yields through ordinary tasks.
 *
 * It never waits for a frame. Nothing can leave it waiting for one that
 * won't come — a hidden tab, a throttled iframe, a test with faked timers:
 * without frames it simply keeps yielding through ordinary tasks, which is
 * what `yieldToMain()` does in Safari anyway.
 *
 * Frames are counted by keeping one `requestAnimationFrame` callback — the
 * sentinel — pending; it records when the browser rendered. Off the main
 * thread (Node, a worker: no `document`) and with `paintIntervalMs:
 * Infinity`, no callback is ever registered and every yield is the fast one.
 */

import { type YieldStrategy, now, yieldToMain } from './scheduler.js';

/** Default `paintIntervalMs`: about 30 frames a second. */
export const DEFAULT_PAINT_INTERVAL_MS = 33;

/**
 * A page that has rendered a frame within this long is treated as visible
 * and being interacted with; one that hasn't, as hidden or throttled.
 */
const RENDERING_RECENTLY_MS = 100;

export interface Pacer {
  /** Yields to the main thread — behind rendering when a frame is overdue. */
  yield(): Promise<void>;
  /** Cancels the pending frame sentinel. Call once the loop is finished; idempotent. */
  dispose(): void;
}

interface FrameApi {
  readonly request: (callback: () => void) => number;
  readonly cancel: (handle: number) => void;
}

interface FrameGlobals {
  readonly requestAnimationFrame?: unknown;
  readonly cancelAnimationFrame?: unknown;
  readonly document?: unknown;
}

/**
 * The animation-frame API of a main-thread document, or `undefined`. A
 * worker can have `requestAnimationFrame` (for OffscreenCanvas) but has no
 * `document`, and a worker's work never keeps the page from painting, so
 * requiring the document is what keeps workers on the fast path.
 */
function resolveFrameApi(): FrameApi | undefined {
  const { requestAnimationFrame, cancelAnimationFrame, document } =
    globalThis as FrameGlobals;
  if (
    typeof requestAnimationFrame !== 'function' ||
    typeof cancelAnimationFrame !== 'function' ||
    document === undefined
  ) {
    return undefined;
  }
  return {
    // Called through the global each time rather than bound once, so a
    // test (or a polyfill) that replaces the global later is respected.
    request: (callback) =>
      (
        globalThis as unknown as { requestAnimationFrame: (cb: () => void) => number }
      ).requestAnimationFrame(callback),
    cancel: (handle) => {
      (
        globalThis as unknown as { cancelAnimationFrame: (handle: number) => void }
      ).cancelAnimationFrame(handle);
    },
  };
}

/**
 * NaN, a negative number or a non-number fall back to the default.
 * `Infinity` turns pacing off; `0` makes every yield an ordinary task.
 */
export function normalizePaintIntervalMs(value: number | undefined): number {
  // `NaN >= 0` is false, so this one comparison rejects NaN too.
  return typeof value === 'number' && value >= 0 ? value : DEFAULT_PAINT_INTERVAL_MS;
}

function noop(): void {
  // Nothing to release on the fast-only path.
}

export function createPacer(
  paintIntervalMs: number,
  strategy: YieldStrategy | undefined,
): Pacer {
  const fastOptions = strategy === undefined ? undefined : { strategy };
  const fastYield = (): Promise<void> => yieldToMain(fastOptions);

  const frames = paintIntervalMs === Infinity ? undefined : resolveFrameApi();
  if (frames === undefined) return { yield: fastYield, dispose: noop };

  // A task that waits its turn, so a frame that is due renders first:
  // whatever was asked for, minus scheduler.yield(), or else chosen by
  // whether the page is rendering (see the header).
  const forcedOrdinary =
    strategy === 'set-timeout' || strategy === 'message-channel'
      ? { strategy }
      : undefined;
  const timerYield = { strategy: 'set-timeout' } as const;
  const messageYield = { strategy: 'message-channel' } as const;

  // No frame seen yet, so the first yield is an ordinary one. For a task
  // started from a click this changes little — Chromium renders first after
  // input anyway — but a task started any other way no longer jumps ahead
  // of the frame that would show it starting.
  let lastFrameAt = -Infinity;
  let lastOrdinaryYieldAt = -Infinity;
  let framesSeen = 0;
  let sentinel: number | undefined;
  let disposed = false;
  let fastYieldStalled = false;

  /**
   * The fast yield, raced against a timer: whichever comes back first
   * resumes the work. A lost race means this page can strand a
   * `scheduler.yield()` continuation, so the task stops using it.
   */
  function guardedFastYield(): Promise<void> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(watchdog);
        resolve();
      };
      // Only ever fires before `finish`, which clears it: it lost no race.
      const watchdog = setTimeout(() => {
        fastYieldStalled = true;
        finish();
      }, paintIntervalMs);
      void fastYield().then(finish);
    });
  }

  /**
   * Keeps one animation-frame callback pending, so every frame the browser
   * renders is counted. Re-armed lazily, at the next yield, so a paused or
   * finished task leaves nothing ticking.
   */
  function watchForFrames(api: FrameApi): void {
    if (sentinel !== undefined || disposed) return;
    const seenBefore = framesSeen;
    const handle = api.request(() => {
      sentinel = undefined;
      lastFrameAt = now();
      framesSeen += 1;
    });
    // A requestAnimationFrame that calls back synchronously — a common stub
    // in application test suites — has already run the callback by now, and
    // its handle must not be kept as if it were still pending.
    if (framesSeen === seenBefore) sentinel = handle;
  }

  return {
    yield() {
      watchForFrames(frames);
      const at = now();
      if (
        !fastYieldStalled &&
        at - lastFrameAt < paintIntervalMs &&
        at - lastOrdinaryYieldAt < paintIntervalMs
      ) {
        return guardedFastYield();
      }
      lastOrdinaryYieldAt = at;
      return yieldToMain(
        forcedOrdinary ??
          (at - lastFrameAt < RENDERING_RECENTLY_MS ? timerYield : messageYield),
      );
    },
    dispose() {
      disposed = true;
      if (sentinel !== undefined) {
        frames.cancel(sentinel);
        sentinel = undefined;
      }
    },
  };
}
