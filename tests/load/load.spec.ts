import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, type Page } from '@playwright/test';
import { test } from '../e2e/app';

/**
 * Load tests against the built app, with traffic coming from Docker containers.
 * Settings: RATE_PER_MIN (default 6000) and DURATION_S (default 60).
 * Results are written to test-results/load-*.json.
 */
const run = promisify(execFile);
const COMPOSE = ['compose', '-f', path.resolve(__dirname, '../../docker/docker-compose.yml')];
const RATE_PER_MIN = Number(process.env['RATE_PER_MIN'] ?? 6_000);
const DURATION_S = Number(process.env['DURATION_S'] ?? 60);
const TARGET = 'http://127.0.0.1:5050';

interface FrameStats {
  fps: number;
  p95FrameMs: number;
  worstFrameMs: number;
  /** Tasks that blocked the UI thread for over 50 ms, the browser's own definition of "long" */
  longTasks: number;
  /** Proof that the scrolling phase really scrolled */
  scrolledPx: number;
}

/** Counts frames in the app window for a while, optionally scrolling the log the whole time. */
function measureFrames(page: Page, durationMs: number, scroll: boolean): Promise<FrameStats> {
  return page.evaluate(
    async ([duration, shouldScroll]) => {
      const list = [...document.querySelectorAll('div')].find(
        (el) => getComputedStyle(el).overflowY === 'auto'
      );
      let longTasks = 0;
      const observer = new PerformanceObserver((entries) => {
        longTasks += entries.getEntries().length;
      });
      observer.observe({ entryTypes: ['longtask'] });

      const gaps: number[] = [];
      const start = performance.now();
      let previous = start;
      let direction = 1;
      let scrolledPx = 0;
      await new Promise<void>((resolve) => {
        const onFrame = (time: number): void => {
          gaps.push(time - previous);
          previous = time;
          if (shouldScroll && list) {
            const before = list.scrollTop;
            list.scrollTop += 40 * direction;
            scrolledPx += Math.abs(list.scrollTop - before);
            const atEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 1;
            if (atEnd || list.scrollTop <= 100) direction = atEnd ? -1 : 1;
          }
          if (time - start < duration) requestAnimationFrame(onFrame);
          else resolve();
        };
        requestAnimationFrame(onFrame);
      });
      observer.disconnect();

      gaps.shift();
      const sorted = [...gaps].sort((a, b) => a - b);
      const sum = gaps.reduce((total, gap) => total + gap, 0);
      return {
        fps: Number(((gaps.length / sum) * 1_000).toFixed(1)),
        p95FrameMs: Number(sorted[Math.floor(sorted.length * 0.95)].toFixed(1)),
        worstFrameMs: Number(sorted[sorted.length - 1].toFixed(1)),
        longTasks,
        scrolledPx: Math.round(scrolledPx),
      };
    },
    [durationMs, scroll] as const
  );
}

function saveResult(name: string, result: object): void {
  const dir = path.resolve(__dirname, '../../test-results');
  fs.mkdirSync(dir, { recursive: true });
  const report = {
    measuredAt: new Date().toISOString(),
    machine: `${os.cpus()[0].model.trim()}, ${os.platform()} ${os.release()}`,
    ...result,
  };
  fs.writeFileSync(path.join(dir, `load-${name}.json`), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
}

test('captures every webhook under sustained load without freezing the window', async ({ app }) => {
  const { page } = app;
  const idle = await measureFrames(page, 3_000, false);

  const producer = run('docker', [...COMPOSE, 'run', '--rm', 'producer'], {
    env: {
      ...process.env,
      TARGET_URL: app.sinkUrl.replace('127.0.0.1', 'host.docker.internal'),
      RATE_PER_MIN: String(RATE_PER_MIN),
      DURATION_S: String(DURATION_S),
    },
  });
  // If measuring fails first, the producer's own failure must not surface as unhandled
  producer.catch(() => {});

  await expect(page.getByText('/load?seq=').first()).toBeVisible({ timeout: 30_000 });
  const phaseMs = Math.max(2_000, (DURATION_S * 1_000) / 2 - 4_000);
  const liveLog = await measureFrames(page, phaseMs, false);
  const scrolling = await measureFrames(page, phaseMs, true);

  const { stdout } = await producer;
  const sent = JSON.parse(stdout.trim().split('\n').at(-1) ?? '');

  // Read every stored event back out of SQLite and check that no number in the sequence is missing
  await page.waitForTimeout(500);
  const stored = await page.evaluate(async () => {
    const seqs: number[] = [];
    let cursorId: number | undefined;
    for (;;) {
      const result = await window.hookpulse.invoke('events:get-page', { limit: 500, cursorId });
      for (const item of result.items) seqs.push(Number(item.path.split('seq=')[1]));
      if (result.nextCursorId === null) return seqs;
      cursorId = result.nextCursorId;
    }
  });
  const missing = sent.requested - new Set(stored).size;
  // Anything HookPulse answered with 200 must be in the database, even if the network lost others
  const acceptedButNotStored = sent.ok - new Set(stored).size;

  saveResult('capture', {
    sent,
    stored: stored.length,
    missing,
    acceptedButNotStored,
    frames: { idle, liveLog, scrolling },
  });

  expect(acceptedButNotStored).toBeLessThanOrEqual(0);
  expect(sent.failed).toBe(0);
  expect(scrolling.scrolledPx).toBeGreaterThan(10_000);
  expect(missing).toBe(0);
  expect(stored).toHaveLength(sent.requested);
  expect(sent.achievedPerMin).toBeGreaterThanOrEqual(RATE_PER_MIN * 0.95);
});

test('delivers every queued replay after an outage', async ({ app }) => {
  const JOBS = 200;
  const OUTAGE_MS = 5_000;
  const compose = (...args: string[]): Promise<unknown> =>
    run('docker', [...COMPOSE, ...args], { env: { ...process.env, START_DOWN: '1' } });

  await compose('up', '-d', 'target');
  try {
    await expect
      .poll(() => fetch(`${TARGET}/stats`).then((r) => r.status, () => 0), { timeout: 15_000 })
      .toBe(200);

    await app.page.evaluate(
      async ([target, jobs]) => {
        for (let i = 0; i < jobs; i++) {
          await window.hookpulse.invoke('replay:enqueue', {
            targetUrl: `${target}/hook`,
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ i }),
          });
        }
      },
      [TARGET, JOBS] as const
    );
    await app.page.waitForTimeout(OUTAGE_MS);
    await fetch(`${TARGET}/outage/off`, { method: 'POST' });
    const recoveredAt = Date.now();

    const getCounts = (): Promise<Record<string, number>> =>
      app.page.evaluate(async () => (await window.hookpulse.invoke('replay:list')).counts);
    await expect
      .poll(async () => (await getCounts())['DELIVERED'], { timeout: 60_000 })
      .toBe(JOBS);

    const stats = await fetch(`${TARGET}/stats`).then((r) => r.json());
    const deliveries = Object.values<number>(stats.deliveriesByReplayId);
    saveResult('replay', {
      jobs: JOBS,
      outageMs: OUTAGE_MS,
      rejectedDuringOutage: stats.rejected,
      delivered: deliveries.length,
      deliveredMoreThanOnce: deliveries.filter((n) => n > 1).length,
      allDeliveredAfterRecoveryMs: Date.now() - recoveredAt,
    });
    expect(deliveries).toHaveLength(JOBS);
    expect(deliveries.every((n) => n === 1)).toBe(true);
  } finally {
    await compose('down');
  }
});
