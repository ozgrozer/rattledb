# rattledb-drizzle

[Drizzle ORM](https://orm.drizzle.team) driver for **RattleDB**. It talks to a local RattleDB
server over RattleDB's HTTP/JSON wire protocol (see [`docs/wire-protocol.md`](../../docs/wire-protocol.md))
and is built on `drizzle-orm/sqlite-proxy`, so you use the normal Drizzle SQLite API:
`sqliteTable`, `select`, `insert().returning()`, `update`, `delete`, `eq`/`gt`/…, the relational
`db.query` API, `db.batch()` and `db.transaction()`.

## Install

```sh
npm install rattledb-drizzle drizzle-orm
```

## Start RattleDB in server mode

```sh
rattledb --serve --port 5439 --db app.rdb
```

## Usage

```ts
// db/schema.ts
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
});
```

```ts
// db/index.ts
import { drizzle } from "rattledb-drizzle";
import * as schema from "./schema";

export const db = drizzle(process.env.RATTLEDB_URL ?? "http://127.0.0.1:5439", { schema });
```

```ts
import { eq } from "drizzle-orm";
import { db } from "./db";
import { users } from "./db/schema";

const [created] = await db.insert(users).values({ name: "Ada", email: "ada@example.com" }).returning();
const rows = await db.select().from(users).where(eq(users.id, created.id));
await db.update(users).set({ name: "Augusta" }).where(eq(users.id, created.id));
await db.delete(users).where(eq(users.id, created.id));

// Atomic batch (one /batch request, one transaction)
await db.batch([
  db.insert(users).values({ name: "Grace", email: "grace@example.com" }),
  db.select().from(users),
]);

// Interactive transaction (pinned to one server session)
await db.transaction(async (tx) => {
  await tx.insert(users).values({ name: "Linus", email: "linus@example.com" });
});
```

## Next.js App Router

Use the Node.js runtime (the default) — the driver uses `fetch` and `node:async_hooks`.
Create the client once per process so dev hot-reloads reuse it:

```ts
// db/index.ts
import { drizzle, type RattleDBDrizzleDatabase } from "rattledb-drizzle";
import * as schema from "./schema";

const globalForDb = globalThis as unknown as {
  db?: RattleDBDrizzleDatabase<typeof schema>;
};

export const db =
  globalForDb.db ??
  drizzle(process.env.RATTLEDB_URL ?? "http://127.0.0.1:5439", { schema });

if (process.env.NODE_ENV !== "production") globalForDb.db = db;
```

```ts
// app/api/users/route.ts
import { NextResponse } from "next/server";
import { db } from "@/db";
import { users } from "@/db/schema";

export async function GET() {
  return NextResponse.json(await db.select().from(users));
}
```

A full example lives in [`examples/nextjs-drizzle`](../../examples/nextjs-drizzle).

## API

### `drizzle(clientOrUrl?, config?)`

- `clientOrUrl`: a `RattleDBClient`, a URL string (`"http://127.0.0.1:5439"` or
  `"rattledb://127.0.0.1:5439"`), client options, or omitted (defaults to
  `http://127.0.0.1:5439`).
- `config`: all Drizzle config (`schema`, `logger`, `casing`, `cache`) plus client options
  (`token`, `timeoutMs`, `headers`, `fetch`).
- Returns a `SqliteRemoteDatabase` with an extra `$client` (the `RattleDBClient`).

### `RattleDBClient`

Low-level client: `query(sql, params?, method?)`, `batch(queries)`, `health()`,
`closeSession(id)`. Node's global `fetch` keeps HTTP connections alive between requests.

Options: `url`, `token` (sent as `Authorization: Bearer …`), `timeoutMs` (default 30 000,
`0` disables), `headers`, `fetch`.

Errors: `RattleDBQueryError` (server returned `{ error }`; has `status`, `code`, `sql`,
and `index` for batch failures), `RattleDBConnectionError`, `RattleDBTimeoutError`, all
extending `RattleDBError`.

Parameter types: `string | number | boolean | null | bigint | Date | Uint8Array`.
`bigint` is sent as a decimal string, `Date` as ISO-8601, `Uint8Array` as `{ "$blob": base64 }`.

## Behaviour notes

- The wire protocol always returns `rows` as an array of rows. For a single `.get()` query
  Drizzle expects the row itself, so the driver unwraps `rows[0]`; inside `db.batch()`
  Drizzle reads `rows[0]` itself, so arrays are passed through unchanged.
- Drizzle's SQLite `db.batch()` does not accept `.get()` queries (`query._prepare is not a
  function`); use `.limit(1)` inside a batch instead.
- `db.transaction()` sends `begin`, the callback's statements, and `commit`/`rollback` as
  separate requests. The driver runs the transaction in an `AsyncLocalStorage` context with a
  generated session id sent as `X-RattleDB-Session`, and releases the session afterwards with
  `DELETE /session`.

## Development

```sh
npm install
npm run typecheck   # tsc --noEmit
npm test            # node:test via tsx, against an in-process mock server backed by node:sqlite
npm run build       # dist/ (ESM + .d.ts + CommonJS index.cjs)
```
