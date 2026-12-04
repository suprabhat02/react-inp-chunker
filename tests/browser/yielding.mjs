// What jsdom cannot test: whether the main thread is actually given back.
//
// jsdom has no renderer, no input queue and no scheduler.yield(), so the
// unit suite can only prove the engine's bookkeeping. These run the built
// package in real engines — Chromium and Firefox for the scheduler.yield()
// path (Firefox being the one engine with scheduler.yield() but no
// isInputPending()), WebKit for the MessageChannel fallback — and measure
// two waits while the engine is working:
//
//  - input delay: real clicks, dispatched by the browser driver, timed from
//    the event's own timestamp to its handler. This is the part of
//    Interaction to Next Paint the library exists to bound.
//  - ordinary-task delay: how late a plain timer runs, standing in for the
//    rest of the page (timers, network callbacks, messages).
//
//   npm run test:browser                  # whatever BROWSERS says, default chromium
//   BROWSERS=chromium,firefox,webkit npm run test:browser
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import process from 'node:process';

import playwright from 'playwright';

const root = process.cwd();
const browsers = (process.env['BROWSERS'] ?? 'chromium').split(',').filter(Boolean);

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>react-inp-chunker browser tests</title>
<body style="margin:0"><div id="target" style="width:100vw;height:100vh"></div>
<script type="module">
  import * as lib from '/dist/core/index.js';
  window.lib = lib;
  // Every click's handler time, in wall-clock milliseconds, with the phase
  // it landed in. Paired in Node with the time each click was sent: the
  // only clock both sides share. (event.timeStamp won't do: Firefox stamps
  // a driver-synthesized event when it is dispatched, not when it arrived.)
  window.phase = null;
  window.inputEvents = [];
  document.getElementById('target').addEventListener('pointerdown', () => {
    window.inputEvents.push({ phase: window.phase, at: Date.now() });
  });
  window.ready = true;
</script></body>`;

const CONTENT_TYPES = {
  '.js': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

/** Serves the repository so the page can import the real built files. */
async function startServer() {
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (url.pathname === '/') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(PAGE);
      return;
    }
    // Normalized and prefix-checked: this serves a directory to a browser.
    const filePath = join(root, normalize(url.pathname));
    if (!filePath.startsWith(root)) {
      response.writeHead(403).end();
      return;
    }
    readFile(filePath).then(
      (contents) => {
        response.writeHead(200, {
          'content-type': CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream',
        });
        response.end(contents);
      },
      () => response.writeHead(404).end(),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/`,
    close: () => new Promise((r) => server.close(r)),
  };
}

/**
 * Runs in the page. Measures how long a user-blocking task waits while the
 * same workload runs chunked and unchunked — the input delay a real click
 * would see at that moment.
 */
async function measureInPage({ totalWorkMs, timeSliceMs, hideSchedulerYield }) {
  const { createChunkScheduler, resolveYieldStrategy, supportsSchedulerYield } =
    window.lib;

  // Simulates an engine without scheduler.yield() — Safari today, and any
  // browser older than Chrome 129 or Firefox 142 — so the MessageChannel
  // fallback is exercised wherever these tests run, not only where a
  // WebKit build happens to be installed.
  const hiddenScheduler = globalThis.scheduler;
  if (hideSchedulerYield && hiddenScheduler !== undefined) {
    Object.defineProperty(globalThis, 'scheduler', {
      value: undefined,
      configurable: true,
    });
  }
  const restoreScheduler = () => {
    if (hideSchedulerYield && hiddenScheduler !== undefined) {
      Object.defineProperty(globalThis, 'scheduler', {
        value: hiddenScheduler,
        configurable: true,
      });
    }
  };

  /** Busy-waits for about `ms`, the way slow synchronous work does. */
  const burn = (ms) => {
    const end = performance.now() + ms;
    let sink = 0;
    while (performance.now() < end) sink += Math.sqrt(sink + 1);
    return sink;
  };

  const PROBE_INTERVAL_MS = 4;

  /**
   * An ordinary task, every few milliseconds: how late it runs is how long
   * the rest of the page — timers, network callbacks, messages — waits.
   */
  function startProbe() {
    let stopped = false;
    let worst = 0;
    const schedule = () => {
      if (stopped) return;
      const due = performance.now() + PROBE_INTERVAL_MS;
      setTimeout(() => {
        if (stopped) return;
        worst = Math.max(worst, performance.now() - due);
        schedule();
      }, PROBE_INTERVAL_MS);
    };
    schedule();
    return () => {
      stopped = true;
      return worst;
    };
  }

  // Calibrate so both runs do the same amount of work on this machine.
  const ITEMS = 400;
  const perItemMs = totalWorkMs / ITEMS;
  const items = Array.from({ length: ITEMS }, (_, i) => i);

  // Unchunked: one long task.
  const stopBlockingProbe = startProbe();
  const blockingStarted = performance.now();
  await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  // Marked only now, as the long task starts: a click handled during the
  // wait above was never blocked.
  window.phase = 'blocking';
  for (const _item of items) burn(perItemMs);
  const blockingMs = performance.now() - blockingStarted;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const blockingWorstDelay = stopBlockingProbe();
  window.phase = null;

  // Chunked: the same work through the engine.
  let schedulerYieldCalls = 0;
  let messageChannelCount = 0;
  const nativeYield = globalThis.scheduler?.yield;
  const NativeMessageChannel = globalThis.MessageChannel;
  if (typeof nativeYield === 'function') {
    globalThis.scheduler.yield = function patched(...args) {
      schedulerYieldCalls += 1;
      return nativeYield.apply(this, args);
    };
  }
  globalThis.MessageChannel = class CountingMessageChannel extends NativeMessageChannel {
    constructor() {
      super();
      messageChannelCount += 1;
    }
  };

  window.phase = 'chunked';
  const stopChunkedProbe = startProbe();
  const chunkedStarted = performance.now();
  const engine = createChunkScheduler({
    items,
    processItem: () => burn(perItemMs),
    timeSliceMs,
    collectResults: false,
  });
  engine.start();
  const outcome = await engine.settled;
  const chunkedMs = performance.now() - chunkedStarted;
  await new Promise((resolve) => setTimeout(resolve, 50));
  const chunkedWorstDelay = stopChunkedProbe();
  window.phase = null;

  // Read while the environment is still the one under test: restoring the
  // scheduler first would report what this browser can do, not what the
  // run actually did.
  const strategy = resolveYieldStrategy();
  const schedulerYieldAvailable = supportsSchedulerYield();

  if (typeof nativeYield === 'function') globalThis.scheduler.yield = nativeYield;
  globalThis.MessageChannel = NativeMessageChannel;
  restoreScheduler();

  return {
    status: outcome.status,
    processed: engine.getSnapshot().processed,
    blockingMs,
    chunkedMs,
    blockingWorstDelay,
    chunkedWorstDelay,
    strategy,
    supportsSchedulerYield: schedulerYieldAvailable,
    schedulerYieldCalls,
    messageChannelCount,
  };
}

/**
 * Whether each engine ships scheduler.yield(), as of the Playwright build CI
 * installs. Asserted rather than read from the page: a Firefox that lost it
 * would otherwise quietly turn the scheduler.yield() run into a second
 * MessageChannel run. When WebKit ships it, this fails on purpose — update
 * the entry, and the docs that say Safari lacks it.
 */
const SHIPS_SCHEDULER_YIELD = { chromium: true, firefox: true, webkit: false };

/** A long task by the browser's own definition: past this, input waits. */
const LONG_TASK_MS = 50;

/**
 * The input-delay bound, per engine. The browser's own long-task threshold
 * wherever the driver can deliver a click without help from the page's main
 * thread. Firefox's driver can't: its clicks pass through the same busy
 * content-process thread, so each measured delay includes delivery that an
 * idle baseline doesn't capture (observed: 4–68 ms, around 35 ms typical).
 * Its bound is looser so the test stays deterministic; the ordinary-task
 * bound below, the same in every engine, is what catches a regression there
 * (0.6.0 held Firefox's other tasks for 99–169 ms).
 */
const INPUT_BOUND_MS = {
  chromium: LONG_TASK_MS,
  webkit: LONG_TASK_MS,
  firefox: 2 * LONG_TASK_MS,
};

/**
 * How long other tasks may wait behind the work: the default
 * paintIntervalMs (33 ms) the engine allows itself between ordinary-task
 * yields, plus one slice and headroom for a loaded CI runner.
 */
const ORDINARY_TASK_BOUND_MS = 80;

/**
 * How long a click takes to reach its handler on an idle page: the driver's
 * own delivery time, which every measured input delay includes and which
 * has nothing to do with the work. The median of a few clicks: in Firefox
 * this is tens of milliseconds, with the odd outlier far above.
 */
async function idleInputDelay(page) {
  await page.evaluate(() => {
    window.inputEvents = [];
    window.phase = 'idle';
  });
  const sentAt = [];
  for (let i = 0; i < 6; i++) {
    sentAt.push(Date.now());
    await page.mouse.click(40, 40);
    await page.waitForTimeout(30);
  }
  const events = await page.evaluate(() => {
    window.phase = null;
    return window.inputEvents;
  });
  const delays = events
    .map((event, index) => event.at - sentAt[index])
    .sort((a, b) => a - b);
  return delays[Math.floor(delays.length / 2)];
}

/**
 * Clicks the page every few tens of milliseconds until `work` settles, and
 * adds each click's input delay, per phase, to what `work` measured: from
 * the moment the click was sent to the moment its handler ran.
 */
async function clickWhile(page, work) {
  let finished = false;
  const measuring = work.finally(() => {
    finished = true;
  });
  const sentAt = [];
  await page.evaluate(() => {
    window.inputEvents = [];
  });
  await page.waitForTimeout(30);
  while (!finished) {
    sentAt.push(Date.now());
    await page.mouse.click(40, 40);
    await page.waitForTimeout(40);
  }
  const measured = await measuring;
  const events = await page.evaluate(() => window.inputEvents);
  assert.equal(events.length, sentAt.length, 'every click reached the page');
  const delays = { blocking: [], chunked: [], idle: [] };
  events.forEach((event, index) => {
    if (event.phase !== null) delays[event.phase].push(event.at - sentAt[index]);
  });
  return {
    ...measured,
    blockingInputDelays: delays.blocking,
    chunkedInputDelays: delays.chunked,
  };
}

async function runFor(browserName, url) {
  const browser = await playwright[browserName].launch();
  try {
    const page = await browser.newPage();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => window.ready === true);

    const deliveryMs = await idleInputDelay(page);

    for (const hideSchedulerYield of [false, true]) {
      const measured = await clickWhile(
        page,
        page.evaluate(measureInPage, {
          totalWorkMs: 600,
          timeSliceMs: 5,
          hideSchedulerYield,
        }),
      );
      assert.deepEqual(pageErrors, [], 'the page threw');
      check(
        browserName,
        browser.version(),
        { ...measured, deliveryMs },
        hideSchedulerYield,
      );
    }
  } finally {
    await browser.close();
  }
}

function worstOf(delays) {
  return delays.length === 0 ? '–' : Math.max(...delays).toFixed(0);
}

function check(browserName, browserVersion, measured, hideSchedulerYield) {
  const report = [
    `  work ran chunked in ${measured.chunkedMs.toFixed(0)}ms, unchunked in ${measured.blockingMs.toFixed(0)}ms`,
    `  worst input delay: ${worstOf(measured.chunkedInputDelays)}ms chunked, ${worstOf(measured.blockingInputDelays)}ms unchunked (clicks: ${String(measured.chunkedInputDelays.length)}, ${String(measured.blockingInputDelays.length)})`,
    `  click delivery on an idle page: ${measured.deliveryMs.toFixed(0)}ms`,
    `  worst ordinary-task delay: ${measured.chunkedWorstDelay.toFixed(0)}ms chunked, ${measured.blockingWorstDelay.toFixed(0)}ms unchunked`,
    `  strategy: ${measured.strategy} (scheduler.yield calls: ${measured.schedulerYieldCalls}, MessageChannels: ${measured.messageChannelCount})`,
  ].join('\n');

  if (!hideSchedulerYield && browserName in SHIPS_SCHEDULER_YIELD) {
    assert.equal(
      measured.supportsSchedulerYield,
      SHIPS_SCHEDULER_YIELD[browserName],
      `${browserName} ${browserVersion}: scheduler.yield() is ${measured.supportsSchedulerYield ? 'present' : 'missing'}, expected the opposite`,
    );
  }

  // The work actually happened, both times.
  assert.equal(measured.status, 'done');
  assert.equal(measured.processed, 400);

  // Enough clicks landed in each run for the worst one to mean something.
  assert.ok(
    measured.chunkedInputDelays.length >= 3,
    `too few clicks landed to measure input delay\n${report}`,
  );

  // The promise: while the engine works, input is handled promptly. The
  // bound is the browser's own long-task threshold (see INPUT_BOUND_MS), on
  // top of the time the driver needs to deliver a click to an idle page.
  const chunkedInput = Math.max(...measured.chunkedInputDelays);
  const inputBound = (INPUT_BOUND_MS[browserName] ?? LONG_TASK_MS) + measured.deliveryMs;
  assert.ok(
    chunkedInput < inputBound,
    `chunked run delayed input by ${chunkedInput.toFixed(0)}ms, expected under ${inputBound.toFixed(0)}ms\n${report}`,
  );
  // And the rest of the page is never held for long either.
  assert.ok(
    measured.chunkedWorstDelay < ORDINARY_TASK_BOUND_MS,
    `chunked run held other tasks for ${measured.chunkedWorstDelay.toFixed(0)}ms, expected under ${ORDINARY_TASK_BOUND_MS}ms\n${report}`,
  );

  // And the control: the same work unchunked really does hold the thread,
  // so the measurements above are measuring something. (Checked through the
  // timer, not a click: the driver can't reliably land a click in the middle
  // of a long task, and the timer always lands.)
  assert.ok(
    measured.blockingWorstDelay > 3 * LONG_TASK_MS,
    `unchunked run only held other tasks for ${measured.blockingWorstDelay.toFixed(0)}ms, so this test is not measuring what it claims\n${report}`,
  );

  // The engine picked the best primitive this engine offers, and actually
  // used it — not just reported it.
  const expectedStrategy = measured.supportsSchedulerYield
    ? 'scheduler-yield'
    : 'message-channel';
  assert.equal(measured.strategy, expectedStrategy);
  if (expectedStrategy === 'scheduler-yield') {
    assert.ok(
      measured.schedulerYieldCalls > 0,
      `strategy is scheduler-yield but scheduler.yield() was never called\n${report}`,
    );
  } else {
    assert.ok(
      measured.messageChannelCount > 0,
      `strategy is message-channel but no MessageChannel was created\n${report}`,
    );
  }

  const scenario = hideSchedulerYield ? 'without scheduler.yield()' : 'as shipped';
  console.log(`✓ ${browserName} ${browserVersion}, ${scenario}`);
  console.log(report);
}

const server = await startServer();
let failed = false;
try {
  for (const browserName of browsers) {
    try {
      await runFor(browserName, server.url);
    } catch (error) {
      failed = true;
      console.error(`✗ ${browserName}: ${error.message}`);
    }
  }
} finally {
  await server.close();
}
process.exit(failed ? 1 : 0);
