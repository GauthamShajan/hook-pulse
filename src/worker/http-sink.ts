import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { URL } from 'node:url';
import type { EventSummary } from '../shared/types';
import type { HookpulseDb } from './db/client';
import { capturedEvents, eventPayloads } from './db/schema';

const MAX_BODY_BYTES = 512 * 1024; // 512 KB storage ceiling

export interface HttpSinkOptions {
  port: number;
  host?: string;
  db: HookpulseDb;
  onEventCaptured?: (event: EventSummary) => void;
}

function normalizeHeaders(rawHeaders: http.IncomingHttpHeaders): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (typeof value === 'string') {
      normalized[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      normalized[key.toLowerCase()] = value.join(', ');
    }
  }
  return normalized;
}

function extractExternalId(headers: Record<string, string>): string | null {
  return (
    headers['x-request-id'] ??
    headers['x-razorpay-event-id'] ??
    headers['stripe-signature']?.slice(0, 32) ??
    headers['x-github-delivery'] ??
    null
  );
}

function readBoundedBody(req: IncomingMessage): Promise<{
  rawBody: string | null;
  bodySizeBytes: number;
  isTruncated: boolean;
}> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let storedBytes = 0;
    let totalBytes = 0;
    let isTruncated = false;

    req.on('data', (chunk: Buffer) => {
      totalBytes += chunk.length;
      if (storedBytes < MAX_BODY_BYTES) {
        const remaining = MAX_BODY_BYTES - storedBytes;
        if (chunk.length <= remaining) {
          chunks.push(chunk);
          storedBytes += chunk.length;
        } else {
          chunks.push(chunk.subarray(0, remaining));
          storedBytes += remaining;
          isTruncated = true;
        }
      } else {
        isTruncated = true;
      }
    });

    req.on('end', () => {
      if (totalBytes === 0) {
        resolve({ rawBody: null, bodySizeBytes: 0, isTruncated: false });
        return;
      }
      resolve({
        rawBody: Buffer.concat(chunks, storedBytes).toString('utf8'),
        bodySizeBytes: totalBytes,
        isTruncated,
      });
    });

    req.on('error', reject);
  });
}

export function createHttpSink(options: HttpSinkOptions): Promise<{
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}> {
  const host = options.host ?? '127.0.0.1';

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const startNs = process.hrtime.bigint();
    const receivedAt = Date.now();

    try {
      const parsedUrl = new URL(req.url ?? '/', `http://${host}:${options.port}`);
      const pathWithQuery = `${parsedUrl.pathname}${parsedUrl.search}`;
      const queryParams: Record<string, string> = {};
      parsedUrl.searchParams.forEach((value, key) => {
        queryParams[key] = value;
      });

      const headers = normalizeHeaders(req.headers);
      const { rawBody, bodySizeBytes, isTruncated } = await readBoundedBody(req);

      const responseStatus = 200;
      const responsePayload = JSON.stringify({ ok: true, receivedAt });
      const responseHeaders = {
        'content-type': 'application/json',
        'x-powered-by': 'HookPulse',
      };

      res.writeHead(responseStatus, responseHeaders);
      res.end(responsePayload);

      const latencyMs = Math.max(1, Number((process.hrtime.bigint() - startNs) / 1_000_000n));
      const method = (req.method ?? 'GET').toUpperCase();
      const externalId = extractExternalId(headers);
      const sourceIp = req.socket.remoteAddress ?? null;

      // Day 2 direct transactional insert (replaced by 100ms BatchWriter on Day 3)
      const inserted = options.db.transaction((tx) => {
        const [row] = tx
          .insert(capturedEvents)
          .values({
            receivedAt,
            method,
            path: pathWithQuery,
            statusCode: responseStatus,
            latencyMs,
            bodySizeBytes,
            isTruncated,
            externalId,
            sourceIp,
          })
          .returning({ id: capturedEvents.id })
          .all();

        tx.insert(eventPayloads)
          .values({
            eventId: row.id,
            headersJson: JSON.stringify(headers),
            queryParamsJson: JSON.stringify(queryParams),
            rawBody,
            responseHeadersJson: JSON.stringify(responseHeaders),
            responseBody: responsePayload,
            contentType: headers['content-type'] ?? null,
          })
          .run();

        return row;
      });

      options.onEventCaptured?.({
        id: inserted.id,
        receivedAt,
        method,
        path: pathWithQuery,
        statusCode: responseStatus,
        latencyMs,
        bodySizeBytes,
        isTruncated,
        externalId,
        sourceIp,
      });
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'Ingestion error' }));
      }
      console.error('[HookPulse HttpSink] Request failed:', err);
    }
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      server.removeListener('error', reject);
      const addr = server.address();
      const boundPort = typeof addr === 'object' && addr ? addr.port : options.port;
      resolve({
        server,
        port: boundPort,
        close: () =>
          new Promise<void>((resClose, rejClose) => {
            server.close((err) => (err ? rejClose(err) : resClose()));
          }),
      });
    });
  });
}