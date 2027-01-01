import fs from 'node:fs';
import { and, count, desc, eq, gte, inArray, lt, lte, or, sql, type Column, type SQL } from 'drizzle-orm';
import { IPC_INVOKE, type IpcContract } from '../shared/ipc-channels';
import type {
  CreateReplayInput,
  EventPageRequest,
  EventPageResponse,
  EventPayloadDetail,
  WorkerStatus,
} from '../shared/types';
import type {
  MainToWorkerMessage,
  WorkerInitConfig,
  WorkerToMainMessage,
} from '../shared/worker-protocol';
import {
  createDbClient,
  deleteAllRows,
  emptyWal,
  isEmpty,
  wipeDeletedData,
  type DbHandle,
} from './db/client';
import { capturedEvents, eventPayloads, replayQueue } from './db/schema';
import { createHttpSink } from './http-sink';
import { BatchWriter } from './batch-writer';
import { WsBroadcaster } from './ws-broadcaster';
import { ReplayEngine } from './replay-engine';
import type { MessageEvent, ParentPort } from 'electron';

function requireParentPort(): ParentPort {
  const { parentPort } = process as NodeJS.Process & { parentPort?: ParentPort };
  if (!parentPort) {
    throw new Error('HookPulse worker must be spawned as an Electron UtilityProcess');
  }
  return parentPort;
}

const port = requireParentPort();

const startedAt = Date.now();
const MAX_RETENTION_EVENTS = 50_000;

let dbHandle: DbHandle | null = null;
let sinkHandle: Awaited<ReturnType<typeof createHttpSink>> | null = null;
let activeConfig: WorkerInitConfig | null = null;
let healthStatus: WorkerStatus['status'] = 'STARTING';
let lastError: string | undefined;
let batchWriter: BatchWriter | null = null;
let broadcaster: WsBroadcaster | null = null;
let replayEngine: ReplayEngine | null = null;

function sendToMain(msg: WorkerToMainMessage): void {
  port.postMessage(msg);
}

function getDbSizeBytes(dbPath: string): number {
  let total = 0;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      total += fs.statSync(`${dbPath}${suffix}`).size;
    } catch {
      // File may not exist yet before first checkpoint
    }
  }
  return total;
}

function computeStatus(): WorkerStatus {
  let storedEventCount = 0;
  let pendingReplayCount = 0;

  if (dbHandle) {
    const [{ total }] = dbHandle.db.select({ total: count() }).from(capturedEvents).all();
    storedEventCount = total;

    const [{ pending }] = dbHandle.db
      .select({ pending: count() })
      .from(replayQueue)
      .where(inArray(replayQueue.status, ['PENDING', 'IN_FLIGHT', 'BACKOFF']))
      .all();
    pendingReplayCount = pending;
  }

  return {
    status: healthStatus,
    proxyPort: sinkHandle?.port ?? activeConfig?.proxyPort ?? 4040,
    wsPort: activeConfig?.wsPort ?? 4041,
    uptimeMs: Date.now() - startedAt,
    storedEventCount,
    maxRetentionEvents: MAX_RETENTION_EVENTS,
    pendingReplayCount,
    isForwardingPaused: replayEngine?.isPaused ?? false,
    dbSizeBytes: activeConfig ? getDbSizeBytes(activeConfig.dbPath) : 0,
    lastError,
  };
}

function queryEventPage(req: EventPageRequest): EventPageResponse {
  if (!dbHandle) throw new Error('Database not initialized');
  const { db } = dbHandle;

  const conditions: Array<SQL | undefined> = [];
  if (req.cursorId !== undefined) {
    conditions.push(lt(capturedEvents.id, req.cursorId));
  }

  const filter = req.filter;
  if (filter?.method && filter.method !== 'ALL') {
    conditions.push(eq(capturedEvents.method, filter.method));
  }
  if (filter?.statusCode !== undefined) {
    conditions.push(eq(capturedEvents.statusCode, filter.statusCode));
  } else if (filter?.statusGroup && filter.statusGroup !== 'ALL') {
    const base = Number(filter.statusGroup[0]) * 100;
    conditions.push(and(gte(capturedEvents.statusCode, base), lte(capturedEvents.statusCode, base + 99)));
  }
  if (filter?.search && filter.search.trim().length > 0) {
    // In LIKE, % and _ are wildcards. Underscores are common in paths, so match them literally.
    const pattern = `%${filter.search.trim().replace(/[\\%_]/g, '\\$&')}%`;
    const contains = (column: Column): SQL => sql`${column} LIKE ${pattern} ESCAPE '\\'`;
    conditions.push(or(contains(capturedEvents.path), contains(capturedEvents.externalId)));
  }

  const pageSize = Math.min(Math.max(1, req.limit), 500);
  const rows = db
    .select()
    .from(capturedEvents)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(desc(capturedEvents.id))
    .limit(pageSize + 1)
    .all();

  const hasMore = rows.length > pageSize;
  const items = hasMore ? rows.slice(0, pageSize) : rows;
  const nextCursorId = hasMore && items.length > 0 ? items[items.length - 1].id : null;

  const [{ total }] = db.select({ total: count() }).from(capturedEvents).all();

  return {
    items,
    nextCursorId,
    totalStoredCount: total,
  };
}

function queryEventDetail(id: number): EventPayloadDetail | null {
  if (!dbHandle) throw new Error('Database not initialized');
  const { db } = dbHandle;

  const [meta] = db.select().from(capturedEvents).where(eq(capturedEvents.id, id)).limit(1).all();
  if (!meta) return null;

  const [payload] = db
    .select()
    .from(eventPayloads)
    .where(eq(eventPayloads.eventId, id))
    .limit(1)
    .all();

  return {
    ...meta,
    headers: payload ? JSON.parse(payload.headersJson) : {},
    queryParams: payload ? JSON.parse(payload.queryParamsJson) : {},
    rawBody: payload?.rawBody ?? null,
    responseHeaders: payload ? JSON.parse(payload.responseHeadersJson) : {},
    responseBody: payload?.responseBody ?? null,
    contentType: payload?.contentType ?? null,
  };
}

function requireReplayEngine(): ReplayEngine {
  if (!replayEngine) throw new Error('Replay engine not initialized');
  return replayEngine;
}

/** Runs after a deletion, which has already worked. Says so if the files could not be cleaned. */
function cleanFiles(clean: (sqlite: DbHandle['sqlite']) => void, nextStep: string): void {
  if (!dbHandle) throw new Error('Database not initialized');
  try {
    clean(dbHandle.sqlite);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Deleted, but the text may still be readable in HookPulse's database files (${reason}). Close any other program that uses them, then ${nextStep}.`,
      { cause: err }
    );
  }
}

/** Runs without a pause, so no webhook or replay result can be written halfway through. */
function deleteAllData(): WorkerStatus {
  if (!dbHandle) throw new Error('Database not initialized');
  deleteAllRows(dbHandle.db);
  batchWriter?.discardPending();
  replayEngine?.cancelOpenRequests();
  broadcaster?.broadcastCleared();
  cleanFiles(wipeDeletedData, 'choose Delete all again');
  return computeStatus();
}

async function handleRpc(channel: keyof IpcContract, payload: unknown): Promise<unknown> {
  switch (channel) {
    case IPC_INVOKE.WORKER_GET_STATUS:
      return computeStatus();

    case IPC_INVOKE.WORKER_TOGGLE_PAUSE: {
      const { paused } = payload as { paused: boolean };
      requireReplayEngine().setPaused(paused);
      const status = computeStatus();
      sendToMain({ type: 'STATUS', status });
      return status;
    }

    case IPC_INVOKE.DATA_DELETE_ALL:
      return deleteAllData();

    case IPC_INVOKE.EVENTS_GET_PAGE:
      return queryEventPage(payload as EventPageRequest);

    case IPC_INVOKE.EVENT_GET_DETAIL: {
      const { id } = payload as { id: number };
      return queryEventDetail(id);
    }

    case IPC_INVOKE.REPLAY_ENQUEUE:
      return requireReplayEngine().enqueue(payload as CreateReplayInput);

    case IPC_INVOKE.REPLAY_LIST:
      return requireReplayEngine().list();

    case IPC_INVOKE.REPLAY_DELETE: {
      const { id } = payload as { id: number };
      requireReplayEngine().deleteJob(id);
      return cleanFiles(emptyWal, 'restart HookPulse');
    }

    case IPC_INVOKE.REPLAY_DELETE_ALL:
      requireReplayEngine().deleteAllJobs();
      return cleanFiles(emptyWal, 'restart HookPulse');

    default:
      throw new Error(`Channel not yet implemented in worker: ${String(channel)}`);
  }
}

async function initialize(config: WorkerInitConfig): Promise<void> {
  activeConfig = config;
  dbHandle = createDbClient(config.dbPath, config.migrationsFolder);
  if (isEmpty(dbHandle.db)) {
    // Finishes a "Delete all" that was cut short by closing the app. Quick, as there are no rows.
    try {
      wipeDeletedData(dbHandle.sqlite);
    } catch (err) {
      console.error('[HookPulse] Could not clean up the empty database:', err);
    }
  }

  broadcaster = new WsBroadcaster({
    port: config.wsPort,
    allowedOrigins: config.allowedOrigins,
    getStatus: computeStatus,
  });

  batchWriter = new BatchWriter({
    db: dbHandle.db,
    onBatchCommitted: (items) => {
      const [{ total }] = dbHandle!.db.select({ total: count() }).from(capturedEvents).all();
      broadcaster?.broadcastBatch(items, total);
    },
    onRetentionPruned: (deletedCount, remainingCount) => {
      broadcaster?.broadcastPruned(deletedCount, remainingCount);
    },
  });
  batchWriter.start();

  replayEngine = new ReplayEngine({
    db: dbHandle.db,
    onJobUpdated: (job) => broadcaster?.broadcastReplay(job),
  });
  replayEngine.start();

  sinkHandle = await createHttpSink({
    port: config.proxyPort,
    batchWriter,
  });

  healthStatus = 'RUNNING';
  lastError = undefined;
  sendToMain({ type: 'STATUS', status: computeStatus() });
}

async function shutdown(): Promise<void> {
  healthStatus = 'STOPPED';
  if (sinkHandle) {
    await sinkHandle.close();
    sinkHandle = null;
  }
  if (dbHandle) {
    // Must finish before the database closes: it writes interrupted jobs back to the queue
    await replayEngine?.stop();
    batchWriter?.stop();
    await broadcaster?.close(); broadcaster = null;
    dbHandle.close();
    dbHandle = null;
  }
  process.exit(0);
}

port.on('message', async (event: MessageEvent) => {
  const msg = event.data as MainToWorkerMessage;

  if (msg.type === 'INIT') {
    try {
      await initialize(msg.config);
    } catch (err) {
      healthStatus = 'ERROR';
      lastError = err instanceof Error ? err.message : String(err);
      sendToMain({ type: 'STATUS', status: computeStatus() });
    }
    return;
  }

  if (msg.type === 'RPC_REQ') {
    try {
      const data = await handleRpc(msg.channel, msg.payload);
      sendToMain({ type: 'RPC_RES', requestId: msg.requestId, ok: true, data });
    } catch (err) {
      sendToMain({
        type: 'RPC_RES',
        requestId: msg.requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === 'SHUTDOWN') {
    await shutdown();
  }
});