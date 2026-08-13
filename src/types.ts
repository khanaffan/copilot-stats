/**
 * 'mixed' applies to multi-model groupings (session/repo/day/total) that
 * combine at least one token-priced model with at least one AIU-estimated
 * one; the group total is then partly a real price and partly a guess, so
 * it is treated like 'aiu' for the `~` estimate marker.
 */
export type PricingBasis = 'tokens' | 'aiu' | 'mixed' | 'none';

/** Per-model rates. Token rates are USD per 1,000,000 tokens. */
export interface ModelPricing {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  /** Optional per-model override of the AIU fallback rate (USD per AIU). */
  usdPerAiu?: number;
}

export interface PricingConfig {
  pricingVersion: string;
  updated: string;
  currency: string;
  /** USD per 1 AIU, used when a model has no token rates. */
  usdPerAiu: number;
  /** Monthly USD price of one Copilot seat, used for org seat costing. */
  seatPricePerMonth: number;
  /** USD price of one premium request, used when billing data is unavailable. */
  premiumRequestPrice: number;
  /** Display-currency conversion rates, keyed by ISO code. USD is always 1. */
  fxRates?: Record<string, number>;
  models: Record<string, ModelPricing>;
}

export interface ResolvedPricing {
  config: PricingConfig;
  /** Where the effective config came from. */
  sources: string[];
  /** True when a user override file was merged in. */
  overridden: boolean;
  overridePath: string;
}

/** Raw token counters as stored by the Copilot CLI session store. */
export interface TokenCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

/** An aggregated slice of local usage, before costing. */
export interface UsageAggregate extends TokenCounts {
  /** Grouping key: model name, session id, repo, day bucket, etc. */
  key: string;
  /** Human-friendly label for the key. */
  label: string;
  /** Model name when the aggregate is single-model, else null. */
  model: string | null;
  requests: number;
  sessions: number;
  nanoAiu: number;
  /**
   * Sum of COALESCE(request_multiplier, 1) across the group — "billed request
   * units" as GitHub weights premium requests (e.g. 1 request at a 10x
   * multiplier counts as 10 units here). This is a distinct, informational
   * dimension: it is NOT applied to token cost, since token cost is already
   * computed directly from token counts and pricing rates.
   */
  billedUnits: number;
  durationMs: number;
  timeToFirstTokenMs: number;
  ttftSamples: number;
  firstSeen: string | null;
  lastSeen: string | null;
  /** Extra descriptive fields carried through for rendering. */
  meta?: Record<string, string | null>;
}

/** A costed slice of local usage. */
export interface CostedAggregate extends UsageAggregate {
  cost: CostBreakdown;
}

export interface CostBreakdown {
  basis: PricingBasis;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  /** USD that would have been spent had cache reads been billed at input rate. */
  cacheSavings: number;
}

export interface LocalReport {
  dbPath: string;
  window: { since: string | null; until: string | null };
  totals: CostedAggregate;
  byModel: CostedAggregate[];
  bySession: CostedAggregate[];
  byRepo: CostedAggregate[];
  byDay: CostedAggregate[];
  byInitiator: CostedAggregate[];
  unpricedModels: string[];
  /** Subset of unpricedModels that have a rates entry missing input/output; see PartiallyPricedModel. */
  partiallyPricedModels: Array<{ model: string; missing: string[] }>;
  pricing: { version: string; sources: string[]; overridden: boolean };
  /** Display currency the monetary figures are expressed in. Set by the renderers. */
  currency?: DisplayCurrency;
}

/** ISO code and USD conversion rate of the currency a report is expressed in. */
export interface DisplayCurrency {
  code: string;
  /** Multiplier applied to USD amounts. Always 1 for USD. */
  rate: number;
}

/* ---------- GitHub org billing ---------- */

export interface BillingUsageItem {
  date: string;
  product: string;
  sku: string;
  quantity: number;
  unitType: string;
  pricePerUnit: number;
  grossAmount: number;
  discountAmount: number;
  netAmount: number;
  organizationName?: string;
  repositoryName?: string;
}

export interface CopilotSeatBreakdown {
  total: number;
  added_this_cycle: number;
  pending_cancellation: number;
  pending_invitation: number;
  active_this_cycle: number;
  inactive_this_cycle: number;
}

export interface CopilotBilling {
  seat_breakdown: CopilotSeatBreakdown;
  seat_management_setting?: string;
  plan_type?: string;
  public_code_suggestions?: string;
  ide_chat?: string;
  platform_chat?: string;
  cli?: string;
}

export interface CopilotMetricsSummary {
  days: number;
  avgActiveUsers: number;
  avgEngagedUsers: number;
  peakActiveUsers: number;
  totalCodeSuggestions: number;
  totalCodeAcceptances: number;
  acceptanceRate: number | null;
  totalChats: number;
}

export interface OrgReport {
  org: string;
  window: { since: string | null; until: string | null };
  billing: CopilotBilling | null;
  seatCostEstimate: number | null;
  usageItems: BillingUsageItem[];
  usageBySku: Array<{
    sku: string;
    quantity: number;
    unitType: string;
    gross: number;
    discount: number;
    net: number;
  }>;
  usageTotals: { gross: number; discount: number; net: number; quantity: number };
  metrics: CopilotMetricsSummary | null;
  warnings: string[];
  /** Display currency the monetary figures are expressed in. Set by the renderers. */
  currency?: DisplayCurrency;
}

/* ---------- CLI options ---------- */

export type OutputFormat = 'table' | 'json' | 'csv';

export interface GlobalOptions {
  since: string | null;
  until: string | null;
  models: string[];
  repos: string[];
  orgs: string[];
  currency: string;
  format: OutputFormat;
  color: boolean;
  top: number;
  dbPath: string | null;
  pricingPath: string | null;
  token: string | null;
  redact: boolean;
  verbose: boolean;
  bucket: 'day' | 'week' | 'month';
}
