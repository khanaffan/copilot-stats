import type {
  CostBreakdown,
  CostedAggregate,
  ModelPricing,
  PricingConfig,
  UsageAggregate,
} from '../types.js';
import { hasTokenRates, missingRateKeys, rateFor } from '../pricing/pricing.js';

const PER_MILLION = 1_000_000;
const NANO_PER_AIU = 1_000_000_000;

export function emptyCost(): CostBreakdown {
  return {
    basis: 'none',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total: 0,
    cacheSavings: 0,
  };
}

function tokenCost(tokens: number, ratePerMillion: number | undefined): number {
  if (!tokens || typeof ratePerMillion !== 'number') return 0;
  return (tokens / PER_MILLION) * ratePerMillion;
}

/** Converts nano-AIU to AIU. */
export function aiu(nanoAiu: number): number {
  return nanoAiu / NANO_PER_AIU;
}

/**
 * Prices a single-model aggregate. Falls back to AIU-based pricing when the
 * model has no token rates configured.
 */
export function costAggregate(agg: UsageAggregate, config: PricingConfig): CostBreakdown {
  const rates: ModelPricing | null = agg.model ? rateFor(config, agg.model) : null;

  if (hasTokenRates(rates)) {
    const r = rates as ModelPricing;
    const input = tokenCost(agg.input, r.input);
    const output = tokenCost(agg.output, r.output);
    const cacheRead = tokenCost(agg.cacheRead, r.cacheRead ?? r.input);
    const cacheWrite = tokenCost(agg.cacheWrite, r.cacheWrite ?? r.input);
    // Reasoning tokens are normally already counted inside output tokens; only
    // bill them separately when an explicit reasoning rate is configured.
    const reasoning = typeof r.reasoning === 'number' && r.reasoning !== r.output
      ? tokenCost(agg.reasoning, r.reasoning)
      : 0;
    const total = input + output + cacheRead + cacheWrite + reasoning;
    const wouldHaveCost = tokenCost(agg.cacheRead, r.input);
    return {
      basis: 'tokens',
      input,
      output,
      cacheRead,
      cacheWrite,
      reasoning,
      total,
      cacheSavings: Math.max(0, wouldHaveCost - cacheRead),
    };
  }

  const perAiu = rates?.usdPerAiu ?? config.usdPerAiu;
  if (!agg.nanoAiu || !perAiu) return emptyCost();
  const total = aiu(agg.nanoAiu) * perAiu;
  return {
    basis: 'aiu',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    total,
    cacheSavings: 0,
  };
}

export function addCost(a: CostBreakdown, b: CostBreakdown): CostBreakdown {
  const basis: CostBreakdown['basis'] =
    a.basis === 'none'
      ? b.basis
      : b.basis === 'none' || b.basis === a.basis
        ? a.basis
        : 'mixed';
  return {
    basis,
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
    reasoning: a.reasoning + b.reasoning,
    total: a.total + b.total,
    cacheSavings: a.cacheSavings + b.cacheSavings,
  };
}

export function emptyAggregate(key: string, label: string): UsageAggregate {
  return {
    key,
    label,
    model: null,
    requests: 0,
    sessions: 0,
    nanoAiu: 0,
    billedUnits: 0,
    durationMs: 0,
    timeToFirstTokenMs: 0,
    ttftSamples: 0,
    firstSeen: null,
    lastSeen: null,
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  };
}

export function mergeAggregates(target: UsageAggregate, src: UsageAggregate): UsageAggregate {
  target.requests += src.requests;
  target.sessions += src.sessions;
  target.nanoAiu += src.nanoAiu;
  target.billedUnits += src.billedUnits;
  target.durationMs += src.durationMs;
  target.timeToFirstTokenMs += src.timeToFirstTokenMs;
  target.ttftSamples += src.ttftSamples;
  target.input += src.input;
  target.output += src.output;
  target.cacheRead += src.cacheRead;
  target.cacheWrite += src.cacheWrite;
  target.reasoning += src.reasoning;
  if (src.firstSeen && (!target.firstSeen || src.firstSeen < target.firstSeen)) {
    target.firstSeen = src.firstSeen;
  }
  if (src.lastSeen && (!target.lastSeen || src.lastSeen > target.lastSeen)) {
    target.lastSeen = src.lastSeen;
  }
  return target;
}

/** Costs each row independently; each row must be single-model to be token-priced. */
export function costRows(rows: UsageAggregate[], config: PricingConfig): CostedAggregate[] {
  return rows.map((row) => ({ ...row, cost: costAggregate(row, config) }));
}

/**
 * Costs a multi-model grouping (session, repo, day, ...) by distributing the
 * per-model costs of `byModelRows` across the grouping. Because per-group,
 * per-model detail is required for accuracy, callers pass the already-costed
 * per-model rows for that group.
 */
export function sumCosted(rows: CostedAggregate[], key: string, label: string): CostedAggregate {
  const agg = emptyAggregate(key, label);
  let cost = emptyCost();
  const models = new Set<string>();
  for (const row of rows) {
    mergeAggregates(agg, row);
    cost = addCost(cost, row.cost);
    if (row.model) models.add(row.model);
  }
  agg.model = models.size === 1 ? [...models][0]! : null;
  return { ...agg, cost };
}

/** Models present in the data that have no token rates configured. */
export function unpricedModels(models: string[], config: PricingConfig): string[] {
  return models.filter((m) => !hasTokenRates(rateFor(config, m))).sort();
}

/** A model with *some* rate keys configured, but not enough to be token-priced. */
export interface PartiallyPricedModel {
  model: string;
  missing: Array<keyof ModelPricing>;
}

/**
 * Models that have a rates entry with at least one key set, but are missing
 * `input` and/or `output` — the common override mistake (e.g. `{ input: 3 }`
 * alone) that would otherwise bill the rest of that model's usage at $0
 * without any warning. These are a subset of `unpricedModels` above; this
 * list exists purely to name the specific missing keys for the user.
 */
export function partiallyPricedModels(models: string[], config: PricingConfig): PartiallyPricedModel[] {
  const out: PartiallyPricedModel[] = [];
  for (const m of models) {
    const rates = rateFor(config, m);
    if (!rates || hasTokenRates(rates) || Object.keys(rates).length === 0) continue;
    out.push({ model: m, missing: missingRateKeys(rates) });
  }
  return out.sort((a, b) => a.model.localeCompare(b.model));
}

export function shareOfTotal(part: number, total: number): number {
  if (!total) return 0;
  return (part / total) * 100;
}

export function avgPerRequest(total: number, requests: number): number {
  if (!requests) return 0;
  return total / requests;
}

export function cacheHitRatio(agg: UsageAggregate): number {
  const denominator = agg.input + agg.cacheRead;
  if (!denominator) return 0;
  return (agg.cacheRead / denominator) * 100;
}

export function totalTokens(agg: UsageAggregate): number {
  return agg.input + agg.output + agg.cacheRead + agg.cacheWrite;
}
