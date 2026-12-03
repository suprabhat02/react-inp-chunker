/**
 * Type-level tests: what narrowing on `status` guarantees, checked against
 * the published declarations under every TypeScript version CI runs (5.0
 * through 7) and both module-resolution modes. `api-surface.txt` catches a
 * declaration *changing*; these catch one that still compiles but no
 * longer narrows the way the README promises.
 *
 * Nothing here runs. A failed assertion is a compile error.
 */
import {
  type SkippedChunkItem,
  type UseChunkedTaskState,
  type UseDeferredTaskState,
  useChunkedTask,
} from 'react-inp-chunker';
import {
  type ChunkSchedulerResult,
  type ChunkSnapshot,
  type DeferredTaskResult,
  type DeferredTaskSnapshot,
  createChunkScheduler,
} from 'react-inp-chunker/core';

/** Exact type equality: true only when A and B are mutually identical. */
type Equal<A, B> =
  (<G>() => G extends A ? 1 : 2) extends <G>() => G extends B ? 1 : 2 ? true : false;

function expectTrue<Assertion extends true>(): void {
  // Compile-time only.
}

declare const chunked: UseChunkedTaskState<number>;

if (chunked.status === 'done' || chunked.status === 'cancelled') {
  expectTrue<Equal<typeof chunked.results, readonly number[]>>();
  expectTrue<Equal<typeof chunked.error, undefined>>();
}
if (chunked.status === 'error') {
  expectTrue<Equal<typeof chunked.results, readonly number[]>>();
  expectTrue<Equal<typeof chunked.error, unknown>>();
}
if (
  chunked.status === 'idle' ||
  chunked.status === 'processing' ||
  chunked.status === 'paused'
) {
  expectTrue<Equal<typeof chunked.results, undefined>>();
}
expectTrue<Equal<typeof chunked.skipped, readonly SkippedChunkItem[]>>();

declare const deferredState: UseDeferredTaskState<string | undefined>;
if (deferredState.status === 'done') {
  // A generator that may return undefined still narrows to its own type,
  // not to "maybe no value yet".
  expectTrue<Equal<typeof deferredState.value, string | undefined>>();
}
if (deferredState.status === 'processing') {
  expectTrue<Equal<typeof deferredState.value, undefined>>();
}

declare const snapshot: ChunkSnapshot<number>;
if (snapshot.status === 'done') {
  expectTrue<Equal<typeof snapshot.results, readonly number[]>>();
}
if (snapshot.status === 'processing') {
  expectTrue<Equal<typeof snapshot.results, undefined>>();
}

declare const settled: ChunkSchedulerResult<number>;
if (settled.status === 'error') {
  expectTrue<Equal<typeof settled.error, unknown>>();
} else {
  expectTrue<Equal<typeof settled.error, undefined>>();
  expectTrue<Equal<typeof settled.results, readonly number[]>>();
}

declare const deferredResult: DeferredTaskResult<number>;
if (deferredResult.status === 'done') {
  expectTrue<Equal<typeof deferredResult.value, number>>();
}
declare const deferredSnapshot: DeferredTaskSnapshot<number>;
if (deferredSnapshot.status === 'cancelled') {
  expectTrue<Equal<typeof deferredSnapshot.value, undefined>>();
}

// Inference flows from processItem into results and every callback.
declare const words: readonly string[];
const lengths = useChunkedTask(words, (word) => word.length, {
  onItem: (result, item, index) => {
    expectTrue<Equal<typeof result, number>>();
    expectTrue<Equal<typeof item, string>>();
    expectTrue<Equal<typeof index, number>>();
  },
  onError: (_error, item) => {
    expectTrue<Equal<typeof item, string>>();
    return 'skip';
  },
});
if (lengths.status === 'done')
  expectTrue<Equal<typeof lengths.results, readonly number[]>>();

const core = createChunkScheduler({
  items: words,
  processItem: (word) => word.toUpperCase(),
});
expectTrue<Equal<ReturnType<typeof core.getResults>, readonly string[] | undefined>>();

// What must not compile. Each option object is declared first so the
// expected error lands on the call's own line in every TypeScript version.
const retryOnError = { onError: () => 'retry' as const };
// @ts-expect-error onError answers 'skip' or 'abort', nothing else.
useChunkedTask(words, (word) => word.length, retryOnError);

const stringOnItem = { onItem: (result: string) => result.length };
// @ts-expect-error onItem receives the inferred result type, a number.
useChunkedTask<string, number>(words, (word) => word.length, stringOnItem);

if (chunked.status === 'processing') {
  // @ts-expect-error results do not exist until the task settles.
  void chunked.results.length;
}
// @ts-expect-error a settled result is read-only.
settled.results.push(1);
