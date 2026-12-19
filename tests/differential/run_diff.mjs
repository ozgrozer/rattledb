#!/usr/bin/env node
// Differential / conformance runner: executes the shared SQL cases in ./cases against
// SQLite (reference) and a second engine, comparing every step's rows, columns, changes,
// lastInsertRowid and success/error status.
//
//   node tests/differential/run_diff.mjs --self-test
//   node tests/differential/run_diff.mjs --rattledb-bin bazel-bin/crates/cli/rattledb
//   node tests/differential/run_diff.mjs --rattledb-url http://127.0.0.1:5439
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createSqliteEngine, DIFF_DIR } from "./lib/sqlite_ref.mjs";
import { WireEngine, spawnRattleDB, startMockWireServer } from "./lib/wire.mjs";

const USAGE = [
  "Usage: node tests/differential/run_diff.mjs [target] [options]",
  "",
  "Targets (pick one):",
  "  --self-test, --sqlite-only   Run every case on SQLite and on the node:sqlite mock wire",
  "                               server (packages/rattledb-drizzle), comparing both.",
  "  --rattledb-bin <path>        Spawn '<path> --serve --port <free> --db <tmp>' and compare",
  "                               RattleDB against SQLite.",
  "  --rattledb-url <url>         Compare an already running rattledb --serve (or mock) server.",
  "",
  "Options:",
  "  --sqlite <auto|bridge|node>  SQLite reference: bridge = C bridge on the SQLite 3.55.0",
  "                               amalgamation (default auto: bridge, else node:sqlite).",
  "  --rebuild-bridge             Rebuild the C bridge even if it is up to date.",
  "  --suite <name>               Only run suites whose file/name contains <name> (repeatable).",
  "  --case <text>                Only run cases whose name contains <text>.",
  "  --token <secret>             Bearer token for --rattledb-bin/--rattledb-url.",
  "  --ignore-columns             Do not compare result column names.",
  "  --max-diffs <n>              Stop printing diffs after n failing cases (default 25).",
  "  --report <file.json>         Write a machine-readable report.",
  "  -v, --verbose                Print every case, not just failures.",
  "  -h, --help                   Show this help.",
  "",
  "Exit code: 0 if all cases pass, 1 if any case fails, 2 on usage/setup errors.",
].join("\n");

function fail(msg) { console.error("error: " + msg + "\n\n" + USAGE); process.exit(2); }
function parseArgs(argv) {
  const o = { suites: [], sqlite: "auto", maxDiffs: 25 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { if (i + 1 >= argv.length) fail(a + " requires a value"); return argv[++i]; };
    switch (a) {
      case "--self-test": case "--sqlite-only": o.selfTest = true; break;
      case "--rattledb-bin": o.bin = next(); break;
      case "--rattledb-url": o.url = next(); break;
      case "--sqlite": o.sqlite = next(); break;
      case "--rebuild-bridge": o.rebuild = true; break;
      case "--suite": o.suites.push(next()); break;
      case "--case": o.caseFilter = next(); break;
      case "--token": o.token = next(); break;
      case "--ignore-columns": o.ignoreColumns = true; break;
      case "--max-diffs": o.maxDiffs = Number(next()); break;
      case "--report": o.report = next(); break;
      case "-v": case "--verbose": o.verbose = true; break;
      case "-h": case "--help": console.log(USAGE); process.exit(0);
      default: fail("unknown argument: " + a);
    }
  }
  const targets = [o.selfTest, o.bin, o.url].filter(Boolean).length;
  if (targets !== 1) fail("choose exactly one of --self-test, --rattledb-bin, --rattledb-url");
  if (!["auto", "bridge", "node"].includes(o.sqlite)) fail("--sqlite must be auto, bridge or node");
  return o;
}

async function loadSuites() {
  const dir = path.join(DIFF_DIR, "cases");
  const files = readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort();
  const suites = [];
  for (const f of files) {
    const mod = await import(pathToFileURL(path.join(dir, f)).href);
    const s = mod.default;
    suites.push({ file: f, name: s.suite, title: s.title ?? s.suite, cases: s.cases });
  }
  return suites;
}

const normStep = (s) => (typeof s === "string" ? { sql: s } : s);

// ---------- comparison ----------
function stable(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(stable).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + stable(v[k])).join(",") + "}";
}
function valuesEqual(a, b, floatTol) {
  if (typeof a === "number" && typeof b === "number") {
    if (a === b) return true;
    if (floatTol && Number.isFinite(a) && Number.isFinite(b)) {
      return Math.abs(a - b) <= floatTol * Math.max(1, Math.abs(a), Math.abs(b));
    }
    return false;
  }
  return stable(a) === stable(b);
}
function rowsEqual(ra, rb, step) {
  if (ra.length !== rb.length) return false;
  if (step.unordered) {
    const A = ra.map(stable).sort(), B = rb.map(stable).sort();
    return A.every((x, i) => x === B[i]);
  }
  for (let i = 0; i < ra.length; i++) {
    if (ra[i].length !== rb[i].length) return false;
    for (let j = 0; j < ra[i].length; j++) if (!valuesEqual(ra[i][j], rb[i][j], step.floatTol)) return false;
  }
  return true;
}

/** Compare one result (query or one batch element). Returns list of differences. */
function diffResult(ref, cand, step, opts, prefix = "") {
  const d = [];
  if (ref.ok !== cand.ok) {
    d.push(prefix + "status: SQLite " + (ref.ok ? "succeeded" : "failed (" + ref.error + ")") +
      ", candidate " + (cand.ok ? "succeeded" : "failed (" + cand.error + ")"));
    return d;
  }
  if (!ref.ok) {
    if (step.errorIncludes) {
      for (const [who, r] of [["SQLite", ref], ["candidate", cand]]) {
        if (!String(r.error ?? "").toLowerCase().includes(step.errorIncludes.toLowerCase()))
          d.push(prefix + who + " error " + JSON.stringify(r.error) + " does not include " + JSON.stringify(step.errorIncludes));
      }
    }
    if (step.compareErrorText && ref.error !== cand.error)
      d.push(prefix + "error text: SQLite " + JSON.stringify(ref.error) + " vs candidate " + JSON.stringify(cand.error));
    return d;
  }
  if (!step.ignoreRows && !rowsEqual(ref.rows ?? [], cand.rows ?? [], step)) d.push(prefix + "rows differ");
  if (!opts.ignoreColumns && !step.ignoreColumns && stable(ref.columns ?? []) !== stable(cand.columns ?? []))
    d.push(prefix + "columns: SQLite " + stable(ref.columns) + " vs candidate " + stable(cand.columns));
  if (!step.ignoreChanges && (ref.changes ?? 0) !== (cand.changes ?? 0))
    d.push(prefix + "changes: SQLite " + ref.changes + " vs candidate " + cand.changes);
  if (!step.ignoreLastInsertRowid && (ref.lastInsertRowid ?? 0) !== (cand.lastInsertRowid ?? 0))
    d.push(prefix + "lastInsertRowid: SQLite " + ref.lastInsertRowid + " vs candidate " + cand.lastInsertRowid);
  return d;
}

function diffStep(ref, cand, step, opts) {
  if (!step.batch) return diffResult(ref, cand, step, opts);
  if (ref.ok !== cand.ok) {
    return ["batch status: SQLite " + (ref.ok ? "succeeded" : "failed (" + ref.error + ", index " + ref.index + ")") +
      ", candidate " + (cand.ok ? "succeeded" : "failed (" + cand.error + ", index " + cand.index + ")")];
  }
  if (!ref.ok) {
    const d = [];
    if (ref.index !== cand.index) d.push("batch failing index: SQLite " + ref.index + " vs candidate " + cand.index);
    return d;
  }
  const d = [];
  const rr = ref.results ?? [], cr = cand.results ?? [];
  if (rr.length !== cr.length) d.push("batch result count: SQLite " + rr.length + " vs candidate " + cr.length);
  for (let i = 0; i < Math.min(rr.length, cr.length); i++) {
    const sub = normStep(step.batch[i] ?? {});
    d.push(...diffResult({ ok: true, ...rr[i] }, { ok: true, ...cr[i] }, { ...step, ...sub, expect: undefined }, opts, "batch[" + i + "] "));
  }
  return d;
}

// ---------- execution ----------
async function resetCandidate(engine) {
  // Wire servers keep one database for their lifetime: drop everything between cases.
  const list = await engine.query({ sql: "select type, name from sqlite_master where type in ('table', 'view') and name not like 'sqlite_%'" });
  if (!list.ok) throw new Error("candidate cannot list sqlite_master: " + list.error);
  for (const [type, name] of list.rows) {
    await engine.query({ sql: "drop " + type + " if exists \"" + String(name).replace(/"/g, '""') + "\"" });
  }
}

async function runStep(engine, step) {
  if (step.batch) return engine.batch(step.batch.map(normStep), step.session);
  if (step.endSession) return engine.endSession(step.endSession);
  return engine.query(step, step.session);
}

function fmt(r) {
  if (!r.ok) return "ERROR(" + r.status + "): " + r.error + (r.index !== undefined ? " [index " + r.index + "]" : "");
  if (r.results) return "batch " + JSON.stringify(r.results);
  return JSON.stringify({ rows: r.rows, columns: r.columns, changes: r.changes, lastInsertRowid: r.lastInsertRowid });
}
function stepLabel(step) {
  if (step.batch) return "batch[" + step.batch.map((b) => normStep(b).sql).join("; ") + "]" + (step.session ? "  session=" + step.session : "");
  if (step.endSession) return "DELETE /session " + step.endSession;
  return step.sql + (step.params?.length ? "  params=" + JSON.stringify(step.params) : "") +
    (step.session ? "  session=" + step.session : "") + (step.method ? "  method=" + step.method : "");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let suites = await loadSuites();
  if (opts.suites.length) suites = suites.filter((s) => opts.suites.some((f) => s.name.includes(f) || s.file.includes(f)));
  if (opts.caseFilter) suites = suites.map((s) => ({ ...s, cases: s.cases.filter((c) => c.name.includes(opts.caseFilter)) })).filter((s) => s.cases.length);

  let ref, cand, stopCand = async () => {};
  try {
    ref = await createSqliteEngine({ prefer: opts.sqlite, rebuild: opts.rebuild });
    if (opts.selfTest) { const m = await startMockWireServer(); cand = m.engine; stopCand = m.stop; }
    else if (opts.bin) { const m = await spawnRattleDB(path.resolve(opts.bin), { token: opts.token }); cand = m.engine; stopCand = m.stop; }
    else { cand = new WireEngine(opts.url, "wire server", opts.token); await cand.info(); }
  } catch (e) { console.error("setup error: " + e.message); process.exit(2); }
  const candDesc = cand.label + " @ " + cand.baseUrl + " [" + cand.version + "]";

  console.log("Differential SQL test: SQLite vs candidate");
  console.log("  reference : SQLite " + ref.version + " (" + ref.kind + ")");
  console.log("  candidate : " + candDesc);
  console.log("");

  const tmp = mkdtempSync(path.join(os.tmpdir(), "rattledb-diff-ref-"));
  const summary = [];
  const failures = [];
  let printed = 0;
  let caseNo = 0;
  for (const suite of suites) {
    const row = { suite: suite.name, title: suite.title, cases: 0, passed: 0, failed: 0, steps: 0 };
    for (const c of suite.cases) {
      row.cases++; caseNo++;
      await ref.openCase(path.join(tmp, "case_" + caseNo + ".db"));
      let caseDiffs = [];
      try { await resetCandidate(cand); }
      catch (e) { caseDiffs.push({ step: 0, label: "reset candidate", diffs: [e.message], ref: "", cand: "" }); }
      const sessions = new Set();
      const steps = c.steps.map(normStep);
      // Sessions whose statements have successfully inserted a row in this case.
      const insertedBy = new Set();
      for (let i = 0; i < steps.length && !caseDiffs.length; i++) {
        const step = steps[i];
        row.steps++;
        if (step.session) sessions.add(step.session);
        if (step.endSession) sessions.delete(step.endSession);
        let rr, cr;
        try { rr = await runStep(ref, step); } catch (e) { rr = { ok: false, status: 0, error: "reference exception: " + e.message }; }
        try { cr = await runStep(cand, step); } catch (e) { cr = { ok: false, status: 0, error: "candidate exception: " + e.message }; }
        // Wire servers keep one connection for their lifetime, so lastInsertRowid still holds
        // the previous case's value until this case inserts a row. SQLite starts each case on
        // a fresh connection (lastInsertRowid = 0). Compare it only once this case inserted.
        const sqls = step.batch ? step.batch.map((b) => normStep(b).sql) : [step.sql ?? ""];
        // lastInsertRowid is per connection: on SQLite each session id is its own connection,
        // while a wire server may share one connection. Only compare it on the session-less
        // connection (what the wire protocol's single executor reports) after it inserted.
        const cmpStep = step.session === undefined && insertedBy.has("") ? step : { ...step, ignoreLastInsertRowid: true };
        const d = diffStep(rr, cr, cmpStep, opts);
        if (rr.ok && step.session === undefined && sqls.some((q) => /^\s*(insert|replace)\b/i.test(q))) insertedBy.add("");
        if (!step.batch && step.expect === "error" && rr.ok && cr.ok) d.push("expected an error, but both engines succeeded");
        if (!step.batch && step.expect === "ok" && !rr.ok && !cr.ok) d.push("expected success, but both engines failed: " + rr.error);
        if (!step.batch && !step.expect && !rr.ok && !cr.ok && !d.length)
          d.push("both engines failed (mark the step with expect: \"error\" if intended): " + rr.error);
        if (step.batch && step.expect === "error" && rr.ok && cr.ok) d.push("expected the batch to fail, but it succeeded");
        if (d.length) caseDiffs.push({ step: i + 1, label: stepLabel(step), diffs: d, ref: fmt(rr), cand: fmt(cr) });
      }
      for (const s of sessions) { await ref.endSession(s); await cand.endSession(s); }
      await ref.closeCase();
      if (caseDiffs.length) { row.failed++; failures.push({ suite: suite.name, case: c.name, steps: caseDiffs }); }
      else row.passed++;
      if (opts.verbose || caseDiffs.length) {
        console.log((caseDiffs.length ? "FAIL " : "ok   ") + suite.name + " / " + c.name);
        if (caseDiffs.length && printed < opts.maxDiffs) {
          printed++;
          for (const f of caseDiffs) {
            console.log("    step " + f.step + ": " + f.label);
            for (const x of f.diffs) console.log("      - " + x);
            console.log("      SQLite   : " + f.ref);
            console.log("      candidate: " + f.cand);
          }
        }
      }
    }
    summary.push(row);
  }
  rmSync(tmp, { recursive: true, force: true });
  await stopCand();
  await ref.close();

  const tot = summary.reduce((a, r) => ({ cases: a.cases + r.cases, passed: a.passed + r.passed, failed: a.failed + r.failed, steps: a.steps + r.steps }), { cases: 0, passed: 0, failed: 0, steps: 0 });
  const w = Math.max(5, ...summary.map((r) => r.suite.length));
  console.log("");
  console.log("Suite".padEnd(w) + "  Cases  Passed  Failed  Steps");
  console.log("-".repeat(w) + "  -----  ------  ------  -----");
  for (const r of summary) {
    console.log(r.suite.padEnd(w) + "  " + String(r.cases).padStart(5) + "  " + String(r.passed).padStart(6) + "  " + String(r.failed).padStart(6) + "  " + String(r.steps).padStart(5));
  }
  console.log("-".repeat(w) + "  -----  ------  ------  -----");
  console.log("total".padEnd(w) + "  " + String(tot.cases).padStart(5) + "  " + String(tot.passed).padStart(6) + "  " + String(tot.failed).padStart(6) + "  " + String(tot.steps).padStart(5));
  if (failures.length > printed) console.log("(" + (failures.length - printed) + " more failing cases not shown; raise --max-diffs)");
  console.log("");
  console.log(tot.failed === 0
    ? "PASS: " + tot.cases + " cases in " + summary.length + " suites agree between SQLite " + ref.version + " and " + cand.label
    : "FAIL: " + tot.failed + " of " + tot.cases + " cases differ between SQLite " + ref.version + " and " + cand.label);
  if (opts.report) {
    writeFileSync(opts.report, JSON.stringify({ sqlite_version: ref.version, sqlite_engine: ref.kind, candidate: candDesc, summary, totals: tot, failures }, null, 2));
  }
  process.exit(tot.failed === 0 && tot.cases > 0 ? 0 : 1);
}

main().catch((e) => { console.error(e); process.exit(2); });
