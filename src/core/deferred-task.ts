import {
  type ChunkEvent,
  type ChunkMachineState,
  type ChunkStatus,
  initialChunkState,
  isTerminal,
  transition,
} from './chunk-machine.js';
import { createDiagnostics, isDevelopment } from './diagnostics.js';
import { callIsolated, notifyAll, reportUncaught } from './listeners.js';
import { createPacer, normalizePaintIntervalMs } from './pacer.js';
import {
  type YieldStrategy,
  normalizeBatchSize,
  normalizeTimeSliceMs,
  now,
  resolveInputPending,
} from './scheduler.js';

/**
 * A generator is how you tell `createDeferredTask` where it's safe to yield
 * — arbitrary heavy work (a multi-phase algorithm, a big canvas render)
 * doesn't have a natural "array of items" shape the way `createChunkScheduler`
 * expects, so instead you mark checkpoints yourself:
 *
 * ```ts
 * function* renderFrames(frameCount: number) {
 *   for (let i = 0; i < frameCount; i++) {
 *     renderOneExpensiveFrame(i);
 *     yield; // "it's safe to pause here if we're over budget"
 *   }
 *   return frameCount;
 * }
 * ```
 *
 * Everything between two `yield`s runs as one uninterruptible synchronous
 * segment — put them wherever your function can safely stop, the same way
 * you'd think about chunk boundaries by hand, just without writing the
 * scheduling code yourself.
 */
export type DeferredGenerator<T> = Generator<void, T, void>;

export interface DeferredTaskOptions<T> {
  readonly task: () => DeferredGenerator<T>;
  /** Max ms of uninterrupted work before yielding. Default 5. */
  readonly timeSliceMs?: number;
  /**
   * A name for this task, used only while developing: it names the task's
   * track in the Chrome DevTools Performance panel and prefixes its
   * development warnings, so with several tasks running you can tell them
   * apart. Compiled out of production builds along with the rest of the
   * development tooling, so it is never sent anywhere or kept at runtime.
   */
  readonly label?: string;
  /**
   * How long, in ms, the task may keep resuming ahead of rendering and of
   * the rest of the page. Default
   * 33; `Infinity` turns it off, `0` makes every yield an ordinary task. See
   * the identical option on `createChunkScheduler`.
   */
  readonly paintIntervalMs?: number;
  /**
   * Segments (the code between two `yield`s) to run between clock checks.
   * Default 1, which bounds a slice at one segment.
   *
   * Reading the clock costs around 300ns in a browser, so a generator that
   * yields after a few nanoseconds of work spends most of its time asking
   * the time. Raising this amortizes that — at the cost of checking the
   * clock, pause and cancel only at batch boundaries, so a slice can run up
   * to `batchSize` segments past its budget.
   */
  readonly batchSize?: number;
  readonly signal?: AbortSignal;
  /** Testing-only: forces a specific yield strategy instead of auto-detecting one. */
  readonly yieldStrategy?: YieldStrategy;
  /**
   * Called every time a segment-batch ends and the task is about to yield,
   * with how long that slice ran and how many segments are done so far.
   * Ships in the production build — see the identical option on
   * `createChunkScheduler` for why. If it throws, the error is reported as
   * uncaught and the task carries on.
   */
  readonly onSlice?: (durationMs: number, segmentsDone: number) => void;
  /**
   * Called right after each yield resolves and work is about to resume.
   * Pairs with `onSlice`, and is isolated from the task the same way.
   */
  readonly onYield?: () => void;
}

/** Fields every status shares — just `reason`, since `error` and `value` differ by status. */
interface DeferredResultShared {
  /**
   * The `AbortSignal`'s `reason`, present only when this cancellation came
   * from that signal aborting rather than a direct `cancel()` call.
   */
  readonly reason?: unknown;
}

/**
 * Discriminated on `status`: narrowing to `'done'` narrows `value` to `T`
 * itself, not `T | undefined` — including when `T` allows `undefined`, a
 * generator genuinely returning it is still a value, distinct from "no
 * value yet". Narrowing to `'error'` narrows `error` to defined instead.
 */
export type DeferredTaskResult<T> = DeferredResultShared &
  (
    | { readonly status: 'done'; readonly value: T; readonly error?: undefined }
    | {
        readonly status: 'cancelled';
        readonly value?: undefined;
        readonly error?: undefined;
      }
    | { readonly status: 'error'; readonly value?: undefined; readonly error: unknown }
  );

/**
 * Same discrimination as `DeferredTaskResult`, plus the non-terminal
 * statuses a live snapshot can still be in, where neither `value` nor
 * `error` exists yet.
 */
export type DeferredTaskSnapshot<T = unknown> = DeferredResultShared &
  (
    | {
        readonly status: 'idle' | 'processing' | 'paused';
        readonly value?: undefined;
        readonly error?: undefined;
      }
    | { readonly status: 'done'; readonly value: T; readonly error?: undefined }
    | {
        readonly status: 'cancelled';
        readonly value?: undefined;
        readonly error?: undefined;
      }
    | { readonly status: 'error'; readonly value?: undefined; readonly error: unknown }
  );

export interface DeferredTask<T> {
  start(): void;
  pause(): void;
  resume(): void;
  cancel(): void;
  getSnapshot(): DeferredTaskSnapshot<T>;
  /** The returned value once the task has settled with `done` — `undefined` otherwise. */
  getValue(): T | undefined;
  subscribe(listener: () => void): () => void;
  readonly settled: Promise<DeferredTaskResult<T>>;
}

/**
 * The generator-driven sibling of `createChunkScheduler`, for heavy work
 * that isn't shaped like "one function applied to each item of an array".
 * Same state machine, same yield primitives, same one-shot-instance
 * contract — see that file's doc comment for the reasoning, which applies
 * here unchanged.
 */
export function createDeferredTask<T>(options: DeferredTaskOptions<T>): DeferredTask<T> {
  const { task, signal, yieldStrategy, onSlice, onYield } = options;
  const timeSliceMs = normalizeTimeSliceMs(options.timeSliceMs);
  const paintIntervalMs = normalizePaintIntervalMs(options.paintIntervalMs);
  const batchSize = normalizeBatchSize(options.batchSize);
  // Resolved once per task rather than per segment; see chunk-scheduler.ts.
  const inputPending = resolveInputPending();
  const diagnostics = createDiagnostics('segment', batchSize, options.label);

  let machineState: ChunkMachineState = initialChunkState;
  let loopStarted = false;
  let settledFlag = false;
  let settledValue: T | undefined;
  // Separate from `settledValue !== undefined` below: a generator whose `T`
  // allows `undefined` can genuinely return it, and that's still a value —
  // conflating "returned undefined" with "hasn't returned yet" is exactly
  // the bug this flag exists to avoid.
  let hasSettledValue = false;
  let cancelReason: unknown;

  // Built on demand, and only when something has actually changed.
  // useSyncExternalStore requires repeated calls between notifications to
  // return the *same* reference; a fresh object literal on every call (as
  // this used to be) reads as "changed every render" and sends React into
  // an infinite re-render loop. Mirrors chunk-scheduler.ts exactly.
  // Wide `status` at construction time, so this can't be checked
  // structurally against the discriminated union — true regardless: a
  // fresh task starts idle, before anything could have published a value.
  let snapshot = { status: machineState.status } as DeferredTaskSnapshot<T>;
  let snapshotStale = false;

  const listeners = new Set<() => void>();

  let settleFn!: (result: DeferredTaskResult<T>) => void;
  const settledPromise = new Promise<DeferredTaskResult<T>>((resolve) => {
    settleFn = resolve;
  });

  let pauseResolve: (() => void) | undefined;
  let pausePromise: Promise<void> | undefined;

  function waitForWake(): Promise<void> {
    pausePromise ??= new Promise((resolve) => {
      pauseResolve = resolve;
    });
    return pausePromise;
  }

  function openGate(): void {
    pauseResolve?.();
    pauseResolve = undefined;
    pausePromise = undefined;
  }

  function notify(): void {
    notifyAll(listeners);
  }

  function getSnapshot(): DeferredTaskSnapshot<T> {
    if (snapshotStale) {
      snapshotStale = false;
      // Same invariant as the constructor above: `value`/`error` are only
      // ever populated together with a terminal `status`, enforced by this
      // function's own call order rather than visible to the checker here.
      snapshot = {
        status: machineState.status,
        ...(machineState.error !== undefined ? { error: machineState.error } : {}),
        ...(hasSettledValue ? { value: settledValue } : {}),
        ...(cancelReason !== undefined ? { reason: cancelReason } : {}),
      } as DeferredTaskSnapshot<T>;
    }
    return snapshot;
  }

  function dispatch(event: ChunkEvent): { changed: boolean } {
    const next = transition(machineState, event);
    const changed = next !== machineState;
    if (changed) {
      machineState = next;
      snapshotStale = true;
      notify();
    }
    return { changed };
  }

  function settle(result: DeferredTaskResult<T>): void {
    // Structurally unreachable, not merely untested — see the identical
    // guard in chunk-scheduler.ts's settle() for the full invariant: the
    // only caller, finish(), is reached from exactly one of two mutually
    // exclusive, `loopStarted`-gated paths per instance, so there is never
    // a second call left to make once this instance has settled once.
    // Kept as defense-in-depth against a future refactor breaking that.
    /* v8 ignore next */
    if (settledFlag) return;
    settledFlag = true;
    if (isDevelopment) diagnostics.finished(now(), result.status);
    detachSignal();
    settleFn(result);
  }

  /**
   * Publishes the returned value before the terminal status is announced,
   * so the notification that reports `done` already carries it.
   */
  function publishValue(resolvedValue: T | undefined): void {
    settledValue = resolvedValue;
    hasSettledValue = true;
    snapshotStale = true;
  }

  function settleWith(
    status: 'done' | 'cancelled' | 'error',
    resolvedValue?: T,
    error?: unknown,
  ): void {
    if (status === 'done') {
      // Always include `value`, even when `resolvedValue` is `undefined`:
      // that's still a real returned value (see `hasSettledValue` above),
      // and the discriminated union's `'done'` branch requires the key
      // present — invisible to the checker since `resolvedValue`'s static
      // type is `T | undefined` regardless of which case this actually is.
      settle({ status, value: resolvedValue } as DeferredTaskResult<T>);
      return;
    }
    if (status === 'error') {
      settle({ status, error });
      return;
    }
    settle({ status, ...(cancelReason !== undefined ? { reason: cancelReason } : {}) });
  }

  /**
   * Settling as cancelled, for both places that can do it. The CANCEL
   * transition was announced earlier, so this notifies again now that the
   * task has actually settled.
   */
  function finishCancelled(): void {
    settleWith('cancelled');
    notify();
  }

  function settleIfNeverStarted(): void {
    const { status } = machineState;
    if (loopStarted || !isTerminal(status)) return;
    loopStarted = true;
    // 'cancelled' is the only status reachable here: 'done' and 'error'
    // both require the loop to have run, and that sets `loopStarted`,
    // which short-circuits this function above.
    finishCancelled();
  }

  function handleAbort(): void {
    cancelReason = signal?.reason;
    cancel();
  }

  function detachSignal(): void {
    signal?.removeEventListener('abort', handleAbort);
  }

  if (signal?.aborted) {
    cancelReason = signal.reason;
    dispatch({ type: 'CANCEL' });
  } else {
    signal?.addEventListener('abort', handleAbort);
  }

  async function runLoop(): Promise<void> {
    const pacer = createPacer(paintIntervalMs, yieldStrategy);
    let segment = 0;
    // Created lazily, just before the first segment runs — inside the try,
    // after the first yield. A `task` that does its own synchronous setup
    // before returning the generator then runs that after the paint too,
    // and not at all if the task is cancelled first; and one that throws
    // ends the task as an error. (It used to be called up here, outside the
    // try: a throwing factory left the task processing forever, with
    // `settled` never resolving.)
    let generator: DeferredGenerator<T> | undefined;

    // `step` always holds the result of the *last* generator.next() call —
    // including, on an early break below, a stale not-done step from before
    // that break, which the post-loop checks account for explicitly.
    let step: IteratorResult<void, T> = { done: false, value: undefined };
    try {
      // Yield before the first segment — see the same step in
      // createChunkScheduler's loop for why.
      await pacer.yield();
      let sliceStartedAt = now();
      if (isDevelopment) diagnostics.resumed(sliceStartedAt, segment);

      for (;;) {
        // Captured once per iteration and compared via this local, not via
        // repeated `machineState.status` property reads — narrowing a
        // direct property access to a literal here would otherwise survive
        // (in TS's eyes) across the `await` below, even though the whole
        // point of that await is that `machineState` can change out from
        // under us while it's pending.
        const status: ChunkStatus = machineState.status;
        if (status === 'cancelled') {
          generator?.return(undefined as unknown as T);
          break;
        }

        if (status === 'paused') {
          await waitForWake();
          // Woken by resume() — usually from a click, whose frame should
          // paint before the work does — or by cancel(). Yield once either
          // way; see the same step in createChunkScheduler's loop.
          await pacer.yield();
          sliceStartedAt = now();
          if (isDevelopment) diagnostics.resumed(sliceStartedAt, segment);
          // Don't fall through to generator.next() just because the gate
          // opened — re-enter the loop and read machineState.status fresh.
          // A resume() can be undone by a *reentrant* pause() triggered
          // synchronously from a subscriber's own notification (resume()
          // dispatches, notify() runs listeners synchronously, a listener
          // calls pause() before resume() returns) — so waking from one
          // gate is not proof we're actually clear to proceed. Looping
          // back here is what lets the top-of-loop checks see that and
          // either re-block on a fresh gate (status is paused again) or
          // notice cancellation, instead of blindly running one more
          // generator step first.
          continue;
        }

        if (generator === undefined) {
          generator = task();
          // The factory is the caller's code: it may have paused or
          // cancelled this very task. Back to the top, so neither lets a
          // segment run.
          continue;
        }

        // The cancellation check above MUST run before this call, not
        // after: calling the generator is where its actual (synchronous)
        // work for this segment happens. An earlier draft called
        // generator.next() at the *bottom* of the loop, right after the
        // yieldToMain() await below — so a cancel() landing during that
        // await would still let one more segment's worth of work run
        // before the next loop iteration finally noticed. Checking first,
        // every time, closes that race: nothing the generator does can run
        // once cancellation has been observed.
        // One batch of segments between clock checks. At the default
        // batchSize of 1 this runs exactly one segment, then checks.
        let done = false;
        for (let inBatch = 0; inBatch < batchSize; inBatch++) {
          step = generator.next();
          segment += 1;
          if (step.done) {
            done = true;
            break;
          }
        }
        if (done) break;

        // One clock read per batch, shared by the budget check and the
        // development diagnostics, which compile away in production.
        const checkedAt = now();
        if (isDevelopment) diagnostics.check(checkedAt, segment);

        if (checkedAt - sliceStartedAt >= timeSliceMs || inputPending()) {
          if (isDevelopment) diagnostics.sliceEnded(checkedAt, segment);
          callIsolated(onSlice, checkedAt - sliceStartedAt, segment);
          await pacer.yield();
          // Cancelled during the yield: back to the top, which returns the
          // generator (running its `finally` blocks) — and skips the
          // notification and onYield, which must not run after cancel().
          if (machineState.status === 'cancelled') continue;
          notify();
          sliceStartedAt = now();
          callIsolated(onYield);
          if (isDevelopment) diagnostics.resumed(sliceStartedAt, segment);
        }
      }
    } catch (error) {
      if (machineState.status === 'cancelled') {
        // Cancelled first, then something threw — most often the
        // generator's own `finally` block, run by generator.return() above.
        // The task settles as what its snapshot says; the error is
        // reported rather than lost, unless it is the abort reason itself.
        if (error !== cancelReason) reportUncaught(error);
        finishCancelled();
        return;
      }
      dispatch({ type: 'ERROR', error });
      settleWith('error', undefined, error);
      return;
    } finally {
      pacer.dispose();
    }

    if (machineState.status === 'cancelled') {
      finishCancelled();
      return;
    }

    // step.done is always true by the time we get here: the only ways out
    // of the loop above are the top-of-loop 'cancelled' break (handled by
    // the early return just above, before this line) and the batch loop's
    // own `done` break — so the ": undefined" side of this ternary can't
    // actually run. It stays only because it's what makes TypeScript
    // narrow step.value's type correctly; the real type is kept rather
    // than cast away.
    /* v8 ignore next */
    const returned = step.done ? step.value : undefined;
    publishValue(returned);
    dispatch({ type: 'COMPLETE' });
    settleWith('done', returned);
  }

  function start(): void {
    const { changed } = dispatch({ type: 'START' });
    // Keyed on START having happened, not on the status now — see the same
    // function in createChunkScheduler: a subscriber paused during START's
    // notification still needs a loop to wait at the pause gate.
    if (changed && !loopStarted) {
      loopStarted = true;
      void runLoop();
    }
    settleIfNeverStarted();
  }

  function pause(): void {
    dispatch({ type: 'PAUSE' });
  }

  function resume(): void {
    const { changed } = dispatch({ type: 'RESUME' });
    if (changed) openGate();
  }

  function cancel(): void {
    dispatch({ type: 'CANCEL' });
    openGate();
    settleIfNeverStarted();
  }

  return {
    start,
    pause,
    resume,
    cancel,
    getSnapshot,
    getValue: () => settledValue,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    settled: settledPromise,
  };
}
