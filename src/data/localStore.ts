import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue } from 'node:sqlite';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { UsageAggregate } from '../types.js';
import { bucketKey, toDayKey } from '../util/dates.js';

/** Default location of the local Copilot CLI session store. */
export function defaultDbPath(): string {
  return path.join(os.homedir(), '.copilot', 'session-store.db');
}

/** Filter applied when aggregating local usage data. */
export interface UsageFilter {
  /** YYYY-MM-DD inclusive lower bound, or null for no lower bound. */
  since: string | null;
  /** YYYY-MM-DD inclusive upper bound, or null for no upper bound. */
  until: string | null;
  /** Empty = all models. Matched case-insensitively, exact match. */
  models: string[];
  /** Empty = all repos. Matches sessions.repository OR sessions.cwd substring, case-insensitive. */
  repos: string[];
}

/** Grouping dimension for a model-split aggregation. */
export type GroupDimension = 'session' | 'repo' | 'day' | 'initiator' | 'agent' | 'model';

/**
 * A group (session, repo, day bucket, initiator, agent, or model) split by
 * model, so each model slice can be priced at its own rate before summing.
 */
export interface GroupedByModel {
  /** Group key: session id, repo name, YYYY-MM-DD (or bucketed), initiator, agent id, or model. */
  key: string;
  /** Display label, following the same rules as the corresponding non-split method. */
  label: string;
  /** COUNT(DISTINCT session_id) across the whole group (not summed per-model). */
  sessions: number;
  /** Same meta carried by the corresponding non-split method for this dimension. */
  meta?: Record<string, string | null>;
  /** One UsageAggregate per model within this group. */
  models: UsageAggregate[];
}

/** Shape of a single row accepted by createFixtureDb for unit tests. */
export interface FixtureUsageRow {
  sessionId: string;
  turnIndex?: number | null;
  agentId?: string | null;
  model: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  cacheWriteTokens?: number | null;
  reasoningTokens?: number | null;
  totalNanoAiu?: number | null;
  requestMultiplier?: number | null;
  durationMs?: number | null;
  timeToFirstTokenMs?: number | null;
  initiator?: string | null;
  createdAt: string;
}

/** Shape of a single session row accepted by createFixtureDb for unit tests. */
export interface FixtureSessionRow {
  id: string;
  cwd?: string | null;
  repository?: string | null;
  hostType?: string | null;
  branch?: string | null;
  summary?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/** Options accepted by createFixtureDb. */
export interface FixtureDbInput {
  sessions?: FixtureSessionRow[];
  events?: FixtureUsageRow[];
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  cwd TEXT,
  repository TEXT,
  host_type TEXT,
  branch TEXT,
  summary TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS assistant_usage_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES sessions(id),
  turn_index INTEGER,
  agent_id TEXT,
  parent_tool_call_id TEXT,
  model TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cache_read_tokens INTEGER,
  cache_write_tokens INTEGER,
  reasoning_tokens INTEGER,
  total_nano_aiu INTEGER,
  request_multiplier REAL,
  duration_ms INTEGER,
  time_to_first_token_ms INTEGER,
  inter_token_latency_ms INTEGER,
  initiator TEXT,
  api_endpoint TEXT,
  reasoning_effort TEXT,
  finish_reason TEXT,
  content_filter_triggered INTEGER,
  token_details_json TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
`;

/**
 * Creates a small, writable fixture SQLite database (same schema as the real
 * session store) at `dbPath`, populated with the given rows. Intended for use
 * in unit tests only.
 */
export function createFixtureDb(dbPath: string, rows: FixtureDbInput): void {
  if (fs.existsSync(dbPath)) fs.rmSync(dbPath);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(SCHEMA_SQL);

    const insertSession = db.prepare(
      `INSERT INTO sessions (id, cwd, repository, host_type, branch, summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))`
    );
    for (const s of rows.sessions ?? []) {
      insertSession.run(
        s.id,
        s.cwd ?? null,
        s.repository ?? null,
        s.hostType ?? null,
        s.branch ?? null,
        s.summary ?? null,
        s.createdAt ?? null,
        s.updatedAt ?? null
      );
    }

    const insertEvent = db.prepare(
      `INSERT INTO assistant_usage_events (
         session_id, turn_index, agent_id, model, input_tokens, output_tokens,
         cache_read_tokens, cache_write_tokens, reasoning_tokens, total_nano_aiu,
         request_multiplier, duration_ms, time_to_first_token_ms, initiator, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const e of rows.events ?? []) {
      insertEvent.run(
        e.sessionId,
        e.turnIndex ?? null,
        e.agentId ?? null,
        e.model,
        e.inputTokens ?? null,
        e.outputTokens ?? null,
        e.cacheReadTokens ?? null,
        e.cacheWriteTokens ?? null,
        e.reasoningTokens ?? null,
        e.totalNanoAiu ?? null,
        e.requestMultiplier ?? null,
        e.durationMs ?? null,
        e.timeToFirstTokenMs ?? null,
        e.initiator ?? null,
        e.createdAt
      );
    }
  } finally {
    db.close();
  }
}

/** Safely converts a value returned by node:sqlite into a JS number. */
function num(v: unknown): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === 'bigint') {
    // Statements that sum INTEGER columns are opened with setReadBigInts(true)
    // (see LocalStore.prepareAgg) so large SUMs don't throw. Values in this
    // domain normally fit Number.MAX_SAFE_INTEGER; if they ever don't, this
    // still returns the nearest representable double rather than throwing.
    return Number(v);
  }
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return String(v);
}

interface WhereClause {
  sql: string;
  params: SQLInputValue[];
}

/** Builds a parameterised WHERE clause for the given filter. */
function buildWhere(filter: UsageFilter, opts: { needsSessionJoin: boolean }): WhereClause {
  const conditions: string[] = [];
  const params: SQLInputValue[] = [];

  if (filter.since) {
    conditions.push(`substr(u.created_at, 1, 10) >= ?`);
    params.push(filter.since);
  }
  if (filter.until) {
    conditions.push(`substr(u.created_at, 1, 10) <= ?`);
    params.push(filter.until);
  }
  if (filter.models.length > 0) {
    const placeholders = filter.models.map(() => '?').join(', ');
    conditions.push(`LOWER(u.model) IN (${placeholders})`);
    for (const m of filter.models) params.push(m.toLowerCase());
  }
  if (filter.repos.length > 0 && opts.needsSessionJoin) {
    const repoConds: string[] = [];
    for (const r of filter.repos) {
      repoConds.push(`(LOWER(COALESCE(s.repository, '')) LIKE ? OR LOWER(COALESCE(s.cwd, '')) LIKE ?)`);
      const pattern = `%${r.toLowerCase()}%`;
      params.push(pattern, pattern);
    }
    conditions.push(`(${repoConds.join(' OR ')})`);
  }

  return {
    sql: conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '',
    params,
  };
}

const AGG_SELECT = `
  COUNT(*) AS requests,
  COUNT(DISTINCT u.session_id) AS sessions,
  SUM(COALESCE(u.input_tokens, 0)) AS input,
  SUM(COALESCE(u.output_tokens, 0)) AS output,
  SUM(COALESCE(u.cache_read_tokens, 0)) AS cacheRead,
  SUM(COALESCE(u.cache_write_tokens, 0)) AS cacheWrite,
  SUM(COALESCE(u.reasoning_tokens, 0)) AS reasoning,
  SUM(COALESCE(u.total_nano_aiu, 0)) AS nanoAiu,
  SUM(COALESCE(u.duration_ms, 0)) AS durationMs,
  SUM(COALESCE(u.time_to_first_token_ms, 0)) AS timeToFirstTokenMs,
  COUNT(u.time_to_first_token_ms) AS ttftSamples,
  MIN(substr(u.created_at, 1, 10)) AS firstSeen,
  MAX(substr(u.created_at, 1, 10)) AS lastSeen,
  SUM(COALESCE(u.request_multiplier, 1)) AS billedUnits
`;

interface AggRow {
  requests: unknown;
  sessions: unknown;
  input: unknown;
  output: unknown;
  cacheRead: unknown;
  cacheWrite: unknown;
  reasoning: unknown;
  nanoAiu: unknown;
  durationMs: unknown;
  timeToFirstTokenMs: unknown;
  ttftSamples: unknown;
  firstSeen: unknown;
  lastSeen: unknown;
  billedUnits: unknown;
}

function rowToAggregate(
  row: AggRow,
  extra: { key: string; label: string; model: string | null; meta?: Record<string, string | null> }
): UsageAggregate {
  const meta: Record<string, string | null> = { ...(extra.meta ?? {}) };

  return {
    key: extra.key,
    label: extra.label,
    model: extra.model,
    requests: num(row.requests),
    sessions: num(row.sessions),
    input: num(row.input),
    output: num(row.output),
    cacheRead: num(row.cacheRead),
    cacheWrite: num(row.cacheWrite),
    reasoning: num(row.reasoning),
    nanoAiu: num(row.nanoAiu),
    durationMs: num(row.durationMs),
    timeToFirstTokenMs: num(row.timeToFirstTokenMs),
    ttftSamples: num(row.ttftSamples),
    firstSeen: str(row.firstSeen),
    lastSeen: str(row.lastSeen),
    billedUnits: num(row.billedUnits),
    meta: Object.keys(meta).length > 0 ? meta : undefined,
  };
}

function emptyAggregate(key: string, label: string, model: string | null): UsageAggregate {
  return {
    key,
    label,
    model,
    requests: 0,
    sessions: 0,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    nanoAiu: 0,
    billedUnits: 0,
    durationMs: 0,
    timeToFirstTokenMs: 0,
    ttftSamples: 0,
    firstSeen: null,
    lastSeen: null,
  };
}

function displaySessionLabel(row: {
  repository: unknown;
  cwd: unknown;
  session_id: unknown;
}): string {
  const repo = str(row.repository);
  if (repo) return repo;
  const cwd = str(row.cwd);
  if (cwd) return path.basename(cwd) || cwd;
  const id = str(row.session_id) ?? '';
  return id.length > 8 ? id.slice(0, 8) : id;
}

interface DimConfig {
  /** SQL expression (using aliases `u`/`s`) that computes the raw group key. */
  keyExpr: string;
  /** Whether the query needs a LEFT JOIN onto sessions for this dimension/filter. */
  needsSessionJoin: boolean;
  /** Extra `{alias, expr}` columns selected for meta on the per-group summary query. */
  metaCols: Array<{ alias: string; expr: string }>;
}

/** Builds the SQL group-key expression and join requirements for a dimension. */
function dimensionConfig(dim: GroupDimension, filter: UsageFilter): DimConfig {
  switch (dim) {
    case 'session':
      return {
        keyExpr: 'u.session_id',
        needsSessionJoin: true,
        metaCols: [
          { alias: 'repository', expr: 's.repository' },
          { alias: 'cwd', expr: 's.cwd' },
          { alias: 'branch', expr: 's.branch' },
          { alias: 'summary', expr: 's.summary' },
        ],
      };
    case 'repo':
      return {
        keyExpr: `COALESCE(s.repository, s.cwd, '(unknown)')`,
        needsSessionJoin: true,
        metaCols: [],
      };
    case 'day':
      return {
        keyExpr: 'substr(u.created_at, 1, 10)',
        needsSessionJoin: filter.repos.length > 0,
        metaCols: [],
      };
    case 'initiator':
      return {
        keyExpr: `COALESCE(u.initiator, '(unknown)')`,
        needsSessionJoin: filter.repos.length > 0,
        metaCols: [],
      };
    case 'agent':
      return {
        keyExpr: `COALESCE(u.agent_id, '(main)')`,
        needsSessionJoin: filter.repos.length > 0,
        metaCols: [],
      };
    case 'model':
      return {
        keyExpr: 'u.model',
        needsSessionJoin: filter.repos.length > 0,
        metaCols: [],
      };
    default: {
      const _exhaustive: never = dim;
      throw new Error(`Unknown dimension: ${String(_exhaustive)}`);
    }
  }
}

/** Display label for a group, following the same rules as the non-split methods. */
function groupLabel(dim: GroupDimension, key: string, sessionMeta?: { repository: unknown; cwd: unknown }): string {
  if (dim === 'session') {
    return displaySessionLabel({
      repository: sessionMeta?.repository,
      cwd: sessionMeta?.cwd,
      session_id: key,
    });
  }
  return key;
}

/** Accumulator used while pivoting SQL rows into GroupedByModel results. */
interface GroupAccumulator {
  key: string;
  label: string;
  sessionIds: Set<string>;
  meta?: Record<string, string | null>;
  totalNanoAiu: number;
  models: Map<string, UsageAggregate>;
}

/** Read-only, WAL-safe handle onto the local Copilot CLI session store. */
export class LocalStore {
  private db: DatabaseSync;
  private cleanupPath: string | null;

  private constructor(db: DatabaseSync, cleanupPath: string | null) {
    this.db = db;
    this.cleanupPath = cleanupPath;
  }

  /** Opens the local session store database read-only. */
  static open(dbPath: string): LocalStore {
    if (!fs.existsSync(dbPath)) {
      throw new Error(
        `Copilot CLI session store not found at "${dbPath}". ` +
          `Make sure you have used the Copilot CLI at least once, or pass --db to point at the correct file.`
      );
    }

    try {
      const db = new DatabaseSync(dbPath, { readOnly: true });
      // Cheap sanity probe: ensures the WAL doesn't need recovery under read-only mode.
      db.prepare('SELECT 1').get();
      return new LocalStore(db, null);
    } catch (directErr) {
      // Fall back: try opening via an immutable SQLite URI, which tolerates a
      // WAL that would otherwise require write access to check-point/recover.
      // pathToFileURL is required for correctness here: a raw `file:${dbPath}`
      // is not a valid SQLite URI once the path contains a space, a '?' or (on
      // Windows) backslashes and a drive letter.
      try {
        const uri = `${pathToFileURL(path.resolve(dbPath)).href}?immutable=1`;
        const db = new DatabaseSync(uri, { readOnly: true });
        db.prepare('SELECT 1').get();
        return new LocalStore(db, null);
      } catch {
        // Last resort: copy the db (+ wal/shm siblings) to a temp dir and open
        // that read-only copy instead. Never mutates the user's real files.
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-stats-'));
        const tmpDb = path.join(tmpDir, 'session-store.db');
        fs.copyFileSync(dbPath, tmpDb);
        for (const suffix of ['-wal', '-shm']) {
          const src = `${dbPath}${suffix}`;
          if (fs.existsSync(src)) {
            fs.copyFileSync(src, `${tmpDb}${suffix}`);
          }
        }
        try {
          const db = new DatabaseSync(tmpDb, { readOnly: true });
          return new LocalStore(db, tmpDir);
        } catch (copyErr) {
          fs.rmSync(tmpDir, { recursive: true, force: true });
          const detail = copyErr instanceof Error ? copyErr.message : String(copyErr);
          const original = directErr instanceof Error ? directErr.message : String(directErr);
          throw new Error(
            `Unable to open Copilot CLI session store at "${dbPath}" (original error: ${original}; copy fallback error: ${detail}).`
          );
        }
      }
    }
  }

  /**
   * Prepares a statement with BigInt reads enabled. node:sqlite does not
   * return BigInt by default, so summed INTEGER columns (e.g. total_nano_aiu)
   * that exceed Number.MAX_SAFE_INTEGER throw a "Value is too large" error
   * from get()/all(). Reading as BigInt avoids that; num() below already
   * knows how to convert BigInt back to a display number.
   */
  private prepareAgg(sql: string): ReturnType<DatabaseSync['prepare']> {
    const stmt = this.db.prepare(sql);
    stmt.setReadBigInts(true);
    return stmt;
  }

  /** Closes the underlying database handle and cleans up any temp copy. */
  close(): void {
    this.db.close();
    if (this.cleanupPath) {
      fs.rmSync(this.cleanupPath, { recursive: true, force: true });
      this.cleanupPath = null;
    }
  }

  /** Aggregated totals across all matching events. */
  totals(filter: UsageFilter): UsageAggregate {
    const where = buildWhere(filter, { needsSessionJoin: filter.repos.length > 0 });
    const joinRepo = filter.repos.length > 0;
    const sql = `
      SELECT ${AGG_SELECT}
      FROM assistant_usage_events u
      ${joinRepo ? 'LEFT JOIN sessions s ON s.id = u.session_id' : ''}
      ${where.sql}
    `;
    const row = this.prepareAgg(sql).get(...where.params) as unknown as AggRow | undefined;
    if (!row) return emptyAggregate('total', 'Total', null);
    return rowToAggregate(row, { key: 'total', label: 'Total', model: null });
  }

  /** Aggregates grouped by model, ordered by nanoAiu descending. */
  byModel(filter: UsageFilter): UsageAggregate[] {
    const where = buildWhere(filter, { needsSessionJoin: filter.repos.length > 0 });
    const joinRepo = filter.repos.length > 0;
    const sql = `
      SELECT u.model AS model, ${AGG_SELECT}
      FROM assistant_usage_events u
      ${joinRepo ? 'LEFT JOIN sessions s ON s.id = u.session_id' : ''}
      ${where.sql}
      GROUP BY u.model
      ORDER BY nanoAiu DESC
    `;
    const rows = this.prepareAgg(sql).all(...where.params) as unknown as Array<AggRow & { model: unknown }>;
    return rows.map((row) => {
      const model = str(row.model) ?? '(unknown)';
      return rowToAggregate(row, { key: model, label: model, model });
    });
  }

  /** Aggregates grouped by session, with session metadata carried in `meta`. */
  bySession(filter: UsageFilter): UsageAggregate[] {
    const where = buildWhere(filter, { needsSessionJoin: true });
    const sql = `
      SELECT
        u.session_id AS session_id,
        s.repository AS repository,
        s.cwd AS cwd,
        s.branch AS branch,
        s.summary AS summary,
        ${AGG_SELECT}
      FROM assistant_usage_events u
      LEFT JOIN sessions s ON s.id = u.session_id
      ${where.sql}
      GROUP BY u.session_id
      ORDER BY nanoAiu DESC
    `;
    const rows = this.db.prepare(sql).all(...where.params) as unknown as Array<
      AggRow & { session_id: unknown; repository: unknown; cwd: unknown; branch: unknown; summary: unknown }
    >;
    return rows.map((row) => {
      const sessionId = str(row.session_id) ?? '';
      const label = displaySessionLabel(row);
      const meta: Record<string, string | null> = {
        repository: str(row.repository),
        cwd: str(row.cwd),
        branch: str(row.branch),
        summary: str(row.summary),
      };
      const agg = rowToAggregate(row, { key: sessionId, label, model: null, meta });
      // Each session_id groups to exactly one session.
      return { ...agg, sessions: 1 };
    });
  }

  /** Aggregates grouped by repository (falling back to cwd, then '(unknown)'). */
  byRepo(filter: UsageFilter): UsageAggregate[] {
    const where = buildWhere(filter, { needsSessionJoin: true });
    const sql = `
      SELECT
        COALESCE(s.repository, s.cwd, '(unknown)') AS repo_key,
        ${AGG_SELECT}
      FROM assistant_usage_events u
      LEFT JOIN sessions s ON s.id = u.session_id
      ${where.sql}
      GROUP BY repo_key
      ORDER BY nanoAiu DESC
    `;
    const rows = this.prepareAgg(sql).all(...where.params) as unknown as Array<AggRow & { repo_key: unknown }>;
    return rows.map((row) => {
      const key = str(row.repo_key) ?? '(unknown)';
      return rowToAggregate(row, { key, label: key, model: null });
    });
  }

  /** Aggregates grouped by day, then re-bucketed to day/week/month. Not gap-filled. */
  byDay(filter: UsageFilter, bucket: 'day' | 'week' | 'month'): UsageAggregate[] {
    const where = buildWhere(filter, { needsSessionJoin: filter.repos.length > 0 });
    const joinRepo = filter.repos.length > 0;
    const sql = `
      SELECT substr(u.created_at, 1, 10) AS day_key, ${AGG_SELECT}
      FROM assistant_usage_events u
      ${joinRepo ? 'LEFT JOIN sessions s ON s.id = u.session_id' : ''}
      ${where.sql}
      GROUP BY day_key
      ORDER BY day_key ASC
    `;
    const rows = this.prepareAgg(sql).all(...where.params) as unknown as Array<AggRow & { day_key: unknown }>;

    if (bucket === 'day') {
      return rows.map((row) => {
        const key = toDayKey(str(row.day_key) ?? '');
        return rowToAggregate(row, { key, label: key, model: null });
      });
    }

    // Re-bucket to week/month by merging same-bucket day aggregates in JS.
    const merged = new Map<string, UsageAggregate>();
    for (const row of rows) {
      const dayKey = toDayKey(str(row.day_key) ?? '');
      const key = bucketKey(dayKey, bucket);
      const dayAgg = rowToAggregate(row, { key, label: key, model: null });
      const existing = merged.get(key);
      if (!existing) {
        merged.set(key, dayAgg);
        continue;
      }
      merged.set(key, mergeAggregates(existing, dayAgg));
    }
    return Array.from(merged.values()).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  /** Aggregates grouped by initiator. */
  byInitiator(filter: UsageFilter): UsageAggregate[] {
    const where = buildWhere(filter, { needsSessionJoin: filter.repos.length > 0 });
    const joinRepo = filter.repos.length > 0;
    const sql = `
      SELECT COALESCE(u.initiator, '(unknown)') AS initiator_key, ${AGG_SELECT}
      FROM assistant_usage_events u
      ${joinRepo ? 'LEFT JOIN sessions s ON s.id = u.session_id' : ''}
      ${where.sql}
      GROUP BY initiator_key
      ORDER BY nanoAiu DESC
    `;
    const rows = this.prepareAgg(sql).all(...where.params) as unknown as Array<AggRow & { initiator_key: unknown }>;
    return rows.map((row) => {
      const key = str(row.initiator_key) ?? '(unknown)';
      return rowToAggregate(row, { key, label: key, model: null });
    });
  }

  /** Aggregates grouped by agent id (for subagent attribution). */
  byAgent(filter: UsageFilter): UsageAggregate[] {
    const where = buildWhere(filter, { needsSessionJoin: filter.repos.length > 0 });
    const joinRepo = filter.repos.length > 0;
    const sql = `
      SELECT COALESCE(u.agent_id, '(main)') AS agent_key, ${AGG_SELECT}
      FROM assistant_usage_events u
      ${joinRepo ? 'LEFT JOIN sessions s ON s.id = u.session_id' : ''}
      ${where.sql}
      GROUP BY agent_key
      ORDER BY nanoAiu DESC
    `;
    const rows = this.prepareAgg(sql).all(...where.params) as unknown as Array<AggRow & { agent_key: unknown }>;
    return rows.map((row) => {
      const key = str(row.agent_key) ?? '(main)';
      return rowToAggregate(row, { key, label: key, model: null });
    });
  }

  /** Distinct model names matching the filter. */
  distinctModels(filter: UsageFilter): string[] {
    const where = buildWhere(filter, { needsSessionJoin: filter.repos.length > 0 });
    const joinRepo = filter.repos.length > 0;
    const sql = `
      SELECT DISTINCT u.model AS model
      FROM assistant_usage_events u
      ${joinRepo ? 'LEFT JOIN sessions s ON s.id = u.session_id' : ''}
      ${where.sql}
      ORDER BY u.model ASC
    `;
    const rows = this.db.prepare(sql).all(...where.params) as unknown as Array<{ model: unknown }>;
    return rows.map((row) => str(row.model) ?? '(unknown)');
  }

  /**
   * Aggregates grouped by (dimension, model) so the caller can price each
   * model slice at its own rate and then sum. Issues exactly one SQL query
   * for the per-(group, model) aggregates and one for per-group totals
   * (distinct sessions, meta, ordering), regardless of row count.
   */
  byDimensionAndModel(
    filter: UsageFilter,
    dim: GroupDimension,
    bucket: 'day' | 'week' | 'month' = 'day'
  ): GroupedByModel[] {
    if (dim === 'model') {
      // The group key and the single inner model are the same thing here, so
      // this is exactly byModel() reshaped - reuse it to guarantee identical numbers.
      return this.byModel(filter).map((agg) => ({
        key: agg.key,
        label: agg.label,
        sessions: agg.sessions,
        meta: agg.meta,
        models: [agg],
      }));
    }

    const cfg = dimensionConfig(dim, filter);
    const where = buildWhere(filter, { needsSessionJoin: cfg.needsSessionJoin });
    const joinClause = cfg.needsSessionJoin ? 'LEFT JOIN sessions s ON s.id = u.session_id' : '';

    // Query A: one row per (group, model) with the full token/aiu/duration aggregate.
    const sqlA = `
      SELECT ${cfg.keyExpr} AS group_key, u.model AS model, ${AGG_SELECT}
      FROM assistant_usage_events u
      ${joinClause}
      ${where.sql}
      GROUP BY group_key, u.model
    `;
    const rowsA = this.prepareAgg(sqlA).all(...where.params) as unknown as Array<
      AggRow & { group_key: unknown; model: unknown }
    >;

    // Query B: one row per group with COUNT(DISTINCT session_id) over the whole
    // group (not summed per-model, since a session usually spans several models),
    // plus the session id set (for merging distinct counts across day buckets)
    // and any dimension-specific meta columns.
    const metaSelect = cfg.metaCols.map((c) => `${c.expr} AS ${c.alias}`).join(', ');
    const sqlB = `
      SELECT ${cfg.keyExpr} AS group_key,
        ${metaSelect ? `${metaSelect},` : ''}
        GROUP_CONCAT(DISTINCT u.session_id) AS session_ids,
        SUM(COALESCE(u.total_nano_aiu, 0)) AS total_nano_aiu
      FROM assistant_usage_events u
      ${joinClause}
      ${where.sql}
      GROUP BY group_key
    `;
    const rowsB = this.prepareAgg(sqlB).all(...where.params) as unknown as Array<
      Record<string, unknown> & { group_key: unknown; session_ids: unknown; total_nano_aiu: unknown }
    >;

    const groups = new Map<string, GroupAccumulator>();

    for (const rowB of rowsB) {
      const rawKey = str(rowB.group_key) ?? '(unknown)';
      const bucketedKey = dim === 'day' ? bucketKey(toDayKey(rawKey), bucket) : rawKey;

      const sessionIds = new Set<string>();
      const idsStr = str(rowB.session_ids);
      if (idsStr) {
        for (const id of idsStr.split(',')) {
          if (id) sessionIds.add(id);
        }
      }

      let meta: Record<string, string | null> | undefined;
      if (cfg.metaCols.length > 0) {
        meta = {};
        for (const c of cfg.metaCols) {
          meta[c.alias] = str(rowB[c.alias]);
        }
      }

      const label = groupLabel(dim, dim === 'session' ? rawKey : bucketedKey, {
        repository: rowB['repository'],
        cwd: rowB['cwd'],
      });

      const existing = groups.get(bucketedKey);
      if (!existing) {
        groups.set(bucketedKey, {
          key: bucketedKey,
          label,
          sessionIds,
          meta,
          totalNanoAiu: num(rowB.total_nano_aiu),
          models: new Map(),
        });
      } else {
        for (const id of sessionIds) existing.sessionIds.add(id);
        existing.totalNanoAiu += num(rowB.total_nano_aiu);
      }
    }

    for (const rowA of rowsA) {
      const rawKey = str(rowA.group_key) ?? '(unknown)';
      const bucketedKey = dim === 'day' ? bucketKey(toDayKey(rawKey), bucket) : rawKey;
      const model = str(rowA.model) ?? '(unknown)';
      const agg = rowToAggregate(rowA, { key: model, label: model, model });

      const group = groups.get(bucketedKey);
      if (!group) continue; // Query B covers every group_key produced by query A.
      const existingModelAgg = group.models.get(model);
      group.models.set(model, existingModelAgg ? mergeAggregates(existingModelAgg, agg) : agg);
    }

    const accumulators = Array.from(groups.values());
    if (dim === 'day') {
      accumulators.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    } else {
      accumulators.sort((a, b) => b.totalNanoAiu - a.totalNanoAiu);
    }

    return accumulators.map((g) => ({
      key: g.key,
      label: g.label,
      sessions: g.sessionIds.size,
      meta: g.meta,
      models: Array.from(g.models.values()).sort((a, b) => b.nanoAiu - a.nanoAiu),
    }));
  }

  /** Total distinct sessions matching the filter. */
  sessionCount(filter: UsageFilter): number {
    const where = buildWhere(filter, { needsSessionJoin: filter.repos.length > 0 });
    const joinRepo = filter.repos.length > 0;
    const sql = `
      SELECT COUNT(DISTINCT u.session_id) AS sessions
      FROM assistant_usage_events u
      ${joinRepo ? 'LEFT JOIN sessions s ON s.id = u.session_id' : ''}
      ${where.sql}
    `;
    const row = this.prepareAgg(sql).get(...where.params) as unknown as { sessions: unknown } | undefined;
    return row ? num(row.sessions) : 0;
  }

  /** True when no events match the filter. */
  isEmpty(filter: UsageFilter): boolean {
    const where = buildWhere(filter, { needsSessionJoin: filter.repos.length > 0 });
    const joinRepo = filter.repos.length > 0;
    const sql = `
      SELECT 1 AS present
      FROM assistant_usage_events u
      ${joinRepo ? 'LEFT JOIN sessions s ON s.id = u.session_id' : ''}
      ${where.sql}
      LIMIT 1
    `;
    const row = this.db.prepare(sql).get(...where.params);
    return !row;
  }
}

/** Merges two aggregates of the same key/model, summing all numeric fields. */
function mergeAggregates(a: UsageAggregate, b: UsageAggregate): UsageAggregate {
  const firstSeen = [a.firstSeen, b.firstSeen].filter((v): v is string => v !== null).sort()[0] ?? null;
  const lastSeenCandidates = [a.lastSeen, b.lastSeen].filter((v): v is string => v !== null).sort();
  const lastSeen = lastSeenCandidates.length > 0 ? lastSeenCandidates[lastSeenCandidates.length - 1]! : null;
  return {
    key: a.key,
    label: a.label,
    model: a.model,
    requests: a.requests + b.requests,
    sessions: a.sessions + b.sessions,
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
    nanoAiu: a.nanoAiu + b.nanoAiu,
    billedUnits: a.billedUnits + b.billedUnits,
    durationMs: a.durationMs + b.durationMs,
    timeToFirstTokenMs: a.timeToFirstTokenMs + b.timeToFirstTokenMs,
    ttftSamples: a.ttftSamples + b.ttftSamples,
    firstSeen,
    lastSeen,
    meta: a.meta ?? b.meta,
  };
}

/** Opens the local Copilot CLI session store at the given path (or default). */
export function openLocalStore(options?: { dbPath?: string | null }): LocalStore {
  const dbPath = options?.dbPath ?? defaultDbPath();
  return LocalStore.open(dbPath);
}
