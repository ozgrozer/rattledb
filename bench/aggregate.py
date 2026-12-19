#!/usr/bin/env python3
"""Pool samples from several sqlite_bench runs into sqlite-baseline.json + sqlite-baseline.md."""
import json, statistics, sys, platform, subprocess, os
runs = sys.argv[1:]
data = [json.load(open(p)) for p in runs]
base = data[0]
out = {
    "engine": "sqlite",
    "sqlite_version": base["sqlite_version"],
    "sqlite_source_id": base["sqlite_source_id"],
    "sqlite_build": "official amalgamation sqlite-amalgamation-3550000, compiled from source",
    "compiler": subprocess.run(["gcc", "-dumpfullversion"], capture_output=True, text=True).stdout.strip(),
    "compile_command": "gcc -O3 -march=native -DNDEBUG -DSQLITE_THREADSAFE=1 -DSQLITE_ENABLE_MATH_FUNCTIONS -Ivendor/sqlite-amalgamation-3550000 -o sqlite_bench sqlite_bench.c vendor/sqlite-amalgamation-3550000/sqlite3.c -lm -lpthread -ldl",
    "cpu": "Intel(R) Xeon(R) Processor @ 2.40GHz, 8 vCPUs (container)",
    "storage": "on-disk files under /workspace/rattledb/bench/data (ext4 on /dev/vdb); page cache warm",
    "schema": "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, score INTEGER NOT NULL)",
    "rows": base["rows"],
    "runs": [d["generated_at_local"] for d in data],
    "run_files": runs,
    "method": "Each run repeats every benchmark several times; all repetition samples from all runs are pooled. ops_per_sec and us_per_op are computed from the pooled median. Statements are prepared once with sqlite3_prepare_v2 and re-bound per execution. Random ids come from a fixed-seed xorshift shuffle.",
    "modes": {},
}
for mode, mv in base["modes"].items():
    res = []
    for i, r in enumerate(mv["results"]):
        samples = []
        for d in data:
            samples += d["modes"][mode]["results"][i]["samples_seconds"]
        med = statistics.median(samples)
        ops = r["ops"]
        e = {
            "benchmark": r["benchmark"],
            "description": r["description"],
            "ops_per_repetition": ops,
            "repetitions_per_run": r["repetitions"],
            "samples": len(samples),
            "median_seconds": round(med, 9),
            "best_seconds": round(min(samples), 9),
            "worst_seconds": round(max(samples), 9),
            "ops_per_sec": round(ops / med, 2),
            "us_per_op": round(med * 1e6 / ops, 4),
        }
        if r["rows_touched_per_rep"]:
            e["rows_returned_or_changed_per_repetition"] = r["rows_touched_per_rep"]
            if r["benchmark"].startswith("select"):
                e["rows_per_sec"] = round(r["rows_touched_per_rep"] / med, 2)
        res.append(e)
    out["modes"][mode] = {"description": mv["description"], "results": res}
json.dump(out, open("sqlite-baseline.json", "w"), indent=2)

modes = list(out["modes"])
names = [r["benchmark"] for r in out["modes"][modes[0]]["results"]]
def get(m, n):
    return next(r for r in out["modes"][m]["results"] if r["benchmark"] == n)
def fmt(x):
    return f"{x:,.0f}" if x >= 100 else f"{x:,.1f}"
L = []
L.append("# SQLite baseline for RattleDB\n")
L.append(f"- **SQLite version:** {out['sqlite_version']} (source id `{out['sqlite_source_id']}`), official amalgamation compiled with gcc {out['compiler']}")
L.append(f"- **Build:** `{out['compile_command']}`")
L.append("- **Driver:** native C (`bench/sqlite_bench.c`) using the `sqlite3_*` C API with prepared statements; no CLI or scripting overhead")
L.append(f"- **Machine:** {out['cpu']}; {out['storage']}")
L.append(f"- **Data:** {out['rows']:,} rows in `{out['schema']}`")
L.append(f"- **Runs:** {len(data)} full runs pinned with `taskset -c 7`, samples pooled; numbers are **medians**. Generated {', '.join(out['runs'])} (UTC+3).")
L.append("- A background Rattle/AnTT Rust build was using other cores during measurement; medians were stable across runs for in-memory work, on-disk writes vary more.\n")
L.append("Modes: **memory** = `:memory:`; **wal_normal** = on-disk file, `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;`; **wal_full** = on-disk file, `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`.\n")
L.append("## Throughput (ops/sec, higher is better)\n")
L.append("| Benchmark | ops/rep (memory / wal_normal / wal_full) | memory | wal_normal | wal_full |")
L.append("|---|---:|---:|---:|---:|")
for n in names:
    per = [get(m, n)['ops_per_repetition'] for m in modes]
    ops = f"{per[0]:,}" if len(set(per)) == 1 else " / ".join(f"{x:,}" for x in per)
    L.append(f"| `{n}` | {ops} | " + " | ".join(fmt(get(m, n)['ops_per_sec']) for m in modes) + " |")
L.append("\n## Latency (µs/op, lower is better)\n")
L.append("| Benchmark | memory | wal_normal | wal_full |")
L.append("|---|---:|---:|---:|")
for n in names:
    def f(x): return f"{x:,.3f}" if x < 100 else f"{x:,.1f}"
    L.append(f"| `{n}` | " + " | ".join(f(get(m, n)['us_per_op']) for m in modes) + " |")
L.append("\nFor the statement-level benchmarks (`select_filter_scan`, `select_full_scan`, `select_order_limit10`, `select_aggregate`, `update_bulk_where`, `delete_bulk_where`) one op is one whole statement over the 100k-row table, so µs/op is the time per statement. `select_range_100` counts one 100-row range query as one op.\n")
L.append("## What each benchmark does\n")
for n in names:
    r = get(modes[0], n)
    extra = f" (rows returned/changed per repetition: {r['rows_returned_or_changed_per_repetition']:,})" if 'rows_returned_or_changed_per_repetition' in r else ""
    L.append(f"- `{n}`: {r['description']}{extra}")
L.append("\n## Reproduce\n")
L.append("```sh\ncd /workspace/rattledb/bench\n./build.sh            # compiles sqlite_bench with -O3\n./run_baseline.sh     # 3 pinned runs + aggregation into sqlite-baseline.{json,md}\n```")
open("sqlite-baseline.md", "w").write("\n".join(L) + "\n")
