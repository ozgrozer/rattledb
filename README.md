# RattleDB

An embedded, SQLite-style SQL database written in [Rattle](https://github.com/anthropics/rattle),
built to be faster than SQLite on x86-64 Linux with formally verified safety. It supports a large
subset of SQLite SQL (B+tree and columnar storage, secondary indexes, joins, aggregation, WAL
crash recovery, savepoints, `RETURNING`, `ON CONFLICT`) and ships a local HTTP/JSON server so
[Drizzle ORM](https://orm.drizzle.team) apps can use it through the
[`rattledb-drizzle`](packages/rattledb-drizzle) driver.

## Benchmarks

The formally proved build (`bazel build //:rattledb`) is faster than SQLite 3.55.0 on **42 of 42**
benchmark/mode pairs, with an overall geometric-mean speedup of **13.2×**, and uses less memory,
less disk space, and a smaller static binary across every measured mode:

| Mode | Geomean speedup vs SQLite 3.55.0 | Peak RSS (100K rows) vs SQLite |
| --- | --- | --- |
| `:memory:` | 17.54× | 6.28 MiB vs 14.31 MiB (**2.28× smaller**) |
| WAL `synchronous=NORMAL` | 14.25× | 6.71 MiB vs 6.91 MiB (**1.03× smaller**) |
| WAL `synchronous=FULL` | 9.15× | 5.91 MiB vs 6.89 MiB (**1.17× smaller**) |

Footprint highlights (proved static binary vs SQLite 3.55.0 static shell):

- **Static CLI binary:** 1.51 MiB unstripped / 1.40 MiB stripped vs 3.26 / 3.04 MiB (**2.17× smaller**)
- **On-disk 100K-row database (checkpointed):** 2.03 MiB (21.3 B/row) vs 4.60 MiB (48.2 B/row) (**2.26× smaller**)
- **Cold startup (`SELECT 1`, median of 31):** 0.92 ms vs 1.18 ms (**1.29× faster**); startup RSS 1.74 MiB vs 2.89 MiB

Speed results are the median of 3 full runs pinned to one CPU core on a 100K-row `users` table,
against SQLite 3.55.0 compiled with `gcc -O3 -march=native` and prepared statements.
See [bench/rattledb.json](bench/rattledb.json), [bench/footprint.json](bench/footprint.json), and
[bench/sqlite-baseline.md](bench/sqlite-baseline.md) for the full numbers.

![RattleDB vs SQLite 3.55.0: summary of speed across durability modes, binary size, peak memory, on-disk size, and cold startup](docs/images/x-card-1-summary.png)

![RattleDB vs SQLite 3.55.0: core SQL throughput in WAL NORMAL mode](docs/images/x-card-2-speed.png)

![RattleDB vs SQLite 3.55.0: binary size, peak memory, on-disk size, and cold startup](docs/images/x-card-3-footprint.png)

![RattleDB vs SQLite 3.55.0: durability modes :memory:, WAL NORMAL and WAL FULL](docs/images/x-card-4-modes.png)

## Correctness and verification

- **Formally proved build:** `bazel build //:rattledb` checks the proofs of every crate and
  compiles to x86-64 Linux machine code. All crates currently use Rattle's Rust dialect
  (`#![dialect(Rust)]`), so the proved build verifies memory safety; custom `requires`/`ensures`
  contracts can add deeper functional proofs.
- **Built-in tests:** `rattledb --test` passes 24/24 test groups (SQL engine and wire server).
- **Differential tests:** 87/87 shared SQL cases (643 steps) across 7 suites produce the same
  results on RattleDB and SQLite 3.55.0 ([tests/differential](tests/differential)).
- **Drizzle ORM:** 16/16 live integration tests pass against a running `rattledb --serve`
  ([packages/rattledb-drizzle](packages/rattledb-drizzle)).

## How to install

Rattle currently compiles only to **x86-64 Linux** machine code. On Linux x86-64 you build and
run RattleDB natively; on macOS and Windows you run the same statically linked Linux binary in a
`linux/amd64` container with the included [Dockerfile](Dockerfile).

### Linux (x86-64, native)

**Prerequisites**

- x86-64 Linux with AVX2, gcc, and [Bazelisk](https://bazel.build/install/bazelisk) installed as `bazel`.
- The Rattle compiler, built from source. Clone Rattle next to this repository so the paths line
  up with `MODULE.bazel` (which points at `../rattle/rattle`):

  ```sh
  git clone https://github.com/anthropics/rattle ../rattle
  git clone https://github.com/ozgrozer/rattledb
  (cd ../rattle/rattle && ./bootstrap.sh)   # builds the compiler; see the Rattle README
  cd rattledb
  ```

**Build**

```sh
bazel build //:rattledb        # formally proved build (checks proofs)
bazel build //:rattledb_fast   # O3, whole-program, no proof checking: development and benchmarks
```

The binaries are `bazel-bin/rattledb` and `bazel-bin/rattledb_fast`.

**Run**

```sh
BIN=bazel-bin/rattledb_fast

$BIN --db app.rdb                         # interactive SQL shell on an on-disk database
$BIN --db :memory: -c "SELECT 1 + 1"      # run SQL from the command line and exit
$BIN --test                               # built-in SQL and wire server tests
$BIN --bench                              # the 14 SQLite-comparison benchmarks
$BIN --serve --port 5439 --db app.rdb     # HTTP/JSON server for Drizzle ORM and other clients

$BIN --help                               # all options
```

Differential tests against SQLite 3.55.0:

```sh
node tests/differential/run_diff.mjs --rattledb-bin bazel-bin/rattledb_fast
```

### macOS (Apple Silicon and Intel)

macOS cannot run the x86-64 Linux binary directly, so run it in a `linux/amd64` container with
[OrbStack](https://orbstack.dev) or [Docker Desktop](https://www.docker.com/products/docker-desktop/).
On Apple Silicon, Rosetta 2 runs x86-64 Linux containers.

1. Build the static binary once on an x86-64 Linux machine (or CI) as described above, and copy it
   to the repository root as `rattledb`.
2. Build and start the container:

   ```sh
   docker build --platform linux/amd64 -t rattledb .
   docker run -d --name rattledb --platform linux/amd64 \
     -p 127.0.0.1:5439:5439 -v rattledb-data:/data rattledb
   ```

3. Check that it is running, and connect your local Node.js / Next.js / Drizzle app to it:

   ```sh
   curl http://127.0.0.1:5439/health
   export RATTLEDB_URL=http://127.0.0.1:5439
   ```

The database is stored in the `rattledb-data` volume. Stop the server with `docker stop rattledb`
and start it again with `docker start rattledb`. To open the SQL shell inside the container:

```sh
docker run --rm -it --platform linux/amd64 -v rattledb-data:/data \
  --entrypoint /rattledb rattledb --db /data/app.rdb
```

### Windows (x86-64 and ARM64)

**Option 1: WSL2 (recommended for building).** Install
[WSL2](https://learn.microsoft.com/windows/wsl/install) with Ubuntu or another x86-64 Linux
distribution, then follow the [Linux](#linux-x86-64-native) steps inside WSL to build, test and
run RattleDB natively. Windows apps can reach the server at `http://localhost:5439`.

**Option 2: Docker Desktop.** With a prebuilt `rattledb` binary in the repository root, use the
same container commands as on macOS:

```powershell
docker build --platform linux/amd64 -t rattledb .
docker run -d --name rattledb --platform linux/amd64 -p 127.0.0.1:5439:5439 -v rattledb-data:/data rattledb
curl http://localhost:5439/health
```

Then point your app at `RATTLEDB_URL=http://localhost:5439`.

### Next.js + Drizzle notes example

[examples/nextjs-drizzle](examples/nextjs-drizzle) is a small two-column, Apple Notes–style
notes app built with Next.js and Drizzle ORM. It creates its `notes` table automatically on the
first request, so there is no manual SQL step. The driver is documented in
[packages/rattledb-drizzle](packages/rattledb-drizzle).

```sh
# 1. Start RattleDB (natively on Linux, or from the container on macOS/Windows)
bazel-bin/rattledb_fast --serve --port 5439 --db app.rdb

# 2. Build the driver and start the example
(cd packages/rattledb-drizzle && npm install && npm run build)
cd examples/nextjs-drizzle
npm install
npm run dev
```

Open <http://localhost:3000>.

## Repository layout

- [crates/](crates): `storage`, `btree`, `sql_parser`, `executor`, `server`, `cli`
- [src/main.rt](src/main.rt): the `rattledb` command-line entry point
- [packages/rattledb-drizzle](packages/rattledb-drizzle): Drizzle ORM driver (TypeScript)
- [examples/nextjs-drizzle](examples/nextjs-drizzle): Next.js + Drizzle notes app
- [bench/](bench): SQLite 3.55.0 baseline, RattleDB results and comparison card renderer
- [tests/differential](tests/differential): SQLite vs RattleDB differential test suite
- [docs/architecture.md](docs/architecture.md): design and how RattleDB beats SQLite
- [docs/wire-protocol.md](docs/wire-protocol.md): the HTTP/JSON protocol used by `--serve`
- [Dockerfile](Dockerfile): `scratch` image for the statically linked `linux/amd64` binary
- `MODULE.bazel`, `BUILD.bazel`: Bazel module using the local Rattle checkout at `../rattle/rattle`
