import path from 'node:path';
import { createDbClient, type DbHandle } from '../../src/worker/db/client';
import type { PendingCapture } from '../../src/worker/batch-writer';

export const MIGRATIONS = path.resolve(__dirname, '../../drizzle');

/** A real SQLite database with the real migrations, held in memory. */
export function createTestDb(): DbHandle {
  return createDbClient(':memory:', MIGRATIONS);
}

export function makeCapture(overrides: Partial<PendingCapture> = {}): PendingCapture {
  return {
    receivedAt: 1_000,
    method: 'POST',
    path: '/webhook',
    statusCode: 200,
    latencyMs: 1,
    bodySizeBytes: 2,
    isTruncated: false,
    externalId: null,
    sourceIp: '127.0.0.1',
    headersJson: '{}',
    queryParamsJson: '{}',
    rawBody: '{}',
    responseHeadersJson: '{}',
    responseBody: null,
    contentType: 'application/json',
    ...overrides,
  };
}
