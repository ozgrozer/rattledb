# SQLite baseline for RattleDB

- **SQLite version:** 3.55.0 (source id `2026-12-07 14:18:39 c63252be05c68d554991a6c822b67595ea358916c16f2c27d1c611000e56a985`), official amalgamation compiled with gcc 14.2.0
- **Build:** `gcc -O3 -march=native -DNDEBUG -DSQLITE_THREADSAFE=1 -DSQLITE_ENABLE_MATH_FUNCTIONS -Ivendor/sqlite-amalgamation-3550000 -o sqlite_bench sqlite_bench.c vendor/sqlite-amalgamation-3550000/sqlite3.c -lm -lpthread -ldl`
- **Driver:** native C (`bench/sqlite_bench.c`) using the `sqlite3_*` C API with prepared statements; no CLI or scripting overhead
- **Machine:** Intel(R) Xeon(R) Processor @ 2.40GHz, 8 vCPUs (container); on-disk files under /workspace/rattledb/bench/data (ext4 on /dev/vdb); page cache warm
- **Data:** 100,000 rows in `CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, score INTEGER NOT NULL)`
- **Runs:** 3 full runs pinned with `taskset -c 7`, samples pooled; numbers are **medians**. Generated 2026-12-19T19:35:46+0300, 2026-12-19T19:36:11+0300, 2026-12-19T19:36:38+0300 (UTC+3).
- A background Rattle/AnTT Rust build was using other cores during measurement; medians were stable across runs for in-memory work, on-disk writes vary more.

Modes: **memory** = `:memory:`; **wal_normal** = on-disk file, `PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;`; **wal_full** = on-disk file, `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;`.

## Throughput (ops/sec, higher is better)

| Benchmark | ops/rep (memory / wal_normal / wal_full) | memory | wal_normal | wal_full |
|---|---:|---:|---:|---:|
| `create_table` | 1,000 | 26,789 | 15,067 | 11,469 |
| `insert_single_autocommit` | 100,000 / 20,000 / 5,000 | 1,063,596 | 127,948 | 37,922 |
| `insert_bulk_txn_100k` | 100,000 | 2,046,883 | 1,560,237 | 1,615,839 |
| `select_point_pk` | 100,000 | 1,719,573 | 525,993 | 521,420 |
| `select_range_100` | 10,000 | 108,265 | 89,491 | 88,933 |
| `select_filter_scan` | 1 | 274 | 230 | 229 |
| `select_full_scan` | 1 | 133 | 118 | 117 |
| `select_order_limit10` | 1 | 221 | 199 | 197 |
| `select_aggregate` | 1 | 213 | 186 | 186 |
| `update_single_pk_autocommit` | 100,000 / 20,000 / 5,000 | 912,797 | 97,036 | 32,710 |
| `update_single_pk_batched` | 100,000 | 1,625,931 | 523,148 | 507,463 |
| `update_bulk_where` | 1 | 140 | 104 | 92.2 |
| `delete_single_pk_batched` | 100,000 | 1,728,768 | 652,450 | 629,855 |
| `delete_bulk_where` | 1 | 160 | 60.0 | 61.6 |

## Latency (µs/op, lower is better)

| Benchmark | memory | wal_normal | wal_full |
|---|---:|---:|---:|
| `create_table` | 37.328 | 66.369 | 87.192 |
| `insert_single_autocommit` | 0.940 | 7.816 | 26.370 |
| `insert_bulk_txn_100k` | 0.488 | 0.641 | 0.619 |
| `select_point_pk` | 0.582 | 1.901 | 1.918 |
| `select_range_100` | 9.237 | 11.174 | 11.244 |
| `select_filter_scan` | 3,652.4 | 4,354.2 | 4,372.1 |
| `select_full_scan` | 7,500.6 | 8,490.9 | 8,575.1 |
| `select_order_limit10` | 4,530.6 | 5,035.0 | 5,074.8 |
| `select_aggregate` | 4,690.6 | 5,368.3 | 5,375.9 |
| `update_single_pk_autocommit` | 1.095 | 10.306 | 30.571 |
| `update_single_pk_batched` | 0.615 | 1.911 | 1.971 |
| `update_bulk_where` | 7,160.2 | 9,612.8 | 10,844.7 |
| `delete_single_pk_batched` | 0.578 | 1.533 | 1.588 |
| `delete_bulk_where` | 6,242.9 | 16,680.1 | 16,242.7 |

For the statement-level benchmarks (`select_filter_scan`, `select_full_scan`, `select_order_limit10`, `select_aggregate`, `update_bulk_where`, `delete_bulk_where`) one op is one whole statement over the 100k-row table, so µs/op is the time per statement. `select_range_100` counts one 100-row range query as one op.

## What each benchmark does

- `create_table`: CREATE TABLE ct_N (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, score INTEGER NOT NULL) via sqlite3_exec; the matching DROP TABLE is outside the timer
- `insert_single_autocommit`: INSERT one row per implicit transaction (autocommit), prepared statement
- `insert_bulk_txn_100k`: BEGIN; INSERT 100,000 rows; COMMIT (prepared statement, re-bound per row)
- `select_point_pk`: SELECT id, name, email, score FROM users WHERE id = ? ; 100,000 random ids (rows returned/changed per repetition: 100,000)
- `select_range_100`: SELECT ... FROM users WHERE id BETWEEN ? AND ? ; 10,000 random 100-row ranges (rows returned/changed per repetition: 1,000,000)
- `select_filter_scan`: SELECT id, name, email, score FROM users WHERE score > ? ; full table scan, ~10% match (rows returned/changed per repetition: 9,999)
- `select_full_scan`: SELECT id, name, email, score FROM users ; full table scan, all 100,000 rows (rows returned/changed per repetition: 100,000)
- `select_order_limit10`: SELECT id, name, score FROM users ORDER BY score DESC LIMIT 10 ; no index on score (rows returned/changed per repetition: 10)
- `select_aggregate`: SELECT COUNT(*), SUM(score), AVG(score) FROM users (rows returned/changed per repetition: 1)
- `update_single_pk_autocommit`: UPDATE users SET score = ? WHERE id = ? ; one implicit txn per statement, random ids
- `update_single_pk_batched`: BEGIN; 100,000 x UPDATE users SET score = ? WHERE id = ? (random ids); COMMIT
- `update_bulk_where`: UPDATE users SET score = score + 1 WHERE score < ? ; ~50% of rows, autocommit statement (rows returned/changed per repetition: 49,994)
- `delete_single_pk_batched`: BEGIN; 100,000 x DELETE FROM users WHERE id = ? (random ids, whole table); COMMIT
- `delete_bulk_where`: DELETE FROM users WHERE score < ? ; ~50% of rows, autocommit statement (rows returned/changed per repetition: 50,000)

## Reproduce

```sh
cd /workspace/rattledb/bench
./build.sh            # compiles sqlite_bench with -O3
./run_baseline.sh     # 3 pinned runs + aggregation into sqlite-baseline.{json,md}
```
