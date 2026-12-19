# RattleDB architecture

RattleDB is an embedded, SQLite-style SQL database written in Rattle. It targets x86-64 Linux
and is designed to beat SQLite on the core statements (`CREATE TABLE`, `INSERT`, `SELECT`,
`UPDATE`, `DELETE`, transactions) while AnTT contracts prove its memory safety and invariants
down to machine code.

The baseline to beat is in [`../bench/sqlite-baseline.md`](../bench/sqlite-baseline.md)
(SQLite 3.55.0, native C API, three modes: `:memory:`, on-disk WAL `synchronous=NORMAL`,
on-disk WAL `synchronous=FULL`).

## Where SQLite spends time

From the baseline and SQLite's design:

- **Bytecode VM dispatch.** Every row of every statement goes through `sqlite3VdbeExec`, a
  `switch`-based interpreter. Even a primary-key lookup pays opcode dispatch, cursor decode
  and dynamic type (`Mem`) handling per column.
- **Dynamic typing and record format.** Rows are stored as records with per-column serial
  types and varints that are decoded on every read; values are carried in tagged `Mem` cells.
- **B-tree generality.** SQLite's B-tree supports arbitrary keys, overflow pages and many
  encodings, which costs branches on the hot path.
- **Runtime safety checks** in C are manual; SQLite relies on testing rather than proofs.

## How RattleDB wins

1. **Direct, specialized execution instead of a bytecode VM.**
   The parser produces an AST; the binder resolves tables/columns once per prepared statement
   and compiles it into a *specialized plan*: a small tree of typed operators with concrete
   column offsets, types and comparison functions chosen at prepare time. Execution is direct
   function calls (and inlined loops), with no opcode dispatch and no per-value type tags.
   Prepared statements are cached by SQL text, like SQLite's `sqlite3_prepare_v2`, so the
   benchmark comparison is apples to apples.

2. **Typed, fixed-layout rows.**
   The schema fixes column types and offsets. Integer columns are stored as fixed-width
   little-endian values in a slotted page; variable-length TEXT/BLOB live in the same slot
   after the fixed part, referenced by (offset, length). Reading a column is one load at a
   known offset, not a varint decode.

3. **Cache-aligned 4 KiB page B+tree + heap, in a buffer pool over `pread64`/`pwrite64`.**
   - Page size is 4 KiB, pages are 4 KiB-aligned in the pool so a page never crosses cache-line
     groups unnecessarily and SIMD loads stay aligned.
   - `INTEGER PRIMARY KEY` tables are *clustered* B+trees keyed by the rowid: the leaf holds the
     row itself (like SQLite's rowid tables), so a point lookup is one root-to-leaf descent with
     no second lookup.
   - Interior nodes store keys in sorted arrays with binary search tuned for cache lines
     (high fan-out: ~4 KiB / 16 B ≈ 250 children, so 100k rows is 2–3 levels, and the upper
     levels stay hot in L1/L2).
   - The buffer pool maps page id → frame in memory. Because Rattle has no `mmap`, pages are
     read with `pread64` and written with `pwrite64`; in-memory mode keeps all pages in the pool.
   - Leaf pages are doubly linked so range scans walk leaves sequentially.

4. **Write-ahead log + `fdatasync`.**
   - Commits append redo records (page images or logical row changes) to a WAL file and call
     `fdatasync` on the WAL according to the durability mode:
     - `memory`: no file I/O.
     - `wal_normal`: WAL, sync at checkpoint only (matches SQLite `synchronous=NORMAL` in WAL).
     - `wal_full`: WAL, `fdatasync` on every commit (matches SQLite `synchronous=FULL`).
   - Group commit batches several transactions into one sync when concurrency is added.
   - Checkpoints copy committed pages back into the main database file.

5. **SIMD vectorized scans, filters and aggregates.**
   Full-table scans (`WHERE score > ?`, `COUNT/SUM/AVG`, `ORDER BY … LIMIT 10`) stream
   column data and use Rattle `Simd` lanes to compare many integers per iteration, build
   match masks, and accumulate sums. `ORDER BY score DESC LIMIT 10` keeps a small bounded
   top-10 heap instead of sorting.

6. **Zero runtime bounds/overflow checks via AnTT proofs.**
   Indexing, slicing and arithmetic in Rattle carry no runtime checks; the compiler requires a
   proof that each is safe. Page offsets, slot indexes and loop bounds are proved once, so hot
   loops run unchecked without sacrificing safety. Contracts also pin down correctness
   properties (e.g. a lookup returns the row that was inserted for that key; committed
   transactions survive recovery).

7. **Allocation discipline.**
   Per-statement scratch arenas are reset after each execution; results are written into
   caller-provided buffers/iterators instead of allocating per row.

## Crate layout

Each crate is kept around 1,000 lines so that re-proving an edited crate stays fast.

| Crate | Path | Responsibility |
|---|---|---|
| `sql_parser` | `crates/sql_parser` | Tokenizer, recursive-descent parser, AST for the SQL subset |
| `storage` | `crates/storage` | 4 KiB page format, slotted rows, buffer pool (`pread64`/`pwrite64`), WAL + `fdatasync`, file header, recovery |
| `btree` | `crates/btree` | Clustered B+tree on rowid: search, cursor range scans, insert/update/delete, splits/merges |
| `executor` | `crates/executor` | Binder, specialized plans, transactions, SIMD scans/filters/aggregates |
| `cli` | `crates/cli` | REPL / script runner, `.explain`-style plan dump, benchmark driver hooks |
| root binary | `src/main.rt` | `//:rattledb` (proved) and `//:rattledb_fast` (`proved = False`, `o3`, `whole_program`) |

Dependencies: `btree → storage`, `executor → {sql_parser, storage, btree}`,
`cli → {sql_parser, storage, btree, executor}`, root binary → `cli`.

## SQL subset (v1)

- `CREATE TABLE name (col type [PRIMARY KEY], …)` with `INTEGER`, `REAL`, `TEXT`, `BLOB`
- `INSERT INTO t [(cols)] VALUES (…)`
- `SELECT cols | * | aggregates FROM t [WHERE …] [ORDER BY … [ASC|DESC]] [LIMIT n]`
- `UPDATE t SET col = expr [, …] [WHERE …]`
- `DELETE FROM t [WHERE …]`
- `BEGIN`, `COMMIT`, `ROLLBACK`
- `WHERE` supports comparisons, `AND`/`OR`, `BETWEEN`, and bound parameters `?`.

## Durability and correctness invariants to prove

- Every page offset and slot index accessed is within the page (memory safety, no runtime checks).
- B+tree keys are strictly ordered; every key in a subtree lies within its separator bounds.
- A committed transaction's writes are recoverable from the WAL after a crash (for `wal_full`:
  after `fdatasync` returns).
- Point lookup after insert/update/delete returns exactly the logical table contents.

## Workflow

1. Implement and tune with `bazel build //:rattledb_fast` (O3, whole program, no proof checking).
2. Benchmark against `bench/sqlite-baseline.json` with the same SQL, schema, row counts and modes.
3. Once the design is stable, prove crate by crate with `bazel run //crates/<name>.dev` and
   finally `bazel build //:rattledb`.

The Rattle compiler itself is built by `/workspace/rattle/rattle/bootstrap.sh` (in progress at
scaffold time), so the skeleton crates have not been compiled yet.
