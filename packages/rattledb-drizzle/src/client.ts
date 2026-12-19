/**
 * HTTP client for RattleDB's local wire protocol (see docs/wire-protocol.md).
 */

export type RattleDBParam =
  | string
  | number
  | boolean
  | null
  | bigint
  | Date
  | Uint8Array;

export type RattleDBMethod = "all" | "get" | "run" | "values";

export interface RattleDBQuery {
  sql: string;
  params?: RattleDBParam[];
  method?: RattleDBMethod;
}

export interface RattleDBResult {
  /** Always an array of rows; each row is an array of column values. */
  rows: unknown[][];
  columns: string[];
  changes: number;
  lastInsertRowid: number;
}

export interface RattleDBHealth {
  ok: boolean;
  engine: string;
  version?: string;
  protocol?: number;
}

export interface RattleDBClientOptions {
  /** Base URL of the server, e.g. "http://127.0.0.1:5439". */
  url?: string;
  /** Bearer token, if the server was started with --token. */
  token?: string;
  /** Per-request timeout in milliseconds. Default 30_000. 0 disables. */
  timeoutMs?: number;
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
  /** Custom fetch implementation (defaults to global fetch). */
  fetch?: typeof fetch;
}

export interface RattleDBRequestOptions {
  /** Session id used to pin interactive transactions (X-RattleDB-Session). */
  sessionId?: string;
  /** Overrides the client-wide timeout for this request. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Base class for all errors raised by the driver. */
export class RattleDBError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options as ErrorOptions);
    this.name = "RattleDBError";
  }
}

/** The server answered with an error response ({ "error": ... }). */
export class RattleDBQueryError extends RattleDBError {
  readonly status: number;
  readonly code: string | undefined;
  readonly sql: string | undefined;
  /** For /batch failures: index of the statement that failed. */
  readonly index: number | undefined;

  constructor(
    message: string,
    info: { status: number; code?: string; sql?: string; index?: number },
  ) {
    super(message);
    this.name = "RattleDBQueryError";
    this.status = info.status;
    this.code = info.code;
    this.sql = info.sql;
    this.index = info.index;
  }
}

/** The server could not be reached. */
export class RattleDBConnectionError extends RattleDBError {
  readonly url: string;
  constructor(url: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`could not connect to RattleDB at ${url}: ${detail}`, { cause });
    this.name = "RattleDBConnectionError";
    this.url = url;
  }
}

/** The request exceeded its timeout. */
export class RattleDBTimeoutError extends RattleDBError {
  readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    super(`RattleDB request timed out after ${timeoutMs} ms`);
    this.name = "RattleDBTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export const DEFAULT_RATTLEDB_URL = "http://127.0.0.1:5439";

/** Normalises "rattledb://host:port", "host:port" or a full http(s) URL. */
export function normalizeRattleDBUrl(url: string): string {
  let u = url.trim();
  if (u.startsWith("rattledb://")) u = "http://" + u.slice("rattledb://".length);
  if (!/^https?:\/\//.test(u)) u = "http://" + u;
  return u.replace(/\/+$/, "");
}

function encodeParam(p: RattleDBParam): unknown {
  if (typeof p === "bigint") return p.toString();
  if (p instanceof Date) return p.toISOString();
  if (p instanceof Uint8Array) {
    return { $blob: Buffer.from(p.buffer, p.byteOffset, p.byteLength).toString("base64") };
  }
  if (typeof p === "number" && !Number.isFinite(p)) {
    throw new RattleDBError(`cannot bind non-finite number ${p}`);
  }
  if ((p as unknown) === undefined) return null;
  return p;
}

function encodeQuery(q: RattleDBQuery): Record<string, unknown> {
  return {
    sql: q.sql,
    params: (q.params ?? []).map(encodeParam),
    method: q.method ?? "all",
  };
}

function isResult(v: unknown): v is RattleDBResult {
  return typeof v === "object" && v !== null && Array.isArray((v as RattleDBResult).rows);
}

export class RattleDBClient {
  readonly url: string;
  readonly timeoutMs: number;
  private readonly token: string | undefined;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(options: RattleDBClientOptions | string = {}) {
    const opts: RattleDBClientOptions = typeof options === "string" ? { url: options } : options;
    this.url = normalizeRattleDBUrl(opts.url ?? DEFAULT_RATTLEDB_URL);
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.token = opts.token;
    this.headers = { ...(opts.headers ?? {}) };
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new RattleDBError("global fetch is not available; use Node.js >= 18 or pass options.fetch");
    }
  }

  /** Runs one statement via POST /query. */
  async query(
    sql: string,
    params: RattleDBParam[] = [],
    method: RattleDBMethod = "all",
    options: RattleDBRequestOptions = {},
  ): Promise<RattleDBResult> {
    const body = await this.request("POST", "/query", encodeQuery({ sql, params, method }), options);
    if (!isResult(body)) {
      throw new RattleDBError("malformed /query response: missing rows array");
    }
    return normalizeResult(body);
  }

  /** Runs statements atomically via POST /batch. */
  async batch(queries: RattleDBQuery[], options: RattleDBRequestOptions = {}): Promise<RattleDBResult[]> {
    const body = (await this.request(
      "POST",
      "/batch",
      { queries: queries.map(encodeQuery) },
      options,
    )) as { results?: unknown };
    if (!body || !Array.isArray(body.results)) {
      throw new RattleDBError("malformed /batch response: missing results array");
    }
    return (body.results as unknown[]).map((r) => {
      if (!isResult(r)) throw new RattleDBError("malformed /batch response: result missing rows array");
      return normalizeResult(r);
    });
  }

  /** GET /health. */
  async health(options: RattleDBRequestOptions = {}): Promise<RattleDBHealth> {
    return (await this.request("GET", "/health", undefined, options)) as RattleDBHealth;
  }

  /** Rolls back and releases a session (DELETE /session). */
  async closeSession(sessionId: string, options: RattleDBRequestOptions = {}): Promise<void> {
    await this.request("DELETE", "/session", undefined, { ...options, sessionId });
  }

  private async request(
    method: string,
    path: string,
    body: unknown,
    options: RattleDBRequestOptions,
  ): Promise<unknown> {
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    const controller = new AbortController();
    let timedOut = false;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : undefined;
    const onOuterAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onOuterAbort, { once: true });

    const headers: Record<string, string> = {
      ...this.headers,
      accept: "application/json",
    };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (this.token) headers["authorization"] = `Bearer ${this.token}`;
    if (options.sessionId) headers["x-rattledb-session"] = options.sessionId;

    let res: Response;
    let text: string;
    try {
      // Node's global fetch (undici) keeps connections alive and pools them.
      res = await this.fetchImpl(this.url + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      text = await res.text();
    } catch (err) {
      if (timedOut) throw new RattleDBTimeoutError(timeoutMs);
      throw new RattleDBConnectionError(this.url, err);
    } finally {
      if (timer) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onOuterAbort);
    }

    let json: unknown = undefined;
    if (text.length > 0) {
      try {
        json = JSON.parse(text);
      } catch {
        if (res.ok) throw new RattleDBError(`invalid JSON response from RattleDB (HTTP ${res.status})`);
      }
    }

    if (!res.ok || (json !== null && typeof json === "object" && "error" in (json as object))) {
      const e = (json ?? {}) as { error?: unknown; code?: unknown; index?: unknown };
      const message =
        typeof e.error === "string" ? e.error : `RattleDB request failed with HTTP ${res.status}`;
      const sql =
        body && typeof body === "object" && typeof (body as { sql?: unknown }).sql === "string"
          ? (body as { sql: string }).sql
          : undefined;
      throw new RattleDBQueryError(message, {
        status: res.status,
        code: typeof e.code === "string" ? e.code : undefined,
        sql,
        index: typeof e.index === "number" ? e.index : undefined,
      });
    }
    return json;
  }
}

function normalizeResult(r: RattleDBResult): RattleDBResult {
  return {
    rows: r.rows,
    columns: Array.isArray(r.columns) ? r.columns : [],
    changes: typeof r.changes === "number" ? r.changes : 0,
    lastInsertRowid: typeof r.lastInsertRowid === "number" ? r.lastInsertRowid : 0,
  };
}

/** Creates a client from a URL string or options. */
export function createClient(options: RattleDBClientOptions | string = {}): RattleDBClient {
  return new RattleDBClient(options);
}
