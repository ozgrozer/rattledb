#!/usr/bin/env node
// Data-driven X (Twitter) comparison card renderer for RattleDB vs SQLite.
//
//   node bench/render_charts.mjs --placeholder
//   node bench/render_charts.mjs --rattledb bench/rattledb.json
//   node bench/render_charts.mjs --sqlite bench/sqlite-baseline.json --rattledb bench/rattledb.json --out bench/charts
//
// Renders four 1600x900 PNGs (drawn at 2x and downsampled for crisp text, via
// Pillow in bench/render_charts_draw.py; deterministic, no browser needed):
//   x-card-1-overview.png  core SQL throughput (WAL NORMAL)
//   x-card-2-modes.png     :memory: vs WAL NORMAL vs WAL FULL
//   x-card-3-stack.png     inside RattleDB (static, real facts)
//   x-card-4-footprint.png binary size, peak memory, on-disk size and cold startup
//                          (from bench/footprint.json, written by bench/measure_footprint.mjs)
//
// Accepts both benchmark JSON layouts:
//   sqlite_bench.c : modes.<mode>.results[].{benchmark, ops_per_sec}
//   rattledb bench : modes.<mode>.results[].{name, ops_per_sec}
//
// In --placeholder mode the RattleDB numbers are illustrative examples derived
// from the SQLite baseline, and cards 1 and 2 carry a prominent
// "PLACEHOLDER DATA · PREVIEW" badge, an EXAMPLE tag on every speedup pill, and
// a placeholder note in the footer. Passing --rattledb <json> removes all of them.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const USAGE = [
  "Usage: node bench/render_charts.mjs [options]",
  "",
  "  --sqlite <file.json>    SQLite benchmark JSON (default bench/sqlite-baseline.json).",
  "  --rattledb <file.json>  Real RattleDB benchmark JSON. Renders measured numbers, no badge.",
  "  --placeholder           Use example RattleDB numbers derived from the SQLite baseline",
  "                          and mark cards 1 and 2 as PLACEHOLDER DATA · PREVIEW.",
  "  --footprint <file.json> Footprint JSON for card 4 (default bench/footprint.json). Card 4 is\n                          rendered only when this file exists.",
  "  --out <dir>             Output directory (default bench/charts).",
  "  -h, --help              Show this help.",
  "",
  "With neither --rattledb nor --placeholder, placeholder mode is used (with a warning).",
  "Requires python3 with Pillow and numpy.",
].join("\n");

function fail(msg, code = 2) { console.error("error: " + msg); process.exit(code); }

const o = { sqlite: path.join(BENCH_DIR, "sqlite-baseline.json"), footprint: path.join(BENCH_DIR, "footprint.json"), out: path.join(BENCH_DIR, "charts") };
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const next = () => { if (i + 1 >= argv.length) fail(a + " requires a value"); return argv[++i]; };
  switch (a) {
    case "--sqlite": o.sqlite = next(); break;
    case "--rattledb": o.rattledb = next(); break;
    case "--placeholder": o.placeholder = true; break;
    case "--footprint": o.footprint = path.resolve(next()); o.footprintExplicit = true; break;
    case "--out": o.out = next(); break;
    case "-h": case "--help": console.log(USAGE); process.exit(0);
    default: fail("unknown argument: " + a + "\n\n" + USAGE);
  }
}
if (o.rattledb && o.placeholder) fail("use either --rattledb <json> or --placeholder, not both");
if (!o.rattledb && !o.placeholder) {
  console.error("note: no --rattledb given; rendering PLACEHOLDER example data");
  o.placeholder = true;
}
const PLACEHOLDER = !!o.placeholder;

function loadBench(file, who) {
  if (!existsSync(file)) fail(who + " JSON not found: " + file);
  let j;
  try { j = JSON.parse(readFileSync(file, "utf8")); } catch (e) { fail("cannot parse " + file + ": " + e.message); }
  if (!j.modes || typeof j.modes !== "object") fail(file + ": missing 'modes' object");
  const modes = {};
  for (const [mode, m] of Object.entries(j.modes)) {
    const results = Array.isArray(m) ? m : m.results;
    if (!Array.isArray(results)) fail(file + ": modes." + mode + " has no results array");
    const map = {};
    for (const r of results) {
      const name = r.benchmark ?? r.name;
      const ops = r.ops_per_sec ?? (r.median_seconds > 0 && r.ops_per_repetition ? r.ops_per_repetition / r.median_seconds : undefined);
      if (name && ops > 0) map[name] = ops;
    }
    modes[mode] = map;
  }
  return { json: j, modes };
}

const sq = loadBench(o.sqlite, "SQLite");
const SQLITE_VERSION = sq.json.sqlite_version ?? "3.55.0";

// Illustrative example multipliers per workload (placeholder mode only).
const EXAMPLE_FACTOR = {
  insert_bulk_txn_100k: 1.34,
  select_point_pk: 1.72,
  select_range_100: 1.41,
  select_filter_scan: 1.58,
  select_order_limit10: 1.27,
  select_aggregate: 1.46,
  update_single_pk_autocommit: 1.19,
  delete_single_pk_batched: 1.31,
  update_single_pk_batched: 1.37,
};
const MODE_FACTOR = { memory: 1.06, wal_normal: 1.0, wal_full: 0.97 };

let rt;
if (PLACEHOLDER) {
  const modes = {};
  for (const [mode, m] of Object.entries(sq.modes)) {
    modes[mode] = {};
    for (const [name, ops] of Object.entries(m)) {
      modes[mode][name] = ops * (EXAMPLE_FACTOR[name] ?? 1.3) * (MODE_FACTOR[mode] ?? 1.0);
    }
  }
  rt = { modes };
} else {
  rt = loadBench(o.rattledb, "RattleDB");
}

const get = (src, mode, name) => { const v = src.modes[mode]?.[name]; return v > 0 ? v : null; };
const ratio = (r, s) => (r > 0 && s > 0 ? r / s : null);

const CORE = [
  ["insert_bulk_txn_100k", "Bulk Insert (100K txn)", "BEGIN; INSERT 100K rows; COMMIT"],
  ["select_point_pk", "Point PK Lookup", "SELECT … WHERE id = ?"],
  ["select_range_100", "Range Scan (100 rows)", "WHERE id BETWEEN ? AND ?"],
  ["select_filter_scan", "Filter Full Scan", "WHERE score > ? · ~10% match"],
  ["select_order_limit10", "Order + Limit 10", "ORDER BY score DESC LIMIT 10"],
  ["select_aggregate", "Aggregate (SUM/AVG)", "COUNT(*), SUM, AVG(score)"],
  ["update_single_pk_autocommit", "Single-Row Update", "UPDATE … WHERE id = ? · autocommit"],
  ["delete_single_pk_batched", "Single-Row Delete", "DELETE … WHERE id = ? · batched"],
];
const MODES = [
  ["memory", ":memory:", "in-memory database"],
  ["wal_normal", "WAL NORMAL", "on disk · synchronous=NORMAL"],
  ["wal_full", "WAL FULL", "on disk · synchronous=FULL"],
];
const HEADLINE = [
  ["insert_bulk_txn_100k", "Bulk Insert", "100K rows, one txn"],
  ["select_point_pk", "Point PK Lookup", "WHERE id = ?"],
  ["update_single_pk_batched", "Batched Update", "100K updates, one txn"],
  ["delete_single_pk_batched", "Batched Delete", "100K deletes, one txn"],
];

const missing = [];
function pair(mode, k, label) {
  const s = get(sq, mode, k), r = get(rt, mode, k);
  if (s == null) missing.push(`${k} [${mode}] missing in SQLite`);
  if (r == null) missing.push(`${k} [${mode}] missing in RattleDB`);
  return { label, sqlite: s, rattledb: r, ratio: ratio(r, s) };
}

const card1 = { rows: CORE.map(([k, label, note]) => ({ ...pair("wal_normal", k, label), note })) };
const card2 = {
  modes: MODES.map(([mode, title, desc]) => {
    const items = HEADLINE.map(([k, label, note]) => ({ ...pair(mode, k, label), note }));
    const rs = items.map((i) => i.ratio);
    const geo = rs.every((x) => x > 0) ? Math.exp(rs.reduce((a, x) => a + Math.log(x), 0) / rs.length) : null;
    return { title, desc, items, geo };
  }),
};
// Headline speedups for the title-area callouts: geometric mean of RattleDB / SQLite ops/sec.
function geomeanSummary(modes) {
  const ratios = [];
  let complete = true;
  for (const mode of modes) {
    const names = new Set([...Object.keys(sq.modes[mode] ?? {}), ...Object.keys(rt.modes[mode] ?? {})]);
    for (const k of names) {
      const x = ratio(get(rt, mode, k), get(sq, mode, k));
      if (x > 0) ratios.push(x); else complete = false;
    }
  }
  const geo = complete && ratios.length ? Math.exp(ratios.reduce((a, x) => a + Math.log(x), 0) / ratios.length) : null;
  return { geo, pairs: ratios.length, wins: ratios.filter((x) => x > 1.005).length, modes: modes.length };
}
const summary = {
  wal_normal: geomeanSummary(["wal_normal"]),
  overall: geomeanSummary(MODES.map(([mode]) => mode)),
};

const card3 = {
  features: [
    { n: "01", title: "Built in Anthropic’s Rattle", desc: "A Rust-like, dependently typed language compiled to native x86-64 Linux machine code.", tags: ["Rattle", "x86-64 Linux"] },
    { n: "02", title: "Formally verified contracts", desc: "AnTT `requires` / `ensures` contracts are checked by the prover, so verified code needs no runtime bounds or overflow checks.", tags: ["AnTT", "requires / ensures"] },
    { n: "03", title: "Full SQLite-style SQL", desc: "Hybrid B+tree + columnar store with secondary indexes, hash & nested-loop JOINs, GROUP BY / HAVING, WAL crash recovery, SAVEPOINTs, RETURNING and ON CONFLICT.", tags: ["Indexes", "JOINs", "WAL", "RETURNING"] },
    { n: "04", title: "Drizzle ORM + Next.js ready", desc: "`rattledb --serve` HTTP/JSON wire server plus a TypeScript driver for Drizzle, with quoted identifiers, `?` parameters and PRAGMA introspection.", tags: ["--serve", "TypeScript driver"] },
    { n: "05", title: "Differential conformance suite", desc: "87 shared SQL conformance cases across 7 suites run identical statements and parameters against SQLite " + SQLITE_VERSION + " and RattleDB, comparing 643 steps.", tags: ["87 cases", "7 suites", "643 steps"] },
  ],
};
if (missing.length) console.error("warning: missing results (shown as n/a):\n  " + missing.join("\n  "));

mkdirSync(o.out, { recursive: true });
let card4 = null;
if (existsSync(o.footprint)) {
  let fp;
  try { fp = JSON.parse(readFileSync(o.footprint, "utf8")); } catch (e) { fail("cannot parse " + o.footprint + ": " + e.message); }
  for (const k of ["binary_sizes", "peak_rss_100k_benchmark", "on_disk_100k_users", "cold_startup"]) {
    if (!fp[k]) fail(o.footprint + ": missing '" + k + "' (was it written by bench/measure_footprint.mjs?)");
  }
  card4 = fp;
} else if (o.footprintExplicit) {
  fail("footprint JSON not found: " + o.footprint);
} else {
  console.error("note: " + path.relative(process.cwd(), o.footprint) + " not found (run: node bench/measure_footprint.mjs); skipping card 4");
}

const spec = { out: path.resolve(o.out), placeholder: PLACEHOLDER, sqlite_version: SQLITE_VERSION, summary, cards: { card1, card2, card3, card4 } };
const py = spawnSync(process.env.PYTHON ?? "python3", [path.join(BENCH_DIR, "render_charts_draw.py")], {
  input: JSON.stringify(spec), encoding: "utf8", timeout: 120000,
});
if (py.error || py.status !== 0) fail("rasterizer failed: " + (py.error?.message ?? "exit " + py.status) + (py.stderr ? "\n" + py.stderr : ""), 1);
process.stdout.write(py.stdout);
if (PLACEHOLDER) console.log("Mode: PLACEHOLDER — RattleDB numbers are examples derived from " + path.basename(o.sqlite) + ", not measurements.");
else console.log("Mode: real RattleDB data from " + o.rattledb);
