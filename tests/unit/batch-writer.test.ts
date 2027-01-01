import { asc, count } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchWriter } from '../../src/worker/batch-writer';
import type { DbHandle } from '../../src/worker/db/client';
import { capturedEvents, eventPayloads } from '../../src/worker/db/schema';
import { createTestDb, makeCapture } from './helpers';

describe('BatchWriter', () => {
  let handle: DbHandle;

  const countRows = (table: typeof capturedEvents | typeof eventPayloads): number =>
    handle.db.select({ total: count() }).from(table).all()[0].total;

  beforeEach(() => {
    vi.useFakeTimers();
    handle = createTestDb();
  });

  afterEach(() => {
    vi.useRealTimers();
    handle.close();
  });

  it('holds events in memory and writes them together after 100 ms', () => {
    const onBatchCommitted = vi.fn();
    const writer = new BatchWriter({ db: handle.db, onBatchCommitted });
    writer.start();
    for (let i = 0; i < 3; i++) writer.enqueue(makeCapture({ path: `/${i}` }));

    vi.advanceTimersByTime(99);
    expect(countRows(capturedEvents)).toBe(0);

    vi.advanceTimersByTime(1);
    expect(countRows(capturedEvents)).toBe(3);
    expect(countRows(eventPayloads)).toBe(3);
    expect(onBatchCommitted).toHaveBeenCalledTimes(1);
    expect(onBatchCommitted.mock.calls[0][0].map((e: { path: string }) => e.path)).toEqual([
      '/0',
      '/1',
      '/2',
    ]);
    writer.stop();
  });

  it('writes early when the buffer reaches its high-water mark', () => {
    const writer = new BatchWriter({ db: handle.db, highWaterMark: 5 });
    for (let i = 0; i < 5; i++) writer.enqueue(makeCapture());
    expect(countRows(capturedEvents)).toBe(5);
  });

  it('writes everything still buffered when it stops', () => {
    const writer = new BatchWriter({ db: handle.db });
    writer.start();
    writer.enqueue(makeCapture());
    writer.stop();
    expect(countRows(capturedEvents)).toBe(1);
  });

  it('can forget what is still buffered, for "Delete all"', () => {
    const writer = new BatchWriter({ db: handle.db });
    writer.enqueue(makeCapture());
    writer.discardPending();
    writer.stop();
    expect(countRows(capturedEvents)).toBe(0);
  });

  it('saves none of a batch if one of its rows fails', () => {
    const writer = new BatchWriter({ db: handle.db });
    writer.enqueue(makeCapture());
    writer.enqueue(makeCapture({ headersJson: null as unknown as string }));
    expect(() => writer.flush()).toThrow();
    expect(countRows(capturedEvents)).toBe(0);
    expect(countRows(eventPayloads)).toBe(0);
  });

  it('prunes the oldest events and their payloads down to the limit, a chunk at a time', () => {
    const onRetentionPruned = vi.fn();
    const writer = new BatchWriter({
      db: handle.db,
      maxRetentionEvents: 10,
      pruneBatchSize: 3,
      onRetentionPruned,
    });
    for (let i = 1; i <= 15; i++) writer.enqueue(makeCapture());
    writer.flush();

    writer.runPrune();
    expect(countRows(capturedEvents)).toBe(12);
    writer.runPrune();
    writer.runPrune();

    expect(countRows(capturedEvents)).toBe(10);
    expect(countRows(eventPayloads)).toBe(10);
    const [oldest] = handle.db
      .select({ id: capturedEvents.id })
      .from(capturedEvents)
      .orderBy(asc(capturedEvents.id))
      .limit(1)
      .all();
    expect(oldest.id).toBe(6);
    expect(onRetentionPruned.mock.calls).toEqual([
      [3, 12],
      [2, 10],
    ]);
  });

  it('prunes a little at a time, so that answers to new webhooks do not wait long', () => {
    const deletedCounts: number[] = [];
    const writer = new BatchWriter({
      db: handle.db,
      maxRetentionEvents: 10,
      onRetentionPruned: (deletedCount) => deletedCounts.push(deletedCount),
    });
    for (let i = 0; i < 1_210; i++) writer.enqueue(makeCapture());
    writer.flush();
    writer.start();

    vi.advanceTimersByTime(5_000);
    expect(Math.max(...deletedCounts)).toBeLessThanOrEqual(50);
    // Still fast enough for 12,000 webhooks a minute
    expect(countRows(capturedEvents)).toBe(210);
    writer.stop();
  });
});
