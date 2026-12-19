# RattleDB local wire protocol (v0.1)

RattleDB is embedded, but ORMs such as Drizzle and Prisma run inside a Node.js/TypeScript
process and cannot link a native Rattle library directly. For those clients RattleDB offers a
small **local HTTP/JSON server**:

\`\`\`sh
rattledb --serve --port 5439 --db app.rdb
\`\`\`

- Listens on \`127.0.0.1\` by default (loopback only). \`--host 0.0.0.0\` must be opt-in and is
  only safe behind an authenticating proxy.
- Optional \`--token <secret>\`: when set, every request except \`GET /health\` must send
  \`Authorization: Bearer <secret>\`; otherwise the server answers \`401\`.
- One database file per server process. Statements are executed by a single writer/executor,
  so statements never interleave inside one statement; concurrent HTTP requests are queued.
- HTTP/1.1 keep-alive is supported (the TypeScript driver reuses connections).
- Request and response bodies are UTF-8 JSON, \`Content-Type: application/json\`.
- Bodies larger than 64 MiB are rejected with \`413\`.

The protocol is modelled on Drizzle's \`sqlite-proxy\` driver contract: every statement carries
a \`method\` (\`all\` | \`get\` | \`run\` | \`values\`) and results are **positional arrays**, not
objects, because Drizzle maps columns to fields by position (this matters for joins with
duplicate column names).

## Endpoints

### \`GET /health\`

\`\`\`json
{ "ok": true, "engine": "rattledb", "version": "0.1.0", "protocol": 1 }
\`\`\`

\`version\` and \`protocol\` are informational; clients only require \`ok === true\`.

### \`POST /query\`

Runs one statement.

Request:

\`\`\`json
{
  "sql": "select \"id\", \"name\" from \"users\" where \"users\".\"id\" = ?",
  "params": [1],
  "method": "all"
}
\`\`\`

| Field    | Type                                         | Default | Notes |
|----------|----------------------------------------------|---------|-------|
| \`sql\`    | string                                       | —       | Exactly one statement. Several statements in one string are rejected with \`400\` (\`multi-statement sql is not allowed in /query; use /batch\`), unless it is transaction control (see sessions). |
| \`params\` | array of string, number, boolean, or null    | \`[]\`    | Bound to \`?\` placeholders in order. Booleans bind as integers \`1\`/\`0\`. |
| \`method\` | \`"all"\` \| \`"get"\` \| \`"run"\` \| \`"values"\` | \`"all"\` | Advisory: the response shape is identical for every method. \`"get"\` is a hint that the caller only needs the first row, so the server MAY stop after one row. |

Success response (\`200\`):

\`\`\`json
{
  "rows": [[1, "Ada"]],
  "columns": ["id", "name"],
  "changes": 0,
  "lastInsertRowid": 0
}
\`\`\`

| Field              | Type         | Notes |
|--------------------|--------------|-------|
| \`rows\`             | array of arrays | Always an **array of rows**, each row an array of column values in select-list order. This holds for every \`method\`, including \`"get"\`. No rows ⇒ \`[]\`. Statements that return no result set (\`INSERT\`/\`UPDATE\`/\`DELETE\` without \`RETURNING\`, DDL, transaction control) ⇒ \`[]\`. |
| \`columns\`          | string[]     | Result column names, same order as the values in each row. \`[]\` when there is no result set. |
| \`changes\`          | number       | Rows inserted/updated/deleted by this statement (SQLite \`changes()\`), \`0\` otherwise. |
| \`lastInsertRowid\`  | number       | Rowid of the most recent successful insert on this connection (SQLite \`last_insert_rowid()\`). |

The driver adapts this uniform shape to what Drizzle expects: for a single (non-batch)
\`"get"\`, Drizzle's proxy callback must return the first row itself (or \`undefined\`) in
\`rows\`, while inside \`db.batch()\` Drizzle takes \`rows[0]\` of an array of rows. Keeping the
wire format uniform avoids a second server-side code path; see
\`packages/rattledb-drizzle/src/drizzle.ts\`.

Value encoding:

| SQL value | JSON |
|-----------|------|
| \`NULL\`    | \`null\` |
| INTEGER in \`[-2^53+1, 2^53-1]\` | number |
| INTEGER outside that range | decimal string (so JavaScript does not lose precision) |
| REAL      | number. \`NaN\`/\`±Infinity\` are encoded as \`null\` (JSON cannot represent them). |
| TEXT      | string |
| BLOB      | \`{ "$blob": "<base64>" }\` |

Parameters accept the same scalars; the driver additionally accepts \`bigint\` (sent as a
decimal string, bound as INTEGER), \`Date\` (sent as ISO-8601 text) and \`Uint8Array\` (sent as
\`{ "$blob": "<base64>" }\`).

Error response (\`400\` for bad requests/SQL errors, \`401\` for a missing/wrong token,
\`404\` for unknown paths, \`405\` for a wrong method, \`413\` for oversized bodies,
\`500\` for internal errors):

\`\`\`json
{ "error": "no such table: users", "code": "SQL_ERROR" }
\`\`\`

\`code\` is optional; \`error\` is always a human-readable string. A failed statement never
leaves a partial write behind (statement-level atomicity, like SQLite).

### \`POST /batch\`

Runs an array of statements **atomically in a single transaction**: either every statement
succeeds and the transaction commits, or the first failure rolls everything back.

Request:

\`\`\`json
{
  "queries": [
    { "sql": "insert into \"users\" (\"name\") values (?) returning \"id\"", "params": ["Ada"], "method": "all" },
    { "sql": "select count(*) from \"users\"", "params": [], "method": "get" }
  ]
}
\`\`\`

Each element has the same fields and defaults as a \`/query\` body.

Success response (\`200\`):

\`\`\`json
{
  "results": [
    { "rows": [[1]], "columns": ["id"], "changes": 1, "lastInsertRowid": 1 },
    { "rows": [[1]], "columns": ["count(*)"], "changes": 0, "lastInsertRowid": 1 }
  ]
}
\`\`\`

\`results[i]\` is exactly the \`/query\` response that \`queries[i]\` would have produced, and
\`results.length === queries.length\`.

Failure response (\`400\`/\`500\`): the whole batch is rolled back and the body is

\`\`\`json
{ "error": "UNIQUE constraint failed: users.email", "code": "SQL_ERROR", "index": 1 }
\`\`\`

where \`index\` is the zero-based position of the statement that failed.

Transaction rules for \`/batch\`:

- Outside an explicit transaction the server wraps the batch in \`BEGIN\` … \`COMMIT\`
  (or \`ROLLBACK\` on error).
- Statements inside a batch must not contain transaction control (\`BEGIN\`, \`COMMIT\`,
  \`ROLLBACK\`, \`SAVEPOINT\`, \`RELEASE\`); such a statement fails the batch with \`400\`.
- If the request carries a session that already has an open transaction (see below), the batch
  runs inside a \`SAVEPOINT\` of that transaction instead: on failure only the batch is undone
  and the surrounding transaction stays open.

### Sessions and interactive transactions

Drizzle implements \`db.transaction(async (tx) => …)\` as separate requests:
\`begin\`, then the statements in the callback, then \`commit\` (or \`rollback\`). Plain \`/batch\`
cannot express this because the application decides between statements. Sessions pin a
sequence of requests to one transaction:

- The client sends \`X-RattleDB-Session: <id>\` on \`/query\` and \`/batch\`. The id is an opaque
  string of 1–128 characters from \`[A-Za-z0-9._-]\`, generated by the client.
- A session is created lazily on first use and owns its transaction state.
- \`BEGIN\` (optionally \`BEGIN DEFERRED|IMMEDIATE|EXCLUSIVE\`) on a session opens a transaction
  that stays open across later requests on the same session until \`COMMIT\`/\`END\` or
  \`ROLLBACK\`. \`SAVEPOINT name\`, \`RELEASE name\` and \`ROLLBACK TO name\` work as in SQLite.
- \`BEGIN\` without a session header is an error (\`400\`), because the transaction could not be
  continued by later requests.
- While a session has an open transaction, requests **without** that session id (including
  other sessions) that write wait until the transaction ends; reads may proceed against the
  last committed state or wait, but must never observe uncommitted writes.
- A session with an open transaction that is idle for longer than the session timeout
  (default 30 s, \`--session-timeout <seconds>\`) is rolled back and discarded.
- \`DELETE /session\` with the \`X-RattleDB-Session\` header rolls back any open transaction on
  that session and releases it. Response: \`{ "ok": true }\`. The driver calls this after a
  transaction finishes.

## SQLite-compatible SQL that Drizzle emits

Drizzle's \`sqlite-core\` dialect (used by \`drizzle-orm/sqlite-proxy\`) generates SQLite SQL.
RattleDB must accept the following to work with Drizzle out of the box:

| Feature | Example emitted by Drizzle |
|---------|----------------------------|
| Double-quoted identifiers | \`select "id", "name" from "users" where "users"."id" = ?\` |
| Positional \`?\` parameters | \`... where "users"."id" = ?\` (numbered \`?1\` not required) |
| Inserts with explicit column lists, \`null\` for defaulted columns | \`insert into "users" ("id", "name", "email") values (null, ?, null)\` |
| Multi-row inserts | \`insert into "t" ("a", "b") values (?, ?), (?, ?)\` |
| \`RETURNING\` (with or without column list) | \`... returning "id", "name"\`, \`... returning *\` |
| \`AUTOINCREMENT\` / \`INTEGER PRIMARY KEY\` rowid alias | \`create table "users" ("id" integer primary key autoincrement not null, ...)\`; inserting \`null\`/\`DEFAULT\` into it assigns the next rowid |
| \`ON CONFLICT\` upserts | \`on conflict ("email") do update set "name" = ?\`, \`on conflict do nothing\` |
| \`DEFAULT\`, \`NOT NULL\`, \`UNIQUE\`, \`PRIMARY KEY\`, \`REFERENCES\` in DDL (migrations) | \`create table ...\`, \`create index ...\`, \`create unique index ...\` |
| \`ALTER TABLE\` used by migrations | \`alter table "users" add column ...\`, \`alter table "users" rename to ...\` |
| Updates/deletes | \`update "users" set "name" = ? where "users"."id" = ? returning ...\`, \`delete from "users" where ...\` |
| Joins, \`group by\`, \`having\`, \`order by\`, \`limit ? offset ?\`, \`distinct\` | standard SQLite syntax |
| Aggregates | \`count(*)\`, \`sum\`, \`avg\`, \`min\`, \`max\` |
| Transaction control | \`begin\`, \`commit\`, \`rollback\`, \`savepoint sp1\`, \`rollback to savepoint sp1\`, \`release savepoint sp1\` |
| Migration bookkeeping | \`create table if not exists "__drizzle_migrations" (...)\`, \`select id, hash, created_at from "__drizzle_migrations" order by created_at desc limit 1\` |

Type mapping follows SQLite affinity: Drizzle stores \`boolean\` as \`0\`/\`1\` integers,
\`timestamp\` as integer (seconds or milliseconds) or text, and \`json\` as text.

## Client

\`packages/rattledb-drizzle\` implements this protocol and exposes a Drizzle SQLite database:

\`\`\`ts
import { drizzle } from "rattledb-drizzle";
const db = drizzle("http://127.0.0.1:5439");
\`\`\`
