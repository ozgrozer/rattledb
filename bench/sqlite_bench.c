// RattleDB: native C libsqlite3 benchmark (no CLI / scripting overhead).
// Compiled with -O3 against the SQLite amalgamation.
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <time.h>
#include <unistd.h>
#include <sys/stat.h>
#include "sqlite3.h"

#define NROWS 100000
#define DBDIR "/workspace/rattledb/bench/data"
#define MAXREP 64

static volatile int64_t g_sink = 0;      // defeats dead-code elimination of read results
static volatile int64_t g_rows_seen = 0;

static double now_s(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (double)ts.tv_sec + (double)ts.tv_nsec * 1e-9;
}

static uint64_t rng_state = 0x9E3779B97F4A7C15ULL;
static uint64_t rng(void) {
    uint64_t x = rng_state;
    x ^= x << 13; x ^= x >> 7; x ^= x << 17;
    return rng_state = x;
}

static void die(sqlite3 *db, const char *what) {
    fprintf(stderr, "sqlite error in %s: %s\n", what, db ? sqlite3_errmsg(db) : "?");
    exit(1);
}
static void exec(sqlite3 *db, const char *sql) {
    char *err = NULL;
    if (sqlite3_exec(db, sql, NULL, NULL, &err) != SQLITE_OK) {
        fprintf(stderr, "sqlite error on '%s': %s\n", sql, err ? err : "?");
        exit(1);
    }
}
static sqlite3_stmt *prep(sqlite3 *db, const char *sql) {
    sqlite3_stmt *s = NULL;
    if (sqlite3_prepare_v2(db, sql, -1, &s, NULL) != SQLITE_OK) die(db, sql);
    return s;
}
// step a statement expected to finish with DONE
static void run_done(sqlite3 *db, sqlite3_stmt *s) {
    int rc = sqlite3_step(s);
    if (rc != SQLITE_DONE) die(db, sqlite3_sql(s));
    sqlite3_reset(s);
}
// step a query to completion, counting rows and folding results into sink
static int64_t drain(sqlite3 *db, sqlite3_stmt *s) {
    int64_t n = 0, acc = 0;
    int rc;
    while ((rc = sqlite3_step(s)) == SQLITE_ROW) {
        n++;
        acc += sqlite3_column_int64(s, 0);
    }
    if (rc != SQLITE_DONE) die(db, sqlite3_sql(s));
    sqlite3_reset(s);
    g_sink += acc;
    g_rows_seen += n;
    return n;
}

typedef enum { MEM, WAL_NORMAL, WAL_FULL } Mode;
static const char *mode_name(Mode m) {
    return m == MEM ? "memory" : m == WAL_NORMAL ? "wal_normal" : "wal_full";
}
static const char *mode_desc(Mode m) {
    return m == MEM ? ":memory:" : m == WAL_NORMAL
        ? "on-disk, journal_mode=WAL, synchronous=NORMAL"
        : "on-disk, journal_mode=WAL, synchronous=FULL";
}

static char dbpath[512];
static void rm_dbfiles(void) {
    char p[600];
    unlink(dbpath);
    snprintf(p, sizeof p, "%s-wal", dbpath); unlink(p);
    snprintf(p, sizeof p, "%s-shm", dbpath); unlink(p);
    snprintf(p, sizeof p, "%s-journal", dbpath); unlink(p);
}

static sqlite3 *open_db(Mode m) {
    sqlite3 *db = NULL;
    if (m == MEM) {
        if (sqlite3_open(":memory:", &db) != SQLITE_OK) die(db, "open :memory:");
    } else {
        snprintf(dbpath, sizeof dbpath, DBDIR "/bench_%s.db", mode_name(m));
        rm_dbfiles();
        if (sqlite3_open(dbpath, &db) != SQLITE_OK) die(db, "open file");
        exec(db, "PRAGMA journal_mode=WAL;");
        exec(db, m == WAL_NORMAL ? "PRAGMA synchronous=NORMAL;" : "PRAGMA synchronous=FULL;");
    }
    return db;
}

static const char *SCHEMA = "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, score INTEGER NOT NULL)";

// Fill users with ids 1..NROWS (optionally inside caller's txn)
static void fill(sqlite3 *db, int64_t n) {
    sqlite3_stmt *ins = prep(db, "INSERT INTO users (id, name, email, score) VALUES (?, ?, ?, ?)");
    char name[32], email[48];
    for (int64_t i = 1; i <= n; i++) {
        snprintf(name, sizeof name, "user_%06lld", (long long)i);
        snprintf(email, sizeof email, "user_%06lld@example.com", (long long)i);
        sqlite3_bind_int64(ins, 1, i);
        sqlite3_bind_text(ins, 2, name, -1, SQLITE_TRANSIENT);
        sqlite3_bind_text(ins, 3, email, -1, SQLITE_TRANSIENT);
        sqlite3_bind_int64(ins, 4, (i * 7919) % 100000);
        run_done(db, ins);
    }
    sqlite3_finalize(ins);
}
static int64_t count_rows(sqlite3 *db) {
    sqlite3_stmt *s = prep(db, "SELECT COUNT(*) FROM users");
    sqlite3_step(s);
    int64_t n = sqlite3_column_int64(s, 0);
    sqlite3_finalize(s);
    return n;
}
static void fresh_table(sqlite3 *db) {
    exec(db, "DROP TABLE IF EXISTS users");
    exec(db, SCHEMA);
    exec(db, "BEGIN");
    fill(db, NROWS);
    exec(db, "COMMIT");
}

// shuffled permutation of 1..NROWS
static int64_t *shuffled_ids(void) {
    int64_t *a = malloc(sizeof(int64_t) * NROWS);
    for (int64_t i = 0; i < NROWS; i++) a[i] = i + 1;
    for (int64_t i = NROWS - 1; i > 0; i--) {
        int64_t j = (int64_t)(rng() % (uint64_t)(i + 1));
        int64_t t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
}

typedef struct {
    const char *name;
    const char *desc;
    int64_t ops;        // operations per repetition (for throughput)
    int reps;
    double t[MAXREP];   // seconds per repetition
    int64_t rows_per_rep; // rows touched (informational)
} Bench;

static int cmp_d(const void *a, const void *b) {
    double x = *(const double *)a, y = *(const double *)b;
    return (x > y) - (x < y);
}
static void stats(const Bench *b, double *median, double *best, double *worst) {
    double c[MAXREP];
    memcpy(c, b->t, sizeof(double) * b->reps);
    qsort(c, b->reps, sizeof(double), cmp_d);
    *median = (b->reps % 2) ? c[b->reps / 2] : 0.5 * (c[b->reps / 2 - 1] + c[b->reps / 2]);
    *best = c[0]; *worst = c[b->reps - 1];
}

#define MAXB 32
static Bench benches[MAXB];
static int nb = 0;
static Bench *newb(const char *name, const char *desc, int64_t ops, int reps) {
    Bench *b = &benches[nb++];
    memset(b, 0, sizeof *b);
    b->name = name; b->desc = desc; b->ops = ops; b->reps = reps;
    return b;
}

static void scale_reps(Bench *b, Mode m, int disk_reps) {
    if (m != MEM && b->reps > disk_reps) b->reps = disk_reps;
}

static void run_mode(Mode m, FILE *jf, int last_mode) {
    nb = 0;
    sqlite3 *db = open_db(m);
    int64_t *perm = shuffled_ids();
    int heavy = (m == MEM) ? 1 : 0; (void)heavy;

    // 1. CREATE TABLE (+ DROP outside timing)
    {
        int reps = 21;
        Bench *b = newb("create_table", "CREATE TABLE ct_N (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, score INTEGER NOT NULL) via sqlite3_exec; the matching DROP TABLE is outside the timer", 1000, reps);
        char sql[128];
        for (int r = 0; r < reps; r++) {
            double t0 = now_s();
            for (int i = 0; i < b->ops; i++) {
                snprintf(sql, sizeof sql, "CREATE TABLE ct_%d (id INTEGER PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL, score INTEGER NOT NULL)", i);
                exec(db, sql);
            }
            b->t[r] = now_s() - t0;
            for (int i = 0; i < b->ops; i++) {
                snprintf(sql, sizeof sql, "DROP TABLE ct_%d", i);
                exec(db, sql);
            }
        }
    }

    // 2. Single-row INSERT, autocommit
    {
        int64_t n = (m == MEM) ? NROWS : (m == WAL_NORMAL ? 20000 : 5000);
        int reps = (m == MEM) ? 7 : (m == WAL_NORMAL ? 7 : 9);
        Bench *b = newb("insert_single_autocommit", "INSERT one row per implicit transaction (autocommit), prepared statement", n, reps);
        for (int r = 0; r < reps; r++) {
            exec(db, "DROP TABLE IF EXISTS users");
            exec(db, SCHEMA);
            sqlite3_stmt *ins = prep(db, "INSERT INTO users (id, name, email, score) VALUES (?, ?, ?, ?)");
            char name[32], email[48];
            double t0 = now_s();
            for (int64_t i = 1; i <= n; i++) {
                snprintf(name, sizeof name, "user_%06lld", (long long)i);
                snprintf(email, sizeof email, "user_%06lld@example.com", (long long)i);
                sqlite3_bind_int64(ins, 1, i);
                sqlite3_bind_text(ins, 2, name, -1, SQLITE_TRANSIENT);
                sqlite3_bind_text(ins, 3, email, -1, SQLITE_TRANSIENT);
                sqlite3_bind_int64(ins, 4, (i * 7919) % 100000);
                run_done(db, ins);
            }
            b->t[r] = now_s() - t0;
            sqlite3_finalize(ins);
        }
    }

    // 3. Bulk INSERT 100k in one transaction
    {
        int reps = (m == MEM) ? 7 : 5;
        Bench *b = newb("insert_bulk_txn_100k", "BEGIN; INSERT 100,000 rows; COMMIT (prepared statement, re-bound per row)", NROWS, reps);
        for (int r = 0; r < reps; r++) {
            exec(db, "DROP TABLE IF EXISTS users");
            exec(db, SCHEMA);
            double t0 = now_s();
            exec(db, "BEGIN");
            fill(db, NROWS);
            exec(db, "COMMIT");
            b->t[r] = now_s() - t0;
        }
    }

    // Loaded table for reads
    fresh_table(db);
    if (count_rows(db) != NROWS) { fprintf(stderr, "load failed\n"); exit(1); }
    exec(db, "PRAGMA wal_checkpoint(TRUNCATE);");

    // 4. Point SELECT by PK, 100k random lookups
    {
        int reps = (m == MEM) ? 7 : 5;
        Bench *b = newb("select_point_pk", "SELECT id, name, email, score FROM users WHERE id = ? ; 100,000 random ids", NROWS, reps);
        sqlite3_stmt *s = prep(db, "SELECT id, name, email, score FROM users WHERE id = ?");
        for (int r = 0; r < reps; r++) {
            int64_t before = g_rows_seen;
            double t0 = now_s();
            for (int64_t i = 0; i < NROWS; i++) {
                sqlite3_bind_int64(s, 1, perm[i]);
                drain(db, s);
            }
            b->t[r] = now_s() - t0;
            b->rows_per_rep = g_rows_seen - before;
        }
        sqlite3_finalize(s);
    }

    // 5. Range SELECT, 100-row ranges
    {
        int64_t q = 10000;
        int reps = (m == MEM) ? 7 : 5;
        Bench *b = newb("select_range_100", "SELECT ... FROM users WHERE id BETWEEN ? AND ? ; 10,000 random 100-row ranges", q, reps);
        sqlite3_stmt *s = prep(db, "SELECT id, name, email, score FROM users WHERE id BETWEEN ? AND ?");
        for (int r = 0; r < reps; r++) {
            int64_t before = g_rows_seen;
            double t0 = now_s();
            for (int64_t i = 0; i < q; i++) {
                int64_t lo = 1 + (int64_t)(rng() % (NROWS - 100));
                sqlite3_bind_int64(s, 1, lo);
                sqlite3_bind_int64(s, 2, lo + 99);
                drain(db, s);
            }
            b->t[r] = now_s() - t0;
            b->rows_per_rep = g_rows_seen - before;
        }
        sqlite3_finalize(s);
    }

    // 6. Filtered full-table SELECT
    {
        int reps = (m == MEM) ? 21 : 11;
        Bench *b = newb("select_filter_scan", "SELECT id, name, email, score FROM users WHERE score > ? ; full table scan, ~10% match", 1, reps);
        sqlite3_stmt *s = prep(db, "SELECT id, name, email, score FROM users WHERE score > ?");
        for (int r = 0; r < reps; r++) {
            int64_t before = g_rows_seen;
            sqlite3_bind_int64(s, 1, 90000);
            double t0 = now_s();
            drain(db, s);
            b->t[r] = now_s() - t0;
            b->rows_per_rep = g_rows_seen - before;
        }
        sqlite3_finalize(s);
    }
    // 6b. full scan, no filter (reference)
    {
        int reps = (m == MEM) ? 21 : 11;
        Bench *b = newb("select_full_scan", "SELECT id, name, email, score FROM users ; full table scan, all 100,000 rows", 1, reps);
        sqlite3_stmt *s = prep(db, "SELECT id, name, email, score FROM users");
        for (int r = 0; r < reps; r++) {
            int64_t before = g_rows_seen;
            double t0 = now_s();
            drain(db, s);
            b->t[r] = now_s() - t0;
            b->rows_per_rep = g_rows_seen - before;
        }
        sqlite3_finalize(s);
    }

    // 7. ORDER BY score DESC LIMIT 10
    {
        int reps = (m == MEM) ? 21 : 11;
        Bench *b = newb("select_order_limit10", "SELECT id, name, score FROM users ORDER BY score DESC LIMIT 10 ; no index on score", 1, reps);
        sqlite3_stmt *s = prep(db, "SELECT id, name, score FROM users ORDER BY score DESC LIMIT 10");
        for (int r = 0; r < reps; r++) {
            int64_t before = g_rows_seen;
            double t0 = now_s();
            drain(db, s);
            b->t[r] = now_s() - t0;
            b->rows_per_rep = g_rows_seen - before;
        }
        sqlite3_finalize(s);
    }

    // 8. Aggregation
    {
        int reps = (m == MEM) ? 21 : 11;
        Bench *b = newb("select_aggregate", "SELECT COUNT(*), SUM(score), AVG(score) FROM users", 1, reps);
        sqlite3_stmt *s = prep(db, "SELECT COUNT(*), SUM(score), AVG(score) FROM users");
        for (int r = 0; r < reps; r++) {
            double t0 = now_s();
            drain(db, s);
            b->t[r] = now_s() - t0;
            b->rows_per_rep = 1;
        }
        sqlite3_finalize(s);
    }

    // 9a. Single UPDATE by PK, autocommit
    {
        int64_t n = (m == MEM) ? NROWS : (m == WAL_NORMAL ? 20000 : 5000);
        int reps = (m == MEM) ? 7 : (m == WAL_NORMAL ? 7 : 9);
        Bench *b = newb("update_single_pk_autocommit", "UPDATE users SET score = ? WHERE id = ? ; one implicit txn per statement, random ids", n, reps);
        sqlite3_stmt *s = prep(db, "UPDATE users SET score = ? WHERE id = ?");
        for (int r = 0; r < reps; r++) {
            double t0 = now_s();
            for (int64_t i = 0; i < n; i++) {
                sqlite3_bind_int64(s, 1, (perm[i] * 31 + r) % 100000);
                sqlite3_bind_int64(s, 2, perm[i]);
                run_done(db, s);
            }
            b->t[r] = now_s() - t0;
        }
        sqlite3_finalize(s);
    }

    // 9b. Single UPDATE by PK, batched in one txn
    {
        int reps = (m == MEM) ? 7 : 5;
        Bench *b = newb("update_single_pk_batched", "BEGIN; 100,000 x UPDATE users SET score = ? WHERE id = ? (random ids); COMMIT", NROWS, reps);
        sqlite3_stmt *s = prep(db, "UPDATE users SET score = ? WHERE id = ?");
        for (int r = 0; r < reps; r++) {
            double t0 = now_s();
            exec(db, "BEGIN");
            for (int64_t i = 0; i < NROWS; i++) {
                sqlite3_bind_int64(s, 1, (perm[i] * 17 + r) % 100000);
                sqlite3_bind_int64(s, 2, perm[i]);
                run_done(db, s);
            }
            exec(db, "COMMIT");
            b->t[r] = now_s() - t0;
        }
        sqlite3_finalize(s);
    }

    // 10. Bulk UPDATE
    {
        int reps = (m == MEM) ? 7 : 5;
        Bench *b = newb("update_bulk_where", "UPDATE users SET score = score + 1 WHERE score < ? ; ~50% of rows, autocommit statement", 1, reps);
        sqlite3_stmt *s = prep(db, "UPDATE users SET score = score + 1 WHERE score < ?");
        int64_t changed = 0;
        for (int r = 0; r < reps; r++) {
            sqlite3_bind_int64(s, 1, 50000);
            double t0 = now_s();
            run_done(db, s);
            b->t[r] = now_s() - t0;
            changed = sqlite3_changes(db);
        }
        b->rows_per_rep = changed;
        sqlite3_finalize(s);
    }

    // 11a. Single DELETE by PK, batched
    {
        int reps = (m == MEM) ? 7 : 5;
        Bench *b = newb("delete_single_pk_batched", "BEGIN; 100,000 x DELETE FROM users WHERE id = ? (random ids, whole table); COMMIT", NROWS, reps);
        for (int r = 0; r < reps; r++) {
            fresh_table(db);
            sqlite3_stmt *s = prep(db, "DELETE FROM users WHERE id = ?");
            double t0 = now_s();
            exec(db, "BEGIN");
            for (int64_t i = 0; i < NROWS; i++) {
                sqlite3_bind_int64(s, 1, perm[i]);
                run_done(db, s);
            }
            exec(db, "COMMIT");
            b->t[r] = now_s() - t0;
            sqlite3_finalize(s);
            if (count_rows(db) != 0) { fprintf(stderr, "delete pk failed\n"); exit(1); }
        }
    }

    // 11b. Bulk DELETE
    {
        int reps = (m == MEM) ? 7 : 5;
        Bench *b = newb("delete_bulk_where", "DELETE FROM users WHERE score < ? ; ~50% of rows, autocommit statement", 1, reps);
        int64_t changed = 0;
        for (int r = 0; r < reps; r++) {
            fresh_table(db);
            sqlite3_stmt *s = prep(db, "DELETE FROM users WHERE score < ?");
            sqlite3_bind_int64(s, 1, 50000);
            double t0 = now_s();
            run_done(db, s);
            b->t[r] = now_s() - t0;
            changed = sqlite3_changes(db);
            sqlite3_finalize(s);
        }
        b->rows_per_rep = changed;
    }

    // JSON for this mode
    fprintf(jf, "    \"%s\": {\n      \"description\": \"%s\",\n      \"results\": [\n", mode_name(m), mode_desc(m));
    printf("\n== %s (%s)\n", mode_name(m), mode_desc(m));
    printf("%-30s %10s %5s %12s %12s %14s %12s\n", "benchmark", "ops", "reps", "median_ms", "ops_per_sec", "us_per_op", "best_ms");
    for (int i = 0; i < nb; i++) {
        Bench *b = &benches[i];
        double med, best, worst;
        stats(b, &med, &best, &worst);
        double ops_s = (double)b->ops / med;
        double us = med * 1e6 / (double)b->ops;
        printf("%-30s %10lld %5d %12.3f %12.0f %14.3f %12.3f\n", b->name, (long long)b->ops, b->reps, med * 1e3, ops_s, us, best * 1e3);
        fprintf(jf, "        {\"benchmark\": \"%s\", \"description\": \"%s\", \"ops\": %lld, \"repetitions\": %d, "
                "\"median_seconds\": %.9f, \"best_seconds\": %.9f, \"worst_seconds\": %.9f, "
                "\"ops_per_sec\": %.2f, \"us_per_op\": %.4f, \"rows_touched_per_rep\": %lld, \"samples_seconds\": [",
                b->name, b->desc, (long long)b->ops, b->reps, med, best, worst, ops_s, us, (long long)b->rows_per_rep);
        for (int r = 0; r < b->reps; r++) fprintf(jf, "%s%.9f", r ? ", " : "", b->t[r]);
        fprintf(jf, "]}%s\n", i + 1 < nb ? "," : "");
    }
    fprintf(jf, "      ]\n    }%s\n", last_mode ? "" : ",");
    fflush(jf);

    free(perm);
    sqlite3_close(db);
    if (m != MEM) rm_dbfiles();
}

int main(int argc, char **argv) {
    const char *out = argc > 1 ? argv[1] : "/workspace/rattledb/bench/sqlite-baseline.raw.json";
    mkdir(DBDIR, 0755);
    FILE *jf = fopen(out, "w");
    if (!jf) { perror(out); return 1; }
    time_t t = time(NULL);
    char ts[64];
    strftime(ts, sizeof ts, "%Y-%m-%dT%H:%M:%S%z", localtime(&t));
    fprintf(jf, "{\n  \"engine\": \"sqlite\",\n  \"sqlite_version\": \"%s\",\n  \"sqlite_source_id\": \"%s\",\n  \"generated_at_local\": \"%s\",\n  \"rows\": %d,\n  \"modes\": {\n",
            sqlite3_libversion(), sqlite3_sourceid(), ts, NROWS);
    printf("SQLite %s (%s)\n", sqlite3_libversion(), sqlite3_sourceid());
    run_mode(MEM, jf, 0);
    run_mode(WAL_NORMAL, jf, 0);
    run_mode(WAL_FULL, jf, 1);
    fprintf(jf, "  }\n}\n");
    fclose(jf);
    fprintf(stderr, "sink=%lld rows_seen=%lld\n", (long long)g_sink, (long long)g_rows_seen);
    return 0;
}
