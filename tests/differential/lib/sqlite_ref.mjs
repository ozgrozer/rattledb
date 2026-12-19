// SQLite reference engines for the differential runner.
//  - BridgeEngine: the C bridge (bridge/sqlite_bridge.c) compiled against the SQLite 3.55.0
//    amalgamation in bench/vendor/. Preferred, because it is the exact baseline version.
//  - NodeSqliteEngine: fallback using Node's built-in node:sqlite.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
export const DIFF_DIR = path.resolve(here, "..");
const BRIDGE_SRC = path.join(DIFF_DIR, "bridge", "sqlite_bridge.c");
const BRIDGE_BIN = path.join(DIFF_DIR, ".build", "sqlite_bridge");

export function ensureBridge(rebuild = false) {
  if (!rebuild && existsSync(BRIDGE_BIN) && statSync(BRIDGE_BIN).mtimeMs >= statSync(BRIDGE_SRC).mtimeMs) {
    return BRIDGE_BIN;
  }
  const r = spawnSync("sh", [path.join(DIFF_DIR, "bridge", "build.sh")], { encoding: "utf8" });
  if (r.status !== 0) throw new Error("failed to build sqlite bridge:\n" + r.stdout + "\n" + r.stderr);
  return BRIDGE_BIN;
}

const TX_BEGIN = /^\s*begin\b(\s+(deferred|immediate|exclusive))?(\s+transaction)?\s*;?\s*$/i;
const TX_COMMIT = /^\s*(commit|end)\b(\s+transaction)?\s*;?\s*$/i;
const TX_ROLLBACK = /^\s*rollback\s*(transaction)?\s*;?\s*$/i;
const TX_ANY = /^\s*(begin|commit|end|rollback|savepoint|release)\b/i;
export const txKind = (sql) =>
  TX_BEGIN.test(sql) ? "begin" : TX_COMMIT.test(sql) ? "commit" : TX_ROLLBACK.test(sql) ? "rollback" : null;
export const isTxControl = (sql) => TX_ANY.test(sql);
const isDml = (sql) => /^\s*(insert|update|delete|replace)\b/i.test(sql);

/**
 * Common wire-protocol semantics layered over a raw SQL executor:
 * sessions, BEGIN/COMMIT/ROLLBACK handling, /batch atomicity, method "get".
 * Each distinct session id is mapped to its own SQLite connection on the same file.
 */
class RefBase {
  constructor() { this.reset(); }
  reset() { this.sessions = new Map(); this.sessionConn = new Map(); }

  sessionState(id) {
    if (!this.sessions.has(id)) this.sessions.set(id, { inTx: false });
    return this.sessions.get(id);
  }
  connFor(session) {
    if (session === undefined) return 0;
    if (!this.sessionConn.has(session)) this.sessionConn.set(session, this.sessionConn.size);
    return this.sessionConn.get(session);
  }
  async empty(conn) {
    return { ok: true, status: 200, rows: [], columns: [], changes: 0, lastInsertRowid: await this.lastRowid(conn) };
  }
  async query(q, session) {
    if (typeof q.sql !== "string") return { ok: false, status: 400, error: "sql must be a string" };
    const conn = await this.ensureConn(session);
    const kind = txKind(q.sql);
    if (kind === "begin") {
      if (session === undefined) return { ok: false, status: 400, error: "BEGIN requires an X-RattleDB-Session header" };
      const s = this.sessionState(session);
      if (s.inTx) return { ok: false, status: 400, error: "cannot start a transaction within a transaction" };
      const r = await this.raw(conn, "BEGIN", []);
      if (!r.ok) return { ok: false, status: 400, error: r.error };
      s.inTx = true;
      return this.empty(conn);
    }
    if (kind === "commit" || kind === "rollback") {
      const s = session !== undefined ? this.sessions.get(session) : undefined;
      if (!s?.inTx) return { ok: false, status: 400, error: "cannot " + kind + " - no transaction is active" };
      const r = await this.raw(conn, kind === "commit" ? "COMMIT" : "ROLLBACK", []);
      s.inTx = false;
      if (!r.ok) return { ok: false, status: 400, error: r.error };
      return this.empty(conn);
    }
    const r = await this.raw(conn, q.sql, q.params ?? []);
    if (!r.ok) return { ok: false, status: 400, error: r.error };
    let rows = r.rows;
    if ((q.method ?? "all") === "get" && rows.length > 1) rows = rows.slice(0, 1);
    return { ok: true, status: 200, rows, columns: r.columns, changes: r.changes, lastInsertRowid: r.lastInsertRowid };
  }
  async batch(queries, session) {
    const conn = await this.ensureConn(session);
    const s = session !== undefined ? this.sessions.get(session) : undefined;
    const nested = !!s?.inTx;
    await this.raw(conn, nested ? "SAVEPOINT __diff_batch" : "BEGIN", []);
    const results = [];
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      let r;
      if (typeof q.sql === "string" && isTxControl(q.sql)) r = { ok: false, error: "transaction control is not allowed inside /batch" };
      else r = await this.raw(conn, q.sql, q.params ?? []);
      if (!r.ok) {
        if (nested) { await this.raw(conn, "ROLLBACK TO __diff_batch", []); await this.raw(conn, "RELEASE __diff_batch", []); }
        else await this.raw(conn, "ROLLBACK", []);
        return { ok: false, status: 400, error: r.error, index: i };
      }
      let rows = r.rows;
      if ((q.method ?? "all") === "get" && rows.length > 1) rows = rows.slice(0, 1);
      results.push({ rows, columns: r.columns, changes: r.changes, lastInsertRowid: r.lastInsertRowid });
    }
    await this.raw(conn, nested ? "RELEASE __diff_batch" : "COMMIT", []);
    return { ok: true, status: 200, results };
  }
  async endSession(session) {
    const s = this.sessions.get(session);
    if (s?.inTx) { await this.raw(await this.ensureConn(session), "ROLLBACK", []); s.inTx = false; }
    this.sessions.delete(session);
    return { ok: true, status: 200 };
  }
}

export class BridgeEngine extends RefBase {
  constructor(bin) {
    super();
    this.kind = "sqlite-bridge";
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "inherit"] });
    this.pending = [];
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      const p = this.pending.shift();
      if (p) p(JSON.parse(line));
    });
  }
  send(obj) {
    return new Promise((resolve, reject) => {
      this.pending.push(resolve);
      this.proc.stdin.write(JSON.stringify(obj) + "\n", (e) => e && reject(e));
    });
  }
  async info() { const r = await this.send({ op: "info" }); this.version = r.sqlite_version; return r; }
  async openCase(dbPath) {
    this.reset(); this.openConns = new Set(); this.dbPath = dbPath;
    await this.openConn(0);
  }
  async openConn(n) { await this.send({ op: "open", conn: n, path: this.dbPath }); this.openConns.add(n); }
  async ensureConn(session) {
    const n = this.connFor(session);
    if (!this.openConns.has(n)) await this.openConn(n);
    return n;
  }
  async raw(conn, sql, params) { return this.send({ op: "exec", conn, sql, params }); }
  async lastRowid(conn) {
    const r = await this.send({ op: "exec", conn, sql: "select last_insert_rowid()", params: [] });
    return r.rows[0][0];
  }
  async closeCase() { for (const n of this.openConns) await this.send({ op: "close", conn: n }); }
  async close() { this.proc.stdin.end(); this.proc.kill(); }
}

export class NodeSqliteEngine extends RefBase {
  constructor() { super(); this.kind = "node:sqlite"; }
  async info() {
    const { DatabaseSync } = await import("node:sqlite");
    const d = new DatabaseSync(":memory:");
    this.version = d.prepare("select sqlite_version() v").get().v;
    d.close();
    return { sqlite_version: this.version };
  }
  async openCase(dbPath) {
    const { DatabaseSync } = await import("node:sqlite");
    this.DatabaseSync = DatabaseSync;
    this.reset(); this.dbs = new Map(); this.dbPath = dbPath;
    this.dbs.set(0, new DatabaseSync(dbPath));
  }
  async ensureConn(session) {
    const n = this.connFor(session);
    if (!this.dbs.has(n)) this.dbs.set(n, new this.DatabaseSync(this.dbPath));
    return n;
  }
  encode(v) {
    if (typeof v === "bigint") return v <= 9007199254740991n && v >= -9007199254740991n ? Number(v) : v.toString();
    if (v instanceof Uint8Array) return { $blob: Buffer.from(v).toString("base64") };
    return v;
  }
  async raw(conn, sql, params) {
    const db = this.dbs.get(conn);
    let st;
    try { st = db.prepare(sql); } catch (e) { return { ok: false, error: e.message }; }
    const bound = (params ?? []).map((p) => {
      if (typeof p === "boolean") return p ? 1 : 0;
      if (p && typeof p === "object" && "$blob" in p) return new Uint8Array(Buffer.from(p.$blob, "base64"));
      if (typeof p === "string" && /^-?\d{16,}$/.test(p)) return BigInt(p);
      return p;
    });
    try {
      const cols = st.columns().map((c) => c.name);
      if (cols.length > 0) {
        st.setReturnArrays(true); st.setReadBigInts(true);
        const rows = st.all(...bound).map((r) => r.map((v) => this.encode(v)));
        const changes = isDml(sql) ? Number(db.prepare("select changes() c").get().c) : 0;
        return { ok: true, rows, columns: cols, changes, lastInsertRowid: await this.lastRowid(conn) };
      }
      const r = st.run(...bound);
      return { ok: true, rows: [], columns: [], changes: isDml(sql) ? Number(r.changes) : 0, lastInsertRowid: Number(r.lastInsertRowid) };
    } catch (e) { return { ok: false, error: e.message }; }
  }
  async lastRowid(conn) {
    const st = this.dbs.get(conn).prepare("select last_insert_rowid() r");
    st.setReadBigInts(true);
    return this.encode(st.get().r);
  }
  async closeCase() { for (const d of this.dbs.values()) d.close(); }
  async close() {}
}

export async function createSqliteEngine({ prefer = "auto", rebuild = false } = {}) {
  if (prefer !== "node") {
    try {
      const bin = ensureBridge(rebuild);
      const e = new BridgeEngine(bin);
      await e.info();
      return e;
    } catch (err) {
      if (prefer === "bridge") throw err;
      console.error("note: SQLite bridge unavailable (" + err.message + "); falling back to node:sqlite");
    }
  }
  const e = new NodeSqliteEngine();
  await e.info();
  return e;
}
