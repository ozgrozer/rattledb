import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { sql, eq, gt, and, desc, count } from "drizzle-orm";
import { sqliteTable, text, integer } from "drizzle-orm/sqlite-core";
import {
  drizzle,
  RattleDBClient,
  RattleDBQueryError,
  RattleDBConnectionError,
  RattleDBTimeoutError,
  normalizeRattleDBUrl,
} from "../src/index.js";
import { MockRattleDBServer } from "./mock-server.js";
import { LiveRattleDBServer } from "./live-server.js";

const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  age: integer("age"),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
});

const posts = sqliteTable("posts", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull().references(() => users.id),
  title: text("title").notNull(),
});

const liveBin = process.env.RATTLEDB_BIN;
let server: MockRattleDBServer | LiveRattleDBServer;
let mockServer: MockRattleDBServer | null = null;
let db: ReturnType<typeof drizzle<{ users: typeof users; posts: typeof posts }>>;

before(async () => {
  if (liveBin) {
    server = new LiveRattleDBServer({ bin: liveBin });
  } else {
    mockServer = new MockRattleDBServer();
    server = mockServer;
  }
  const url = await server.start();
  db = drizzle(url, { schema: { users, posts } });
  await db.run(sql`create table "users" (
    "id" integer primary key autoincrement not null,
    "name" text not null,
    "email" text not null unique,
    "age" integer,
    "active" integer default true not null
  )`);
  await db.run(sql`create table "posts" (
    "id" integer primary key autoincrement not null,
    "user_id" integer not null references "users"("id"),
    "title" text not null
  )`);
});

after(async () => {
  await server.stop();
});

test("health endpoint", async () => {
  const h = await db.$client.health();
  assert.equal(h.ok, true);
  assert.equal(h.engine, "rattledb");
});

test("url normalisation", () => {
  assert.equal(normalizeRattleDBUrl("rattledb://127.0.0.1:5439/"), "http://127.0.0.1:5439");
  assert.equal(normalizeRattleDBUrl("127.0.0.1:5439"), "http://127.0.0.1:5439");
});

test("insert().returning() assigns AUTOINCREMENT ids", async () => {
  const inserted = await db
    .insert(users)
    .values([
      { name: "Ada", email: "ada@example.com", age: 36 },
      { name: "Grace", email: "grace@example.com", age: 45 },
      { name: "Linus", email: "linus@example.com", age: 28, active: false },
    ])
    .returning();
  assert.equal(inserted.length, 3);
  assert.deepEqual(
    inserted.map((u) => u.id),
    [1, 2, 3],
  );
  assert.equal(inserted[0]!.name, "Ada");
  assert.equal(inserted[0]!.active, true);
  assert.equal(inserted[2]!.active, false);

  const [partial] = await db
    .insert(users)
    .values({ name: "Alan", email: "alan@example.com", age: 41 })
    .returning({ id: users.id, email: users.email });
  assert.deepEqual(partial, { id: 4, email: "alan@example.com" });
});

test("select().where() with eq/gt/and", async () => {
  const rows = await db.select().from(users).where(eq(users.email, "grace@example.com"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.name, "Grace");

  const older = await db
    .select({ name: users.name })
    .from(users)
    .where(and(gt(users.age, 30), eq(users.active, true)))
    .orderBy(desc(users.age));
  assert.deepEqual(older, [{ name: "Grace" }, { name: "Alan" }, { name: "Ada" }]);
});

test("relational query API (db.query) and get() semantics", async () => {
  const u = await db.query.users.findFirst({ where: eq(users.id, 2) });
  assert.equal(u?.name, "Grace");
  const missing = await db.query.users.findFirst({ where: eq(users.id, 999) });
  assert.equal(missing, undefined);
  const one = await db.select().from(users).where(eq(users.id, 1)).get();
  assert.equal(one?.name, "Ada");
  const none = await db.select().from(users).where(eq(users.id, 12345)).get();
  assert.equal(none, undefined);
});

test("update().returning() and delete().returning()", async () => {
  const updated = await db.update(users).set({ age: 29 }).where(eq(users.id, 3)).returning();
  assert.equal(updated.length, 1);
  assert.equal(updated[0]!.age, 29);

  const deleted = await db.delete(users).where(eq(users.name, "Alan")).returning({ id: users.id });
  assert.deepEqual(deleted, [{ id: 4 }]);
  const remaining = await db.select({ n: count() }).from(users);
  assert.equal(remaining[0]!.n, 3);
});

test("on conflict upsert", async () => {
  await db
    .insert(users)
    .values({ name: "Augusta", email: "ada@example.com" })
    .onConflictDoUpdate({ target: users.email, set: { name: "Augusta" } });
  const [ada] = await db.select().from(users).where(eq(users.email, "ada@example.com"));
  assert.equal(ada!.name, "Augusta");
  await db.update(users).set({ name: "Ada" }).where(eq(users.email, "ada@example.com"));
});

test("joins", async () => {
  await db.insert(posts).values([
    { userId: 1, title: "Notes" },
    { userId: 1, title: "Programs" },
    { userId: 2, title: "Compilers" },
  ]);
  const rows = await db
    .select({ id: posts.id, author: users.name, title: posts.title })
    .from(posts)
    .innerJoin(users, eq(posts.userId, users.id))
    .orderBy(posts.id);
  assert.deepEqual(
    rows.map((r) => [r.author, r.title]),
    [
      ["Ada", "Notes"],
      ["Ada", "Programs"],
      ["Grace", "Compilers"],
    ],
  );
});

test("db.batch() runs atomically and returns per-statement results", async () => {
  const [inserted, all, one, n] = await db.batch([
    db.insert(users).values({ name: "Edsger", email: "edsger@example.com", age: 72 }).returning(),
    db.select().from(users).orderBy(users.id),
    db.select().from(users).where(eq(users.name, "Edsger")).limit(1),
    db.select({ n: count() }).from(posts),
  ]);
  assert.equal(inserted[0]!.name, "Edsger");
  assert.equal(all.length, 4);
  assert.equal(one[0]?.email, "edsger@example.com");
  assert.equal(n[0]!.n, 3);
  if (mockServer) assert.ok(mockServer.requests.some((r) => r.path === "/batch"));
});

test("db.batch() rolls back on error", async () => {
  await assert.rejects(
    db.batch([
      db.insert(users).values({ name: "Tmp", email: "tmp@example.com" }),
      db.insert(users).values({ name: "Dup", email: "ada@example.com" }),
    ]),
    (err: any) => {
      const cause = err.cause ?? err;
      return /UNIQUE/.test(String(err.message) + String(cause?.message));
    },
  );
  const tmp = await db.select().from(users).where(eq(users.email, "tmp@example.com"));
  assert.equal(tmp.length, 0);
});

test("db.transaction() commits and uses a session", async () => {
  const before = mockServer ? mockServer.requests.length : 0;
  const id = await db.transaction(async (tx) => {
    const [u] = await tx.insert(users).values({ name: "Barbara", email: "barbara@example.com" }).returning();
    await tx.insert(posts).values({ userId: u!.id, title: "Liskov" });
    return u!.id;
  });
  if (mockServer) {
    const txReqs = mockServer.requests.slice(before);
    assert.ok(txReqs.length >= 4);
    assert.ok(txReqs.every((r) => typeof r.session === "string"));
  }
  const [p] = await db.select().from(posts).where(eq(posts.userId, id));
  assert.equal(p!.title, "Liskov");
});

test("db.transaction() rolls back when the callback throws", async () => {
  await assert.rejects(
    db.transaction(async (tx) => {
      await tx.insert(users).values({ name: "Rolled", email: "rolled@example.com" });
      throw new Error("boom");
    }),
    /boom/,
  );
  const rows = await db.select().from(users).where(eq(users.email, "rolled@example.com"));
  assert.equal(rows.length, 0);
  // Session was released, so plain queries are not blocked.
  const h = await db.$client.health();
  assert.equal(h.ok, true);
  await db.select().from(users);
});

test("SQL errors surface as RattleDBQueryError", async () => {
  const client = new RattleDBClient(server.url);
  await assert.rejects(client.query("select * from nope"), (err: unknown) => {
    assert.ok(err instanceof RattleDBQueryError);
    assert.equal(err.status, 400);
    assert.match(err.message, /no such table/);
    return true;
  });
  await assert.rejects(client.batch([{ sql: "select 1" }, { sql: "select * from nope" }]), (err: unknown) => {
    assert.ok(err instanceof RattleDBQueryError);
    assert.equal(err.index, 1);
    return true;
  });
});

test("raw client: params, run metadata, blobs and big integers", async () => {
  const client = new RattleDBClient({ url: server.url });
  await client.query("create table raw (id integer primary key, v blob, big integer, flag integer)");
  const ins = await client.query("insert into raw (v, big, flag) values (?, ?, ?)", [
    new Uint8Array([0, 255]),
    9007199254740993n,
    true,
  ], "run");
  assert.equal(ins.changes, 1);
  assert.equal(ins.lastInsertRowid, 1);
  const sel = await client.query("select v, big, flag from raw where id = ?", [1]);
  assert.deepEqual(sel.columns, ["v", "big", "flag"]);
  assert.deepEqual(sel.rows, [[{ $blob: "AP8=" }, "9007199254740993", 1]]);
});

test("connection errors and timeouts are typed", async () => {
  const dead = new RattleDBClient("http://127.0.0.1:1");
  await assert.rejects(dead.health(), RattleDBConnectionError);

  const slow = new MockRattleDBServer({ delayMs: 300 });
  const url = await slow.start();
  try {
    const c = new RattleDBClient({ url, timeoutMs: 50 });
    await assert.rejects(c.health(), RattleDBTimeoutError);
  } finally {
    await slow.stop();
  }
});

test("token auth", async () => {
  const secured = liveBin
    ? new LiveRattleDBServer({ bin: liveBin, token: "s3cret" })
    : new MockRattleDBServer({ token: "s3cret" });
  const url = await secured.start();
  try {
    await assert.rejects(new RattleDBClient(url).query("select 1"), (e: any) => e.status === 401);
    const ok = await new RattleDBClient({ url, token: "s3cret" }).query("select 1 as x");
    assert.deepEqual(ok.rows, [[1]]);
  } finally {
    await secured.stop();
  }
});
