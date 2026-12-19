#!/usr/bin/env node
// Head-to-head benchmark comparison: SQLite (baseline) vs RattleDB.
//
//   node bench/compare.mjs                                         # SQLite baseline vs ./build/rattledb --bench
//   node bench/compare.mjs --sqlite bench/sqlite-baseline.json --rattledb bench/rattledb.json
//   node bench/compare.mjs --rattledb-bin bazel-bin/crates/cli/rattledb --fail-if-slower
//
// Accepts both JSON layouts:
//   sqlite_bench.c : modes.<mode>.results[].{benchmark, ops_per_sec, us_per_op, ...}
//   rattledb bench : modes.<mode>.results[].{name, ops_per_sec, us_per_op, median_ms, ...}
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(BENCH_DIR, "..");
const MODES = ["memory", "wal_normal", "wal_full"];
const MODE_LABEL = { memory: ":memory:", wal_normal: "WAL NORMAL", wal_full: "WAL FULL" };
const BT = String.fromCharCode(96);

const USAGE = [
  "Usage: node bench/compare.mjs [options]",
  "",
  "SQLite side (default: bench/sqlite-baseline.json):",
  "  --sqlite <file.json>       SQLite benchmark JSON.",
  "  --run-sqlite               Run ./bench/sqlite_bench <tmp.json> instead (built by bench/build.sh).",
  "",
  "RattleDB side (default: run ./build/rattledb --bench --bench-json <tmp.json>):",
  "  --rattledb <file.json>     RattleDB benchmark JSON.",
  "  --rattledb-bin <path>      Run '<path> --bench --bench-json <tmp.json>'.",
  "",
  "Options:",
  "  --threshold <x>            Ratio below which RattleDB counts as slower (default 1.0).",
  "  --fail-if-slower           Exit 1 if any workload/mode is slower than the threshold.",
  "  --markdown <file.md>       Also write the Markdown report to a file.",
  "  --json <file.json>         Also write the comparison as JSON.",
  "  -h, --help                 Show this help.",
  "",
  "Exit codes: 0 ok, 1 slower than SQLite (with --fail-if-slower), 2 usage/input error.",
].join("\n");

function fail(msg, code = 2) { console.error("error: " + msg); process.exit(code); }

const o = { threshold: 1.0 };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const next = () => { if (i + 1 >= argv.length) fail(a + " requires a value"); return argv[++i]; };
  switch (a) {
    case "--sqlite": o.sqlite = next(); break;
    case "--run-sqlite": o.runSqlite = true; break;
    case "--rattledb": o.rattledb = next(); break;
    case "--rattledb-bin": o.bin = next(); break;
    case "--threshold": o.threshold = Number(next()); break;
    case "--fail-if-slower": o.failIfSlower = true; break;
    case "--markdown": o.markdown = next(); break;
    case "--json": o.json = next(); break;
    case "-h": case "--help": console.log(USAGE); process.exit(0);
    default: fail("unknown argument: " + a + "\n\n" + USAGE);
  }
}
if (o.sqlite && o.runSqlite) fail("use either --sqlite or --run-sqlite");
if (o.rattledb && o.bin) fail("use either --rattledb or --rattledb-bin");
if (!(o.threshold > 0)) fail("--threshold must be a positive number");

const tmp = mkdtempSync(path.join(os.tmpdir(), "rattledb-compare-"));
function run(cmd, args, label) {
  const r = spawnSync(cmd, args, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "ignore", "pipe"] });
  if (r.error || r.status !== 0) fail(label + " failed: " + (r.error?.message ?? "exit " + r.status) + (r.stderr ? "\n" + r.stderr : ""));
}
const code = (s) => BT + s + BT;

let sqlitePath = o.sqlite ?? path.join(BENCH_DIR, "sqlite-baseline.json");
if (o.runSqlite) {
  const sb = path.join(BENCH_DIR, "sqlite_bench");
  if (!existsSync(sb)) { const b = spawnSync("sh", [path.join(BENCH_DIR, "build.sh")], { stdio: "inherit" }); if (b.status !== 0) fail("bench/build.sh failed"); }
  sqlitePath = path.join(tmp, "sqlite.json");
  run(sb, [sqlitePath], "sqlite_bench");
}
let rattlePath = o.rattledb;
let rattleSource;
if (!rattlePath) {
  const bin = o.bin ?? path.join(ROOT, "build", "rattledb");
  if (!existsSync(bin)) fail("RattleDB binary not found: " + bin + " (pass --rattledb <json> or --rattledb-bin <path>)");
  rattlePath = path.join(tmp, "rattledb.json");
  run(bin, ["--bench", "--bench-json", rattlePath], bin + " --bench");
  rattleSource = bin + " --bench";
}

/** Normalize either layout to { engine, version, modes: { mode: Map(name -> entry) } }. */
function load(file, who) {
  if (!existsSync(file)) fail(who + " JSON not found: " + file);
  let j;
  try { j = JSON.parse(readFileSync(file, "utf8")); } catch (e) { fail("cannot parse " + file + ": " + e.message); }
  if (!j.modes || typeof j.modes !== "object") fail(file + ": missing 'modes' object");
  const modes = {};
  for (const [mode, m] of Object.entries(j.modes)) {
    const results = Array.isArray(m) ? m : m.results;
    if (!Array.isArray(results)) fail(file + ": modes." + mode + " has no results array");
    const map = new Map();
    for (const r of results) {
      const name = r.benchmark ?? r.name;
      const ops = r.ops_per_sec ?? (r.median_seconds > 0 && r.ops_per_repetition ? r.ops_per_repetition / r.median_seconds : undefined);
      if (!name || !(ops > 0)) fail(file + ": bad result entry in mode " + mode + ": " + JSON.stringify(r).slice(0, 120));
      map.set(name, { ops, us: r.us_per_op, opsPerRep: r.ops_per_repetition ?? r.ops });
    }
    modes[mode] = map;
  }
  return { file, engine: j.engine ?? who, version: j.sqlite_version, modes };
}

const sq = load(sqlitePath, "SQLite");
const rt = load(rattlePath, "RattleDB");

const fmtOps = (x) => x >= 1000 ? Math.round(x).toLocaleString("en-US") : x.toFixed(x >= 100 ? 1 : 2);
const fmtRatio = (x) => x.toFixed(2) + "x";
const geomean = (xs) => Math.exp(xs.reduce((a, x) => a + Math.log(x), 0) / xs.length);
const rel = (p) => { const r = path.relative(ROOT, path.resolve(p)); return r.startsWith("..") ? path.resolve(p) : r; };

const modes = MODES.filter((m) => sq.modes[m] || rt.modes[m]);
for (const m of Object.keys(sq.modes)) if (!modes.includes(m)) modes.push(m);

const names = [];
for (const m of modes) for (const src of [sq.modes[m], rt.modes[m]]) if (src) for (const n of src.keys()) if (!names.includes(n)) names.push(n);

const rows = [];
const missing = [];
for (const n of names) {
  const row = { benchmark: n, modes: {} };
  for (const m of modes) {
    const a = sq.modes[m]?.get(n), b = rt.modes[m]?.get(n);
    if (!a || !b) { missing.push(n + " [" + m + "]: " + (!a ? "missing in SQLite" : "missing in RattleDB")); row.modes[m] = null; continue; }
    const ratio = b.ops / a.ops;
    row.modes[m] = { sqlite_ops_per_sec: a.ops, rattledb_ops_per_sec: b.ops, ratio, slower: ratio < o.threshold };
  }
  rows.push(row);
}

const slower = [];
let pairs = 0;
for (const r of rows) for (const m of modes) if (r.modes[m]) { pairs++; if (r.modes[m].slower) slower.push({ benchmark: r.benchmark, mode: m, ...r.modes[m] }); }

const out = [];
out.push("# RattleDB vs SQLite benchmark comparison");
out.push("");
out.push("- SQLite: " + code(rel(sqlitePath)) + (sq.version ? " (SQLite " + sq.version + ")" : ""));
out.push("- RattleDB: " + code(rattleSource ?? rel(rattlePath)));
out.push("- Speedup = RattleDB ops/sec / SQLite ops/sec; > 1.00x means RattleDB is faster. Slower = below " + o.threshold.toFixed(2) + "x.");
out.push("");
out.push("| Benchmark | " + modes.map((m) => { const l = MODE_LABEL[m] ?? m; return l + " SQLite ops/s | " + l + " RattleDB ops/s | " + l + " speedup"; }).join(" | ") + " |");
out.push("|---|" + modes.map(() => "---:|---:|---:").join("|") + "|");
for (const r of rows) {
  const cells = [];
  for (const m of modes) {
    const c = r.modes[m];
    if (!c) { cells.push("n/a", "n/a", "n/a"); continue; }
    cells.push(fmtOps(c.sqlite_ops_per_sec), fmtOps(c.rattledb_ops_per_sec), c.slower ? "**" + fmtRatio(c.ratio) + "** slower" : fmtRatio(c.ratio));
  }
  out.push("| " + code(r.benchmark) + " | " + cells.join(" | ") + " |");
}
const geoCells = [];
const geoByMode = {};
for (const m of modes) {
  const rs = rows.map((r) => r.modes[m]?.ratio).filter((x) => x > 0);
  geoByMode[m] = rs.length ? geomean(rs) : null;
  geoCells.push("", "", geoByMode[m] ? fmtRatio(geoByMode[m]) : "n/a");
}
out.push("| **geometric mean** | " + geoCells.join(" | ") + " |");
out.push("");
if (slower.length) {
  out.push("## Slower than SQLite (" + slower.length + " of " + pairs + " workload/mode pairs)");
  out.push("");
  for (const s of slower) out.push("- " + code(s.benchmark) + " in " + (MODE_LABEL[s.mode] ?? s.mode) + ": " + fmtRatio(s.ratio) + " (" + fmtOps(s.rattledb_ops_per_sec) + " vs " + fmtOps(s.sqlite_ops_per_sec) + " ops/s)");
} else {
  out.push("RattleDB is at least " + o.threshold.toFixed(2) + "x SQLite on every workload and mode (" + pairs + " workload/mode pairs).");
}
if (missing.length) {
  out.push("");
  out.push("## Missing results");
  out.push("");
  for (const x of missing) out.push("- " + x);
}
const md = out.join("\n") + "\n";
console.log(md);
if (o.markdown) writeFileSync(o.markdown, md);
if (o.json) {
  writeFileSync(o.json, JSON.stringify({ sqlite: path.resolve(sqlitePath), rattledb: path.resolve(rattlePath), threshold: o.threshold, rows, geomean: geoByMode, slower, missing }, null, 2) + "\n");
}
rmSync(tmp, { recursive: true, force: true });
if (missing.length) process.exit(2);
if (o.failIfSlower && slower.length) process.exit(1);
process.exit(0);
