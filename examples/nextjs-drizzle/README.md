# Next.js + Drizzle ORM + RattleDB example

A minimal Next.js App Router app that reads and writes RattleDB through Drizzle ORM using the
[`rattledb-drizzle`](../../packages/rattledb-drizzle) driver.

## 1. Start RattleDB

```sh
rattledb --serve --port 5439 --db app.rdb
```

## 2. Create the schema

```sh
npx drizzle-kit generate      # writes SQL migrations to ./drizzle
rattledb app.rdb < drizzle/0000_*.sql
```

Or create the table directly:

```sql
CREATE TABLE "users" (
  "id" integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "created_at" integer DEFAULT (unixepoch()) NOT NULL
);
```

## 3. Run the app

```sh
cp .env.example .env.local   # optional; defaults to http://127.0.0.1:5439
npm install
npm run dev
```

```sh
curl -X POST localhost:3000/api/users -H 'content-type: application/json' \
  -d '{"name":"Ada","email":"ada@example.com"}'
curl localhost:3000/api/users
curl -X DELETE 'localhost:3000/api/users?id=1'
```

## Files

- `db/schema.ts` — Drizzle `sqliteTable` schema.
- `db/index.ts` — creates the Drizzle database with `drizzle()` from `rattledb-drizzle`.
- `app/api/users/route.ts` — route handlers using `select`, `insert().returning()` and
  `delete().returning()`.
- `drizzle.config.ts` — drizzle-kit config (SQLite dialect).

The driver needs the Node.js runtime (`export const runtime = "nodejs"`), not the Edge runtime.
