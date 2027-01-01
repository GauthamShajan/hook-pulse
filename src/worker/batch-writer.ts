import type { EventSummary } from '../shared/types';
import { pruneRingBuffer, type HookpulseDb } from './db/client';
import { capturedEvents, eventPayloads } from './db/schema';

export interface PendingCapture {
  receivedAt: number;
  method: string;
  path: string;
  statusCode: number | null;
  latencyMs: number;
  bodySizeBytes: number;
  isTruncated: boolean;
  externalId: string | null;
  sourceIp: string | null;
  headersJson: string;
  queryParamsJson: string;
  rawBody: string | null;
  responseHeadersJson: string;
  responseBody: string | null;
  contentType: string | null;
}

export interface BatchWriterOptions {
  db: HookpulseDb;
  flushIntervalMs?: number;
  highWaterMark?: number;
  pruneIntervalMs?: number;
  maxRetentionEvents?: number;
  pruneBatchSize?: number;
  onBatchCommitted?: (items: EventSummary[]) => void;
  onRetentionPruned?: (deletedCount: number, totalStoredCount: number) => void;
}

export class BatchWriter {
  private readonly db: HookpulseDb;
  private readonly flushIntervalMs: number;
  private readonly highWaterMark: number;
  private readonly pruneIntervalMs: number;
  private readonly maxRetentionEvents: number;
  private readonly pruneBatchSize: number;
  private readonly onBatchCommitted?: (items: EventSummary[]) => void;
  private readonly onRetentionPruned?: (deletedCount: number, totalStoredCount: number) => void;

  private queue: PendingCapture[] = [];
  private flushTimer: NodeJS.Timeout | null = null;
  private pruneTimer: NodeJS.Timeout | null = null;

  constructor(options: BatchWriterOptions) {
    this.db = options.db;
    this.flushIntervalMs = options.flushIntervalMs ?? 100;
    this.highWaterMark = options.highWaterMark ?? 250;
    // Nothing else runs during a prune, webhook answers included, so prune little and often
    this.pruneIntervalMs = options.pruneIntervalMs ?? 250;
    this.maxRetentionEvents = options.maxRetentionEvents ?? 50_000;
    this.pruneBatchSize = options.pruneBatchSize ?? 50;
    this.onBatchCommitted = options.onBatchCommitted;
    this.onRetentionPruned = options.onRetentionPruned;
  }

  public start(): void {
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => {
        this.flush();
      }, this.flushIntervalMs);
    }

    if (!this.pruneTimer) {
      this.pruneTimer = setInterval(() => {
        this.runPrune();
      }, this.pruneIntervalMs);
    }
  }

  public enqueue(item: PendingCapture): void {
    this.queue.push(item);
    if (this.queue.length >= this.highWaterMark) {
      this.flush();
    }
  }

  public flush(): EventSummary[] {
    if (this.queue.length === 0) {
      return [];
    }

    const batch = this.queue;
    this.queue = [];

    const committed = this.db.transaction((tx) => {
      const summaries: EventSummary[] = [];

      for (const item of batch) {
        const [row] = tx
          .insert(capturedEvents)
          .values({
            receivedAt: item.receivedAt,
            method: item.method,
            path: item.path,
            statusCode: item.statusCode,
            latencyMs: item.latencyMs,
            bodySizeBytes: item.bodySizeBytes,
            isTruncated: item.isTruncated,
            externalId: item.externalId,
            sourceIp: item.sourceIp,
          })
          .returning({ id: capturedEvents.id })
          .all();

        tx.insert(eventPayloads)
          .values({
            eventId: row.id,
            headersJson: item.headersJson,
            queryParamsJson: item.queryParamsJson,
            rawBody: item.rawBody,
            responseHeadersJson: item.responseHeadersJson,
            responseBody: item.responseBody,
            contentType: item.contentType,
          })
          .run();

        summaries.push({
          id: row.id,
          receivedAt: item.receivedAt,
          method: item.method,
          path: item.path,
          statusCode: item.statusCode,
          latencyMs: item.latencyMs,
          bodySizeBytes: item.bodySizeBytes,
          isTruncated: item.isTruncated,
          externalId: item.externalId,
          sourceIp: item.sourceIp,
        });
      }

      return summaries;
    });

    if (committed.length > 0) {
      this.onBatchCommitted?.(committed);
    }

    return committed;
  }

  /** Forgets events that were received but not written yet. */
  public discardPending(): void {
    this.queue = [];
  }

  public runPrune(): void {
    const { deletedCount, remainingCount } = pruneRingBuffer(
      this.db,
      this.maxRetentionEvents,
      this.pruneBatchSize
    );
    if (deletedCount > 0) {
      this.onRetentionPruned?.(deletedCount, remainingCount);
    }
  }

  public stop(): void {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pruneTimer) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
    // Drain any remaining buffered events before SQLite closes
    this.flush();
  }
}