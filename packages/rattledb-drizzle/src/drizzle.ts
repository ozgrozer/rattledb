/**
 * Drizzle ORM adapter for RattleDB, built on drizzle-orm/sqlite-proxy.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  drizzle as drizzleProxy,
  type AsyncBatchRemoteCallback,
  type RemoteCallback,
  type SqliteRemoteDatabase,
} from "drizzle-orm/sqlite-proxy";
import type { DrizzleConfig } from "drizzle-orm";
import {
  RattleDBClient,
  type RattleDBClientOptions,
  type RattleDBMethod,
  type RattleDBParam,
} from "./client.js";

export type RattleDBDrizzleDatabase<TSchema extends Record<string, unknown> = Record<string, never>> =
  SqliteRemoteDatabase<TSchema> & {
    /** The underlying HTTP client. */
    $client: RattleDBClient;
  };

export interface RattleDBDrizzleConfig<TSchema extends Record<string, unknown> = Record<string, never>>
  extends DrizzleConfig<TSchema>,
    Omit<RattleDBClientOptions, "url"> {
  /** Server URL when the first argument is not already a client. */
  url?: string;
}

export type RattleDBDrizzleInput = RattleDBClient | RattleDBClientOptions | string;

interface TxContext {
  sessionId: string;
}

const txStorage = new AsyncLocalStorage<TxContext>();

function toClient(input: RattleDBDrizzleInput | undefined, config: RattleDBDrizzleConfig<any>): RattleDBClient {
  if (input instanceof RattleDBClient) return input;
  const { token, timeoutMs, headers, fetch, url } = config;
  const base: RattleDBClientOptions =
    typeof input === "string" ? { url: input } : input === undefined ? { url } : { ...input };
  return new RattleDBClient({
    ...base,
    ...(base.token === undefined && token !== undefined ? { token } : {}),
    ...(base.timeoutMs === undefined && timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(base.headers === undefined && headers !== undefined ? { headers } : {}),
    ...(base.fetch === undefined && fetch !== undefined ? { fetch } : {}),
  });
}

/**
 * Creates a Drizzle SQLite database backed by RattleDB.
 *
 * ```ts
 * const db = drizzle("http://127.0.0.1:5439", { schema });
 * const rows = await db.select().from(users);
 * ```
 */
export function drizzle<TSchema extends Record<string, unknown> = Record<string, never>>(
  clientOrUrl?: RattleDBDrizzleInput,
  config: RattleDBDrizzleConfig<TSchema> = {},
): RattleDBDrizzleDatabase<TSchema> {
  const client = toClient(clientOrUrl, config);

  const callback: RemoteCallback = async (sql, params, method) => {
    const sessionId = txStorage.getStore()?.sessionId;
    const res = await client.query(
      sql,
      params as RattleDBParam[],
      method as RattleDBMethod,
      sessionId ? { sessionId } : {},
    );
    // Drizzle's single-query "get" expects `rows` to be the row itself (or undefined),
    // whereas the wire protocol always returns an array of rows.
    if (method === "get") {
      return { rows: res.rows[0] as unknown as unknown[] };
    }
    return { rows: res.rows };
  };

  const batchCallback: AsyncBatchRemoteCallback = async (batch) => {
    const sessionId = txStorage.getStore()?.sessionId;
    const results = await client.batch(
      batch.map((q) => ({
        sql: q.sql,
        params: q.params as RattleDBParam[],
        method: q.method as RattleDBMethod,
      })),
      sessionId ? { sessionId } : {},
    );
    // Inside db.batch(), Drizzle reads rows[0] for "get", so keep arrays of rows.
    return results.map((r) => ({ rows: r.rows }));
  };

  const { url: _u, token: _t, timeoutMs: _to, headers: _h, fetch: _f, ...drizzleConfig } = config;
  const db = drizzleProxy(callback, batchCallback, drizzleConfig as DrizzleConfig<TSchema>) as
    RattleDBDrizzleDatabase<TSchema>;

  Object.defineProperty(db, "$client", { value: client, enumerable: false });

  // Interactive transactions are sent as separate begin/…/commit requests. Run the whole
  // transaction inside an AsyncLocalStorage context carrying a session id so the server can
  // pin all of its statements to one transaction.
  const originalTransaction = db.transaction.bind(db);
  db.transaction = (async (fn: any, txConfig?: any) => {
    const existing = txStorage.getStore();
    if (existing) {
      // Nested transaction: Drizzle uses savepoints on the same session.
      return originalTransaction(fn, txConfig);
    }
    const sessionId = randomUUID();
    try {
      return await txStorage.run({ sessionId }, () => originalTransaction(fn, txConfig));
    } finally {
      // Releases the session; rolls back if the transaction is somehow still open.
      await client.closeSession(sessionId).catch(() => undefined);
    }
  }) as typeof db.transaction;

  return db;
}
