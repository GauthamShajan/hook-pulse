import { index, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const capturedEvents = sqliteTable(
  'captured_events',
  {
    id: integer('id').primaryKey(),
    receivedAt: integer('received_at').notNull(),
    method: text('method').notNull(),
    path: text('path').notNull(),
    statusCode: integer('status_code'),
    latencyMs: integer('latency_ms').notNull(),
    bodySizeBytes: integer('body_size_bytes').notNull(),
    isTruncated: integer('is_truncated', { mode: 'boolean' }).notNull().default(false),
    externalId: text('external_id'),
    sourceIp: text('source_ip'),
  },
  (table) => [
    index('idx_captured_events_received_at').on(table.receivedAt),
    index('idx_captured_events_status_code').on(table.statusCode),
  ]
);

export const eventPayloads = sqliteTable('event_payloads', {
  eventId: integer('event_id')
    .primaryKey()
    .references(() => capturedEvents.id, { onDelete: 'cascade' }),
  headersJson: text('headers_json').notNull(),
  queryParamsJson: text('query_params_json').notNull(),
  rawBody: text('raw_body'),
  responseHeadersJson: text('response_headers_json').notNull(),
  responseBody: text('response_body'),
  contentType: text('content_type'),
});

export const replayQueue = sqliteTable(
  'replay_queue',
  {
    // Receivers use this number to ignore repeats, so it must stay unique even after "Delete all"
    id: integer('id').primaryKey({ autoIncrement: true }),
    sourceEventId: integer('source_event_id').references(() => capturedEvents.id, {
      onDelete: 'set null',
    }),
    targetUrl: text('target_url').notNull(),
    method: text('method').notNull(),
    headersJson: text('headers_json').notNull(),
    body: text('body'),
    status: text('status').notNull().default('PENDING'),
    attemptCount: integer('attempt_count').notNull().default(0),
    maxAttempts: integer('max_attempts').notNull().default(5),
    nextRetryAt: integer('next_retry_at'),
    lastStatusCode: integer('last_status_code'),
    lastLatencyMs: integer('last_latency_ms'),
    lastResponseHeadersJson: text('last_response_headers_json'),
    lastResponseBody: text('last_response_body'),
    lastError: text('last_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [
    index('idx_replay_queue_status_next_retry').on(table.status, table.nextRetryAt),
  ]
);