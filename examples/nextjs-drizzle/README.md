# Next.js + Drizzle ORM + RattleDB notes app

A simple, Apple Notes–style note-taking example built with the Next.js App Router. It stores
notes in RattleDB through Drizzle ORM using the
[`rattledb-drizzle`](../../packages/rattledb-drizzle) driver.

- **Two columns:** a notes list with a **New Note** button on the left, and a plain
  `<textarea>` editor on the right.
- **Create, read, update, delete:** notes are created empty, edited in the textarea, and
  auto-saved about 350 ms after you stop typing (pending edits are flushed right away when you
  switch notes or leave the page). Each note can be deleted from the editor's top bar.
- **Sorted by last edit:** the list is ordered by `updated_at DESC, id DESC`.
- **Zero setup:** the app creates the `notes` table itself on the first request
  (`ensureSchema()` in `db/index.ts`).

## 1. Start RattleDB

```sh
rattledb --serve --port 5439 --db app.rdb
```

## 2. Run the app

```sh
cp .env.example .env.local   # optional; defaults to http://127.0.0.1:5439
npm install
npm run dev
```

Open <http://localhost:3000>.

## Schema

`db/schema.ts`:

```ts
export const notes = sqliteTable("notes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  content: text("content").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});
```

which maps to:

```sql
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  content TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
```

Timestamps are stored as Unix seconds. They are set in JavaScript with `.$defaultFn()`
instead of a SQL default such as `unixepoch()`.

## API

| Method   | Route             | Description                                              |
| -------- | ----------------- | -------------------------------------------------------- |
| `GET`    | `/api/notes`      | List all notes, most recently updated first              |
| `POST`   | `/api/notes`      | Create a note (optional JSON `{ "content": "..." }`), 201 |
| `PATCH`  | `/api/notes/:id`  | Update `{ "content": "..." }` and `updatedAt`, or 404     |
| `DELETE` | `/api/notes/:id`  | Delete a note, or 404                                    |

```sh
curl -X POST localhost:3000/api/notes -H 'content-type: application/json' \
  -d '{"content":"Shopping list\nMilk\nBread"}'
curl localhost:3000/api/notes
curl -X PATCH localhost:3000/api/notes/1 -H 'content-type: application/json' \
  -d '{"content":"Shopping list\nMilk"}'
curl -X DELETE localhost:3000/api/notes/1
```

## Files

- `db/schema.ts` — Drizzle `sqliteTable` schema for `notes`.
- `db/index.ts` — creates the Drizzle database with `drizzle()` from `rattledb-drizzle`, and
  exports `ensureSchema()`, which creates the `notes` table if needed.
- `app/api/notes/route.ts` — `GET` (list) and `POST` (create).
- `app/api/notes/[id]/route.ts` — `PATCH` (update) and `DELETE`.
- `app/page.tsx`, `app/notes-app.tsx`, `app/globals.css` — the two-column notes UI.
- `drizzle.config.ts` — drizzle-kit config (SQLite dialect), if you prefer generating migrations.

The driver needs the Node.js runtime (`export const runtime = "nodejs"`), not the Edge runtime.

## Running on macOS

Rattle currently compiles to x86-64 Linux, so on a Mac run `rattledb --serve` inside a
`linux/amd64` Docker/OrbStack container and point `RATTLEDB_URL` at the published port.
