# RattleDB

An embedded, SQLite-style SQL database written in [Rattle](https://github.com/anthropics/rattle),
aiming to be faster than SQLite on x86-64 Linux with formally verified safety.

- `docs/architecture.md`: design and how we plan to beat SQLite
- `bench/`: native C SQLite baseline benchmark
  - `bench/sqlite_bench.c`: benchmark driver (compiled with `-O3` against SQLite 3.55.0)
  - `bench/sqlite-baseline.json` / `bench/sqlite-baseline.md`: baseline results
  - `bench/build.sh`, `bench/run_baseline.sh`: rebuild and re-run the baseline
- `crates/`: `sql_parser`, `storage`, `btree`, `executor`, `cli` (skeletons)
- `MODULE.bazel`, `BUILD.bazel`: Bazel module using the local Rattle checkout at `../rattle/rattle`

Build (once the Rattle compiler bootstrap has finished):

```sh
bazel build //:rattledb_fast   # O3, no proof checking, for development and benchmarks
bazel build //:rattledb        # proved build
```
