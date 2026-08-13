import type { CostBreakdown, CostedAggregate, LocalReport, OrgReport } from '../types.js';

/** The display currency in effect for a run, plus its USD conversion rate. */
export interface CurrencyContext {
  code: string;
  rate: number;
}

export const USD: CurrencyContext = { code: 'USD', rate: 1 };

/**
 * Converting with plain multiplication leaves float noise (e.g. 1.23 * 0.92 =
 * 1.1315999999999999) that is invisible in a formatted table but leaks into
 * JSON/CSV output. Ten decimal places is far below any monetary significance
 * while removing the artefact.
 */
function convert(n: number, rate: number): number {
  return Math.round(n * rate * 1e10) / 1e10;
}

function convertCost(cost: CostBreakdown, rate: number): CostBreakdown {
  return {
    basis: cost.basis,
    input: convert(cost.input, rate),
    output: convert(cost.output, rate),
    cacheRead: convert(cost.cacheRead, rate),
    cacheWrite: convert(cost.cacheWrite, rate),
    reasoning: convert(cost.reasoning, rate),
    total: convert(cost.total, rate),
    cacheSavings: convert(cost.cacheSavings, rate),
  };
}

function convertAggregate(row: CostedAggregate, rate: number): CostedAggregate {
  return { ...row, cost: convertCost(row.cost, rate) };
}

/**
 * Restates every monetary figure in a local report in `currency`. Applied once,
 * upstream of the JSON/CSV renderers, so machine-readable output honours
 * `--currency` the same way the table renderer does.
 */
export function convertLocalReport(report: LocalReport, currency: CurrencyContext): LocalReport {
  const { rate } = currency;
  const stamped: LocalReport = { ...report, currency: { ...currency } };
  if (rate === 1) return stamped;
  return {
    ...stamped,
    totals: convertAggregate(report.totals, rate),
    byModel: report.byModel.map((r) => convertAggregate(r, rate)),
    bySession: report.bySession.map((r) => convertAggregate(r, rate)),
    byRepo: report.byRepo.map((r) => convertAggregate(r, rate)),
    byDay: report.byDay.map((r) => convertAggregate(r, rate)),
    byInitiator: report.byInitiator.map((r) => convertAggregate(r, rate)),
  };
}

/** Restates every monetary figure in an org report in `currency`. */
export function convertOrgReport(report: OrgReport, currency: CurrencyContext): OrgReport {
  const { rate } = currency;
  const stamped: OrgReport = { ...report, currency: { ...currency } };
  if (rate === 1) return stamped;
  return {
    ...stamped,
    seatCostEstimate:
      report.seatCostEstimate === null ? null : convert(report.seatCostEstimate, rate),
    usageItems: report.usageItems.map((item) => ({
      ...item,
      pricePerUnit: convert(item.pricePerUnit, rate),
      grossAmount: convert(item.grossAmount, rate),
      discountAmount: convert(item.discountAmount, rate),
      netAmount: convert(item.netAmount, rate),
    })),
    usageBySku: report.usageBySku.map((s) => ({
      ...s,
      gross: convert(s.gross, rate),
      discount: convert(s.discount, rate),
      net: convert(s.net, rate),
    })),
    usageTotals: {
      ...report.usageTotals,
      gross: convert(report.usageTotals.gross, rate),
      discount: convert(report.usageTotals.discount, rate),
      net: convert(report.usageTotals.net, rate),
    },
  };
}
