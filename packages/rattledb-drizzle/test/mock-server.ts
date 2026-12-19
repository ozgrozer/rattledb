/**
 * In-process mock of RattleDB's `--serve` HTTP/JSON endpoint, backed by Node's built-in
 * SQLite (node:sqlite). Implements docs/wire-protocol.md: /query, /batch, /health, /session.
 */
import http from "node:http";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { AddressInfo } from "node:net";

type Method = "all" | "get" | "run" | "values";
interface QueryBody {
  sql: string;
  params?: unknown[];
  method?: Method;
}
interface Result {
  rows: unknown[][];
  columns: string[];
  changes: number;
  lastInsertRowid: number;
}

class HttpError extends Error {
  status: number;
  code: string;
  index?: number;
  constructor(status: number, message: string, code = "SQL_ERROR", index?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.index = index;
  }
}

interface Session {
  inTx: boolean;
  savepoints: number;
  lastUsed: number;
}

const TX_BEGIN = /^\s*begin\b(\s+(deferred|immediate|exclusive))?(\s+transaction)?\s*;?\s*$/i;
const TX_COMMIT = /^\s*(commit|end)\b(\s+transaction)?\s*;?\s*$/i;
const TX_ROLLBACK = /^\s*rollback\s*(transaction)?\s*;?\s*$/i;
const TX_ANY = /^\s*(begin|commit|end|rollback|savepoint|release)\b/i;

export interface MockServerOptions {
  token?: string;
  /** Artificial delay per request, for timeout tests. */
  delayMs?: number;
}

export class MockRattleDBServer {
  readonly db = new DatabaseSync(":memory:");
  readonly requests: { method: string; path: string; session?: string }[] = [];
  private server: http.Server;
  private sessions = new Map<string, Session>();
  /** Session id that currently owns the open explicit transaction, if any. */
  private txOwner: string | null = null;
  private waiters: (() => void)[] = [];
  private opts: MockServerOptions;
  url = "";

  constructor(opts: MockServerOptions = {}) {
    this.opts = opts;
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    const addr = this.server.address() as AddressInfo;
    this.url = `http://127.0.0.1:${addr.port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    this.db.close();
  }

  private async acquire(session: string | undefined): Promise<void> {
    while (this.txOwner !== null && this.txOwner !== session) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
  }

  private releaseTx(): void {
    this.txOwner = null;
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }

  private lastRowid(): number {
    const st = this.db.prepare("select last_insert_rowid() as r");
    st.setReadBigInts(true);
    const v = (st.get() as { r: bigint }).r;
    return Number(v);
  }

  private exec(q: QueryBody, session: string | undefined): Result {
    if (typeof q.sql !== "string") throw new HttpError(400, "sql must be a string", "BAD_REQUEST");
    const method = q.method ?? "all";
    if (!["all", "get", "run", "values"].includes(method)) {
      throw new HttpError(400, `invalid method: ${method}`, "BAD_REQUEST");
    }
    const rawParams = q.params ?? [];
    if (!Array.isArray(rawParams)) throw new HttpError(400, "params must be an array", "BAD_REQUEST");
    const params = rawParams.map((p) => {
      if (typeof p === "boolean") return p ? 1 : 0;
      if (p !== null && typeof p === "object" && "$blob" in (p as object)) {
        return new Uint8Array(Buffer.from((p as { $blob: string }).$blob, "base64"));
      }
      if (typeof p === "string" && /^-?\d{16,}$/.test(p)) return BigInt(p);
      if (p === null || ["string", "number"].includes(typeof p)) return p as any;
      throw new HttpError(400, "unsupported parameter type", "BAD_REQUEST");
    });

    const sql = q.sql;
    const empty = (): Result => ({ rows: [], columns: [], changes: 0, lastInsertRowid: this.lastRowid() });

    if (TX_BEGIN.test(sql)) {
      if (!session) throw new HttpError(400, "BEGIN requires an X-RattleDB-Session header", "NO_SESSION");
      const s = this.sessions.get(session)!;
      if (s.inTx) throw new HttpError(400, "cannot start a transaction within a transaction");
      this.db.exec("BEGIN");
      s.inTx = true;
      this.txOwner = session;
      return empty();
    }
    if (TX_COMMIT.test(sql)) {
      const s = session ? this.sessions.get(session) : undefined;
      if (!s?.inTx) throw new HttpError(400, "cannot commit - no transaction is active");
      this.db.exec("COMMIT");
      s.inTx = false;
      this.releaseTx();
      return empty();
    }
    if (TX_ROLLBACK.test(sql)) {
      const s = session ? this.sessions.get(session) : undefined;
      if (!s?.inTx) throw new HttpError(400, "cannot rollback - no transaction is active");
      this.db.exec("ROLLBACK");
      s.inTx = false;
      this.releaseTx();
      return empty();
    }

    let st: StatementSync;
    try {
      st = this.db.prepare(sql);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const columns = st.columns().map((c) => c.name);
    try {
      const dml = /^\s*(insert|update|delete|replace)\b/i.test(sql);
      if (columns.length > 0) {
        st.setReturnArrays(true);
        st.setReadBigInts(true);
        let rows = st.all(...params) as unknown as unknown[][];
        rows = rows.map((r) =>
          r.map((v) => {
            if (typeof v === "bigint") {
              return v <= BigInt(Number.MAX_SAFE_INTEGER) && v >= -BigInt(Number.MAX_SAFE_INTEGER)
                ? Number(v)
                : v.toString();
            }
            if (v instanceof Uint8Array) return { $blob: Buffer.from(v).toString("base64") };
            return v;
          }),
        );
        if (method === "get") rows = rows.slice(0, 1);
        // DML ... RETURNING reports changes like SQLite changes(); other row-returning
        // statements report 0 (docs/wire-protocol.md).
        const changes = dml ? Number((this.db.prepare("select changes() as c").get() as { c: number }).c) : 0;
        return { rows, columns, changes, lastInsertRowid: this.lastRowid() };
      }
      const r = st.run(...params);
      return {
        rows: [],
        columns: [],
        // Non-DML statements (DDL, SAVEPOINT, ...) report 0 rather than a stale changes().
        changes: dml ? Number(r.changes) : 0,
        lastInsertRowid: Number(r.lastInsertRowid),
      };
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const path = (req.url ?? "/").split("?")[0]!;
    const sessionHeader = req.headers["x-rattledb-session"];
    const session = typeof sessionHeader === "string" ? sessionHeader : undefined;
    this.requests.push({ method: req.method ?? "", path, session });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    try {
      if (this.opts.delayMs) await new Promise((r) => setTimeout(r, this.opts.delayMs));
      if (req.method === "GET" && path === "/health") {
        return send(200, { ok: true, engine: "rattledb", version: "0.1.0-mock", protocol: 1 });
      }
      if (this.opts.token && req.headers.authorization !== `Bearer ${this.opts.token}`) {
        return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
      }
      if (session !== undefined && !/^[A-Za-z0-9._-]{1,128}$/.test(session)) {
        throw new HttpError(400, "invalid session id", "BAD_REQUEST");
      }
      if (session !== undefined && !this.sessions.has(session)) {
        this.sessions.set(session, { inTx: false, savepoints: 0, lastUsed: Date.now() });
      }

      if (req.method === "DELETE" && path === "/session") {
        if (session) {
          const s = this.sessions.get(session);
          if (s?.inTx) {
            this.db.exec("ROLLBACK");
            this.releaseTx();
          }
          this.sessions.delete(session);
        }
        return send(200, { ok: true });
      }

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      let body: any = {};
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      } catch {
        throw new HttpError(400, "invalid JSON body", "BAD_REQUEST");
      }

      if (path === "/query" || path === "/batch") {
        if (req.method !== "POST") return send(405, { error: "method not allowed" });
      }

      if (path === "/query") {
        await this.acquire(session);
        return send(200, this.exec(body, session));
      }

      if (path === "/batch") {
        if (!Array.isArray(body.queries)) throw new HttpError(400, "queries must be an array", "BAD_REQUEST");
        await this.acquire(session);
        const s = session ? this.sessions.get(session) : undefined;
        const nested = !!s?.inTx;
        this.db.exec(nested ? "SAVEPOINT __rattledb_batch" : "BEGIN");
        const results: Result[] = [];
        const queries = body.queries as QueryBody[];
        for (let i = 0; i < queries.length; i++) {
          const q = queries[i]!;
          try {
            if (typeof q.sql === "string" && TX_ANY.test(q.sql)) {
              throw new HttpError(400, "transaction control is not allowed inside /batch", "BAD_REQUEST");
            }
            results.push(this.exec(q, session));
          } catch (e) {
            this.db.exec(nested ? "ROLLBACK TO __rattledb_batch; RELEASE __rattledb_batch" : "ROLLBACK");
            const err = e as HttpError;
            throw new HttpError(err.status ?? 400, err.message, err.code, i);
          }
        }
        this.db.exec(nested ? "RELEASE __rattledb_batch" : "COMMIT");
        return send(200, { results });
      }

      return send(404, { error: `not found: ${path}`, code: "NOT_FOUND" });
    } catch (e) {
      const err = e as HttpError;
      const body: Record<string, unknown> = { error: err.message, code: err.code ?? "INTERNAL" };
      if (err.index !== undefined) body.index = err.index;
      send(err.status ?? 500, body);
    }
  }
}
