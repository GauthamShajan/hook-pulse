import fs from 'node:fs';
import { and, count, desc, eq, gte, inArray, like, lt, lte, or } from 'drizzle-orm';
import { IPC_INVOKE, type IpcContract } from '../shared/ipc-channels';
import type {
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
import { createDbClient, type DbHandle } from './db/client';
import { capturedEvents, eventPayloads, replayQueue } from './db/schema';
import { createHttpSink } from './http-sink';
import { BatchWriter } from './batch-writer';
import { WsBroadcaster } from './ws-broadcaster';
import type { ParentPort } from 'electron';

const port = (process as NodeJS.Process & { parentPort?: ParentPort }).parentPort;


if (!port) {
  throw new Error('HookPulse worker must be spawned as an Electron UtilityProcess');
}

const startedAt = Date.now();
const MAX_RETENTION_EVENTS = 50_000;

let dbHandle: DbHandle | null = null;
let sinkHandle: Awaited<ReturnType<typeof createHttpSink>> | null = null;
let activeConfig: WorkerInitConfig | null = null;
let healthStatus: WorkerStatus['status'] = 'STARTING';
let isForwardingPaused = false;
let lastError: string | undefined;
let batchWriter: BatchWriter | null = null;
let broadcaster: WsBroadcaster | null = null;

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
    isForwardingPaused,
    dbSizeBytes: activeConfig ? getDbSizeBytes(activeConfig.dbPath) : 0,
    lastError,
  };
}

function queryEventPage(req: EventPageRequest): EventPageResponse {
  if (!dbHandle) throw new Error('Database not initialized');
  const { db } = dbHandle;

  const conditions = [];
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
    const pattern = `%${filter.search.trim()}%`;
    conditions.push(or(like(capturedEvents.path, pattern), like(capturedEvents.externalId, pattern)));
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

async function handleRpc(channel: keyof IpcContract, payload: unknown): Promise<unknown> {
  switch (channel) {
    case IPC_INVOKE.WORKER_GET_STATUS:
      return computeStatus();

    case IPC_INVOKE.WORKER_TOGGLE_PAUSE: {
      const { paused } = payload as { paused: boolean };
      isForwardingPaused = paused;
      const status = computeStatus();
      sendToMain({ type: 'STATUS', status });
      return status;
    }

    case IPC_INVOKE.EVENTS_GET_PAGE:
      return queryEventPage(payload as EventPageRequest);

    case IPC_INVOKE.EVENT_GET_DETAIL: {
      const { id } = payload as { id: number };
      return queryEventDetail(id);
    }

    default:
      throw new Error(`Channel not yet implemented in worker: ${String(channel)}`);
  }
}

async function initialize(config: WorkerInitConfig): Promise<void> {
  activeConfig = config;
  dbHandle = createDbClient(config.dbPath, config.migrationsFolder);

  broadcaster = new WsBroadcaster({
    port: config.wsPort,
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
    batchWriter?.stop()
    await broadcaster?.close(); broadcaster = null;
    dbHandle.close();
    dbHandle = null;
  }
  process.exit(0);
}

port.on('message', async (event:any) => {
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