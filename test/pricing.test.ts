import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { fxRate, hasTokenRates, loadPricing, mergePricing, rateFor } from '../src/pricing/pricing.js';
import type { PricingConfig, UsageAggregate } from '../src/types.js';
import {
  addCost,
  avgPerRequest,
  cacheHitRatio,
  costAggregate,
  emptyAggregate,
  mergeAggregates,
  shareOfTotal,
  sumCosted,
  unpricedModels,
} from '../src/cost/calculator.js';

function agg(model: string, over: Partial<UsageAggregate> = {}): UsageAggregate {
  return { ...emptyAggregate(model, model), model, requests: 1, ...over };
}

describe('pricing config', () => {
  it('loads bundled defaults', () => {
    const { config, overridden, sources } = loadPricing(null);
    assert.equal(overridden, false, 'no user override expected in test env');
    assert.equal(sources.length, 1);
    assert.ok(config.models['claude-opus-5']);
    assert.equal(config.models['claude-opus-5']!.input, 15);
    assert.equal(config.fxRates!['USD'], 1);
  });

  it('deep-merges an override without dropping other models', () => {
    const { config } = loadPricing(null);
    const merged = mergePricing(config, {
      usdPerAiu: 0.25,
      models: { 'claude-opus-5': { input: 99 } },
    });
    assert.equal(merged.usdPerAiu, 0.25);
    assert.equal(merged.models['claude-opus-5']!.input, 99);
    // Untouched fields of the overridden model survive.
    assert.equal(merged.models['claude-opus-5']!.output, 75);
    // Other models survive.
    assert.equal(merged.models['claude-sonnet-5']!.input, 3);
    // The original is not mutated.
    assert.equal(config.models['claude-opus-5']!.input, 15);
  });

  it('reads a user override file from disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'copilot-stats-pricing-'));
    const file = join(dir, 'pricing.json');
    writeFileSync(file, JSON.stringify({ models: { 'claude-opus-5': { input: 1 } } }));
    try {
      const { config, overridden, sources } = loadPricing(file);
      assert.equal(overridden, true);
      assert.equal(sources.length, 2);
      assert.equal(config.models['claude-opus-5']!.input, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects an invalid override', () => {
    const { config } = loadPricing(null);
    assert.throws(() => mergePricing(config, { usdPerAiu: -1 }), /non-negative/);
    assert.throws(() => mergePricing(config, { models: { x: { input: 'free' } } }), /must be a non-negative number/);
  });

  it('throws for a missing explicit pricing file', () => {
    assert.throws(() => loadPricing('/definitely/not/here.json'), /not found/);
  });

  it('resolves model rates by prefix and case', () => {
    const { config } = loadPricing(null);
    assert.equal(rateFor(config, 'CLAUDE-OPUS-5')!.input, 15);
    assert.equal(rateFor(config, 'claude-opus-5-20260101')!.input, 15);
    assert.equal(rateFor(config, 'nope'), null);
    assert.equal(hasTokenRates(rateFor(config, 'nope')), false);
  });

  it('resolves fx rates and rejects unknown currencies', () => {
    const { config } = loadPricing(null);
    assert.equal(fxRate(config, 'usd'), 1);
    assert.equal(fxRate(config, 'EUR'), config.fxRates!['EUR']);
    assert.throws(() => fxRate(config, 'XYZ'), /Unknown currency/);
  });
});

describe('cost calculator', () => {
  const config: PricingConfig = {
    pricingVersion: 'test',
    updated: '2026-01-01',
    currency: 'USD',
    usdPerAiu: 0.1,
    seatPricePerMonth: 39,
    premiumRequestPrice: 0.04,
    fxRates: { USD: 1 },
    models: {
      alpha: { input: 10, output: 100, cacheRead: 1, cacheWrite: 20 },
      beta: { input: 1, output: 2 },
      gamma: { usdPerAiu: 0.5 },
    },
  };

  it('prices token usage per million', () => {
    const cost = costAggregate(
      agg('alpha', { input: 2_000_000, output: 100_000, cacheRead: 3_000_000, cacheWrite: 400_000 }),
      config,
    );
    assert.equal(cost.basis, 'tokens');
    assert.equal(cost.input, 20);
    assert.equal(cost.output, 10);
    assert.equal(cost.cacheRead, 3);
    assert.equal(cost.cacheWrite, 8);
    assert.equal(cost.total, 41);
  });

  it('computes cache savings against the full input rate', () => {
    const cost = costAggregate(agg('alpha', { cacheRead: 1_000_000 }), config);
    // Would have cost 10 at input rate, actually cost 1.
    assert.equal(cost.cacheSavings, 9);
  });

  it('does not double-bill reasoning tokens when no distinct rate exists', () => {
    const cost = costAggregate(agg('beta', { output: 1_000_000, reasoning: 1_000_000 }), config);
    assert.equal(cost.reasoning, 0);
    assert.equal(cost.total, 2);
  });

  it('falls back to cache-read at the input rate when unset', () => {
    const cost = costAggregate(agg('beta', { cacheRead: 1_000_000 }), config);
    assert.equal(cost.cacheRead, 1);
    assert.equal(cost.cacheSavings, 0);
  });

  it('uses the global AIU rate for unknown models', () => {
    const cost = costAggregate(agg('unknown', { nanoAiu: 5_000_000_000 }), config);
    assert.equal(cost.basis, 'aiu');
    assert.equal(cost.total, 0.5);
  });

  it('prefers a per-model AIU override', () => {
    const cost = costAggregate(agg('gamma', { nanoAiu: 2_000_000_000 }), config);
    assert.equal(cost.basis, 'aiu');
    assert.equal(cost.total, 1);
  });

  it('returns a zero cost when there is nothing to price', () => {
    const cost = costAggregate(agg('unknown'), config);
    assert.equal(cost.basis, 'none');
    assert.equal(cost.total, 0);
  });

  it('sums mixed-model groups by pricing each slice separately', () => {
    const rows = [
      { ...agg('alpha', { input: 1_000_000 }), cost: costAggregate(agg('alpha', { input: 1_000_000 }), config) },
      { ...agg('beta', { input: 1_000_000 }), cost: costAggregate(agg('beta', { input: 1_000_000 }), config) },
    ];
    const summed = sumCosted(rows, 'g', 'Group');
    assert.equal(summed.cost.total, 11);
    assert.equal(summed.requests, 2);
    assert.equal(summed.model, null, 'mixed-model groups have no single model');
  });

  it('keeps the model when a group has only one', () => {
    const row = { ...agg('alpha'), cost: costAggregate(agg('alpha'), config) };
    assert.equal(sumCosted([row], 'g', 'Group').model, 'alpha');
  });

  it('merges aggregates and tracks the date range', () => {
    const a = agg('alpha', { input: 10, firstSeen: '2026-01-05', lastSeen: '2026-01-05' });
    const b = agg('alpha', { input: 5, firstSeen: '2026-01-01', lastSeen: '2026-01-09' });
    const merged = mergeAggregates({ ...a }, b);
    assert.equal(merged.input, 15);
    assert.equal(merged.firstSeen, '2026-01-01');
    assert.equal(merged.lastSeen, '2026-01-09');
  });

  it('adds cost breakdowns', () => {
    const sum = addCost(costAggregate(agg('alpha', { input: 1_000_000 }), config), costAggregate(agg('unknown'), config));
    assert.equal(sum.total, 10);
    assert.equal(sum.basis, 'tokens');
  });

  it('identifies unpriced models', () => {
    assert.deepEqual(unpricedModels(['alpha', 'gamma', 'zzz'], config), ['gamma', 'zzz']);
  });

  it('computes derived statistics safely', () => {
    assert.equal(shareOfTotal(25, 100), 25);
    assert.equal(shareOfTotal(1, 0), 0, 'no division by zero');
    assert.equal(avgPerRequest(10, 4), 2.5);
    assert.equal(avgPerRequest(10, 0), 0);
    assert.equal(cacheHitRatio(agg('alpha', { input: 25, cacheRead: 75 })), 75);
    assert.equal(cacheHitRatio(agg('alpha')), 0);
  });
});
