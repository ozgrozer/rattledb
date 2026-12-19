import { drizzle, type RattleDBDrizzleDatabase } from "rattledb-drizzle";
import * as schema from "./schema";

// Reuse one client across Next.js dev hot reloads.
const globalForDb = globalThis as unknown as {
  rattledb?: RattleDBDrizzleDatabase<typeof schema>;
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

export * from "./schema";
