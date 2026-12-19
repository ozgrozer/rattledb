// Client for the RattleDB HTTP/JSON wire protocol (docs/wire-protocol.md), plus helpers to
// spawn a `rattledb --serve` process or the node:sqlite mock wire server.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { DIFF_DIR } from "./sqlite_ref.mjs";

export class WireEngine {
  constructor(baseUrl, label, token) {
    this.kind = "wire";
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.label = label;
    this.token = token;
  }
  async info() {
    const r = await fetch(this.baseUrl + "/health");
    const j = await r.json();
    if (!j.ok) throw new Error("health check failed at " + this.baseUrl);
    this.version = (j.engine ?? "rattledb") + " " + (j.version ?? "?") + " (protocol " + (j.protocol ?? "?") + ")";
    return j;
  }
  headers(session) {
    const h = { "content-type": "application/json" };
    if (session !== undefined) h["x-rattledb-session"] = session;
    if (this.token) h.authorization = "Bearer " + this.token;
    return h;
  }
  async call(method, pathname, body, session) {
    let r;
    try {
      r = await fetch(this.baseUrl + pathname, {
        method,
        headers: this.headers(session),
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs ?? 20000),
      });
    } catch (e) {
      return { ok: false, status: 0, error: "request failed or timed out: " + (e.cause?.message ?? e.message) };
    }
    let j = null;
    const text = await r.text();
    try { j = text ? JSON.parse(text) : {}; } catch { j = { error: "non-JSON response: " + text.slice(0, 200) }; }
    if (r.status >= 200 && r.status < 300) return { ok: true, status: r.status, ...j };
    return { ok: false, status: r.status, error: j?.error ?? text, code: j?.code, index: j?.index };
  }
  async openCase() {}
  async closeCase() {}
  async query(q, session) {
    const body = { sql: q.sql, params: q.params ?? [], method: q.method ?? "all" };
    return this.call("POST", "/query", body, session);
  }
  async batch(queries, session) {
    return this.call("POST", "/batch", { queries: queries.map((q) => ({ sql: q.sql, params: q.params ?? [], method: q.method ?? "all" })) }, session);
  }
  async endSession(session) { return this.call("DELETE", "/session", undefined, session); }
  async close() {}
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on("error", reject);
  });
}

async function waitHealthy(engine, proc, timeoutMs = 15000) {
  const start = Date.now();
  let exited = null;
  let spawnError = null;
  proc?.on("error", (e) => { spawnError = e; });
  proc?.on("exit", (code, sig) => { exited = "exited with code " + code + (sig ? " signal " + sig : ""); });
  while (Date.now() - start < timeoutMs) {
    if (spawnError) throw new Error("cannot start " + engine.label + ": " + spawnError.message);
    if (exited) throw new Error(engine.label + " " + exited + " before becoming healthy");
    try { await engine.info(); return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out waiting for " + engine.label + " at " + engine.baseUrl);
}

/** Spawn `<bin> --serve --port <free> --db <tmp>`. Returns { engine, stop }. */
export async function spawnRattleDB(bin, { token, extraArgs = [] } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "rattledb-diff-"));
  const port = await freePort();
  const args = ["--serve", "--port", String(port), "--db", path.join(dir, "diff.rdb"), ...extraArgs];
  if (token) args.push("--token", token);
  const proc = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  proc.stdout.on("data", (d) => { log += d; });
  proc.stderr.on("data", (d) => { log += d; });
  const engine = new WireEngine("http://127.0.0.1:" + port, "rattledb --serve", token);
  try { await waitHealthy(engine, proc); }
  catch (e) { proc.kill(); rmSync(dir, { recursive: true, force: true }); throw new Error(e.message + (log ? String.fromCharCode(10) + log : "")); }
  const stop = async () => {
    proc.kill("SIGTERM");
    await new Promise((r) => { if (proc.exitCode !== null) r(); else proc.on("exit", r); setTimeout(r, 2000); });
    rmSync(dir, { recursive: true, force: true });
  };
  return { engine, stop };
}

/** Start the in-process node:sqlite mock wire server from packages/rattledb-drizzle. */
export async function startMockWireServer() {
  const ts = path.join(DIFF_DIR, "..", "..", "packages", "rattledb-drizzle", "test", "mock-server.ts");
  let mod;
  try { mod = await import(pathToFileURL(ts).href); }
  catch (e) {
    throw new Error("cannot load mock wire server " + ts + " (needs Node >= 23.6 with TypeScript type stripping): " + e.message);
  }
  const mock = new mod.MockRattleDBServer();
  const url = await mock.start();
  const engine = new WireEngine(url, "mock wire server (node:sqlite)");
  await engine.info();
  return { engine, stop: () => mock.stop(), mock };
}
