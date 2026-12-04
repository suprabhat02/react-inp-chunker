import { act, render, renderHook, waitFor } from '@testing-library/react';
import { memo, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { useChunkedTask } from '../../src/react/useChunkedTask.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Burns real wall-clock time. The first item runs only after one yield, so
 * a task of free items is finished long before `waitFor`'s 50 ms poll can
 * catch it in flight; a real per-item cost is what keeps the
 * "mid-processing" tests honest without leaning on start-up timing.
 */
function spin(ms: number): void {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // Deliberately busy: this stands in for real work.
  }
}

/** An identity `processItem` that costs `ms` of real time per item. */
function costly(ms: number): (x: number) => number {
  return (x) => {
    spin(ms);
    return x;
  };
}

describe('useChunkedTask() — autoStart (default)', () => {
  // `items` MUST be a stable reference across re-renders in every test
  // below: the hook restarts the task whenever the `items` identity
  // changes (that's its documented contract — see the "reactivity
  // contract" tests), so an inline array literal created fresh on every
  // render of the test's own render-callback would restart the task every
  // render, including the renders *caused by* that restart's own
  // notifications — an infinite loop that has nothing to do with the hook
  // itself. Hoisting the array out of the callback is what makes these
  // tests actually exercise "autoStart, run once" rather than that trap.
  it('processes every item and reaches isDone with the correct results', async () => {
    const items = [1, 2, 3, 4, 5];
    const { result } = renderHook(() => useChunkedTask(items, (x: number) => x * 2));

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(result.current.results).toEqual([2, 4, 6, 8, 10]);
    expect(result.current.processed).toBe(5);
    expect(result.current.total).toBe(5);
    expect(result.current.isError).toBe(false);
  });

  it('starts in isProcessing (or already isDone, for trivial work) without the caller calling start()', () => {
    const items = [1, 2, 3];
    const { result } = renderHook(() => useChunkedTask(items, (x: number) => x));
    expect(result.current.isIdle).toBe(false);
    expect(result.current.isProcessing || result.current.isDone).toBe(true);
  });

  it('calls onItem incrementally as each item completes', async () => {
    const items = [1, 2, 3];
    const onItem = vi.fn();
    const { result } = renderHook(() =>
      useChunkedTask(items, (x: number) => x + 1, { onItem }),
    );

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(onItem).toHaveBeenCalledTimes(3);
    expect(onItem).toHaveBeenNthCalledWith(1, 2, 1, 0);
    expect(onItem).toHaveBeenNthCalledWith(3, 4, 3, 2);
  });

  it('surfaces a thrown processItem error as isError with the error exposed', async () => {
    const items = [1, 2, 3];
    const { result } = renderHook(() =>
      useChunkedTask(items, (x: number) => {
        if (x === 2) throw new Error('boom');
        return x;
      }),
    );

    await waitFor(() => {
      expect(result.current.isError).toBe(true);
    });
    expect((result.current.error as Error).message).toBe('boom');
  });
});

describe('useChunkedTask() — signal', () => {
  it('cancels the task when the signal aborts, surfacing its reason', async () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    const controller = new AbortController();
    const { result } = renderHook(() =>
      useChunkedTask(items, costly(2), {
        timeSliceMs: 0.0001,
        signal: controller.signal,
      }),
    );

    await waitFor(() => {
      expect(result.current.processed).toBeGreaterThan(0);
    });

    act(() => {
      controller.abort('stopped by caller');
    });

    await waitFor(() => {
      expect(result.current.isCancelled).toBe(true);
    });
    expect(result.current.reason).toBe('stopped by caller');
  });

  it('reports no reason for a direct cancel() call', async () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    const controller = new AbortController();
    const { result } = renderHook(() =>
      useChunkedTask(items, costly(2), {
        timeSliceMs: 0.0001,
        signal: controller.signal,
      }),
    );

    await waitFor(() => {
      expect(result.current.processed).toBeGreaterThan(0);
    });

    act(() => {
      result.current.cancel();
    });

    await waitFor(() => {
      expect(result.current.isCancelled).toBe(true);
    });
    expect(result.current.reason).toBeUndefined();
  });
});

describe('useChunkedTask() — autoStart: false', () => {
  it('stays idle until start() is called explicitly', async () => {
    const items = [1, 2, 3];
    const processItem = vi.fn((x: number) => x);
    const { result } = renderHook(() =>
      useChunkedTask(items, processItem, { autoStart: false }),
    );

    expect(result.current.isIdle).toBe(true);
    expect(processItem).not.toHaveBeenCalled();

    act(() => {
      result.current.start();
    });

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(result.current.results).toEqual([1, 2, 3]);
  });
});

describe('useChunkedTask() — pause / resume / cancel via the hook', () => {
  it('pause() stops progress and resume() continues it', async () => {
    const items = Array.from({ length: 50 }, (_, i) => i);
    const processed: number[] = [];
    const { result } = renderHook(() =>
      useChunkedTask(items, costly(4), {
        timeSliceMs: 0.0001,
        onItem: (r: number) => processed.push(r),
      }),
    );

    await waitFor(() => {
      expect(result.current.isProcessing).toBe(true);
      expect(processed.length).toBeGreaterThan(0);
    });

    act(() => {
      result.current.pause();
    });
    await waitFor(() => {
      expect(result.current.isPaused).toBe(true);
    });
    const countAtPause = processed.length;
    await act(async () => {
      await sleep(20);
    });
    expect(processed.length).toBe(countAtPause);

    act(() => {
      result.current.resume();
    });
    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(result.current.results).toEqual(items);
  });

  it('cancel() mid-processing settles as isCancelled', async () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    const { result } = renderHook(() =>
      useChunkedTask(items, costly(2), { timeSliceMs: 0.0001 }),
    );

    await waitFor(() => {
      expect(result.current.processed).toBeGreaterThan(0);
    });

    act(() => {
      result.current.cancel();
    });

    await waitFor(() => {
      expect(result.current.isCancelled).toBe(true);
    });
  });
});

describe('useChunkedTask() — reactivity contract', () => {
  it('a new `items` array reference restarts the task with the latest processItem', async () => {
    const { result, rerender } = renderHook(
      ({ items, multiplier }: { items: number[]; multiplier: number }) =>
        useChunkedTask(items, (x: number) => x * multiplier),
      { initialProps: { items: [1, 2, 3], multiplier: 10 } },
    );

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(result.current.results).toEqual([10, 20, 30]);

    rerender({ items: [1, 2, 3], multiplier: 100 });

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(result.current.results).toEqual([100, 200, 300]);
  });

  it('does NOT restart the task when only processItem/onItem identity changes, items staying the same', async () => {
    const items = [1, 2, 3];
    const { result, rerender } = renderHook(
      ({ multiplier }: { multiplier: number }) =>
        useChunkedTask(items, (x: number) => x * multiplier),
      { initialProps: { multiplier: 10 } },
    );

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(result.current.results).toEqual([10, 20, 30]);

    // Same `items` reference, brand-new processItem closure (multiplier
    // changed) — the effect's deps are [items, timeSliceMs, autoStart,
    // controller], so this must NOT recreate/rerun the scheduler.
    rerender({ multiplier: 999 });

    await act(async () => {
      await sleep(10);
    });

    expect(result.current.results).toEqual([10, 20, 30]);
    expect(result.current.isDone).toBe(true);
  });

  it('always calls the latest onItem closure for items processed after a rerender, without restarting', async () => {
    const items = Array.from({ length: 30 }, (_, i) => i);
    const seenByFirst: number[] = [];
    const seenBySecond: number[] = [];

    const { result, rerender } = renderHook(
      ({ onItem }: { onItem: (x: number) => void }) =>
        useChunkedTask(items, costly(5), { timeSliceMs: 0.0001, onItem }),
      { initialProps: { onItem: (x: number) => seenByFirst.push(x) } },
    );

    await waitFor(() => {
      expect(seenByFirst.length).toBeGreaterThan(0);
    });
    expect(result.current.isProcessing).toBe(true);

    rerender({ onItem: (x: number) => seenBySecond.push(x) });

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });

    // The task was never restarted (one continuous run over 30 items), but
    // everything processed after the rerender should have gone to the
    // *new* onItem closure.
    expect(seenByFirst.length + seenBySecond.length).toBe(items.length);
    expect(seenBySecond.length).toBeGreaterThan(0);
  });

  it('timeSliceMs changing restarts the task even with the same items array', async () => {
    const items = [1, 2, 3];
    const { result, rerender } = renderHook(
      ({ timeSliceMs }: { timeSliceMs: number }) =>
        useChunkedTask(items, (x: number) => x, { timeSliceMs }),
      { initialProps: { timeSliceMs: 5 } },
    );
    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });

    rerender({ timeSliceMs: 10 });
    // A fresh scheduler instance was created; it should still converge to
    // the same correct result for the same items.
    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(result.current.results).toEqual([1, 2, 3]);
  });

  it('paintIntervalMs changing restarts the task, like the other scheduling options', async () => {
    const items = [1, 2, 3];
    const processItem = vi.fn((x: number) => x);
    const { result, rerender } = renderHook(
      ({ paintIntervalMs }: { paintIntervalMs: number }) =>
        useChunkedTask(items, processItem, { paintIntervalMs }),
      { initialProps: { paintIntervalMs: 33 } },
    );
    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(processItem).toHaveBeenCalledTimes(3);

    rerender({ paintIntervalMs: Infinity });
    // Counting calls proves a second run happened, rather than the old
    // run's `done` simply still being on screen.
    await waitFor(() => {
      expect(processItem).toHaveBeenCalledTimes(6);
    });
    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(result.current.results).toEqual([1, 2, 3]);
  });
});

describe('useChunkedTask() — unmount', () => {
  it('calls no onYield after unmount, even with a yield in flight', async () => {
    const items = Array.from({ length: 200 }, (_, i) => i);
    const onYield = vi.fn();
    const { result, unmount } = renderHook(() =>
      useChunkedTask(items, costly(1), { timeSliceMs: 0.0001, onYield }),
    );
    await waitFor(() => {
      expect(result.current.processed).toBeGreaterThan(0);
    });

    // The loop is always awaiting a yield whenever test code runs, so this
    // unmount lands mid-yield — the case that used to call onYield once more.
    unmount();
    const callsAtUnmount = onYield.mock.calls.length;
    await sleep(30);
    expect(onYield.mock.calls.length).toBe(callsAtUnmount);
  });

  it('cancels the in-flight task on unmount and stops making further progress', async () => {
    const items = Array.from({ length: 200 }, (_, i) => i);
    const processItem = vi.fn(costly(1));
    const { result, unmount } = renderHook(() =>
      useChunkedTask(items, processItem, { timeSliceMs: 0.0001 }),
    );

    await waitFor(() => {
      expect(result.current.processed).toBeGreaterThan(0);
    });
    expect(result.current.isDone).toBe(false);

    unmount();
    const callsAtUnmount = processItem.mock.calls.length;

    await sleep(30);
    expect(processItem.mock.calls.length).toBe(callsAtUnmount);
  });
});

describe('useChunkedTask() — batchSize and collectResults', () => {
  it('passes batchSize through and still processes every item once', async () => {
    const items = Array.from({ length: 25 }, (_, i) => i);
    const seen: number[] = [];
    const { result } = renderHook(() =>
      useChunkedTask(items, (x: number) => x, {
        batchSize: 8,
        onItem: (value) => seen.push(value),
      }),
    );

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(seen).toEqual(items);
    expect(result.current.processed).toBe(25);
  });

  it('with collectResults: false, streams through onItem and settles with an empty results array', async () => {
    const items = Array.from({ length: 10 }, (_, i) => i);
    const streamed: number[] = [];
    const { result } = renderHook(() =>
      useChunkedTask(items, (x: number) => x * 3, {
        collectResults: false,
        onItem: (value) => streamed.push(value),
      }),
    );

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    expect(streamed).toHaveLength(10);
    expect(result.current.results).toEqual([]);
  });

  it('restarts the task when batchSize changes', async () => {
    const items = [1, 2, 3];
    const processItem = vi.fn((x: number) => x);
    const { result, rerender } = renderHook(
      ({ batchSize }: { batchSize: number }) =>
        useChunkedTask(items, processItem, { batchSize }),
      { initialProps: { batchSize: 1 } },
    );

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    const callsBefore = processItem.mock.calls.length;

    rerender({ batchSize: 2 });
    await waitFor(() => {
      expect(processItem.mock.calls.length).toBeGreaterThan(callsBefore);
    });
  });

  it('exposes results through the same snapshot that reports isDone', async () => {
    const items = [1, 2, 3];
    const seenWhileDone: (readonly number[] | undefined)[] = [];
    const { result } = renderHook(() => {
      const state = useChunkedTask(items, (x: number) => x * 2);
      if (state.isDone) seenWhileDone.push(state.results);
      return state;
    });

    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });
    // Every render that saw isDone also saw the results: no render observes
    // a finished task with results still undefined.
    expect(seenWhileDone.length).toBeGreaterThan(0);
    expect(seenWhileDone.every((results) => results !== undefined)).toBe(true);
  });
});

describe('useChunkedTask() — label', () => {
  it('names the task’s DevTools track with the label (development only)', async () => {
    const stamps = vi.fn<(...args: unknown[]) => void>();
    const consoleWithStamp = console as { timeStamp?: unknown };
    const original = consoleWithStamp.timeStamp;
    consoleWithStamp.timeStamp = stamps;
    try {
      const items = [1, 2, 3];
      const { result } = renderHook(() =>
        useChunkedTask(items, (x: number) => x, { label: 'scoreRows' }),
      );
      await waitFor(() => {
        expect(result.current.isDone).toBe(true);
      });
      const run = stamps.mock.calls.at(-1);
      expect(run?.[0]).toBe('scoreRows: done, 3 items in 1 slice');
      expect(run?.[3]).toBe('scoreRows');
    } finally {
      consoleWithStamp.timeStamp = original;
    }
  });
});

describe('useChunkedTask() — callbacks changed while the task runs', () => {
  // React's native useEffectEvent gives a new function identity on every
  // render; the engine keeps the one it was handed when the effect ran.
  // These pin that it still calls the *latest* callback — natively on
  // React 19.2+, through the fallback on React 18 — without a restart. The
  // task is paused around the change so the result doesn't depend on how
  // far it got before the re-render landed.
  const items = Array.from({ length: 40 }, (_, i) => i);

  it('runs the latest processItem for the remaining items, without restarting', async () => {
    const { result, rerender } = renderHook(
      ({ factor }: { factor: number }) =>
        useChunkedTask(
          items,
          (x: number) => {
            spin(2);
            return x * factor;
          },
          { timeSliceMs: 0.0001 },
        ),
      { initialProps: { factor: 1 } },
    );

    await waitFor(() => {
      expect(result.current.processed).toBeGreaterThan(0);
    });
    act(() => {
      result.current.pause();
    });
    await waitFor(() => {
      expect(result.current.isPaused).toBe(true);
    });
    const processedBefore = result.current.processed;
    expect(processedBefore).toBeLessThan(items.length);

    rerender({ factor: 1000 });
    act(() => {
      result.current.resume();
    });
    await waitFor(() => {
      expect(result.current.isDone).toBe(true);
    });

    const results = result.current.results ?? [];
    expect(results).toHaveLength(items.length);
    // No restart: the items done before the change kept their first result…
    expect(results[0]).toBe(0);
    expect(results[1]).toBe(1);
    // …and everything after it ran the latest closure.
    expect(results.at(-1)).toBe((items.length - 1) * 1000);
  });

  it('runs the latest onItem and onSlice from a component wrapped in memo', async () => {
    const seen: string[] = [];
    const slices: string[] = [];
    const controls: {
      current?: { pause: () => void; resume: () => void; isPaused: boolean };
    } = {};
    let setTag: (tag: string) => void = () => undefined;

    const Worker = memo(function Worker({ tag }: { tag: string }) {
      controls.current = useChunkedTask(
        items,
        (x: number) => {
          spin(2);
          return x;
        },
        {
          timeSliceMs: 0.0001,
          onItem: () => {
            seen.push(tag);
          },
          onSlice: () => {
            slices.push(tag);
          },
        },
      );
      return null;
    });

    function Parent() {
      const [tag, update] = useState('first');
      setTag = update;
      return <Worker tag={tag} />;
    }

    render(<Parent />);
    await waitFor(() => {
      expect(seen.length).toBeGreaterThan(0);
    });
    act(() => {
      controls.current?.pause();
    });
    await waitFor(() => {
      expect(controls.current?.isPaused).toBe(true);
    });
    expect(seen.length).toBeLessThan(items.length);

    act(() => {
      setTag('second');
    });
    act(() => {
      controls.current?.resume();
    });
    await waitFor(() => {
      expect(seen).toHaveLength(items.length);
    });
    expect(seen[0]).toBe('first');
    expect(seen.at(-1)).toBe('second');
    expect(slices.at(-1)).toBe('second');
  });
});
