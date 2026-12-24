#!/usr/bin/env node
// Footprint comparison: RattleDB (formally proved build) vs SQLite 3.55.0.
//
//   node bench/measure_footprint.mjs
//   node bench/measure_footprint.mjs --rattledb bazel-bin/rattledb --out bench/footprint.json
//
// Self-contained: compiles everything it needs into a temporary directory
//   - wait4run: a tiny C fork+execvp wrapper that reports the child's peak RSS via
//     wait4(2). The parent stays well under 2 MB RSS, so it can never inflate the
//     child's ru_maxrss (which a large parent such as Node would do across fork).
//   - sqlite3_cli_static / sqlite3_cli_dynamic: the SQLite 3.55.0 shell from
//     bench/vendor/sqlite-amalgamation-3550000 (fetched by bench/build.sh if missing)
//   - sqlite_bench and sqlite_bench_mode: bench/sqlite_bench.c (sqlite_bench_mode adds a
//     BENCH_MODE=memory|wal_normal|wal_full environment switch so each mode can be
//     measured on its own)
//
// Measures (every timed/RSS run pinned to CPU 7 with taskset -c 7):
//   - binary sizes, unstripped and stripped
//   - peak RSS of the 100K-row benchmark per mode (median of 5 runs)
//   - peak RSS of a one-shot "SELECT 1" (median of 5 runs)
//   - RSS of an idle "rattledb --serve" HTTP server on :memory: and on a file
//   - on-disk size of a checkpointed 100K-row users database (WAL NORMAL)
//   - cold startup time of "SELECT 1" (median of 31 runs after 5 warmups)
//
// Writes bench/footprint.json.
import { spawnSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, copyFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BENCH_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(BENCH_DIR, "..");
const MODES = ["memory", "wal_normal", "wal_full"];
const MODE_LABEL = { memory: ":memory:", wal_normal: "WAL NORMAL", wal_full: "WAL FULL" };
const CPU = "7";
const NROWS = 100000;
const MIB = 1024 * 1024;

function fail(msg, code = 2) { console.error("error: " + msg); process.exit(code); }
const USAGE = [
  "Usage: node bench/measure_footprint.mjs [options]",
  "",
  "  --rattledb <bin>       Proved RattleDB binary (default bazel-bin/rattledb).",
  "  --rattledb-fast <bin>  Fast RattleDB build, binary size only (default bazel-bin/rattledb_fast).",
  "  --out <file.json>      Output JSON (default bench/footprint.json).",
  "  --cpu <n>              CPU to pin runs to (default 7).",
  "  -h, --help             Show this help.",
].join("\n");

const o = {
  rattledb: path.join(ROOT, "bazel-bin/rattledb"),
  rattledbFast: path.join(ROOT, "bazel-bin/rattledb_fast"),
  out: path.join(BENCH_DIR, "footprint.json"),
  cpu: CPU,
};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const next = () => { if (i + 1 >= argv.length) fail(a + " requires a value"); return argv[++i]; };
  switch (a) {
    case "--rattledb": o.rattledb = path.resolve(next()); break;
    case "--rattledb-fast": o.rattledbFast = path.resolve(next()); break;
    case "--out": o.out = path.resolve(next()); break;
    case "--cpu": o.cpu = next(); break;
    case "-h": case "--help": console.log(USAGE); process.exit(0);
    default: fail("unknown argument: " + a + "\n\n" + USAGE);
  }
}

const median = (xs) => {
  const a = [...xs].sort((x, y) => x - y);
  const n = a.length;
  return n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2;
};
const round = (x, d = 2) => (x == null ? null : +x.toFixed(d));
const mib = (bytes) => round(bytes / MIB, 2);

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 << 20, ...opts });
  if (r.error) fail(cmd + ": " + r.error.message);
  return r;
}

// ---------------------------------------------------------------- build helpers
const TMP = mkdtempSync(path.join(os.tmpdir(), "rattledb-footprint-"));
const VENDOR = path.join(BENCH_DIR, "vendor", "sqlite-amalgamation-3550000");
if (!existsSync(path.join(VENDOR, "sqlite3.c"))) {
  const b = run("sh", [path.join(BENCH_DIR, "build.sh")], { cwd: BENCH_DIR });
  if (b.status !== 0 || !existsSync(path.join(VENDOR, "sqlite3.c"))) fail("SQLite amalgamation missing and bench/build.sh failed\n" + b.stderr);
}
for (const b of [o.rattledb, o.rattledbFast]) if (!existsSync(b)) fail("binary not found: " + b + " (run: bazel build //:rattledb //:rattledb_fast)");

const SQLFLAGS = ["-O3", "-march=native", "-DNDEBUG", "-DSQLITE_THREADSAFE=1", "-DSQLITE_ENABLE_MATH_FUNCTIONS", "-I" + VENDOR];
const SQLLIBS = ["-lm", "-lpthread", "-ldl"];
const compiles = {};
function gcc(name, flags, srcs, label) {
  const out = path.join(TMP, name);
  const args = [...flags, "-o", out, ...srcs, ...SQLLIBS];
  const r = run("gcc", args, { cwd: TMP });
  if (r.status !== 0) fail("gcc failed for " + name + "\n" + r.stderr);
  compiles[name] = "gcc " + [...flags, "-o", name, ...srcs.map((s) => path.relative(ROOT, s).startsWith("..") ? path.basename(s) : path.relative(ROOT, s)), ...SQLLIBS].join(" ");
  if (label) console.log("built " + name + (label ? " (" + label + ")" : ""));
  return out;
}

const WAIT4_SRC = `// Tiny fork+execvp wrapper: prints the child's peak RSS (ru_maxrss, KB) from wait4(2).
// The parent is a few hundred KB, so it never inflates the child's peak RSS.
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <unistd.h>
#include <sys/wait.h>
#include <sys/resource.h>
#include <time.h>
int main(int argc, char **argv) {
    if (argc < 2) { fprintf(stderr, "usage: wait4run cmd [args...]\\n"); return 2; }
    struct timespec a, b;
    clock_gettime(CLOCK_MONOTONIC, &a);
    pid_t pid = fork();
    if (pid < 0) { perror("fork"); return 2; }
    if (pid == 0) { execvp(argv[1], argv + 1); perror("execvp"); _exit(127); }
    int st; struct rusage ru;
    if (wait4(pid, &st, 0, &ru) < 0) { perror("wait4"); return 2; }
    clock_gettime(CLOCK_MONOTONIC, &b);
    double ms = (b.tv_sec - a.tv_sec) * 1000.0 + (b.tv_nsec - a.tv_nsec) / 1e6;
    int code = WIFEXITED(st) ? WEXITSTATUS(st) : 128 + WTERMSIG(st);
    fprintf(stderr, "maxrss_kb=%ld elapsed_ms=%.3f exit=%d\\n", ru.ru_maxrss, ms, code);
    return code;
}
`;
const wait4Src = path.join(TMP, "wait4run.c");
writeFileSync(wait4Src, WAIT4_SRC);
const wait4run = path.join(TMP, "wait4run");
{
  const r = run("gcc", ["-O2", "-o", wait4run, wait4Src]);
  if (r.status !== 0) fail("gcc failed for wait4run\n" + r.stderr);
  compiles.wait4run = "gcc -O2 -o wait4run wait4run.c";
}

const sqliteStatic = gcc("sqlite3_cli_static", ["-static", ...SQLFLAGS], [path.join(VENDOR, "shell.c"), path.join(VENDOR, "sqlite3.c")], "static SQLite shell");
const sqliteDynamic = gcc("sqlite3_cli_dynamic", [...SQLFLAGS], [path.join(VENDOR, "shell.c"), path.join(VENDOR, "sqlite3.c")], "dynamic SQLite shell");
const sqliteBench = gcc("sqlite_bench", SQLFLAGS, [path.join(BENCH_DIR, "sqlite_bench.c"), path.join(VENDOR, "sqlite3.c")], "SQLite benchmark");

// Per-mode SQLite benchmark: same source, with a BENCH_MODE environment switch.
const benchSrc = readFileSync(path.join(BENCH_DIR, "sqlite_bench.c"), "utf8");
const MAIN_CALLS = `    run_mode(MEM, jf, 0);
    run_mode(WAL_NORMAL, jf, 0);
    run_mode(WAL_FULL, jf, 1);`;
if (!benchSrc.includes(MAIN_CALLS)) fail("bench/sqlite_bench.c: could not find the run_mode calls to add the BENCH_MODE switch");
const modeSrc = benchSrc
  .replace(`#define DBDIR "${path.join(BENCH_DIR, "data")}"`, `#define DBDIR "${path.join(TMP, "sqdata")}"`)
  .replace(MAIN_CALLS, `    const char *only = getenv("BENCH_MODE");
    if (only && strcmp(only, "memory") && strcmp(only, "wal_normal") && strcmp(only, "wal_full")) { fprintf(stderr, "BENCH_MODE must be memory, wal_normal or wal_full\\n"); return 2; }
    if (!only || !strcmp(only, "memory")) run_mode(MEM, jf, only ? 1 : 0);
    if (!only || !strcmp(only, "wal_normal")) run_mode(WAL_NORMAL, jf, only ? 1 : 0);
    if (!only || !strcmp(only, "wal_full")) run_mode(WAL_FULL, jf, 1);`);
if (!modeSrc.includes("#include <stdlib.h>")) modeSrc.replace(/^(#include [^\n]*\n)/, "$1#include <stdlib.h>\n");
mkdirSync(path.join(TMP, "sqdata"), { recursive: true });
const modeSrcPath = path.join(TMP, "sqlite_bench_mode.c");
writeFileSync(modeSrcPath, modeSrc.includes("<stdlib.h>") ? modeSrc : "#include <stdlib.h>\n" + modeSrc);
const sqliteBenchMode = gcc("sqlite_bench_mode", SQLFLAGS, [modeSrcPath, path.join(VENDOR, "sqlite3.c")], "per-mode SQLite benchmark");

const PARENT_SRC = `#include <stdio.h>
#include <unistd.h>
int main(void){ long sz=0, rss=0; FILE*f=fopen("/proc/self/statm","r"); if(!f||fscanf(f,"%ld %ld",&sz,&rss)!=2) return 1; fclose(f);
 printf("%ld\\n", rss*sysconf(_SC_PAGESIZE)/1024); return 0; }
`;
writeFileSync(path.join(TMP, "selfrss.c"), PARENT_SRC);
run("gcc", ["-O2", "-o", path.join(TMP, "selfrss"), path.join(TMP, "selfrss.c")]);

// ---------------------------------------------------------------- measurement primitives
const pin = (cmd, args) => ["-c", o.cpu, cmd, ...args];

// Peak RSS (KB) of a command, measured with the tiny wait4 wrapper.
function peakRssKb(cmd, args, opts = {}) {
  const r = run(wait4run, ["taskset", ...pin(cmd, args)], { stdio: ["ignore", "ignore", "pipe"], ...opts });
  const m = /maxrss_kb=(\d+) elapsed_ms=([\d.]+) exit=(\d+)/.exec(r.stderr || "");
  if (!m) fail("wait4run produced no measurement for " + cmd + ": " + r.stderr);
  if (m[3] !== "0") fail(cmd + " " + args.join(" ") + " exited with " + m[3]);
  return { kb: +m[1], ms: +m[2] };
}

function procStatusKb(pid) {
  const d = {};
  try {
    for (const l of readFileSync("/proc/" + pid + "/status", "utf8").split("\n")) {
      const i = l.indexOf(":");
      const k = l.slice(0, i);
      if (k === "VmRSS" || k === "VmHWM") d[k] = parseInt(l.slice(i + 1), 10);
    }
  } catch { return null; }
  return d;
}
const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

// ---------------------------------------------------------------- 1. binary sizes
function sizes(bin) {
  const unstripped = statSync(bin).size;
  const s = path.join(TMP, "stripped-" + path.basename(bin) + "-" + Math.random().toString(36).slice(2));
  copyFileSync(bin, s);
  chmodSync(s, 0o755);
  const r = run("strip", [s]);
  if (r.status !== 0) fail("strip failed: " + r.stderr);
  return { unstripped_bytes: unstripped, stripped_bytes: statSync(s).size, unstripped_mib: mib(unstripped), stripped_mib: mib(stripped(s)) };
}
function stripped(p) { return statSync(p).size; }
console.log("measuring binary sizes...");
const binary_sizes = {
  rattledb_proved: { path: path.relative(ROOT, o.rattledb), link: "static-pie, formally proved build", ...sizes(o.rattledb) },
  rattledb_fast: { path: path.relative(ROOT, o.rattledbFast), link: "static-pie, -O3 whole-program build", ...sizes(o.rattledbFast) },
  sqlite_cli_static: { link: "statically linked sqlite3 shell " + sqliteVersion(sqliteStatic), ...sizes(sqliteStatic) },
  sqlite_cli_dynamic: { link: "dynamically linked sqlite3 shell " + sqliteVersion(sqliteDynamic), ...sizes(sqliteDynamic) },
  sqlite_bench: { link: "SQLite benchmark driver (bench/sqlite_bench.c)", ...sizes(sqliteBench) },
};
function sqliteVersion(bin) { return (run(bin, ["--version"]).stdout || "").split(" ")[0]; }
binary_sizes.static_cli_ratio_sqlite_over_rattledb = {
  unstripped: round(binary_sizes.sqlite_cli_static.unstripped_bytes / binary_sizes.rattledb_proved.unstripped_bytes),
  stripped: round(binary_sizes.sqlite_cli_static.stripped_bytes / binary_sizes.rattledb_proved.stripped_bytes),
};

// ---------------------------------------------------------------- 2. peak RSS, 100K-row benchmark
console.log("measuring peak RSS of the 100K-row benchmark (5 runs per mode)...");
const RSS_RUNS = 5;
const peak = {};
for (const mode of MODES) {
  const rt = [], sq = [];
  for (let i = 0; i < RSS_RUNS; i++) {
    rt.push(peakRssKb(o.rattledb, ["--bench", "--bench-mode", mode, "--bench-json", path.join(TMP, "rt_" + mode + ".json")], { cwd: ROOT }).kb);
    sq.push(peakRssKb(sqliteBenchMode, [path.join(TMP, "sq_" + mode + ".json")], { cwd: TMP, env: { ...process.env, BENCH_MODE: mode } }).kb);
  }
  const r = median(rt), s = median(sq);
  peak[mode] = {
    label: MODE_LABEL[mode],
    rattledb_kb: rt, sqlite_kb: sq,
    rattledb_median_kb: r, sqlite_median_kb: s,
    rattledb_median_mib: mib(r * 1024), sqlite_median_mib: mib(s * 1024),
    sqlite_over_rattledb: round(s / r),
    smaller: r < s ? "rattledb" : s < r ? "sqlite" : "equal",
  };
  console.log(`  ${MODE_LABEL[mode].padEnd(10)} RattleDB ${(r / 1024).toFixed(2)} MiB   SQLite ${(s / 1024).toFixed(2)} MiB`);
}

// ---------------------------------------------------------------- 3. startup RSS and idle server RSS
console.log("measuring SELECT 1 startup RSS (5 runs)...");
function startupRss(cmd, args) {
  const v = [];
  for (let i = 0; i < 5; i++) v.push(peakRssKb(cmd, args).kb);
  return { kb: v, median_kb: median(v), median_mib: mib(median(v) * 1024) };
}
const startup_rss = {
  rattledb_proved: startupRss(o.rattledb, ["-c", "SELECT 1;"]),
  sqlite_cli_static: startupRss(sqliteStatic, [":memory:", "SELECT 1;"]),
  sqlite_cli_dynamic: startupRss(sqliteDynamic, [":memory:", "SELECT 1;"]),
};

console.log("measuring idle HTTP server RSS...");
async function idleServer(db) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const runs = [];
  for (let i = 0; i < 3; i++) {
    const child = spawn("taskset", ["-c", o.cpu, o.rattledb, "--serve", "--port", String(port), "--db", db], { stdio: "ignore", cwd: TMP });
    let ok = false;
    for (let t = 0; t < 100 && !ok; t++) {
      await sleep(50);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql: "SELECT 1" }) });
        ok = res.ok;
      } catch {}
    }
    if (!ok) { child.kill(); fail("rattledb --serve did not answer on port " + port); }
    await sleep(300);
    const st = procStatusKb(child.pid);
    runs.push(st.VmRSS);
    child.kill("SIGTERM");
    await new Promise((res) => child.on("exit", res));
  }
  return { vmrss_kb: runs, median_kb: median(runs), median_mib: mib(median(runs) * 1024) };
}
const serverDb = path.join(TMP, "idle_server.db");
for (const suf of ["", "-wal"]) rmSync(serverDb + suf, { force: true });
const idle_server_rss = {
  memory: await idleServer(":memory:"),
  file: await idleServer(serverDb),
};

// ---------------------------------------------------------------- 4. on-disk size, 100K rows
console.log("measuring on-disk size of a checkpointed 100K-row users database...");
function loadSql() {
  const lines = [
    "PRAGMA journal_mode=WAL;",
    "PRAGMA synchronous=NORMAL;",
    "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, score INTEGER NOT NULL);",
    "BEGIN;",
  ];
  for (let i = 1; i <= NROWS; i++) {
    const id = String(i).padStart(6, "0");
    lines.push(`INSERT INTO users (id, name, email, score) VALUES (${i}, 'user_${id}', 'user_${id}@example.com', ${(i * 7919) % 100000});`);
  }
  lines.push("COMMIT;", "SELECT COUNT(*) FROM users;", "PRAGMA wal_checkpoint(TRUNCATE);");
  return lines.join("\n") + "\n";
}
const loadPath = path.join(TMP, "load.sql");
writeFileSync(loadPath, loadSql());
function fileSize(p) { try { return statSync(p).size; } catch { return 0; } }
function diskSize(kind, bin, db) {
  for (const suf of ["", "-wal", "-shm", "-journal"]) rmSync(db + suf, { force: true });
  const fd = readFileSync(loadPath);
  const args = kind === "rattledb" ? ["--db", db] : [db];
  const r = spawnSync("taskset", ["-c", o.cpu, bin, ...args], { input: fd, encoding: "utf8", cwd: TMP, maxBuffer: 256 << 20 });
  if (r.status !== 0) fail(bin + " load failed: " + r.stderr);
  if (!/\b100000\b/.test(r.stdout)) fail(bin + " load did not report 100000 rows:\n" + r.stdout.slice(-400));
  const main = fileSize(db), wal = fileSize(db + "-wal");
  return { count_output: r.stdout.trim().split("\n").slice(-3).join(" | "), db_bytes: main, wal_bytes: wal, total_bytes: main + wal, total_mib: mib(main + wal), bytes_per_row: round((main + wal) / NROWS) };
}
const disk_rt = diskSize("rattledb", o.rattledb, path.join(TMP, "disk_rt.db"));
const disk_sq = diskSize("sqlite", sqliteStatic, path.join(TMP, "disk_sq.db"));
const on_disk = {
  description: "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, score INTEGER NOT NULL); 100,000 rows inserted in one transaction through each engine's CLI, WAL NORMAL, then PRAGMA wal_checkpoint(TRUNCATE).",
  rows: NROWS,
  rattledb: disk_rt,
  sqlite: disk_sq,
  sqlite_over_rattledb: round(disk_sq.total_bytes / disk_rt.total_bytes),
};

// ---------------------------------------------------------------- 5. cold startup time
console.log("measuring cold startup time (31 runs)...");
function startupTime(cmd, args) {
  for (let i = 0; i < 5; i++) peakRssKb(cmd, args);
  const v = [];
  for (let i = 0; i < 31; i++) v.push(peakRssKb(cmd, args).ms);
  return { median_ms: round(median(v), 3), min_ms: round(Math.min(...v), 3), max_ms: round(Math.max(...v), 3), runs: v.length };
}
const cold_startup = {
  method: "wall-clock time of a one-shot 'SELECT 1' process (fork to exit), pinned to CPU " + o.cpu + ", 5 warmups then median of 31 runs",
  rattledb_proved: startupTime(o.rattledb, ["-c", "SELECT 1;"]),
  sqlite_cli_static: startupTime(sqliteStatic, [":memory:", "SELECT 1;"]),
};
cold_startup.sqlite_over_rattledb = round(cold_startup.sqlite_cli_static.median_ms / cold_startup.rattledb_proved.median_ms);

// ---------------------------------------------------------------- write
const parentRss = +run(wait4run, [path.join(TMP, "selfrss")]).stderr.match(/maxrss_kb=(\d+)/)[1];
const cpuModel = (readFileSync("/proc/cpuinfo", "utf8").match(/model name\s*:\s*(.*)/) || [])[1] ?? "unknown";
const result = {
  description: "Footprint comparison of RattleDB (formally proved build) and SQLite 3.55.0: binary size, peak memory, on-disk size and cold startup.",
  generated_at_local: new Date().toString(),
  cpu: cpuModel + ", " + os.cpus().length + " logical CPUs; every run pinned with taskset -c " + o.cpu,
  compiler: (run("gcc", ["-dumpfullversion"]).stdout || "").trim(),
  sqlite_version: sqliteVersion(sqliteStatic),
  measurement: {
    peak_rss: "wait4(2) ru_maxrss of the child, via a tiny C fork+execvp wrapper (wait4run)",
    wait4run_parent_peak_rss_kb: parentRss,
    idle_server_rss: "VmRSS from /proc/<pid>/status after the server answered SELECT 1, median of 3 starts",
    units: "1 MiB = 1,048,576 bytes",
  },
  compile_commands: compiles,
  binary_sizes,
  peak_rss_100k_benchmark: { runs_per_mode: RSS_RUNS, statistic: "median", modes: peak },
  startup_rss_select_1: startup_rss,
  idle_http_server_rss: idle_server_rss,
  on_disk_100k_users: on_disk,
  cold_startup,
};
writeFileSync(o.out, JSON.stringify(result, null, 2) + "\n");
rmSync(TMP, { recursive: true, force: true });

const f = (kb) => (kb / 1024).toFixed(2) + " MiB";
console.log("\nBinary size (unstripped / stripped):");
for (const k of ["rattledb_proved", "rattledb_fast", "sqlite_cli_static", "sqlite_cli_dynamic", "sqlite_bench"]) {
  const b = binary_sizes[k];
  console.log(`  ${k.padEnd(20)} ${b.unstripped_bytes} / ${b.stripped_bytes}  (${b.unstripped_mib} / ${b.stripped_mib} MiB)`);
}
console.log("Startup RSS (SELECT 1): RattleDB " + f(startup_rss.rattledb_proved.median_kb) + ", SQLite static " + f(startup_rss.sqlite_cli_static.median_kb));
console.log("Idle server RSS: :memory: " + f(idle_server_rss.memory.median_kb) + ", file " + f(idle_server_rss.file.median_kb));
console.log(`On-disk 100K users: RattleDB ${disk_rt.total_bytes} B (${disk_rt.bytes_per_row} B/row), SQLite ${disk_sq.total_bytes} B (${disk_sq.bytes_per_row} B/row)`);
console.log(`Cold startup: RattleDB ${cold_startup.rattledb_proved.median_ms} ms, SQLite static ${cold_startup.sqlite_cli_static.median_ms} ms`);
console.log("wait4run parent peak RSS: " + parentRss + " KB");
console.log("wrote " + path.relative(process.cwd(), o.out));
