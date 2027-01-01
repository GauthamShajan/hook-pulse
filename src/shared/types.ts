/**
 * HookPulse — Shared Wire DTOs & Domain Contracts
 *
 * Shared across Electron Main, Preload, Ingestion UtilityProcess, and React Renderer.
 * Keep all fields strictly JSON / Structured-Clone serializable (primitives, plain objects, arrays).
 */

// ---------------------------------------------------------------------------
// 1. Core HTTP & Webhook Primitives
// ---------------------------------------------------------------------------

export type HttpMethod =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'OPTIONS'
  | 'HEAD'
  | (string & {});

export type StatusGroup = 'ALL' | '2XX' | '3XX' | '4XX' | '5XX';

/**
 * Lightweight event metadata row stored in `captured_events`.
 * Broadcast over the local WebSocket in 100ms batches and used by the virtualized event log.
 * Kept narrow (~100 bytes) to maximize SQLite 4 KB B-tree leaf page density.
 */
export interface EventSummary {
  /** Monotonic 64-bit SQLite INTEGER PRIMARY KEY (rowid alias) */
  id: number;
  /** Unix epoch timestamp in milliseconds when the proxy received the request */
  receivedAt: number;
  /** HTTP request verb */
  method: HttpMethod;
  /** Request pathname including query string (e.g. "/webhooks/razorpay?env=staging") */
  path: string;
  /** HTTP status code returned by the local sink or forwarded upstream target */
  statusCode: number | null;
  /** Total request handling / upstream forwarding duration in milliseconds */
  latencyMs: number;
  /** Raw request payload size in bytes prior to any truncation */
  bodySizeBytes: number;
  /** True if rawBody exceeded the 512 KB storage ceiling and was truncated */
  isTruncated: boolean;
  /** Optional provider event / request correlation header (e.g. X-Request-Id, X-Razorpay-Event-Id) */
  externalId: string | null;
  /** Source client IP address */
  sourceIp: string | null;
}

/**
 * Heavy payload detail stored in `event_payloads` (1:1 with `captured_events`).
 * Fetched lazily via typed IPC only when a user inspects a specific event row.
 */
export interface EventPayloadDetail extends EventSummary {
  /** Normalized lowercase request headers */
  headers: Record<string, string>;
  /** Parsed URL query parameters */
  queryParams: Record<string, string>;
  /** Raw unparsed HTTP request body (UTF-8 string) for exact HMAC signature verification */
  rawBody: string | null;
  /** Response headers returned to the webhook sender */
  responseHeaders: Record<string, string>;
  /** Response body returned to the webhook sender */
  responseBody: string | null;
  /** Detected request Content-Type header */
  contentType: string | null;
}

// ---------------------------------------------------------------------------
// 2. Cursor Pagination & Query Filters
// ---------------------------------------------------------------------------

export interface EventFilter {
  method?: HttpMethod | 'ALL';
  statusGroup?: StatusGroup;
  statusCode?: number;
  /** Debounced substring match against path or externalId */
  search?: string;
}

export interface EventPageRequest {
  /** Exclusive upper-bound event ID for keyset pagination (`WHERE id < cursorId`) */
  cursorId?: number;
  /** Number of rows to fetch per page (e.g. 200) */
  limit: number;
  filter?: EventFilter;
}

export interface EventPageResponse {
  items: EventSummary[];
  /** Next cursor ID to pass on subsequent scroll fetch; null when oldest row is reached */
  nextCursorId: number | null;
  /** Current total row count in `captured_events` (capped at 50,000 ring-buffer limit) */
  totalStoredCount: number;
}

// ---------------------------------------------------------------------------
// 3. Offline-First Replay Queue & State Machine
// ---------------------------------------------------------------------------

export type ReplayStatus =
  | 'PENDING'
  | 'IN_FLIGHT'
  | 'BACKOFF'
  | 'DELIVERED'
  | 'DEAD_LETTER';

export interface ReplayJob {
  id: number;
  /** Original captured event ID, or null for manually crafted requests */
  sourceEventId: number | null;
  /** Full destination URL (e.g. "http://localhost:3000/api/webhooks/stripe") */
  targetUrl: string;
  method: HttpMethod;
  headers: Record<string, string>;
  body: string | null;
  status: ReplayStatus;
  attemptCount: number;
  maxAttempts: number;
  /** Unix epoch ms when the background worker should next attempt delivery */
  nextRetryAt: number | null;
  lastStatusCode: number | null;
  lastLatencyMs: number | null;
  lastResponseHeaders: Record<string, string> | null;
  lastResponseBody: string | null;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * What the replay list shows. Bodies and headers stay in SQLite: with 200 jobs of up to 512 KB each,
 * sending them on every status change would flood the UI process.
 */
export type ReplayJobSummary = Omit<
  ReplayJob,
  'headers' | 'body' | 'lastResponseHeaders' | 'lastResponseBody'
> & {
  /** First characters of the last response body */
  lastResponsePreview: string | null;
};

export interface CreateReplayInput {
  sourceEventId?: number | null;
  targetUrl: string;
  method: HttpMethod;
  headers: Record<string, string>;
  body: string | null;
  /** Defaults to 5 attempts with exponential backoff + jitter */
  maxAttempts?: number;
}

export interface ReplayListResponse {
  /** Newest first, capped at 200 */
  jobs: ReplayJobSummary[];
  counts: Record<ReplayStatus, number>;
}

// ---------------------------------------------------------------------------
// 4. Ingestion Worker Health & Real-Time WebSocket Stream Protocol
// ---------------------------------------------------------------------------

export type WorkerHealthStatus =
  | 'STARTING'
  | 'RUNNING'
  | 'DEGRADED'
  | 'ERROR'
  | 'STOPPED';

export interface WorkerStatus {
  status: WorkerHealthStatus;
  /** Local HTTP ingestion sink port (default: 4040) */
  proxyPort: number;
  /** Local WebSocket broadcaster port for renderer stream updates */
  wsPort: number;
  uptimeMs: number;
  storedEventCount: number;
  /** Count-based ring buffer ceiling (default: 50,000) */
  maxRetentionEvents: number;
  pendingReplayCount: number;
  /** Chaos-testing toggle: when true, replay queue pauses delivery to accumulate backlog */
  isForwardingPaused: boolean;
  /** Current SQLite database + WAL file footprint in bytes */
  dbSizeBytes: number;
  lastError?: string;
}

export interface StreamStats {
  storedCount: number;
  avgLatencyMs: number;
  // pendingReplays: number;
  /** Rolling 60-second ingestion rate */
  eventsPerMin: number;
  // truncatedCount: number;
}

/**
 * Discriminated union of frames broadcast by the Worker WebSocket server
 * to the React renderer.
 */
export type WsMessage =
  | {
      type: 'WELCOME';
      status: WorkerStatus;
    }
  | {
      type: 'EVENT_BATCH';
      items: EventSummary[];
      stats: StreamStats;
    }
  | {
      type: 'STATS_TICK';
      stats: StreamStats;
    }
  | {
      type: 'REPLAY_UPDATED';
      job: ReplayJobSummary;
    }
  | {
      type: 'RETENTION_PRUNED';
      deletedCount: number;
      totalStoredCount: number;
    }
  | {
      /** Everything was deleted. Event IDs start again at 1, so the UI must forget the old ones. */
      type: 'DATA_CLEARED';
    };
