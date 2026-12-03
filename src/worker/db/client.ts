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

  const db = drizzle(sqlite, { schema });
  migrate(db, { migrationsFolder });

  return {
    sqlite,
    db,
    close: () => sqlite.close(),
  };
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