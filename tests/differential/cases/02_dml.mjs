// Suite 2: DML, parameters, upserts and RETURNING.
const USERS = "CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, score INTEGER DEFAULT 0)";
export default {
  suite: "dml",
  title: "DML & Upserts",
  cases: [
    {
      name: "INSERT single rows, changes and lastInsertRowid",
      steps: [
        "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)",
        "INSERT INTO t VALUES (1, 'a')",
        "INSERT INTO t (v, id) VALUES ('b', 5)",
        "INSERT INTO t (v) VALUES ('c')",
        "SELECT id, v FROM t ORDER BY id",
      ],
    },
    {
      name: "multi-row INSERT",
      steps: [
        USERS,
        { sql: 'insert into "users" ("name", "email", "score") values (?, ?, ?), (?, ?, ?), (?, ?, ?)', params: ["Ada", "ada@x", 10, "Bob", "bob@x", 20, "Cy", "cy@x", 30] },
        "INSERT INTO users (name, email) VALUES ('Di', 'di@x'), ('Ed', 'ed@x')",
        "SELECT id, name, email, score FROM users ORDER BY id",
      ],
    },
    {
      name: "multi-row INSERT is atomic when one row violates a constraint",
      steps: [
        USERS,
        "INSERT INTO users (name, email) VALUES ('Ada', 'ada@x')",
        { sql: "INSERT INTO users (name, email) VALUES ('Bob', 'bob@x'), ('Dup', 'ada@x'), ('Cy', 'cy@x')", expect: "error" },
        "SELECT id, name FROM users ORDER BY id",
      ],
    },
    {
      name: "parameterized queries with ?, NULL, negative, real and text values",
      steps: [
        "CREATE TABLE p (id INTEGER PRIMARY KEY, i INTEGER, r REAL, s TEXT)",
        { sql: "INSERT INTO p VALUES (?, ?, ?, ?)", params: [1, -5, 2.5, "hello"] },
        { sql: "INSERT INTO p VALUES (?, ?, ?, ?)", params: [2, null, null, null] },
        { sql: "INSERT INTO p VALUES (?, ?, ?, ?)", params: [3, 0, -0.125, "it's quoted"] },
        { sql: "INSERT INTO p VALUES (?, ?, ?, ?)", params: [4, true, false, "bools"] },
        { sql: "SELECT * FROM p WHERE id >= ? AND (s IS NULL OR s <> ?) ORDER BY id", params: [1, "hello"] },
        { sql: "SELECT ? AS a, ? AS b, ? AS c, typeof(?) AS t", params: [7, "seven", null, 1.5] },
        { sql: "SELECT id FROM p WHERE i = ? OR r = ? ORDER BY id", params: [-5, -0.125] },
      ],
    },
    {
      name: "INSERT ... ON CONFLICT DO NOTHING",
      steps: [
        USERS,
        "INSERT INTO users (name, email) VALUES ('Ada', 'ada@x')",
        { sql: 'insert into "users" ("name", "email") values (?, ?) on conflict do nothing', params: ["Ada2", "ada@x"] },
        { sql: 'insert into "users" ("name", "email") values (?, ?) on conflict ("email") do nothing', params: ["Ada2", "ada@x"] },
        { sql: 'insert into "users" ("name", "email") values (?, ?) on conflict ("email") do nothing returning "id"', params: ["Ada3", "ada@x"] },
        { sql: 'insert into "users" ("name", "email") values (?, ?) on conflict ("email") do nothing returning "id"', params: ["Bob", "bob@x"] },
        "INSERT INTO users (name, email) VALUES ('X', 'x@x'), ('Y', 'ada@x') ON CONFLICT DO NOTHING",
        "SELECT id, name, email FROM users ORDER BY id",
      ],
    },
    {
      name: "INSERT ... ON CONFLICT DO UPDATE with excluded.*",
      steps: [
        USERS,
        { sql: 'insert into "users" ("name", "email", "score") values (?, ?, ?) on conflict ("email") do update set "name" = excluded."name", "score" = excluded."score" returning "id", "name", "score"', params: ["Ada", "ada@x", 1] },
        { sql: 'insert into "users" ("name", "email", "score") values (?, ?, ?) on conflict ("email") do update set "name" = excluded."name", "score" = "users"."score" + excluded."score" returning "id", "name", "score"', params: ["Ada Lovelace", "ada@x", 5] },
        { sql: 'insert into "users" ("name", "email", "score") values (?, ?, ?), (?, ?, ?) on conflict ("email") do update set "score" = excluded."score"', params: ["Bob", "bob@x", 7, "Ada L.", "ada@x", 9] },
        "SELECT id, name, email, score FROM users ORDER BY id",
      ],
    },
    {
      name: "upsert DO UPDATE with WHERE clause",
      steps: [
        "CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER)",
        "INSERT INTO kv VALUES ('a', 10)",
        "INSERT INTO kv VALUES ('a', 5) ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE excluded.v > kv.v",
        "SELECT * FROM kv",
        "INSERT INTO kv VALUES ('a', 50) ON CONFLICT (k) DO UPDATE SET v = excluded.v WHERE excluded.v > kv.v",
        "SELECT * FROM kv",
      ],
    },
    {
      name: "UPDATE changes, WHERE filtering and expressions",
      steps: [
        "CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER, s TEXT)",
        "INSERT INTO t VALUES (1, 10, 'a'), (2, 20, 'b'), (3, 30, 'c'), (4, 40, 'd')",
        "UPDATE t SET v = v + 1 WHERE id = 2",
        "UPDATE t SET v = v * 2, s = s || '!' WHERE v >= 30",
        "UPDATE t SET s = 'none' WHERE id > 100",
        "UPDATE t SET v = NULL WHERE id = 1",
        "SELECT * FROM t ORDER BY id",
      ],
    },
    {
      name: "UPDATE that violates UNIQUE fails and leaves rows unchanged",
      steps: [
        "CREATE TABLE t (id INTEGER PRIMARY KEY, e TEXT UNIQUE)",
        "INSERT INTO t VALUES (1, 'a'), (2, 'b')",
        { sql: "UPDATE t SET e = 'a' WHERE id = 2", expect: "error" },
        "UPDATE t SET e = 'a' WHERE id = 1",
        "SELECT * FROM t ORDER BY id",
      ],
    },
    {
      name: "DELETE with WHERE, without WHERE, and changes count",
      steps: [
        "CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER)",
        "INSERT INTO t VALUES (1, 1), (2, 2), (3, 3), (4, 4), (5, 5)",
        "DELETE FROM t WHERE v % 2 = 0",
        "DELETE FROM t WHERE id = 99",
        "SELECT * FROM t ORDER BY id",
        "DELETE FROM t",
        "SELECT count(*) FROM t",
      ],
    },
    {
      name: "INSERT ... RETURNING * and RETURNING columns",
      steps: [
        USERS,
        { sql: 'insert into "users" ("name", "email", "score") values (?, ?, ?) returning *', params: ["Ada", "ada@x", 3] },
        { sql: 'insert into "users" ("id", "name", "email") values (null, ?, ?) returning "id", "name"', params: ["Bob", "bob@x"] },
        { sql: 'insert into "users" ("name", "email") values (?, ?), (?, ?) returning "id", "email", "score"', params: ["Cy", "cy@x", "Di", "di@x"] },
        { sql: 'insert into "users" ("name", "email") values (?, ?) returning "id" + 100 as next, upper("name") as up', params: ["Ed", "ed@x"] },
      ],
    },
    {
      name: "UPDATE ... RETURNING and DELETE ... RETURNING",
      steps: [
        "CREATE TABLE t (id INTEGER PRIMARY KEY, v INTEGER, s TEXT)",
        "INSERT INTO t VALUES (1, 10, 'a'), (2, 20, 'b'), (3, 30, 'c')",
        'update "t" set "v" = "v" * 10 where "t"."v" >= ? returning "id", "v"',
        { sql: 'update "t" set "s" = ? where "t"."id" = ? returning *', params: ["zed", 1] },
        "UPDATE t SET v = 0 WHERE id > 50 RETURNING id",
        'delete from "t" where "t"."id" = ? returning "id", "s"',
        "DELETE FROM t WHERE v >= 200 RETURNING *",
        "DELETE FROM t WHERE id = 42 RETURNING id",
        "SELECT * FROM t ORDER BY id",
      ],
    },
    {
      name: "INSERT with DEFAULT VALUES and explicit NULL into rowid alias",
      steps: [
        "CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT DEFAULT 'dflt')",
        "INSERT INTO t DEFAULT VALUES",
        "INSERT INTO t (id) VALUES (NULL)",
        "INSERT INTO t (id, v) VALUES (10, 'ten')",
        "INSERT INTO t DEFAULT VALUES",
        "SELECT id, v FROM t ORDER BY id",
      ],
    },
  ],
};
