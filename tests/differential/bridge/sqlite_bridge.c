/*
 * sqlite_bridge.c - persistent JSON-lines bridge to the SQLite C API, used by
 * tests/differential/run_diff.mjs as the SQLite reference engine.
 *
 * Built against the SQLite 3.55.0 amalgamation in bench/vendor/ by
 * tests/differential/bridge/build.sh (output: tests/differential/.build/, git-ignored).
 *
 * Protocol (one JSON object per line on stdin, one JSON response line on stdout):
 *   {"op":"info"}
 *   {"op":"open","conn":0..7,"path":":memory:"|"/path/file.db"}
 *   {"op":"close","conn":N}
 *   {"op":"exec","conn":N,"sql":"...","params":[...]}
 *   {"op":"autocommit","conn":N}
 *   {"op":"quit"}
 *
 * Response for exec mirrors docs/wire-protocol.md:
 *   {"ok":true,"rows":[[...]],"columns":[...],"changes":N,"lastInsertRowid":N}
 *   {"ok":false,"error":"...","errcode":N,"extended_errcode":N}
 *
 * Semantics chosen to match the wire protocol:
 *   - "changes" is sqlite3_changes64() for INSERT/UPDATE/DELETE (including RETURNING),
 *     and 0 for every other statement (SQLite itself leaves changes() untouched there).
 *   - INTEGER is a JSON number inside +/-(2^53-1), otherwise a decimal string.
 *   - BLOB is {"$blob":"<base64>"}.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <ctype.h>
#include <strings.h>
#include <errno.h>
#include "sqlite3.h"

#define MAX_CONNS 8
static sqlite3 *conns[MAX_CONNS];

/* ---------------- output buffer ---------------- */
typedef struct { char *p; size_t len, cap; } Buf;
static void bneed(Buf *b, size_t n) {
  if (b->len + n + 1 > b->cap) {
    while (b->len + n + 1 > b->cap) b->cap = b->cap ? b->cap * 2 : 256;
    b->p = realloc(b->p, b->cap);
    if (!b->p) { fprintf(stderr, "oom\n"); exit(2); }
  }
}
static void bput(Buf *b, const char *s, size_t n) { bneed(b, n); memcpy(b->p + b->len, s, n); b->len += n; b->p[b->len] = 0; }
static void bstr(Buf *b, const char *s) { bput(b, s, strlen(s)); }
static void bjson_str_n(Buf *b, const char *s, size_t n) {
  bstr(b, "\"");
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    switch (c) {
      case '"': bstr(b, "\\\""); break;
      case '\\': bstr(b, "\\\\"); break;
      case '\n': bstr(b, "\\n"); break;
      case '\r': bstr(b, "\\r"); break;
      case '\t': bstr(b, "\\t"); break;
      case '\b': bstr(b, "\\b"); break;
      case '\f': bstr(b, "\\f"); break;
      default:
        if (c < 0x20) { char t[8]; snprintf(t, sizeof t, "\\u%04x", c); bstr(b, t); }
        else bput(b, (const char *)&c, 1);
    }
  }
  bstr(b, "\"");
}
static void bjson_str(Buf *b, const char *s) { if (!s) { bstr(b, "null"); return; } bjson_str_n(b, s, strlen(s)); }

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
static void bbase64(Buf *b, const unsigned char *in, size_t n) {
  bstr(b, "\"");
  for (size_t i = 0; i < n; i += 3) {
    unsigned v = (unsigned)in[i] << 16;
    if (i + 1 < n) v |= (unsigned)in[i + 1] << 8;
    if (i + 2 < n) v |= in[i + 2];
    char o[4] = { B64[(v >> 18) & 63], B64[(v >> 12) & 63],
                  i + 1 < n ? B64[(v >> 6) & 63] : '=', i + 2 < n ? B64[v & 63] : '=' };
    bput(b, o, 4);
  }
  bstr(b, "\"");
}
static int b64val(int c) {
  if (c >= 'A' && c <= 'Z') return c - 'A';
  if (c >= 'a' && c <= 'z') return c - 'a' + 26;
  if (c >= '0' && c <= '9') return c - '0' + 52;
  if (c == '+') return 62;
  if (c == '/') return 63;
  return -1;
}

/* ---------------- JSON parser (request lines) ---------------- */
typedef enum { J_NULL, J_BOOL, J_NUM, J_STR, J_ARR, J_OBJ } JType;
typedef struct JVal {
  JType t;
  int b;
  double num;
  char *numtext;
  char *s; size_t slen;
  struct JVal **items; char **keys; size_t n;
} JVal;
typedef struct { const char *p; const char *err; } JP;

static void jskip(JP *j) { while (*j->p == ' ' || *j->p == '\t' || *j->p == '\r' || *j->p == '\n') j->p++; }
static JVal *jnew(JType t) { JVal *v = calloc(1, sizeof *v); v->t = t; return v; }

static void utf8_put(Buf *b, unsigned cp) {
  char o[4];
  if (cp < 0x80) { o[0] = (char)cp; bput(b, o, 1); }
  else if (cp < 0x800) { o[0] = (char)(0xC0 | (cp >> 6)); o[1] = (char)(0x80 | (cp & 63)); bput(b, o, 2); }
  else if (cp < 0x10000) { o[0] = (char)(0xE0 | (cp >> 12)); o[1] = (char)(0x80 | ((cp >> 6) & 63)); o[2] = (char)(0x80 | (cp & 63)); bput(b, o, 3); }
  else { o[0] = (char)(0xF0 | (cp >> 18)); o[1] = (char)(0x80 | ((cp >> 12) & 63)); o[2] = (char)(0x80 | ((cp >> 6) & 63)); o[3] = (char)(0x80 | (cp & 63)); bput(b, o, 4); }
}
static int hex4(const char *p) {
  int v = 0;
  for (int i = 0; i < 4; i++) {
    int c = (unsigned char)p[i], d;
    if (c >= '0' && c <= '9') d = c - '0';
    else if (c >= 'a' && c <= 'f') d = c - 'a' + 10;
    else if (c >= 'A' && c <= 'F') d = c - 'A' + 10;
    else return -1;
    v = v * 16 + d;
  }
  return v;
}
static char *jstring(JP *j, size_t *len) {
  if (*j->p != '"') { j->err = "expected string"; return NULL; }
  j->p++;
  Buf b = {0};
  while (*j->p && *j->p != '"') {
    unsigned char c = (unsigned char)*j->p;
    if (c == '\\') {
      j->p++;
      char e = *j->p;
      switch (e) {
        case '"': bput(&b, "\"", 1); break;
        case '\\': bput(&b, "\\", 1); break;
        case '/': bput(&b, "/", 1); break;
        case 'b': bput(&b, "\b", 1); break;
        case 'f': bput(&b, "\f", 1); break;
        case 'n': bput(&b, "\n", 1); break;
        case 'r': bput(&b, "\r", 1); break;
        case 't': bput(&b, "\t", 1); break;
        case 'u': {
          int cp = hex4(j->p + 1);
          if (cp < 0) { j->err = "bad \\u escape"; free(b.p); return NULL; }
          j->p += 4;
          if (cp >= 0xD800 && cp <= 0xDBFF && j->p[1] == '\\' && j->p[2] == 'u') {
            int lo = hex4(j->p + 3);
            if (lo >= 0xDC00 && lo <= 0xDFFF) { cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00); j->p += 6; }
          }
          utf8_put(&b, (unsigned)cp);
          break;
        }
        default: j->err = "bad escape"; free(b.p); return NULL;
      }
      if (!*j->p) break;
      j->p++;
    } else {
      bput(&b, (const char *)&c, 1);
      j->p++;
    }
  }
  if (*j->p != '"') { j->err = "unterminated string"; free(b.p); return NULL; }
  j->p++;
  if (!b.p) { b.p = calloc(1, 1); }
  *len = b.len;
  return b.p;
}
static JVal *jvalue(JP *j);
static JVal *jvalue(JP *j) {
  jskip(j);
  char c = *j->p;
  if (c == '"') { size_t n; char *s = jstring(j, &n); if (!s) return NULL; JVal *v = jnew(J_STR); v->s = s; v->slen = n; return v; }
  if (c == '[') {
    j->p++; JVal *v = jnew(J_ARR); size_t cap = 0;
    jskip(j);
    if (*j->p == ']') { j->p++; return v; }
    for (;;) {
      JVal *it = jvalue(j); if (!it) return NULL;
      if (v->n == cap) { cap = cap ? cap * 2 : 4; v->items = realloc(v->items, cap * sizeof *v->items); }
      v->items[v->n++] = it;
      jskip(j);
      if (*j->p == ',') { j->p++; continue; }
      if (*j->p == ']') { j->p++; return v; }
      j->err = "expected , or ] in array"; return NULL;
    }
  }
  if (c == '{') {
    j->p++; JVal *v = jnew(J_OBJ); size_t cap = 0;
    jskip(j);
    if (*j->p == '}') { j->p++; return v; }
    for (;;) {
      jskip(j);
      size_t kn; char *k = jstring(j, &kn); if (!k) return NULL;
      jskip(j);
      if (*j->p != ':') { j->err = "expected :"; return NULL; }
      j->p++;
      JVal *it = jvalue(j); if (!it) return NULL;
      if (v->n == cap) { cap = cap ? cap * 2 : 4; v->items = realloc(v->items, cap * sizeof *v->items); v->keys = realloc(v->keys, cap * sizeof *v->keys); }
      v->keys[v->n] = k; v->items[v->n++] = it;
      jskip(j);
      if (*j->p == ',') { j->p++; continue; }
      if (*j->p == '}') { j->p++; return v; }
      j->err = "expected , or } in object"; return NULL;
    }
  }
  if (!strncmp(j->p, "true", 4)) { j->p += 4; JVal *v = jnew(J_BOOL); v->b = 1; return v; }
  if (!strncmp(j->p, "false", 5)) { j->p += 5; JVal *v = jnew(J_BOOL); v->b = 0; return v; }
  if (!strncmp(j->p, "null", 4)) { j->p += 4; return jnew(J_NULL); }
  if (c == '-' || isdigit((unsigned char)c)) {
    const char *st = j->p;
    if (*j->p == '-') j->p++;
    while (isdigit((unsigned char)*j->p)) j->p++;
    if (*j->p == '.') { j->p++; while (isdigit((unsigned char)*j->p)) j->p++; }
    if (*j->p == 'e' || *j->p == 'E') { j->p++; if (*j->p == '+' || *j->p == '-') j->p++; while (isdigit((unsigned char)*j->p)) j->p++; }
    JVal *v = jnew(J_NUM);
    size_t n = (size_t)(j->p - st);
    v->numtext = malloc(n + 1); memcpy(v->numtext, st, n); v->numtext[n] = 0;
    v->num = strtod(v->numtext, NULL);
    return v;
  }
  j->err = "unexpected character";
  return NULL;
}
static JVal *jget(JVal *o, const char *k) {
  if (!o || o->t != J_OBJ) return NULL;
  for (size_t i = 0; i < o->n; i++) if (!strcmp(o->keys[i], k)) return o->items[i];
  return NULL;
}

/* ---------------- SQLite execution ---------------- */
static int bind_params(sqlite3_stmt *st, JVal *params, char *errbuf, size_t errn) {
  if (!params) return 0;
  if (params->t != J_ARR) { snprintf(errbuf, errn, "params must be an array"); return -1; }
  for (size_t i = 0; i < params->n; i++) {
    JVal *p = params->items[i];
    int idx = (int)i + 1, rc = SQLITE_OK;
    switch (p->t) {
      case J_NULL: rc = sqlite3_bind_null(st, idx); break;
      case J_BOOL: rc = sqlite3_bind_int(st, idx, p->b ? 1 : 0); break;
      case J_NUM: {
        int isint = !strpbrk(p->numtext, ".eE");
        if (isint) rc = sqlite3_bind_int64(st, idx, strtoll(p->numtext, NULL, 10));
        else rc = sqlite3_bind_double(st, idx, p->num);
        break;
      }
      case J_STR: {
        const char *s = p->s; int digits = 0, k = (*s == '-') ? 1 : 0;
        while (isdigit((unsigned char)s[k])) { k++; digits++; }
        if (digits >= 16 && s[k] == 0) {
          sqlite3_int64 v;
          errno = 0; v = strtoll(s, NULL, 10); if (errno != ERANGE) { rc = sqlite3_bind_int64(st, idx, v); break; }
        }
        rc = sqlite3_bind_text(st, idx, p->s, (int)p->slen, SQLITE_TRANSIENT);
        break;
      }
      case J_OBJ: {
        JVal *bl = jget(p, "$blob");
        if (!bl || bl->t != J_STR) { snprintf(errbuf, errn, "unsupported parameter object"); return -1; }
        size_t n = bl->slen; unsigned char *out = malloc(n + 1); size_t o = 0; int acc = 0, bits = 0;
        for (size_t q = 0; q < n; q++) {
          int v = b64val((unsigned char)bl->s[q]);
          if (v < 0) continue;
          acc = (acc << 6) | v; bits += 6;
          if (bits >= 8) { bits -= 8; out[o++] = (unsigned char)((acc >> bits) & 0xff); }
        }
        rc = sqlite3_bind_blob(st, idx, out, (int)o, SQLITE_TRANSIENT);
        free(out);
        break;
      }
      default: snprintf(errbuf, errn, "unsupported parameter type"); return -1;
    }
    if (rc != SQLITE_OK) { snprintf(errbuf, errn, "bind failed: %d", rc); return -1; }
  }
  return 0;
}

static const char *skip_lead(const char *s) {
  for (;;) {
    while (*s && isspace((unsigned char)*s)) s++;
    if (s[0] == '-' && s[1] == '-') { while (*s && *s != '\n') s++; continue; }
    if (s[0] == '/' && s[1] == '*') { s += 2; while (*s && !(s[0] == '*' && s[1] == '/')) s++; if (*s) s += 2; continue; }
    return s;
  }
}
static int kw_is(const char *s, const char *kw) {
  size_t n = strlen(kw);
  if (strncasecmp(s, kw, n)) return 0;
  char c = s[n];
  return !(isalnum((unsigned char)c) || c == '_');
}
/* true for INSERT/UPDATE/DELETE, optionally preceded by WITH [RECURSIVE] cte AS (...) [, ...] */
static int is_dml(const char *sql) {
  const char *s = skip_lead(sql);
  if (kw_is(s, "insert") || kw_is(s, "update") || kw_is(s, "delete") || kw_is(s, "replace")) return 1;
  return 0;
}

static void put_value(Buf *out, sqlite3_stmt *st, int i) {
  char t[64];
  switch (sqlite3_column_type(st, i)) {
    case SQLITE_NULL: bstr(out, "null"); break;
    case SQLITE_INTEGER: {
      sqlite3_int64 v = sqlite3_column_int64(st, i);
      if (v <= 9007199254740991LL && v >= -9007199254740991LL) snprintf(t, sizeof t, "%lld", (long long)v);
      else snprintf(t, sizeof t, "\"%lld\"", (long long)v);
      bstr(out, t);
      break;
    }
    case SQLITE_FLOAT: {
      double d = sqlite3_column_double(st, i);
      if (d != d || d > 1.7976931348623157e308 || d < -1.7976931348623157e308) { bstr(out, "null"); break; }
      snprintf(t, sizeof t, "%.17g", d);
      bstr(out, t);
      if (!strpbrk(t, ".eEni")) bstr(out, ".0");
      break;
    }
    case SQLITE_TEXT: {
      const unsigned char *s = sqlite3_column_text(st, i);
      bjson_str_n(out, (const char *)s, (size_t)sqlite3_column_bytes(st, i));
      break;
    }
    case SQLITE_BLOB: {
      const unsigned char *s = sqlite3_column_blob(st, i);
      bstr(out, "{\"$blob\":");
      bbase64(out, s ? s : (const unsigned char *)"", (size_t)sqlite3_column_bytes(st, i));
      bstr(out, "}");
      break;
    }
  }
}

static void put_error(Buf *out, sqlite3 *db, const char *msg) {
  bstr(out, "{\"ok\":false,\"error\":");
  bjson_str(out, msg ? msg : sqlite3_errmsg(db));
  char t[96];
  snprintf(t, sizeof t, ",\"errcode\":%d,\"extended_errcode\":%d}", sqlite3_errcode(db) & 0xff, sqlite3_extended_errcode(db));
  bstr(out, t);
}

static void do_exec(Buf *out, sqlite3 *db, JVal *req) {
  JVal *sqlv = jget(req, "sql");
  if (!sqlv || sqlv->t != J_STR) { bstr(out, "{\"ok\":false,\"error\":\"sql must be a string\"}"); return; }
  sqlite3_stmt *st = NULL;
  const char *tail = NULL;
  int rc = sqlite3_prepare_v2(db, sqlv->s, (int)sqlv->slen + 1, &st, &tail);
  if (rc != SQLITE_OK) { put_error(out, db, NULL); return; }
  if (!st) { bstr(out, "{\"ok\":false,\"error\":\"empty statement\"}"); return; }
  if (tail) {
    const char *t = skip_lead(tail);
    if (*t) {
      sqlite3_finalize(st);
      bstr(out, "{\"ok\":false,\"error\":\"multi-statement sql is not allowed in /query; use /batch\"}");
      return;
    }
  }
  char errbuf[128] = {0};
  if (bind_params(st, jget(req, "params"), errbuf, sizeof errbuf)) {
    sqlite3_finalize(st);
    bstr(out, "{\"ok\":false,\"error\":"); bjson_str(out, errbuf); bstr(out, "}");
    return;
  }
  int ncol = sqlite3_column_count(st);
  Buf rows = {0};
  for (;;) {
    rc = sqlite3_step(st);
    if (rc == SQLITE_ROW) {
      if (ncol > 0) {
        if (rows.len) bstr(&rows, ",");
        bstr(&rows, "[");
        for (int i = 0; i < ncol; i++) { if (i) bstr(&rows, ","); put_value(&rows, st, i); }
        bstr(&rows, "]");
      }
      continue;
    }
    break;
  }
  if (rc != SQLITE_DONE) {
    sqlite3_finalize(st);
    put_error(out, db, NULL);
    free(rows.p);
    return;
  }
  int dml = is_dml(sqlv->s);
  sqlite3_int64 changes = dml ? sqlite3_changes64(db) : 0;
  sqlite3_int64 rowid = sqlite3_last_insert_rowid(db);
  char t[128];
  bstr(out, "{\"ok\":true,\"rows\":[");
  if (rows.p) bstr(out, rows.p);
  bstr(out, "],\"columns\":[");
  for (int i = 0; i < ncol; i++) { if (i) bstr(out, ","); bjson_str(out, sqlite3_column_name(st, i)); }
  snprintf(t, sizeof t, "],\"changes\":%lld,\"lastInsertRowid\":%lld}", (long long)changes, (long long)rowid);
  bstr(out, t);
  sqlite3_finalize(st);
  free(rows.p);
}

static void handle(Buf *out, JVal *req, int *quit) {
  JVal *op = jget(req, "op");
  const char *o = (op && op->t == J_STR) ? op->s : "";
  if (!strcmp(o, "info")) {
    bstr(out, "{\"ok\":true,\"sqlite_version\":"); bjson_str(out, sqlite3_libversion());
    bstr(out, ",\"sqlite_source_id\":"); bjson_str(out, sqlite3_sourceid()); bstr(out, "}");
    return;
  }
  if (!strcmp(o, "quit")) { *quit = 1; bstr(out, "{\"ok\":true}"); return; }
  JVal *cv = jget(req, "conn");
  int n = (cv && cv->t == J_NUM) ? (int)cv->num : 0;
  if (n < 0 || n >= MAX_CONNS) { bstr(out, "{\"ok\":false,\"error\":\"bad conn\"}"); return; }
  if (!strcmp(o, "open")) {
    if (conns[n]) { sqlite3_close(conns[n]); conns[n] = NULL; }
    JVal *pv = jget(req, "path");
    const char *path = (pv && pv->t == J_STR) ? pv->s : ":memory:";
    int rc = sqlite3_open(path, &conns[n]);
    if (rc != SQLITE_OK) { put_error(out, conns[n], NULL); sqlite3_close(conns[n]); conns[n] = NULL; return; }
    sqlite3_busy_timeout(conns[n], 2000);
    bstr(out, "{\"ok\":true}");
    return;
  }
  sqlite3 *db = conns[n];
  if (!db) { bstr(out, "{\"ok\":false,\"error\":\"connection not open\"}"); return; }
  if (!strcmp(o, "close")) { sqlite3_close(db); conns[n] = NULL; bstr(out, "{\"ok\":true}"); return; }
  if (!strcmp(o, "autocommit")) {
    char t[48]; snprintf(t, sizeof t, "{\"ok\":true,\"autocommit\":%s}", sqlite3_get_autocommit(db) ? "true" : "false");
    bstr(out, t); return;
  }
  if (!strcmp(o, "exec")) { do_exec(out, db, req); return; }
  bstr(out, "{\"ok\":false,\"error\":\"unknown op\"}");
}

int main(void) {
  char *line = NULL; size_t cap = 0; ssize_t n;
  int quit = 0;
  while (!quit && (n = getline(&line, &cap, stdin)) >= 0) {
    if (n == 0 || (n == 1 && line[0] == '\n')) continue;
    JP j = { line, NULL };
    JVal *req = jvalue(&j);
    Buf out = {0};
    if (!req || j.err) {
      bstr(&out, "{\"ok\":false,\"error\":\"bad json request\"}");
    } else {
      handle(&out, req, &quit);
    }
    fwrite(out.p, 1, out.len, stdout);
    fputc('\n', stdout);
    fflush(stdout);
    free(out.p);
  }
  for (int i = 0; i < MAX_CONNS; i++) if (conns[i]) sqlite3_close(conns[i]);
  free(line);
  return 0;
}
