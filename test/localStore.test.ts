import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  createFixtureDb,
  openLocalStore,
  type LocalStore,
  type UsageFilter,
} from '../src/data/localStore.js';
import { loadPricing } from '../src/pricing/pricing.js';
import { costGroups } from '../src/report.js';
import { costAggregate, totalTokens } from '../src/cost/calculator.js';

const ALL: UsageFilter = { since: null, until: null, models: [], repos: [] };

let dir: string;
let dbPath: string;
let store: LocalStore;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'copilot-stats-store-'));
  dbPath = join(dir, 'fixture.db');
  createFixtureDb(dbPath, {
    sessions: [
      { id: 's1', repository: 'acme/api', cwd: '/w/api', branch: 'main' },
      { id: 's2', repository: 'acme/web', cwd: '/w/web', branch: 'dev' },
      { id: 's3', repository: null, cwd: '/w/scratch', branch: null },
    ],
    events: [
      // s1 uses two models on two different days.
      {
        sessionId: 's1',
        model: 'claude-opus-5',
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 2_000_000,
        cacheWriteTokens: 500_000,
        reasoningTokens: 10_000,
        totalNanoAiu: 1_000_000_000,
        durationMs: 5_000,
        timeToFirstTokenMs: 500,
        initiator: 'user',
        createdAt: '2026-01-10 09:00:00',
      },
      {
        sessionId: 's1',
        model: 'claude-sonnet-5',
        inputTokens: 500_000,
        outputTokens: 50_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        totalNanoAiu: 500_000_000,
        durationMs: 1_000,
        timeToFirstTokenMs: null,
        initiator: 'agent',
        // ISO-format timestamp: the store must handle mixed formats.
        createdAt: '2026-01-12T10:30:00.000Z',
      },
      {
        sessionId: 's2',
        model: 'claude-opus-5',
        inputTokens: 200_000,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        reasoningTokens: null,
        totalNanoAiu: null,
        durationMs: null,
        timeToFirstTokenMs: 250,
        initiator: 'user',
        createdAt: '2026-02-01 12:00:00',
      },
      {
        sessionId: 's3',
        model: 'totally-unknown-model',
        inputTokens: 10_000,
        outputTokens: 1_000,
        totalNanoAiu: 2_000_000_000,
        createdAt: '2026-02-05 08:00:00',
      },
    ],
  });
  store = openLocalStore({ dbPath });
});

after(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('localStore aggregation', () => {
  it('computes totals with COALESCE over null columns', () => {
    const t = store.totals(ALL);
    assert.equal(t.requests, 4);
    assert.equal(t.sessions, 3);
    assert.equal(t.input, 1_710_000);
    assert.equal(t.output, 151_000);
    assert.equal(t.cacheRead, 2_000_000);
    assert.equal(t.cacheWrite, 500_000);
    assert.equal(t.nanoAiu, 3_500_000_000);
  });

  it('counts ttft samples excluding nulls', () => {
    const t = store.totals(ALL);
    assert.equal(t.ttftSamples, 2);
    assert.equal(t.timeToFirstTokenMs, 750);
  });

  it('groups by model', () => {
    const rows = store.byModel(ALL);
    const opus = rows.find((r) => r.model === 'claude-opus-5');
    assert.ok(opus);
    assert.equal(opus.requests, 2);
    assert.equal(opus.input, 1_200_000);
    assert.equal(opus.sessions, 2);
  });

  it('byDimensionAndModel(model) matches byModel', () => {
    const flat = store.byModel(ALL);
    const grouped = store.byDimensionAndModel(ALL, 'model');
    assert.equal(grouped.length, flat.length);
    for (const g of grouped) {
      assert.equal(g.models.length, 1);
      const match = flat.find((f) => f.model === g.models[0]!.model);
      assert.ok(match);
      assert.equal(g.models[0]!.requests, match.requests);
      assert.equal(g.models[0]!.input, match.input);
    }
  });

  it('does not double-count sessions across models', () => {
    const groups = store.byDimensionAndModel(ALL, 'session');
    const s1 = groups.find((g) => g.key === 's1');
    assert.ok(s1);
    assert.equal(s1.models.length, 2);
    // s1 used two models but is still a single session.
    assert.equal(s1.sessions, 1);
  });

  it('sums per-model requests back to the grand total', () => {
    const groups = store.byDimensionAndModel(ALL, 'session');
    const sum = groups.reduce(
      (acc, g) => acc + g.models.reduce((a, m) => a + m.requests, 0),
      0,
    );
    assert.equal(sum, store.totals(ALL).requests);
  });

  it('falls back to cwd when repository is null', () => {
    const rows = store.byRepo(ALL);
    assert.ok(rows.some((r) => r.key === '/w/scratch'));
    assert.ok(rows.some((r) => r.key === 'acme/api'));
  });

  it('filters by date at day granularity across mixed timestamp formats', () => {
    const jan = store.totals({ ...ALL, since: '2026-01-01', until: '2026-01-31' });
    assert.equal(jan.requests, 2, 'both January rows, including the ISO-format one');

    const feb = store.totals({ ...ALL, since: '2026-02-01' });
    assert.equal(feb.requests, 2);

    const exact = store.totals({ ...ALL, since: '2026-01-12', until: '2026-01-12' });
    assert.equal(exact.requests, 1);
  });

  it('filters by model case-insensitively', () => {
    const t = store.totals({ ...ALL, models: ['CLAUDE-OPUS-5'] });
    assert.equal(t.requests, 2);
  });

  it('filters by repo substring against repository or cwd', () => {
    assert.equal(store.totals({ ...ALL, repos: ['acme'] }).requests, 3);
    assert.equal(store.totals({ ...ALL, repos: ['scratch'] }).requests, 1);
  });

  it('reports emptiness for a window with no data', () => {
    assert.equal(store.isEmpty({ ...ALL, since: '2030-01-01' }), true);
    assert.equal(store.isEmpty(ALL), false);
  });

  it('buckets days into months', () => {
    const monthly = store.byDay(ALL, 'month');
    assert.deepEqual(
      monthly.map((r) => r.key),
      ['2026-01', '2026-02'],
    );
    assert.equal(monthly[0]!.requests, 2);
    assert.equal(monthly[1]!.requests, 2);
  });

  it('resists SQL injection through filter values', () => {
    const t = store.totals({ ...ALL, repos: ["'; DROP TABLE sessions; --"] });
    assert.equal(t.requests, 0);
    // The table must still exist afterwards.
    assert.equal(store.totals(ALL).requests, 4);
  });
});

describe('costing over the store', () => {
  it('prices each model slice at its own rate', () => {
    const { config } = loadPricing(null);
    const groups = store.byDimensionAndModel(ALL, 'session');
    const costed = costGroups(groups, config);
    const s1 = costed.find((r) => r.key === 's1');
    assert.ok(s1);

    // Expected: opus (15/75/1.5/18.75) + sonnet (3/15) on the s1 rows.
    const opus = 1 * 15 + 0.1 * 75 + 2 * 1.5 + 0.5 * 18.75;
    const sonnet = 0.5 * 3 + 0.05 * 15;
    assert.ok(Math.abs(s1.cost.total - (opus + sonnet)) < 1e-9);
    assert.equal(s1.cost.basis, 'tokens');
    assert.equal(s1.sessions, 1);
  });

  it('uses the AIU fallback for unknown models', () => {
    const { config } = loadPricing(null);
    const unknown = store.byModel(ALL).find((r) => r.model === 'totally-unknown-model');
    assert.ok(unknown);
    const cost = costAggregate(unknown, config);
    assert.equal(cost.basis, 'aiu');
    assert.ok(Math.abs(cost.total - 2 * config.usdPerAiu) < 1e-9);
  });

  it('totals tokens across all counters', () => {
    assert.equal(totalTokens(store.totals(ALL)), 1_710_000 + 151_000 + 2_000_000 + 500_000);
  });
});
