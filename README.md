# react-inp-chunker

[![npm version](https://img.shields.io/npm/v/react-inp-chunker.svg)](https://www.npmjs.com/package/react-inp-chunker)
[![CI](https://github.com/suprabhat02/react-inp-chunker/actions/workflows/ci.yml/badge.svg)](https://github.com/suprabhat02/react-inp-chunker/actions/workflows/ci.yml)

**Run heavy JavaScript without freezing your React app.** React/TypeScript hooks
that split long-running work into slices of a few milliseconds and hand the main
thread back to the browser between them, so clicks and typing stay responsive and
Interaction to Next Paint (INP) stays good.

**[Documentation and live playground](https://suprabhat02.github.io/react-inp-chunker/)**:
run the same work with and without chunking, type while it runs, and see the
difference measured in your own browser.

## The problem

One thread runs your JavaScript, handles every click and key press, and paints the
screen. While a function runs, everything else waits. Filter 20,000 rows, parse a
large CSV or build a search index inside a React component, and a click in that
window sits in a queue until the function returns. Any task over 50 ms is a _long
task_, and an interaction that lands in one is the most common way to fail
[INP](https://web.dev/articles/inp), the Core Web Vital for responsiveness.

## What this does

It doesn't make the work faster. It makes sure the work never holds the main
thread for more than a few milliseconds at a time: process items until the time
slice (5 ms by default) is used up, yield so the browser can handle input and
paint, then carry on where it stopped. It yields with the best tool the browser
has:

1. [`scheduler.yield()`](https://developer.mozilla.org/en-US/docs/Web/API/Scheduler/yield)
   in Chrome 129+, Edge 129+ and Firefox 142+. Made for exactly this: the work
   resumes ahead of other queued tasks.
2. `MessageChannel` in Safari and older browsers. Not clamped to the ~4 ms floor
   that nested `setTimeout` calls get.
3. `setTimeout(0)` as the last resort.

Two things on top of that, both measured in the
[benchmark app](bench/inp-demo/README.md):

- **A click that starts (or resumes) a task paints first.** The first item runs
  only after one yield. React runs the effects of a click's update before the
  browser paints, so a first slice run straight away would sit between the
  click and its frame. A task started any other way gets its first frame at
  most one slice late.
- **The page keeps painting, and keeps working.** `scheduler.yield()` resumes
  the work ahead of other tasks — in Chromium, ahead of rendering too, so on
  its own the page would paint only about every 100 ms while the work runs; in
  Firefox, ahead of timers and messages even while it paints. Once
  `paintIntervalMs` (33 ms by default) has passed without a frame, or without
  the task making way for other tasks, it yields through an ordinary task
  instead, which waits behind the due frame and whatever is queued. It never
  waits on a frame itself, so a hidden tab, a throttled iframe or a test with
  faked timers can't stall it, and a `scheduler.yield()` that never comes back
  — which Firefox can do — is abandoned after the same interval.

No dependencies beyond React. The scheduling engine (`react-inp-chunker/core`)
doesn't import React at all, so it also works in plain TypeScript, a Web Worker or
a Node script.

## Install

```sh
npm install react-inp-chunker
```

Works with React 18 and 19; CI runs the full test suite on both.

## Usage

### Process a list: `useChunkedTask`

```tsx
import { useChunkedTask } from 'react-inp-chunker';

function ScoredRows({ rows }: { rows: readonly Row[] }) {
  // scoreRow runs once per row, in slices of up to 5 ms.
  const task = useChunkedTask(rows, scoreRow);

  if (task.isError) return <p role="alert">Couldn't score the rows.</p>;

  if (task.status !== 'done') {
    return <progress value={task.processed} max={task.total} aria-label="Scoring rows" />;
  }

  return <ResultsTable scores={task.results} />;
}
```

Items are processed back to back until the time slice runs out, or until the
browser reports pending input; then the hook yields, and resumes with the next
item. Your component re-renders with progress once per slice, not once per item.

- `scoreRow` can be a fresh closure every render: the latest one always runs,
  without restarting the task.
- What _does_ restart it is `rows` becoming a new array reference, or a
  scheduling option (`timeSliceMs`, `paintIntervalMs`, `batchSize`,
  `collectResults`, `autoStart`, `signal`) changing. Memoize derived arrays.
- Pass `{ autoStart: false }` to wait for `start()`, and `onItem` to consume
  results while the task is still running. `pause()`, `resume()` and `cancel()`
  work at any point, and unmounting cancels.
- `results` is `undefined` until the task settles, and is then set in the same
  render that first reports `done`, `cancelled` or `error` — never a render
  later, so there is nothing to tear under concurrent React.
- The return type is discriminated on `status`: narrowing it, with an `if` on
  `task.status` or a `switch`, narrows `results` and `error` along with it, so
  an `=== undefined` check is a choice, not a requirement. The `is*` booleans
  don't narrow on their own: to the type checker they're separate fields.

Three options exist for work at the extremes, and most code needs none of them:

| Option                    | Default | Use it when                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `batchSize: number`       | `1`     | An item takes nanoseconds, so reading the clock costs more than the work. A slice may then overrun its budget by up to `batchSize` items — that is the whole trade.                                                                                                                                                                                            |
| `collectResults: boolean` | `true`  | You already take results through `onItem` and don't want a million-entry array retained. `results` settles as an empty array.                                                                                                                                                                                                                                  |
| `paintIntervalMs: number` | `33`    | Something on screen animates while the work runs and needs more than ~30 frames a second (lower it; `0` always yields behind rendering), or nothing on screen changes and you want the last few percent of throughput (`Infinity`: Chromium then paints about every 100 ms while the task runs, and in Firefox timers and other tasks wait until it finishes). |

Three more exist for running this against data you don't fully trust, or in production:

| Option    | Use it when                                                                                                                                                                                                                                                                                                            |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `onError` | `processItem` can throw on a bad row. Return `'skip'` to drop that item and keep going (it shows up in `skipped`), or `'abort'` to end the task as an error — the default when you omit this entirely.                                                                                                                 |
| `onSlice` | You want to verify, on your own real traffic, that this task is actually staying under `timeSliceMs`. Called with `(durationMs, processed)` at every yield — and unlike the dev-only warnings below, it ships in production. If it throws, the error is reported and the work carries on.                              |
| `onYield` | Pairs with `onSlice`: called right after each yield resolves and work is about to resume.                                                                                                                                                                                                                              |
| `signal`  | Something else should be able to cancel this task — a parent component unmounting its own controller, a request timeout. An `AbortSignal` aborting is equivalent to calling `cancel()`, and its `reason` shows up on `task.reason`, distinguishable from a direct `cancel()` call (which leaves `reason` `undefined`). |

```ts
const task = useChunkedTask(rows, importRow, {
  onError: (error, row, index) => {
    reportToSentry(error, { row, index });
    return 'skip'; // one bad row doesn't sink a 100,000-row import
  },
});
```

In development, the library also watches for two mistakes that otherwise fail
silently: `processItem` returning a `Promise` (it's called synchronously and
never awaited), and `collectResults: false` with no `onItem` to catch what it
discards. These and the two warnings below are compiled out of production builds.

In development, the library measures itself and says so: a single item that
blocks for over 50 ms gets a warning naming its index, and work cheap enough that
the clock dominates gets a concrete `batchSize` suggestion. Both are compiled out
of production builds.

### See it in Chrome DevTools

In development, every task draws itself in the Chrome DevTools **Performance**
panel, in a `react-inp-chunker` track group beside React's own tracks: one entry
per slice, nested under one for the whole run that says how it ended (`done`,
`cancelled`, `error`) and how much it did. Record a profile while the work runs
and you can see exactly where it yielded and what the browser did in between.

Give a task a `label` and its track — and its development warnings — carry that
name, so you can tell several tasks apart:

```ts
const task = useChunkedTask(rows, scoreRow, { label: 'scoreRows' });
// Performance panel → react-inp-chunker → scoreRows
//   "scoreRows: done, 20,000 items in 54 slices"
//     "items 0–371"  "items 372–740"  …
```

It is drawn with `console.timeStamp()`, the same API React uses for its tracks,
so it leaves nothing in the page's performance timeline for other scripts to
read, and costs next to nothing when DevTools isn't recording. Browsers without
the extension simply don't show it. None of it — `label` included — exists in
production builds.

### Work that isn't a list: `useDeferredTask`

For a long computation that isn't one function over an array, write it as a
generator and put `yield` wherever it's safe to pause:

```tsx
import { type DeferredGenerator, useDeferredTask } from 'react-inp-chunker';

function* renderFrames(frameCount: number): DeferredGenerator<number> {
  for (let i = 0; i < frameCount; i++) {
    renderOneExpensiveFrame(i);
    yield; // "it's safe to pause here if we're over budget"
  }
  return frameCount;
}

function FrameRenderer({ frameCount }: { frameCount: number }) {
  const task = useDeferredTask(() => renderFrames(frameCount), [frameCount]);
  return task.status === 'done' ? (
    <p>Rendered {task.value} frames.</p>
  ) : (
    <p>Rendering…</p>
  );
}
```

Same options as `useChunkedTask` for `timeSliceMs`, `batchSize`, `autoStart`,
`onSlice`, `onYield` and `signal` (no `onError`: skipping one step of a
stateful generator mid-flight has no well-defined meaning the way skipping an
independent array item does). The return type is discriminated the same way:
narrowing `status === 'done'` narrows `value` to defined, even when the
generator's return type itself allows `undefined`.

### Outside React: `react-inp-chunker/core`

```ts
import { createChunkScheduler } from 'react-inp-chunker/core';

const scheduler = createChunkScheduler({
  items: rows,
  processItem: (row) => expensiveScore(row),
});
scheduler.start();
const { status, results } = await scheduler.settled;
```

Both engines expose `start()`, `pause()`, `resume()`, `cancel()`, a
`subscribe()`/`getSnapshot()` pair, and a `settled` promise that always resolves
(never rejects) with `'done' | 'cancelled' | 'error'`. An `AbortSignal` can drive
cancellation too — its `reason` comes through on the result (`result.reason`),
so a cancellation caused by a signal is distinguishable from a direct
`cancel()` call.

The [documentation](https://suprabhat02.github.io/react-inp-chunker/#api) has the
full API, when to reach for something else (a Web Worker, `startTransition`,
virtualization), and answers to common questions.

## In production

| What              | Supported                      | Proven by                                                  |
| ----------------- | ------------------------------ | ---------------------------------------------------------- |
| React             | 18 and 19                      | the whole test suite runs on both majors                   |
| Node              | 18, 20, 22, 24                 | the packed tarball is imported and required on each        |
| TypeScript        | 5.0 to 7                       | the published declarations compile at both ends            |
| Module systems    | ESM and CommonJS               | separate builds and declarations, both loaded in CI        |
| Resolution        | bundler, NodeNext, node10      | `publint` and `are-the-types-wrong` run over the tarball   |
| Browsers          | anything with `MessageChannel` | yielding measured in real Chromium, Firefox and WebKit     |
| Server rendering  | yes                            | both hooks render an idle state and run nothing            |
| Server Components | importable                     | `'use client'` on the hooks' entry, checked in every build |

Dropping any of these is a breaking change; [SUPPORT.md](SUPPORT.md) has the
versioning rules.

**Size**, minified and brotli-compressed, with no dependencies of its own:
`useChunkedTask` 2.6 kB, `useDeferredTask` 2.32 kB, `createChunkScheduler`
without React 2 kB, everything together 3.24 kB. CI fails if a change pushes
any of them over budget.

Bundlers that set the `production` export condition — webpack, Vite, Rspack,
Parcel — resolve to a build with the development warnings compiled out, not
merely guarded by a flag.

**What it guarantees.** A slice overruns by at most one item (or `batchSize`
items, if you raised it), because the clock is read after every item rather than
on an average. No item runs inside `start()` or `resume()`: the task yields once
first (one with no items settles straight away). A settled task never reports
its results a render late. Nothing runs after `cancel()`, no state update
arrives after unmount, and `settled` resolves exactly once and never rejects —
even when a subscriber throws. That error is reported as uncaught, the way a
throwing event listener's is, and every other subscriber still hears every
update; in Node, as with any uncaught exception, it ends the process unless you
handle `uncaughtException`. A throwing `onSlice` or `onYield` is reported the
same way and the work carries on. `items` is read in place, so pass a new array
rather than changing the one a task is running over: one that shrinks ends the
task as an `error` (a `RangeError`) instead of handing `processItem` an item
that isn't there, and items added to it are not processed. The loop allocates
nothing per item.

**Server Components.** The hooks run only in Client Components, like any hook,
but the package is safe to have in a server module graph: `react-inp-chunker`
carries a `'use client'` directive, so a module that reaches it from server
code (a barrel file shared with Client Components, say) gets a client reference
instead of breaking the build. `react-inp-chunker/core` has no React in it and
no directive, and is safe to import and run in server code.

**Supply chain.** Published from CI through npm Trusted Publishing, so no
long-lived token exists to leak. The job that holds the publishing credential
installs nothing and runs no package scripts: it publishes the tarball a
separate, read-only job built and verified, checked by its SHA-256. Each
release carries npm provenance and a signed GitHub attestation, which you can
verify yourself:

```sh
npm audit signatures
gh attestation verify "$(npm pack react-inp-chunker --silent)" \
  -R suprabhat02/react-inp-chunker
```

GitHub Actions are pinned to commit SHAs, CI fails on a known vulnerability at
any severity, and there are no runtime dependencies to audit. Every
[release](https://github.com/suprabhat02/react-inp-chunker/releases) also
carries the published tarball, its Sigstore signature bundle and a CycloneDX
SBOM covering the full build-time tree, for feeding into your own
vulnerability-management tooling.

## Quality

An exhaustive test suite (state-machine truth table, every yield fallback path,
slice bounds on a virtual clock, property tests, pause/resume/cancel races,
reentrancy, SSR safety) at 100% statement, branch, function and line coverage,
run on React 19 and React 18. On top of that, every push checks the packed
tarball end to end: imported and required on four Node versions, compiled by two
TypeScript majors, linted by `publint`, resolved by `are-the-types-wrong`,
measured for real input delay in Chromium and WebKit, and diffed against a
golden public API surface so no export changes by accident. See
[CONTRIBUTING.md](CONTRIBUTING.md) for how the project is organised and verified.

If react-inp-chunker saves you a long task, a
[star on GitHub](https://github.com/suprabhat02/react-inp-chunker) helps other
developers find it.

## License

MIT © [Suprabhat Kumar](https://suprabhat-dev.com)
