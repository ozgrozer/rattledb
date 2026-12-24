import { sql } from "drizzle-orm";
import { drizzle, type RattleDBDrizzleDatabase } from "rattledb-drizzle";
import * as schema from "./schema";

// Reuse one client across Next.js dev hot reloads.
const globalForDb = globalThis as unknown as {
  rattledb?: RattleDBDrizzleDatabase<typeof schema>;
  rattledbNotesSchema?: Promise<void>;
};

export const db =
  globalForDb.rattledb ??
  drizzle(
    {
      url: process.env.RATTLEDB_URL ?? "http://127.0.0.1:5439",
      token: process.env.RATTLEDB_TOKEN,
    },
    { schema },
  );

if (process.env.NODE_ENV !== "production") globalForDb.rattledb = db;

/**
 * Creates the `notes` table if it does not exist yet, so the example works
 * out of the box without any manual SQL or migration step. Runs once per process.
 */
export function ensureSchema(): Promise<void> {
  if (!globalForDb.rattledbNotesSchema) {
    globalForDb.rattledbNotesSchema = db
      .run(
        sql`CREATE TABLE IF NOT EXISTS notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          content TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`,
      )
      .then(() => undefined)
      .catch((err: unknown) => {
        // Let the next request retry if RattleDB was not reachable yet.
        globalForDb.rattledbNotesSchema = undefined;
        throw err;
      });
  }
  return globalForDb.rattledbNotesSchema;
}

export * from "./schema";
