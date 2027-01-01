import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CreateReplayInput, ReplayJobSummary } from '../../src/shared/types';
import { deleteAllRows, type DbHandle } from '../../src/worker/db/client';
import { replayQueue } from '../../src/worker/db/schema';
import {
  computeBackoffMs,
  isRetryableStatus,
  ReplayEngine,
  sanitizeReplayHeaders,
  type ReplayEngineOptions,
} from '../../src/worker/replay-engine';
import { createTestDb } from './helpers';

const INPUT: CreateReplayInput = {
  targetUrl: 'http://localhost:9/hook',
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: '{"a":1}',
};

describe('computeBackoffMs', () => {
  const options = { baseDelayMs: 1_000, maxDelayMs: 60_000 };

  it('doubles after every attempt', () => {
    const longest = [1, 2, 3, 4].map((n) => computeBackoffMs(n, options, () => 1));
    expect(longest).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it('spreads jobs over the second half of the delay', () => {
    expect(computeBackoffMs(3, options, () => 0)).toBe(2_000);
    expect(computeBackoffMs(3, options, () => 0.5)).toBe(3_000);
    expect(computeBackoffMs(3, options, () => 1)).toBe(4_000);
  });

  it('never exceeds the ceiling, however many attempts were made', () => {
    expect(computeBackoffMs(20, options, () => 1)).toBe(60_000);
    expect(computeBackoffMs(5_000, options, () => 1)).toBe(60_000);
  });
});

describe('isRetryableStatus', () => {
  it.each([408, 425, 429, 500, 502, 503, 504])('retries %i', (status) => {
    expect(isRetryableStatus(status)).toBe(true);
  });
  it.each([301, 302, 400, 401, 404, 410, 422])('does not retry %i', (status) => {
    expect(isRetryableStatus(status)).toBe(false);
  });
});

describe('sanitizeReplayHeaders', () => {
  it('keeps webhook headers and drops those that belong to the original connection', () => {
    expect(
      sanitizeReplayHeaders({
        'X-Razorpay-Signature': 'sig',
        'content-type': 'application/json',
        host: 'localhost:4040',
        'content-length': '7',
        connection: 'keep-alive, X-Hop',
        'x-hop': '1',
        'transfer-encoding': 'chunked',
      })
    ).toEqual({ 'x-razorpay-signature': 'sig', 'content-type': 'application/json' });
  });
});

describe('ReplayEngine', () => {
  let handle: DbHandle;
  let engine: ReplayEngine | null = null;
  let history: string[];
  const fetchMock = vi.fn<typeof fetch>();

  const createEngine = (options: Partial<ReplayEngineOptions> = {}): ReplayEngine => {
    engine = new ReplayEngine({
      db: handle.db,
      fetch: fetchMock,
      random: () => 1,
      onJobUpdated: (job: ReplayJobSummary) => history.push(job.status),
      ...options,
    });
    return engine;
  };

  const readRow = (id: number): typeof replayQueue.$inferSelect =>
    handle.db.select().from(replayQueue).where(eq(replayQueue.id, id)).all()[0];

  /** Lets the engine's promises settle without moving the clock. */
  const settle = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    vi.useFakeTimers({ now: 1_000_000 });
    handle = createTestDb();
    history = [];
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('ok', { status: 200 }));
  });

  afterEach(async () => {
    await engine?.stop();
    engine = null;
    vi.useRealTimers();
    handle.close();
  });

  it('delivers a job on the first try', async () => {
    const replay = createEngine();
    replay.start();
    const job = replay.enqueue(INPUT);
    await settle();

    expect(history).toEqual(['PENDING', 'IN_FLIGHT', 'DELIVERED']);
    expect(readRow(job.id)).toMatchObject({
      status: 'DELIVERED',
      attemptCount: 1,
      lastStatusCode: 200,
      lastResponseBody: 'ok',
      lastError: null,
      nextRetryAt: null,
    });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://localhost:9/hook');
    expect(init).toMatchObject({
      method: 'POST',
      body: '{"a":1}',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', 'x-hookpulse-replay-id': String(job.id) },
    });
  });

  it('backs off while the endpoint is down and delivers once it recovers', async () => {
    fetchMock
      .mockRejectedValueOnce(
        new TypeError('fetch failed', { cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }) })
      )
      .mockResolvedValueOnce(new Response('', { status: 503 }));
    const replay = createEngine();
    replay.start();
    const { id } = replay.enqueue(INPUT);
    await settle();
    expect(readRow(id)).toMatchObject({
      status: 'BACKOFF',
      attemptCount: 1,
      nextRetryAt: 1_001_000,
      lastError: 'fetch failed: ECONNREFUSED',
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(readRow(id)).toMatchObject({ status: 'BACKOFF', nextRetryAt: 1_003_000 });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(readRow(id)).toMatchObject({ status: 'DELIVERED', attemptCount: 3 });
    expect(history).toEqual([
      'PENDING',
      'IN_FLIGHT',
      'BACKOFF',
      'IN_FLIGHT',
      'BACKOFF',
      'IN_FLIGHT',
      'DELIVERED',
    ]);
  });

  it('gives up after the last allowed attempt', async () => {
    fetchMock.mockImplementation(async () => new Response('', { status: 500 }));
    const replay = createEngine();
    replay.start();
    const { id } = replay.enqueue(INPUT);
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(readRow(id)).toMatchObject({
      status: 'DEAD_LETTER',
      attemptCount: 5,
      nextRetryAt: null,
      lastError: 'Endpoint answered 500',
    });
  });

  it.each([400, 404, 302])('gives up at once on a %i, which a retry cannot fix', async (status) => {
    fetchMock.mockImplementation(async () => new Response(null, { status }));
    const replay = createEngine();
    replay.start();
    const { id } = replay.enqueue(INPUT);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readRow(id)).toMatchObject({ status: 'DEAD_LETTER', lastStatusCode: status });
  });

  it('holds jobs while paused and sends them on resume', async () => {
    const replay = createEngine();
    replay.start();
    replay.setPaused(true);
    replay.enqueue(INPUT);
    replay.enqueue(INPUT);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replay.list().counts.PENDING).toBe(2);

    replay.setPaused(false);
    await settle();
    expect(replay.list().counts.DELIVERED).toBe(2);
  });

  it('never sends more jobs at once than its limit allows', async () => {
    let open = 0;
    let mostOpen = 0;
    fetchMock.mockImplementation(async () => {
      open += 1;
      mostOpen = Math.max(mostOpen, open);
      await new Promise((resolve) => setTimeout(resolve, 50));
      open -= 1;
      return new Response('ok');
    });
    const replay = createEngine({ concurrency: 3 });
    replay.start();
    for (let i = 0; i < 10; i++) replay.enqueue(INPUT);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(mostOpen).toBe(3);
    expect(replay.list().counts.DELIVERED).toBe(10);
  });

  describe('restart recovery', () => {
    const insertInFlight = (attemptCount: number): number =>
      handle.db
        .insert(replayQueue)
        .values({
          targetUrl: INPUT.targetUrl,
          method: 'POST',
          headersJson: '{}',
          status: 'IN_FLIGHT',
          attemptCount,
          createdAt: 1,
          updatedAt: 1,
        })
        .returning({ id: replayQueue.id })
        .all()[0].id;

    it('sends a job again if a crash cut it off', async () => {
      const id = insertInFlight(1);
      createEngine().start();
      await settle();
      expect(readRow(id)).toMatchObject({ status: 'DELIVERED', attemptCount: 2 });
    });

    it('does not retry forever if the job was on its last attempt', async () => {
      const id = insertInFlight(5);
      createEngine().start();
      await settle();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(readRow(id).status).toBe('DEAD_LETTER');
    });

    it('waits for the saved retry time instead of starting over', async () => {
      fetchMock.mockResolvedValueOnce(new Response('', { status: 503 }));
      const first = createEngine();
      first.start();
      const { id } = first.enqueue(INPUT);
      await settle();
      await first.stop();

      createEngine().start();
      await vi.advanceTimersByTimeAsync(999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(readRow(id)).toMatchObject({ status: 'DELIVERED', attemptCount: 2 });
    });
  });

  it('hands an open request back to the queue on shutdown without using up an attempt', async () => {
    fetchMock.mockImplementation(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    const replay = createEngine();
    replay.start();
    const { id } = replay.enqueue(INPUT);
    expect(readRow(id)).toMatchObject({ status: 'IN_FLIGHT', attemptCount: 1 });

    await replay.stop();
    expect(readRow(id)).toMatchObject({ status: 'BACKOFF', attemptCount: 0 });
  });

  it('drops waiting and open replays when all data is deleted, then carries on', async () => {
    const signals: Array<AbortSignal | null | undefined> = [];
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          signals.push(init?.signal);
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        })
    );
    const replay = createEngine({ concurrency: 1 });
    replay.start();
    replay.enqueue(INPUT);
    replay.enqueue(INPUT);
    expect(replay.list().counts).toMatchObject({ IN_FLIGHT: 1, PENDING: 1 });
    history = [];

    deleteAllRows(handle.db);
    replay.cancelOpenRequests();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(signals[0]?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(history).toEqual([]);
    expect(replay.list().jobs).toEqual([]);

    const { id } = replay.enqueue(INPUT);
    await settle();
    expect(readRow(id)).toMatchObject({ id: 3, status: 'DELIVERED' });
  });

  it('deletes one replay and leaves the others alone', async () => {
    const aborted: string[] = [];
    fetchMock.mockImplementation(
      (url, init) =>
        new Promise((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted.push(String(url));
            reject(init.signal?.reason);
          });
          setTimeout(() => resolve(new Response('ok')), 1_000);
        })
    );
    const replay = createEngine({ concurrency: 2 });
    replay.start();
    const [open, other, waiting] = ['open', 'other', 'waiting'].map((name) =>
      replay.enqueue({ ...INPUT, targetUrl: `http://localhost:9/${name}` })
    );

    replay.deleteJob(waiting.id);
    replay.deleteJob(open.id);
    replay.deleteJob(open.id);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(aborted).toEqual(['http://localhost:9/open']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(replay.list().jobs).toMatchObject([{ id: other.id, status: 'DELIVERED' }]);
  });

  it('keeps only the most recent finished jobs', async () => {
    const replay = createEngine({ finishedRetention: 3, concurrency: 1 });
    replay.start();
    for (let i = 0; i < 6; i++) replay.enqueue(INPUT);
    await vi.advanceTimersByTimeAsync(100);
    expect(replay.list().jobs.map((job) => job.id)).toEqual([6, 5, 4]);
  });

  it('stores only the first part of a large response', async () => {
    fetchMock.mockImplementation(async () => new Response('x'.repeat(10_000)));
    const replay = createEngine({ maxResponseBytes: 1_000 });
    replay.start();
    const { id } = replay.enqueue(INPUT);
    await settle();
    expect(readRow(id).lastResponseBody).toHaveLength(1_000);
    expect(replay.list().jobs[0].lastResponsePreview).toHaveLength(300);
  });

  it.each([
    ['a URL that cannot be parsed', { targetUrl: 'nope' }],
    ['a protocol other than HTTP', { targetUrl: 'file:///etc/passwd' }],
    ['credentials in the URL', { targetUrl: 'http://user:pw@localhost/' }],
    ['a method fetch cannot send', { method: 'TRACE' }],
    ['a header value with a line break', { headers: { 'x-a': 'one\r\ntwo' } }],
    ['too many attempts', { maxAttempts: 21 }],
    ['zero attempts', { maxAttempts: 0 }],
  ])('refuses %s', (_name, override) => {
    const replay = createEngine();
    expect(() => replay.enqueue({ ...INPUT, ...override })).toThrow();
    expect(replay.list().jobs).toEqual([]);
  });

  describe('against a real HTTP server', () => {
    let server: http.Server;
    let respond: http.RequestListener;
    let url: string;

    beforeEach(async () => {
      vi.useRealTimers();
      server = http.createServer((req, res) => respond(req, res));
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook?x=1`;
    });

    afterEach(() => {
      server.closeAllConnections();
      server.close();
    });

    it('sends the same method, path, headers and body bytes', async () => {
      const body = '{"note":"₹499 – paid",  "spacing": "kept"}';
      const received = new Promise<{ req: http.IncomingMessage; body: string }>((resolve) => {
        respond = async (req, res) => {
          const chunks: Buffer[] = [];
          for await (const chunk of req) chunks.push(chunk);
          res.end('thanks');
          resolve({ req, body: Buffer.concat(chunks).toString('utf8') });
        };
      });
      const replay = createEngine({ fetch: globalThis.fetch });
      replay.start();
      replay.enqueue({
        ...INPUT,
        targetUrl: url,
        body,
        headers: { 'x-razorpay-signature': 'abc', host: 'old-host', 'content-length': '3' },
      });

      const result = await received;
      expect(result.body).toBe(body);
      expect(result.req).toMatchObject({ method: 'POST', url: '/hook?x=1' });
      expect(result.req.headers).toMatchObject({
        'x-razorpay-signature': 'abc',
        host: new URL(url).host,
        'content-length': String(Buffer.byteLength(body)),
      });
      await vi.waitFor(() => expect(replay.list().counts.DELIVERED).toBe(1));
    });

    it('gives up at once on a port that fetch refuses to use', async () => {
      const replay = createEngine({ fetch: globalThis.fetch });
      replay.start();
      replay.enqueue({ ...INPUT, targetUrl: 'http://127.0.0.1:6000/' });
      await vi.waitFor(() => expect(replay.list().counts.DEAD_LETTER).toBe(1));
      expect(replay.list().jobs[0].lastError).toContain('port is blocked');
    });

    it('stops waiting for an endpoint that never answers', async () => {
      respond = () => {};
      const replay = createEngine({ fetch: globalThis.fetch, timeoutMs: 100 });
      replay.start();
      replay.enqueue({ ...INPUT, targetUrl: url });
      await vi.waitFor(() => expect(replay.list().counts.BACKOFF).toBe(1));
      expect(replay.list().jobs[0].lastError).toBe('No answer within 100 ms');
    });
  });
});
