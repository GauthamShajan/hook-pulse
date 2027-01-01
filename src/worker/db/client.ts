import Database from 'better-sqlite3';
import { count, inArray, asc } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import * as schema from './schema';

export type HookpulseDb = BetterSQLite3Database<typeof schema>;

export interface DbHandle {
  sqlite: Database.Database;
  db: HookpulseDb;
  close: () => void;
}

export function createDbClient(dbPath: string, migrationsFolder: string): DbHandle {
  const sqlite = new Database(dbPath);

  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('synchronous = NORMAL');
  // Overwrites deleted text with zeros. SQLite would otherwise leave it readable in the file.
  sqlite.pragma('secure_delete = ON');

  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });

  return {
    sqlite,
    db,
    close: () => sqlite.close(),
  };
}

/** Deletes every webhook and replay. Call `wipeDeletedData` next to clean the files. */
export function deleteAllRows(db: HookpulseDb): void {
  db.transaction((tx) => {
    // Events go last: SQLite searches the tables that point at them for every event it deletes
    tx.delete(schema.replayQueue).run();
    tx.delete(schema.eventPayloads).run();
    tx.delete(schema.capturedEvents).run();
  });
}

export function isEmpty(db: HookpulseDb): boolean {
  return [schema.capturedEvents, schema.replayQueue].every(
    (table) => db.select({ id: table.id }).from(table).limit(1).all().length === 0
  );
}

/**
 * Rebuilds the file without its free space, which can hold text deleted by versions of the app that
 * did not use `secure_delete`. Slow while many rows are stored, so only use it on an empty database.
 */
export function wipeDeletedData(sqlite: Database.Database): void {
  sqlite.exec('VACUUM');
  emptyWal(sqlite);
}

/** The `-wal` file holds copies of recent writes. Moves them into the main file and empties it. */
export function emptyWal(sqlite: Database.Database): void {
  const [{ busy }] = sqlite.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
  if (busy !== 0) throw new Error('database is locked');
}

export function pruneRingBuffer(
  db: HookpulseDb,
  maxEvents = 50_000,
  batchSize = 1_000
): { deletedCount: number; remainingCount: number } {
  const [{ total }] = db.select({ total: count() }).from(schema.capturedEvents).all();

  if (total <= maxEvents) {
    return { deletedCount: 0, remainingCount: total };
  }

  const toPrune = Math.min(batchSize, total - maxEvents);

  const deletedCount = db.transaction((tx) => {
    const oldestRows = tx
      .select({ id: schema.capturedEvents.id })
      .from(schema.capturedEvents)
      .orderBy(asc(schema.capturedEvents.id))
      .limit(toPrune)
      .all();

    if (oldestRows.length === 0) {
      return 0;
    }

    const ids = oldestRows.map((r) => r.id);
    tx.delete(schema.capturedEvents).where(inArray(schema.capturedEvents.id, ids)).run();
    return ids.length;
  });

  return {
    deletedCount,
    remainingCount: total - deletedCount,
  };
}