import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BatchWriter } from '../../src/worker/batch-writer';
import {
  createDbClient,
  deleteAllRows,
  emptyWal,
  isEmpty,
  pruneRingBuffer,
  wipeDeletedData,
  type DbHandle,
} from '../../src/worker/db/client';
import { capturedEvents, eventPayloads, replayQueue } from '../../src/worker/db/schema';
import { ReplayEngine } from '../../src/worker/replay-engine';
import { makeCapture, MIGRATIONS } from './helpers';

const SECRET = 'sk_secret_4f9a';

describe('deleting all data', () => {
  let folder: string;
  let dbPath: string;
  let handle: DbHandle;

  const capture = (count: number, rawBody: string): void => {
    const writer = new BatchWriter({ db: handle.db });
    for (let i = 0; i < count; i++) {
      writer.enqueue(makeCapture({ rawBody, headersJson: `{"x-key":"${SECRET}"}` }));
    }
    writer.flush();
  };

  const addReplay = (status: string): number =>
    handle.db
      .insert(replayQueue)
      .values({
        sourceEventId: 1,
        targetUrl: `http://localhost/${SECRET}`,
        method: 'POST',
        headersJson: '{}',
        body: SECRET,
        status,
        createdAt: 1,
        updatedAt: 1,
      })
      .returning({ id: replayQueue.id })
      .all()[0].id;

  /** Which of the files on disk contain the secret, whether or not SQLite still uses that part */
  const filesWithSecret = (): string[] =>
    fs.readdirSync(folder).filter((name) => fs.readFileSync(path.join(folder, name)).includes(SECRET));

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'hookpulse-unit-'));
    dbPath = path.join(folder, 'hookpulse.db');
    handle = createDbClient(dbPath, MIGRATIONS);
  });

  afterEach(() => {
    handle.close();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it('removes every webhook and every replay, whatever its status', () => {
    capture(3, '{}');
    for (const status of ['PENDING', 'IN_FLIGHT', 'BACKOFF', 'DELIVERED', 'DEAD_LETTER']) {
      addReplay(status);
    }
    expect(isEmpty(handle.db)).toBe(false);

    deleteAllRows(handle.db);

    for (const table of [capturedEvents, eventPayloads, replayQueue]) {
      expect(handle.db.select().from(table).all()).toEqual([]);
    }
    expect(isEmpty(handle.db)).toBe(true);
  });

  it('leaves nothing readable in the database file or its WAL file', () => {
    // Older versions of the app left deleted text in the file
    handle.sqlite.pragma('secure_delete = OFF');
    // Bodies larger than a page are stored differently, so use both sizes
    capture(20, SECRET);
    capture(20, SECRET.repeat(2_000));
    addReplay('DELIVERED');
    handle.sqlite.pragma('wal_checkpoint(TRUNCATE)');
    pruneRingBuffer(handle.db, 30);
    capture(1, SECRET);
    expect(filesWithSecret()).toEqual(['hookpulse.db', 'hookpulse.db-wal']);

    deleteAllRows(handle.db);
    expect(filesWithSecret()).not.toEqual([]);

    wipeDeletedData(handle.sqlite);
    expect(filesWithSecret()).toEqual([]);
    expect(fs.statSync(`${dbPath}-wal`).size).toBe(0);
  });

  it.each([
    ['one replay', (engine: ReplayEngine, id: number) => engine.deleteJob(id)],
    ['all replays', (engine: ReplayEngine) => engine.deleteAllJobs()],
  ])('leaves nothing readable after deleting %s, without a rebuild', async (_name, remove) => {
    const engine = new ReplayEngine({
      db: handle.db,
      fetch: async () => new Response(SECRET.repeat(1_000), { status: 503 }),
      baseDelayMs: 1,
      maxDelayMs: 1,
    });
    engine.start();
    // Every try saves the row again, which could leave older copies of the body behind
    const { id } = engine.enqueue({
      targetUrl: 'http://localhost/hook',
      method: 'POST',
      headers: { 'x-key': SECRET },
      body: SECRET.repeat(2_000),
    });
    await vi.waitFor(() => expect(engine.list().counts.DEAD_LETTER).toBe(1));
    await engine.stop();
    capture(1, 'kept');
    expect(filesWithSecret()).not.toEqual([]);
    handle.db.update(eventPayloads).set({ headersJson: '{}' }).run();

    remove(engine, id);
    emptyWal(handle.sqlite);
    expect(filesWithSecret()).toEqual([]);
    expect(handle.db.select().from(eventPayloads).all()).toHaveLength(1);
  });

  it('reports it when another program stops the file from being cleaned', () => {
    capture(1, SECRET);
    handle.sqlite.pragma('busy_timeout = 0');
    const other = new Database(dbPath, { readonly: true });
    try {
      other.exec('BEGIN');
      other.prepare('SELECT count(*) FROM captured_events').get();
      deleteAllRows(handle.db);
      expect(() => wipeDeletedData(handle.sqlite)).toThrow('database is locked');
    } finally {
      other.close();
    }

    wipeDeletedData(handle.sqlite);
    expect(filesWithSecret()).toEqual([]);
  });

  it('never gives a new replay the number of a deleted one', () => {
    capture(1, '{}');
    addReplay('DELIVERED');
    addReplay('DELIVERED');
    deleteAllRows(handle.db);
    wipeDeletedData(handle.sqlite);
    handle.close();

    handle = createDbClient(dbPath, MIGRATIONS);
    capture(1, '{}');
    expect(addReplay('PENDING')).toBe(3);
  });

  it('keeps existing webhooks and replays when an older database is upgraded', () => {
    handle.close();
    fs.rmSync(dbPath);
    const oldMigrations = path.join(folder, 'old-migrations');
    fs.cpSync(MIGRATIONS, oldMigrations, { recursive: true });
    const journalPath = path.join(oldMigrations, 'meta/_journal.json');
    const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    fs.writeFileSync(journalPath, JSON.stringify({ ...journal, entries: [journal.entries[0]] }));

    handle = createDbClient(dbPath, oldMigrations);
    capture(2, 'kept');
    addReplay('DELIVERED');
    addReplay('BACKOFF');
    const before = handle.db.select().from(replayQueue).all();
    handle.close();

    handle = createDbClient(dbPath, MIGRATIONS);
    fs.rmSync(oldMigrations, { recursive: true });
    expect(handle.db.select().from(replayQueue).all()).toEqual(before);
    expect(handle.db.select().from(eventPayloads).all()).toHaveLength(2);
    expect(addReplay('PENDING')).toBe(3);
  });
});
