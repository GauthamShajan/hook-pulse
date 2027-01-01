import { and, asc, count, desc, eq, inArray, lt, lte, sql } from 'drizzle-orm';
import type {
  CreateReplayInput,
  ReplayJobSummary,
  ReplayListResponse,
  ReplayStatus,
} from '../shared/types';
import type { HookpulseDb } from './db/client';
import { replayQueue } from './db/schema';

type ReplayRow = typeof replayQueue.$inferSelect;

const DEFAULT_MAX_ATTEMPTS = 5;
const MAX_ATTEMPTS_CEILING = 20;
const LIST_LIMIT = 200;
const PREVIEW_CHARS = 300;
/** Longest the scheduler sleeps before looking at the queue again (covers clock changes and sleep). */
const MAX_IDLE_MS = 30_000;

const WAITING: ReplayStatus[] = ['PENDING', 'BACKOFF'];
const FINISHED: ReplayStatus[] = ['DELIVERED', 'DEAD_LETTER'];

/**
 * Headers that describe one network hop rather than the webhook itself.
 * `host` and `content-length` are recomputed by fetch for the new destination.
 */
const SKIPPED_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'expect',
  'host',
  'content-length',
]);

/** Methods the fetch standard refuses to send. */
const FORBIDDEN_METHODS = new Set(['CONNECT', 'TRACE', 'TRACK']);

export interface BackoffOptions {
  baseDelayMs: number;
  maxDelayMs: number;
}

/**
 * Exponential backoff with "equal jitter": half of the delay is fixed, the other half is random.
 * The fixed half guarantees the endpoint some rest; the random half stops jobs that failed
 * together from all retrying at the same instant.
 *
 * @param attempt number of attempts already made (1 after the first failure)
 */
export function computeBackoffMs(
  attempt: number,
  { baseDelayMs, maxDelayMs }: BackoffOptions,
  random: () => number = Math.random
): number {
  const ceiling = Math.min(maxDelayMs, baseDelayMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + random() * (ceiling / 2));
}

/** Only failures that can fix themselves are worth retrying; a 400 or 404 will not. */
export function isRetryableStatus(statusCode: number): boolean {
  return statusCode === 408 || statusCode === 425 || statusCode === 429 || statusCode >= 500;
}

export function sanitizeReplayHeaders(headers: Record<string, string>): Record<string, string> {
  const connectionHeader = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === 'connection'
  )?.[1];
  const namedByConnection = new Set(
    (connectionHeader ?? '').split(',').map((name) => name.trim().toLowerCase())
  );

  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (SKIPPED_HEADERS.has(key) || namedByConnection.has(key)) continue;
    result[key] = value;
  }
  return result;
}

interface NormalizedInput {
  sourceEventId: number | null;
  targetUrl: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
  maxAttempts: number;
}

/** Rejects bad input at enqueue time, so it surfaces in the UI instead of burning retries. */
function normalizeInput(input: CreateReplayInput): NormalizedInput {
  let url: URL;
  try {
    url = new URL(input.targetUrl);
  } catch {
    throw new Error('Target URL is not valid');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Target URL must start with http:// or https://');
  }
  if (url.username || url.password) {
    throw new Error('Target URL must not contain credentials; use an Authorization header');
  }

  const method = input.method.toUpperCase();
  if (!/^[A-Z]+$/.test(method) || FORBIDDEN_METHODS.has(method)) {
    throw new Error(`Method ${input.method} cannot be replayed`);
  }

  const headers = sanitizeReplayHeaders(input.headers);
  try {
    new Headers(headers);
  } catch {
    throw new Error('Headers contain a name or value that cannot be sent');
  }

  const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_CEILING) {
    throw new Error(`Max attempts must be between 1 and ${MAX_ATTEMPTS_CEILING}`);
  }

  return {
    sourceEventId: input.sourceEventId ?? null,
    targetUrl: url.toString(),
    method,
    headers,
    // fetch throws on GET and HEAD requests that carry a body
    body: method === 'GET' || method === 'HEAD' ? null : input.body,
    maxAttempts,
  };
}

/** Columns the UI needs. Selecting them by name keeps large bodies out of memory. */
const summaryColumns = {
  id: replayQueue.id,
  sourceEventId: replayQueue.sourceEventId,
  targetUrl: replayQueue.targetUrl,
  method: replayQueue.method,
  status: sql<ReplayStatus>`${replayQueue.status}`,
  attemptCount: replayQueue.attemptCount,
  maxAttempts: replayQueue.maxAttempts,
  nextRetryAt: replayQueue.nextRetryAt,
  lastStatusCode: replayQueue.lastStatusCode,
  lastLatencyMs: replayQueue.lastLatencyMs,
  lastError: replayQueue.lastError,
  lastResponsePreview: sql<
    string | null
  >`substr(${replayQueue.lastResponseBody}, 1, ${sql.raw(String(PREVIEW_CHARS))})`,
  createdAt: replayQueue.createdAt,
  updatedAt: replayQueue.updatedAt,
};

/** Reads at most `maxBytes` so a huge or endless response cannot fill memory or the database. */
async function readBoundedText(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return null;

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let stored = 0;

  while (stored < maxBytes) {
    const { done, value } = await reader.read();
    if (done) return stored === 0 ? null : Buffer.concat(chunks).toString('utf8');
    const kept = value.subarray(0, maxBytes - stored);
    chunks.push(kept);
    stored += kept.length;
  }

  await reader.cancel();
  return Buffer.concat(chunks).toString('utf8');
}

/** The fetch standard blocks some ports outright (6000, 6667...), so trying again cannot help. */
function isBlockedPort(err: unknown): boolean {
  return err instanceof Error && (err.cause as Error | undefined)?.message === 'bad port';
}

function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  // fetch reports "fetch failed" and hides the useful part (ECONNREFUSED...) in `cause`
  const cause = err.cause as { code?: string; message?: string } | undefined;
  const detail = cause?.code ?? cause?.message;
  return detail ? `${err.message}: ${detail}` : err.message;
}

type AttemptResult = Pick<
  ReplayRow,
  | 'lastStatusCode'
  | 'lastLatencyMs'
  | 'lastResponseHeadersJson'
  | 'lastResponseBody'
  | 'lastError'
>;

type DeliveryOutcome =
  | { kind: 'ANSWERED'; ok: boolean; result: AttemptResult }
  | { kind: 'UNREACHABLE'; retryable: boolean; result: AttemptResult }
  | { kind: 'STOPPED' };

export interface ReplayEngineOptions extends Partial<BackoffOptions> {
  db: HookpulseDb;
  onJobUpdated?: (job: ReplayJobSummary) => void;
  timeoutMs?: number;
  concurrency?: number;
  maxResponseBytes?: number;
  /** Finished jobs kept for the history list; older ones are deleted. */
  finishedRetention?: number;
  now?: () => number;
  random?: () => number;
  fetch?: typeof globalThis.fetch;
}

/**
 * Delivers queued webhooks to a target endpoint, retrying until it recovers.
 *
 *   PENDING ──► IN_FLIGHT ──► DELIVERED     2xx answer
 *                 │  ▲  └───► DEAD_LETTER   permanent error, or attempts used up
 *     temporary   ▼  │ due again
 *       error   BACKOFF
 *
 * SQLite is the only source of truth: every transition is written before anything else happens, so
 * the queue survives a restart. Delivery is at-least-once. If the app dies after the endpoint got
 * the request but before the result was saved, the job is sent again; receivers can spot repeats by
 * the `x-hookpulse-replay-id` header.
 */
export class ReplayEngine {
  private readonly db: HookpulseDb;
  private readonly onJobUpdated?: (job: ReplayJobSummary) => void;
  private readonly backoff: BackoffOptions;
  private readonly timeoutMs: number;
  private readonly concurrency: number;
  private readonly maxResponseBytes: number;
  private readonly finishedRetention: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly fetchImpl: typeof globalThis.fetch;

  private readonly inFlight = new Map<number, { done: Promise<void>; cancel: AbortController }>();
  private readonly shutdownController = new AbortController();
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private paused = false;

  constructor(options: ReplayEngineOptions) {
    this.db = options.db;
    this.onJobUpdated = options.onJobUpdated;
    this.backoff = {
      baseDelayMs: options.baseDelayMs ?? 1_000,
      maxDelayMs: options.maxDelayMs ?? 60_000,
    };
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.concurrency = options.concurrency ?? 4;
    this.maxResponseBytes = options.maxResponseBytes ?? 64 * 1024;
    this.finishedRetention = options.finishedRetention ?? 1_000;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  public start(): void {
    if (this.running || this.shutdownController.signal.aborted) return;
    this.running = true;
    this.recoverInterrupted();
    this.pump();
  }

  /** Aborts open requests, hands their jobs back to the queue, and resolves once the DB is idle. */
  public async stop(): Promise<void> {
    this.running = false;
    this.clearTimer();
    this.shutdownController.abort();
    await Promise.all([...this.inFlight.values()].map(({ done }) => done));
  }

  /** While paused, new jobs pile up as PENDING/BACKOFF. Requests already sent are left to finish. */
  public setPaused(paused: boolean): void {
    this.paused = paused;
    if (paused) {
      this.clearTimer();
    } else {
      this.pump();
    }
  }

  /** Deletes one job, whatever its status. A job that is already gone is not an error. */
  public deleteJob(id: number): void {
    this.db.delete(replayQueue).where(eq(replayQueue.id, id)).run();
    this.inFlight.get(id)?.cancel.abort();
  }

  public deleteAllJobs(): void {
    this.db.delete(replayQueue).run();
    this.cancelOpenRequests();
  }

  /**
   * Call after deleting jobs. Their open requests are aborted, and since their rows are gone there is
   * no result to save and nothing to retry. The endpoint may already have received them.
   */
  public cancelOpenRequests(): void {
    for (const { cancel } of this.inFlight.values()) cancel.abort();
  }

  public get isPaused(): boolean {
    return this.paused;
  }

  public enqueue(input: CreateReplayInput): ReplayJobSummary {
    const job = normalizeInput(input);
    const now = this.now();

    const [created] = this.db
      .insert(replayQueue)
      .values({
        sourceEventId: job.sourceEventId,
        targetUrl: job.targetUrl,
        method: job.method,
        headersJson: JSON.stringify(job.headers),
        body: job.body,
        status: 'PENDING',
        maxAttempts: job.maxAttempts,
        nextRetryAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .returning(summaryColumns)
      .all();

    this.onJobUpdated?.(created);
    this.pump();
    return created;
  }

  public list(): ReplayListResponse {
    const jobs = this.db
      .select(summaryColumns)
      .from(replayQueue)
      .orderBy(desc(replayQueue.id))
      .limit(LIST_LIMIT)
      .all();

    const counts: Record<ReplayStatus, number> = {
      PENDING: 0,
      IN_FLIGHT: 0,
      BACKOFF: 0,
      DELIVERED: 0,
      DEAD_LETTER: 0,
    };
    const grouped = this.db
      .select({ status: replayQueue.status, total: count() })
      .from(replayQueue)
      .groupBy(replayQueue.status)
      .all();
    for (const { status, total } of grouped) {
      counts[status as ReplayStatus] = total;
    }

    return { jobs, counts };
  }

  /**
   * A job still marked IN_FLIGHT at startup was cut off by a crash, and its outcome is unknown.
   * Its attempt was counted when it was claimed, so a job that crashes the app cannot loop forever.
   */
  private recoverInterrupted(): void {
    const interrupted = this.db
      .select(summaryColumns)
      .from(replayQueue)
      .where(eq(replayQueue.status, 'IN_FLIGHT'))
      .all();

    for (const row of interrupted) {
      const lastError = 'Interrupted by an app restart';
      if (row.attemptCount >= row.maxAttempts) {
        this.transition(row.id, { status: 'DEAD_LETTER', nextRetryAt: null, lastError });
      } else {
        this.transition(row.id, { status: 'BACKOFF', nextRetryAt: this.now(), lastError });
      }
    }
  }

  /** Starts every due job there is room for, then sleeps until the next one is due. */
  private pump(): void {
    if (!this.running || this.paused) return;

    const free = this.concurrency - this.inFlight.size;
    if (free > 0) {
      for (const row of this.claimDue(free)) {
        this.publish(row.id);
        const cancel = new AbortController();
        const done = this.deliver(row, cancel.signal).finally(() => {
          this.inFlight.delete(row.id);
          this.pump();
        });
        this.inFlight.set(row.id, { done, cancel });
      }
    }

    this.scheduleNext();
  }

  /** Marks jobs IN_FLIGHT and counts the attempt in one transaction, before any request is sent. */
  private claimDue(limit: number): ReplayRow[] {
    const now = this.now();
    return this.db.transaction((tx) => {
      const due = tx
        .select()
        .from(replayQueue)
        .where(and(inArray(replayQueue.status, WAITING), lte(replayQueue.nextRetryAt, now)))
        .orderBy(asc(replayQueue.nextRetryAt), asc(replayQueue.id))
        .limit(limit)
        .all();

      return due.map((row) => {
        const [claimed] = tx
          .update(replayQueue)
          .set({
            status: 'IN_FLIGHT',
            attemptCount: row.attemptCount + 1,
            nextRetryAt: null,
            updatedAt: now,
          })
          .where(eq(replayQueue.id, row.id))
          .returning()
          .all();
        return claimed;
      });
    });
  }

  private scheduleNext(): void {
    this.clearTimer();
    // At capacity: the next completion calls pump() again, so no timer is needed.
    if (this.inFlight.size >= this.concurrency) return;

    const [next] = this.db
      .select({ nextRetryAt: replayQueue.nextRetryAt })
      .from(replayQueue)
      .where(inArray(replayQueue.status, WAITING))
      .orderBy(asc(replayQueue.nextRetryAt))
      .limit(1)
      .all();
    if (!next) return;

    const waitMs = Math.max(0, (next.nextRetryAt ?? 0) - this.now());
    this.timer = setTimeout(() => this.pump(), Math.min(waitMs, MAX_IDLE_MS));
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** Sending and recording are separate steps, so a failed write can never look like a failed send. */
  private async deliver(row: ReplayRow, cancelled: AbortSignal): Promise<void> {
    const outcome = await this.send(row, cancelled);
    try {
      this.record(row, outcome);
    } catch (err) {
      // The row stays IN_FLIGHT and is picked up by recoverInterrupted() on the next start
      console.error(`[HookPulse Replay] Could not save the result of job ${row.id}:`, err);
    }
  }

  private async send(row: ReplayRow, cancelled: AbortSignal): Promise<DeliveryOutcome> {
    const startedAt = performance.now();
    const elapsed = (): number => Math.round(performance.now() - startedAt);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const stopped = AbortSignal.any([this.shutdownController.signal, cancelled]);

    try {
      const response = await this.fetchImpl(row.targetUrl, {
        method: row.method,
        headers: { ...JSON.parse(row.headersJson), 'x-hookpulse-replay-id': String(row.id) },
        body: row.body,
        // Following a redirect could send the payload and its headers somewhere unexpected
        redirect: 'manual',
        signal: AbortSignal.any([timeout, stopped]),
      });
      const body = await readBoundedText(response, this.maxResponseBytes);

      return {
        kind: 'ANSWERED',
        ok: response.ok,
        result: {
          lastStatusCode: response.status,
          lastLatencyMs: elapsed(),
          lastResponseHeadersJson: JSON.stringify(Object.fromEntries(response.headers)),
          lastResponseBody: body,
          lastError: response.ok ? null : `Endpoint answered ${response.status}`,
        },
      };
    } catch (err) {
      if (stopped.aborted) return { kind: 'STOPPED' };
      const blockedPort = isBlockedPort(err);
      let lastError = describeError(err);
      if (timeout.aborted) lastError = `No answer within ${this.timeoutMs} ms`;
      if (blockedPort) lastError = 'This port is blocked by the fetch standard; use another one';

      return {
        kind: 'UNREACHABLE',
        retryable: !blockedPort,
        result: {
          lastStatusCode: null,
          lastLatencyMs: elapsed(),
          lastResponseHeadersJson: null,
          lastResponseBody: null,
          lastError,
        },
      };
    }
  }

  private record(row: ReplayRow, outcome: DeliveryOutcome): void {
    if (outcome.kind === 'STOPPED') {
      // We cut this one off ourselves, so the attempt does not count against the job. If the job
      // was deleted, its row no longer exists and this changes nothing.
      this.transition(row.id, {
        status: 'BACKOFF',
        attemptCount: row.attemptCount - 1,
        nextRetryAt: this.now(),
        lastError: 'Interrupted by app shutdown',
      });
      return;
    }

    if (outcome.kind === 'ANSWERED' && outcome.ok) {
      this.transition(row.id, { ...outcome.result, status: 'DELIVERED', nextRetryAt: null });
      this.pruneFinished();
      return;
    }

    const retryable =
      outcome.kind === 'UNREACHABLE'
        ? outcome.retryable
        : isRetryableStatus(outcome.result.lastStatusCode ?? 0);
    if (retryable && row.attemptCount < row.maxAttempts) {
      this.transition(row.id, {
        ...outcome.result,
        status: 'BACKOFF',
        nextRetryAt: this.now() + computeBackoffMs(row.attemptCount, this.backoff, this.random),
      });
      return;
    }

    this.transition(row.id, { ...outcome.result, status: 'DEAD_LETTER', nextRetryAt: null });
    this.pruneFinished();
  }

  private transition(id: number, changes: Partial<ReplayRow>): void {
    const [job] = this.db
      .update(replayQueue)
      .set({ ...changes, updatedAt: this.now() })
      .where(eq(replayQueue.id, id))
      .returning(summaryColumns)
      .all();
    if (job) this.onJobUpdated?.(job);
  }

  private publish(id: number): void {
    if (!this.onJobUpdated) return;
    const [job] = this.db.select(summaryColumns).from(replayQueue).where(eq(replayQueue.id, id)).all();
    if (job) this.onJobUpdated(job);
  }

  private pruneFinished(): void {
    const [oldestKept] = this.db
      .select({ id: replayQueue.id })
      .from(replayQueue)
      .where(inArray(replayQueue.status, FINISHED))
      .orderBy(desc(replayQueue.id))
      .limit(1)
      .offset(this.finishedRetention - 1)
      .all();
    if (!oldestKept) return;

    this.db
      .delete(replayQueue)
      .where(and(inArray(replayQueue.status, FINISHED), lt(replayQueue.id, oldestKept.id)))
      .run();
  }
}
