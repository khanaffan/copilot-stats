import type {
  CostedAggregate,
  GlobalOptions,
  LocalReport,
  OrgReport,
  PricingConfig,
  UsageAggregate,
} from './types.js';
import type { GroupDimension, GroupedByModel, LocalStore, UsageFilter } from './data/localStore.js';
import { costRows, sumCosted, unpricedModels, partiallyPricedModels } from './cost/calculator.js';
import { parseSince, parseUntil } from './util/dates.js';
import { redactPath } from './render/table.js';

export function buildFilter(options: GlobalOptions): UsageFilter {
  return {
    since: parseSince(options.since),
    until: parseUntil(options.until),
    models: options.models,
    repos: options.repos,
  };
}

/**
 * Costs a multi-model grouping accurately by pricing each model slice at its
 * own rate before summing.
 */
export function costGroups(groups: GroupedByModel[], config: PricingConfig): CostedAggregate[] {
  return groups.map((group) => {
    const costedModels = costRows(group.models, config);
    const summed = sumCosted(costedModels, group.key, group.label);
    // Distinct-session counts cannot be summed across models without double
    // counting, so take the group-level value computed in SQL.
    summed.sessions = group.sessions;
    if (group.meta) summed.meta = { ...(summed.meta ?? {}), ...group.meta };
    return summed;
  });
}

function grouped(
  store: LocalStore,
  filter: UsageFilter,
  dim: GroupDimension,
  config: PricingConfig,
  bucket?: GlobalOptions['bucket'],
): CostedAggregate[] {
  return costGroups(store.byDimensionAndModel(filter, dim, bucket), config);
}

export function sortByCost(rows: CostedAggregate[]): CostedAggregate[] {
  return [...rows].sort((a, b) => b.cost.total - a.cost.total);
}

export function buildLocalReport(
  store: LocalStore,
  options: GlobalOptions,
  config: PricingConfig,
  pricingMeta: { version: string; sources: string[]; overridden: boolean },
  dbPath: string,
): LocalReport {
  const filter = buildFilter(options);

  const byModel = sortByCost(grouped(store, filter, 'model', config));
  const bySession = sortByCost(grouped(store, filter, 'session', config));
  const byRepo = sortByCost(grouped(store, filter, 'repo', config));
  const byInitiator = sortByCost(grouped(store, filter, 'initiator', config));
  const byDay = grouped(store, filter, 'day', config, options.bucket);

  const totals = sumCosted(byModel, 'total', 'Total');
  totals.sessions = store.sessionCount(filter);

  const distinctModels = store.distinctModels(filter);
  return {
    dbPath,
    window: { since: filter.since, until: filter.until },
    totals,
    byModel,
    bySession,
    byRepo,
    byDay,
    byInitiator,
    unpricedModels: unpricedModels(distinctModels, config),
    partiallyPricedModels: partiallyPricedModels(distinctModels, config),
    pricing: pricingMeta,
  };
}

function redactMeta(
  meta: Record<string, string | null> | undefined,
): Record<string, string | null> | undefined {
  if (!meta) return meta;
  const out = { ...meta };
  if (out.repository != null) out.repository = redactPath(out.repository);
  if (out.cwd != null) out.cwd = redactPath(out.cwd);
  if (out.branch != null) out.branch = redactPath(out.branch, 'branch');
  // Free-text session summaries routinely name repos, clients and features.
  if (out.summary != null) out.summary = redactPath(out.summary, 'summary');
  return out;
}

/** Redacts the label (and, when it mirrors an identifying key, the key too), plus meta. */
function redactRow<T extends CostedAggregate>(row: T, redactKey: boolean): T {
  const label = redactPath(row.label);
  return { ...row, key: redactKey ? label : row.key, label, meta: redactMeta(row.meta) };
}

/**
 * Hashes repository names, filesystem paths and branch names throughout a
 * report so it can be shared safely (e.g. via `--json` / `--csv` output).
 * Applied once here — upstream of every renderer — so table, JSON and CSV
 * output are consistently redacted rather than each format reimplementing it.
 */
export function redactReport(report: LocalReport): LocalReport {
  return {
    ...report,
    dbPath: redactPath(report.dbPath, 'path'),
    totals: { ...report.totals, meta: redactMeta(report.totals.meta) },
    // Model/day/initiator labels are not identifying (model name, date, initiator id);
    // only their meta could carry a repo/cwd/branch, so redact defensively there.
    byModel: report.byModel.map((r) => ({ ...r, meta: redactMeta(r.meta) })),
    byDay: report.byDay.map((r) => ({ ...r, meta: redactMeta(r.meta) })),
    byInitiator: report.byInitiator.map((r) => ({ ...r, meta: redactMeta(r.meta) })),
    // Session labels are derived from repo name / cwd basename — identifying.
    // The key is the internal session id (opaque), so it's left alone.
    bySession: report.bySession.map((r) => redactRow(r, false)),
    // Repo rows key *and* label on the raw repo path/name — both identifying.
    byRepo: report.byRepo.map((r) => redactRow(r, true)),
    // Pricing source paths are absolute and contain the OS username.
    pricing: { ...report.pricing, sources: report.pricing.sources.map((s) => redactPath(s, 'path')) },
  };
}

/**
 * Hashes the org name and any per-repository billing attribution so an org
 * report can be shared safely. Monetary figures, SKUs and dates are kept —
 * they are the point of the report and are not identifying on their own.
 */
export function redactOrgReport(report: OrgReport): OrgReport {
  return {
    ...report,
    org: redactPath(report.org, 'org'),
    usageItems: report.usageItems.map((item) => ({
      ...item,
      ...(item.organizationName != null ? { organizationName: redactPath(item.organizationName, 'org') } : {}),
      ...(item.repositoryName != null ? { repositoryName: redactPath(item.repositoryName) } : {}),
    })),
    warnings: report.warnings.map((w) => w.split(report.org).join(redactPath(report.org, 'org'))),
  };
}

export function topN<T>(rows: T[], n: number): T[] {
  if (!Number.isFinite(n)) return rows;
  return rows.slice(0, n);
}

export function isEmptyReport(report: LocalReport): boolean {
  return report.totals.requests === 0;
}

export type { UsageAggregate };
