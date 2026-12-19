# SQLite vs RattleDB differential test suite

Shared SQL test cases that run the **exact same statements and parameters** against
SQLite (reference) and a second engine, comparing every step:

- result rows (row-for-row, column-for-column; positional arrays, as in the wire protocol)
- result column names
- changes and lastInsertRowid
- success vs error status (error messages are not compared, since wording differs;
  use errorIncludes / compareErrorText on a step to check them)

## Layout

    tests/differential/
      run_diff.mjs              runner + comparison + summary table
      cases/01_ddl.mjs          DDL & schema
      cases/02_dml.mjs          DML, parameters, upserts, RETURNING
      cases/03_queries.mjs      SELECT, WHERE, expressions, LIKE/IN/NULL, ORDER BY, LIMIT/OFFSET, DISTINCT
      cases/04_aggregates.mjs   COUNT/SUM/AVG/MIN/MAX, GROUP BY, HAVING
      cases/05_joins.mjs        INNER/LEFT JOIN, aliases, chained joins, join + GROUP BY
      cases/06_transactions.mjs BEGIN/COMMIT/ROLLBACK, savepoints, /batch, sessions
      cases/07_drizzle.mjs      quoted identifiers, PRAGMA table_info, sqlite_master, Drizzle patterns
      lib/sqlite_ref.mjs        SQLite reference engines (C bridge, node:sqlite fallback)
      lib/wire.mjs              HTTP client for docs/wire-protocol.md, rattledb --serve spawner, mock server
      bridge/sqlite_bridge.c    JSON-lines bridge to the SQLite C API
      bridge/build.sh           builds .build/sqlite_bridge against bench/vendor SQLite 3.55.0

## Running now (before the Rattle compiler is ready)

    node tests/differential/run_diff.mjs --self-test

--self-test (alias --sqlite-only) runs every case on SQLite and on the node:sqlite
mock wire server from packages/rattledb-drizzle/test/mock-server.ts, which implements
docs/wire-protocol.md over HTTP. This exercises the whole harness, including the
/query, /batch, X-RattleDB-Session and DELETE /session paths.

## Running against RattleDB (once compiled)

    # spawn the server automatically on a free port with a temporary database
    node tests/differential/run_diff.mjs --rattledb-bin build/rattle   # or the bazel-bin path of crates/cli

    # or point at a server that is already running
    ./build/rattle --serve --port 5439 --db /tmp/diff.rdb &
    node tests/differential/run_diff.mjs --rattledb-url http://127.0.0.1:5439

## Options

| Option | Meaning |
|---|---|
| --sqlite auto\|bridge\|node | Reference engine. bridge is the C bridge compiled against the SQLite 3.55.0 amalgamation in bench/vendor/ (built automatically; downloaded by bench/build.sh if missing). node uses Node's built-in node:sqlite. auto (default) uses the bridge and falls back to node:sqlite. The header prints which SQLite version ran. |
| --suite <name> | Only suites whose name/file contains <name> (repeatable). |
| --case <text> | Only cases whose name contains <text>. |
| --token <secret> | Bearer token if the server was started with --token. |
| --ignore-columns | Skip comparing column names. |
| --max-diffs <n> | Limit printed failing cases (default 25). |
| --report <file.json> | Write a JSON report. |
| -v | Print every case. |

Exit code: 0 all cases pass, 1 any mismatch, 2 usage/setup error.

## Case format

Each file in cases/ exports a suite { suite, title, cases }. A case is
{ name, steps }; each case starts from a fresh database on both sides.
A step is a SQL string or an object:

| Field | Meaning |
|---|---|
| sql, params | Statement and ? parameters (numbers, strings, booleans, null, { "$blob": base64 }). |
| method | all (default), get, run, values. |
| session | Send with X-RattleDB-Session: <id>; needed for BEGIN. On the SQLite side each session id is a separate connection to the same file. |
| batch: [...] | Send via POST /batch; results compared element by element, including the failing index. |
| endSession: "<id>" | DELETE /session. |
| expect: "error" or "ok" | Require both engines to fail / succeed. A step where both engines fail without expect: "error" is reported, so typos in cases cannot pass silently. |
| unordered: true | Compare rows as a multiset (for queries without a deterministic order). |
| floatTol | Relative tolerance for numeric comparisons. |
| ignoreRows, ignoreColumns, ignoreChanges, ignoreLastInsertRowid | Skip one field. |

Notes on comparison semantics:

- changes is SQLite changes() for INSERT/UPDATE/DELETE (including RETURNING) and 0
  for other statements, matching docs/wire-protocol.md.
- lastInsertRowid is compared on session-less requests once the case has inserted a row
  through a session-less request. It is per connection: SQLite gives each session its own
  connection, and a fresh connection starts at 0, while a wire server keeps one connection
  across cases.
- Queries whose row order is not guaranteed by SQL use ORDER BY with tie-breakers.

## Benchmark comparison

    node bench/compare.mjs --sqlite bench/sqlite-baseline.json --rattledb bench/sqlite-baseline.json  # self-compare check
    node bench/compare.mjs --rattledb-bin build/rattle --fail-if-slower
    node bench/compare.mjs --rattledb bench/rattledb.json --markdown bench/compare.md --json bench/compare.json

See node bench/compare.mjs --help.
