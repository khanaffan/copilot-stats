import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createFixtureDb, openLocalStore, type LocalStore, type UsageFilter } from '../src/data/localStore.js';
import { loadPricing, mergePricing, hasTokenRates, rateFor, missingRateKeys } from '../src/pricing/pricing.js';
import { costGroups } from '../src/report.js';
import { addCost, costAggregate, emptyAggregate, partiallyPricedModels, unpricedModels } from '../src/cost/calculator.js';
import { parseSince, parseUntil } from '../src/util/dates.js';
import { truncate } from '../src/render/table.js';
import { toCsv } from '../src/render/csv.js';
import type { PricingConfig, UsageAggregate } from '../src/types.js';

const ALL: UsageFilter = { since: null, until: null, models: [], repos: [] };

/* ---------- Bug 1: SUM(total_nano_aiu) overflow ---------- */

describe('bug 1: bigint overflow in AGG_SELECT sums', () => {
  let dir: string;
  let dbPath: string;
  let store: LocalStore;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'copilot-stats-bigint-'));
    dbPath = join(dir, 'fixture.db');
    // 500 rows * 5.3e13 nanoAiu each sums to ~2.65e16, well above
    // Number.MAX_SAFE_INTEGER (~9.007e15). Before the fix, this SUM threw
    // "Value is too large to be represented as a JavaScript number" from
    // node:sqlite's get()/all() and totals() (used by every report method)
    // would fail outright.
    const events = Array.from({ length: 500 }, (_, i) => ({
      sessionId: 's1',
      model: 'claude-opus-5',
      inputTokens: 100,
      outputTokens: 10,
      totalNanoAiu: 53_000_000_000_000,
      createdAt: '2026-01-01 00:00:00',
      turnIndex: i,
    }));
    createFixtureDb(dbPath, {
      sessions: [{ id: 's1' }],
      events,
    });
    store = openLocalStore({ dbPath });
  });

  after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not throw and returns the exact-enough summed nanoAiu', () => {
    assert.doesNotThrow(() => store.totals(ALL));
    const t = store.totals(ALL);
    assert.equal(t.requests, 500);
    assert.equal(t.nanoAiu, 500 * 53_000_000_000_000);
    assert.ok(t.nanoAiu > Number.MAX_SAFE_INTEGER, 'the whole point is to exceed MAX_SAFE_INTEGER');
  });

  it('byModel / byDimensionAndModel also survive the overflow', () => {
    assert.doesNotThrow(() => store.byModel(ALL));
    assert.doesNotThrow(() => store.byDimensionAndModel(ALL, 'session'));
    const [m] = store.byModel(ALL);
    assert.equal(m!.nanoAiu, 500 * 53_000_000_000_000);
  });
});

/* ---------- Bug 2: request_multiplier billed units ---------- */

describe('bug 2: request_multiplier aggregated as billedUnits, not silently dropped', () => {
  let dir: string;
  let dbPath: string;
  let store: LocalStore;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'copilot-stats-mult-'));
    dbPath = join(dir, 'fixture.db');
    createFixtureDb(dbPath, {
      sessions: [{ id: 's1' }],
      events: [
        { sessionId: 's1', model: 'm', requestMultiplier: 1, createdAt: '2026-01-01 00:00:00' },
        { sessionId: 's1', model: 'm', requestMultiplier: 1, createdAt: '2026-01-01 00:00:00' },
        { sessionId: 's1', model: 'm', requestMultiplier: null, createdAt: '2026-01-01 00:00:00' },
        { sessionId: 's1', model: 'm', requestMultiplier: 10, createdAt: '2026-01-01 00:00:00' },
      ],
    });
    store = openLocalStore({ dbPath });
  });

  after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('sums COALESCE(request_multiplier, 1) instead of averaging it', () => {
    const t = store.totals(ALL);
    // 1 + 1 + 1 (null coalesced) + 10 = 13, not AVG = 3.25.
    assert.equal(t.billedUnits, 13);
    assert.equal(t.requests, 4);
  });

  it('survives costGroups/sumCosted without being dropped from the aggregate', () => {
    const { config } = loadPricing(null);
    const groups = store.byDimensionAndModel(ALL, 'model');
    const costed = costGroups(groups, config);
    const total = costed.reduce((a, r) => a + r.billedUnits, 0);
    assert.equal(total, 13);
  });

  it('is a first-class numeric field, not a stringly-typed meta entry', () => {
    const t = store.totals(ALL);
    assert.equal(typeof t.billedUnits, 'number');
    assert.equal(t.meta?.requestMultiplier, undefined);
  });
});

/* ---------- Bug 3: mixed cost basis ---------- */

describe('bug 3: cost.basis reports "mixed" for groups combining tokens + aiu', () => {
  it('addCost returns "mixed" when combining a tokens-priced and an aiu-priced breakdown', () => {
    const tokensCost = { basis: 'tokens' as const, input: 1, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 1, cacheSavings: 0 };
    const aiuCost = { basis: 'aiu' as const, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 2, cacheSavings: 0 };
    const combined = addCost(tokensCost, aiuCost);
    assert.equal(combined.basis, 'mixed');
  });

  it('a session mixing a priced and an unpriced model reports "mixed", not "tokens"', () => {
    const dir = mkdtempSync(join(tmpdir(), 'copilot-stats-mixed-'));
    const dbPath = join(dir, 'fixture.db');
    createFixtureDb(dbPath, {
      sessions: [{ id: 's1' }],
      events: [
        { sessionId: 's1', model: 'claude-opus-5', inputTokens: 1000, outputTokens: 100, createdAt: '2026-01-01 00:00:00' },
        { sessionId: 's1', model: 'totally-unknown-model', totalNanoAiu: 1_000_000_000, createdAt: '2026-01-01 00:00:00' },
      ],
    });
    const store = openLocalStore({ dbPath });
    try {
      const { config } = loadPricing(null);
      const groups = store.byDimensionAndModel(ALL, 'session');
      const [session] = costGroups(groups, config);
      assert.equal(session!.cost.basis, 'mixed');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* ---------- Bug 4: partially-configured models ---------- */

describe('bug 4: partially-configured models do not silently price missing classes at $0', () => {
  it('hasTokenRates requires both input and output', () => {
    assert.equal(hasTokenRates({ input: 3 }), false);
    assert.equal(hasTokenRates({ output: 3 }), false);
    assert.equal(hasTokenRates({ input: 3, output: 5 }), true);
  });

  it('an input-only override falls back to AIU instead of billing output at $0', () => {
    const { config } = loadPricing(null);
    const merged: PricingConfig = mergePricing(config, { models: { 'new-model-x': { input: 3 } } });
    const agg: UsageAggregate = {
      ...emptyAggregate('new-model-x', 'new-model-x'),
      model: 'new-model-x',
      requests: 1,
      input: 1_000_000,
      output: 1_000_000, // would be billed at $0 under the old OR-based hasTokenRates
      nanoAiu: 1_000_000_000,
    };
    const cost = costAggregate(agg, merged);
    assert.equal(cost.basis, 'aiu');
    assert.ok(cost.total > 0, 'should still get a nonzero cost via the AIU fallback');
  });

  it('flags the model as unpriced (not silently treated as fully priced)', () => {
    const { config } = loadPricing(null);
    const merged: PricingConfig = mergePricing(config, { models: { 'new-model-x': { input: 3 } } });
    assert.ok(unpricedModels(['new-model-x'], merged).includes('new-model-x'));
  });

  it('names the specific missing rate keys for a partially-configured model', () => {
    const { config } = loadPricing(null);
    const merged: PricingConfig = mergePricing(config, { models: { 'new-model-x': { input: 3 } } });
    const rates = rateFor(merged, 'new-model-x');
    assert.deepEqual(missingRateKeys(rates), ['output']);
    const partial = partiallyPricedModels(['new-model-x'], merged);
    assert.equal(partial.length, 1);
    assert.equal(partial[0]!.model, 'new-model-x');
    assert.deepEqual(partial[0]!.missing, ['output']);
  });

  it('a model with no config at all is unpriced but not "partially priced"', () => {
    const { config } = loadPricing(null);
    assert.ok(unpricedModels(['totally-unconfigured'], config).includes('totally-unconfigured'));
    assert.equal(partiallyPricedModels(['totally-unconfigured'], config).length, 0);
  });
});

/* ---------- Bug 5: 6m/1y relative window month-end drift ---------- */

describe('bug 5: relative month/year windows clamp to the last valid day', () => {
  it('Aug 31 - 6 months lands in February, not drifting into March', () => {
    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) {
          super(RealDate.UTC(2026, 7, 31)); // 2026-08-31 (month is 0-based)
        } else {
          // @ts-expect-error - passthrough for the strict/explicit-args constructor forms
          super(...args);
        }
      }
      static override now(): number {
        return RealDate.UTC(2026, 7, 31);
      }
    }
    // @ts-expect-error - stubbing the global Date constructor for this test only
    global.Date = FixedDate;
    try {
      const result = parseSince('6m');
      assert.equal(result, '2026-02-28');
    } finally {
      global.Date = RealDate;
    }
  });

  it('Feb 29 (leap day) - 1 year lands on Feb 28, not March 1', () => {
    const RealDate = Date;
    class FixedDate extends RealDate {
      constructor(...args: unknown[]) {
        if (args.length === 0) {
          super(RealDate.UTC(2028, 1, 29)); // 2028-02-29 (2028 is a leap year)
        } else {
          // @ts-expect-error - passthrough for the strict/explicit-args constructor forms
          super(...args);
        }
      }
      static override now(): number {
        return RealDate.UTC(2028, 1, 29);
      }
    }
    // @ts-expect-error - stubbing the global Date constructor for this test only
    global.Date = FixedDate;
    try {
      const result = parseSince('1y');
      assert.equal(result, '2027-02-28');
    } finally {
      global.Date = RealDate;
    }
  });

  it('handles 30-day and 31-day month targets correctly via explicit dates', () => {
    // Directly exercise via until/since arithmetic isn't easily mockable per-case,
    // so this asserts the underlying clamp logic through the public API using
    // "today" substitution is covered above; here we sanity-check strict parsing
    // still works for exact YYYY-MM-DD inputs unaffected by the relative-date fix.
    assert.equal(parseUntil('2026-03-31'), '2026-03-31');
    assert.equal(parseSince('2026-04-30'), '2026-04-30');
  });
});

/* ---------- Bug 6: minor issues ---------- */

describe('bug 6: truncate is code-point aware (no split surrogate pairs)', () => {
  it('does not split an emoji (surrogate pair) in half', () => {
    const s = 'a😀b'; // 😀 is a surrogate pair (2 UTF-16 code units, 1 code point)
    const result = truncate(s, 2);
    // Must not contain a lone surrogate.
    for (const ch of result) {
      const code = ch.codePointAt(0)!;
      assert.ok(!(code >= 0xd800 && code <= 0xdfff), `lone surrogate found in ${JSON.stringify(result)}`);
    }
  });

  it('still truncates plain ASCII normally', () => {
    assert.equal(truncate('hello world', 5), 'hell…');
  });
});

describe('bug 6: CSV header is a union of keys across all rows', () => {
  it('does not drop a key missing from the first row', () => {
    const rows = [{ a: 1 }, { a: 2, b: 'x' }];
    const csv = toCsv(rows);
    const [header, , row2] = csv.split('\n');
    assert.equal(header, 'a,b');
    assert.equal(row2, '2,x');
  });
});
