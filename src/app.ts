import type { GlobalOptions, LocalReport, OrgReport } from './types.js';
import { HELP_TEXT, parseArgs, UsageError, type CommandName } from './args.js';
import { availableCurrencies, fxRate, initUserPricing, loadPricing } from './pricing/pricing.js';
import { defaultDbPath, openLocalStore, type LocalStore } from './data/localStore.js';
import {
  buildFilter,
  buildLocalReport,
  redactOrgReport,
  redactReport,
  sortByCost,
  topN,
} from './report.js';
import { GitHubApi, buildOrgReport } from './data/githubApi.js';
import { resolveToken } from './data/auth.js';
import { aggregatesToCsvRows, toCsv } from './render/csv.js';
import { convertLocalReport, convertOrgReport, type CurrencyContext } from './render/currency.js';
import { jsonEnvelope, renderJson } from './render/json.js';
import {
  formatUsd,
  renderDailyTable,
  renderError,
  renderInitiatorTable,
  renderModelTable,
  renderNote,
  renderOrgReport,
  renderPricingTable,
  renderRepoTable,
  renderSessionTable,
  renderSummaryHeader,
  renderWarning,
  shouldUseColor,
  type RenderOptions,
} from './render/table.js';

export const VERSION = '0.1.0';

interface Context {
  options: GlobalOptions;
  render: RenderOptions;
  currency: CurrencyContext;
  pricing: ReturnType<typeof loadPricing>;
  out: (s: string) => void;
}

/**
 * Table renderers convert to the display currency at format time (see
 * formatUsd), so only the machine-readable formats need the values themselves
 * restated — otherwise JSON/CSV would silently emit USD under a `--currency`
 * label, and the table would double-convert.
 */
function forExport(ctx: Context, report: LocalReport): LocalReport {
  return convertLocalReport(report, ctx.currency);
}

function orgsForExport(ctx: Context, reports: OrgReport[]): OrgReport[] {
  return reports.map((r) => convertOrgReport(r, ctx.currency));
}

function csvRows(ctx: Context, rows: LocalReport['byModel']): string {
  return toCsv(aggregatesToCsvRows(rows, ctx.currency.code));
}

function pricingMeta(ctx: Context): LocalReport['pricing'] {
  return {
    version: ctx.pricing.config.pricingVersion,
    sources: ctx.pricing.sources,
    overridden: ctx.pricing.overridden,
  };
}

function withStore<T>(ctx: Context, fn: (store: LocalStore, dbPath: string) => T): T {
  const dbPath = ctx.options.dbPath ?? defaultDbPath();
  const store = openLocalStore({ dbPath });
  try {
    return fn(store, dbPath);
  } finally {
    store.close();
  }
}

function localReport(ctx: Context): LocalReport {
  const report = withStore(ctx, (store, dbPath) =>
    buildLocalReport(store, ctx.options, ctx.pricing.config, pricingMeta(ctx), dbPath),
  );
  // Redact once, upstream of every renderer, so table/json/csv output stays consistent.
  return ctx.options.redact ? redactReport(report) : report;
}

function emptyNote(ctx: Context, report: LocalReport): string {
  const { since, until } = report.window;
  const window = since || until ? ` for ${since ?? 'the beginning'} → ${until ?? 'now'}` : '';
  return renderNote(
    `No Copilot usage found${window} in ${report.dbPath}.` +
      (ctx.options.models.length || ctx.options.repos.length
        ? ' Try relaxing --model / --repo filters.'
        : ''),
    ctx.render,
  );
}

/** Emits a table-mode section, or the equivalent JSON/CSV payload. */
function emitAggregates(
  ctx: Context,
  kind: string,
  report: LocalReport,
  rows: LocalReport['byModel'],
  table: (rows: LocalReport['byModel'], opts: RenderOptions) => string,
): void {
  if (ctx.options.format === 'json') {
    const limited = topN(rows, ctx.options.top);
    const converted = forExport(ctx, { ...report, byModel: limited });
    ctx.out(
      renderJson(
        jsonEnvelope(kind, {
          window: report.window,
          currency: converted.currency,
          totals: converted.totals,
          rows: converted.byModel,
        }),
      ),
    );
    return;
  }
  if (ctx.options.format === 'csv') {
    ctx.out(csvRows(ctx, forExport(ctx, { ...report, byModel: topN(rows, ctx.options.top) }).byModel));
    return;
  }
  if (!rows.length) {
    ctx.out(emptyNote(ctx, report));
    return;
  }
  // Table renderers apply `opts.top` themselves so percentages stay relative
  // to the complete result set.
  ctx.out(table(rows, ctx.render));
}

function unpricedWarning(ctx: Context, report: LocalReport): void {
  if (ctx.options.format !== 'table') return;
  if (report.unpricedModels.length > 0) {
    ctx.out(
      renderWarning(
        `No token pricing for: ${report.unpricedModels.join(', ')} — costed via the AIU fallback ` +
          `rate ($${ctx.pricing.config.usdPerAiu}/AIU). Add rates in ${ctx.pricing.overridePath}.`,
        ctx.render,
      ),
    );
  }
  if (report.partiallyPricedModels.length > 0) {
    const detail = report.partiallyPricedModels
      .map((p) => `${p.model} (missing: ${p.missing.join(', ')})`)
      .join(', ');
    ctx.out(
      renderWarning(
        `Partially priced models: ${detail} — a pricing override sets some but not all of ` +
          `input/output, so these fell back to the AIU rate above rather than pricing at $0. ` +
          `Add the missing rates in ${ctx.pricing.overridePath}.`,
        ctx.render,
      ),
    );
  }
}

/* ------------------------------ commands ------------------------------ */

function cmdLocal(ctx: Context): void {
  const report = localReport(ctx);

  if (ctx.options.format === 'json') {
    ctx.out(renderJson(jsonEnvelope('local', forExport(ctx, report))));
    return;
  }
  if (ctx.options.format === 'csv') {
    ctx.out(csvRows(ctx, topN(forExport(ctx, report).byModel, ctx.options.top)));
    return;
  }

  if (!report.totals.requests) {
    ctx.out(emptyNote(ctx, report));
    return;
  }

  ctx.out(renderSummaryHeader(report, ctx.render));
  ctx.out('');
  ctx.out(renderModelTable(report.byModel, ctx.render));

  if (report.byRepo.length > 1) {
    ctx.out('');
    ctx.out(renderRepoTable(report.byRepo, { ...ctx.render, top: Math.min(ctx.options.top, 10) }));
  }
  if (report.bySession.length) {
    ctx.out('');
    ctx.out(renderSessionTable(report.bySession, { ...ctx.render, top: Math.min(ctx.options.top, 10) }));
  }
  if (report.byDay.length > 1) {
    ctx.out('');
    ctx.out(
      renderDailyTable(report.byDay.slice(-30), { ...ctx.render, top: Number.POSITIVE_INFINITY }),
    );
  }
  if (report.byInitiator.length > 1) {
    ctx.out('');
    ctx.out(renderInitiatorTable(report.byInitiator, ctx.render));
  }
  unpricedWarning(ctx, report);
}

function cmdModels(ctx: Context): void {
  const report = localReport(ctx);
  emitAggregates(ctx, 'models', report, report.byModel, renderModelTable);
  unpricedWarning(ctx, report);
}

function cmdSessions(ctx: Context): void {
  const report = localReport(ctx);
  emitAggregates(ctx, 'sessions', report, report.bySession, renderSessionTable);
}

function cmdRepos(ctx: Context): void {
  const report = localReport(ctx);
  emitAggregates(ctx, 'repos', report, report.byRepo, renderRepoTable);
}

function cmdDaily(ctx: Context): void {
  const report = localReport(ctx);
  const rows = report.byDay;
  if (ctx.options.format === 'json') {
    const converted = forExport(ctx, report);
    ctx.out(
      renderJson(
        jsonEnvelope('daily', {
          window: report.window,
          bucket: ctx.options.bucket,
          currency: converted.currency,
          rows: converted.byDay,
        }),
      ),
    );
    return;
  }
  if (ctx.options.format === 'csv') {
    ctx.out(csvRows(ctx, forExport(ctx, report).byDay));
    return;
  }
  if (!rows.length) {
    ctx.out(emptyNote(ctx, report));
    return;
  }
  const limited = Number.isFinite(ctx.options.top) ? rows.slice(-ctx.options.top) : rows;
  ctx.out(renderDailyTable(limited, ctx.render));
}

async function resolveOrgs(ctx: Context, api: GitHubApi): Promise<string[]> {
  if (ctx.options.orgs.length) return ctx.options.orgs;
  try {
    return await api.getUserOrgs();
  } catch (err) {
    throw new Error(
      `Could not list your organizations (${(err as Error).message}). Pass --org <name> explicitly.`,
    );
  }
}

async function orgReports(ctx: Context): Promise<OrgReport[]> {
  const resolved = await resolveToken(ctx.options.token);
  if (!resolved) {
    throw new Error(
      'No GitHub token found. Pass --token, set GITHUB_TOKEN or GH_TOKEN, or run `gh auth login`.',
    );
  }
  if (ctx.options.verbose) {
    process.stderr.write(`token source: ${resolved.source}\n`);
  }

  const api = new GitHubApi({ token: resolved.token, verbose: ctx.options.verbose });
  const orgs = await resolveOrgs(ctx, api);
  const filter = buildFilter(ctx.options);

  const reports: OrgReport[] = [];
  for (const org of orgs) {
    reports.push(
      await buildOrgReport(api, org, {
        since: filter.since,
        until: filter.until,
        seatPricePerMonth: ctx.pricing.config.seatPricePerMonth,
        premiumRequestPrice: ctx.pricing.config.premiumRequestPrice,
      }),
    );
  }
  return ctx.options.redact ? reports.map(redactOrgReport) : reports;
}

async function cmdOrg(ctx: Context): Promise<void> {
  const reports = await orgReports(ctx);

  if (ctx.options.format === 'json') {
    ctx.out(renderJson(jsonEnvelope('org', orgsForExport(ctx, reports))));
    return;
  }
  if (ctx.options.format === 'csv') {
    const rows = orgsForExport(ctx, reports).flatMap((r) =>
      r.usageBySku.map((s) => ({
        org: r.org,
        sku: s.sku,
        quantity: s.quantity,
        unitType: s.unitType,
        currency: ctx.currency.code,
        gross: s.gross,
        discount: s.discount,
        net: s.net,
      })),
    );
    ctx.out(toCsv(rows, ['org', 'sku', 'quantity', 'unitType', 'currency', 'gross', 'discount', 'net']));
    return;
  }

  reports.forEach((report, i) => {
    if (i > 0) ctx.out('');
    ctx.out(renderOrgReport(report, ctx.render));
  });
}

async function cmdAll(ctx: Context): Promise<void> {
  const report = localReport(ctx);

  let orgs: OrgReport[] = [];
  let orgError: string | null = null;
  try {
    orgs = await orgReports(ctx);
  } catch (err) {
    orgError = (err as Error).message;
  }

  if (ctx.options.format === 'json') {
    ctx.out(
      renderJson(
        jsonEnvelope('all', {
          local: forExport(ctx, report),
          orgs: orgsForExport(ctx, orgs),
          orgError,
        }),
      ),
    );
    return;
  }
  if (ctx.options.format === 'csv') {
    ctx.out(csvRows(ctx, topN(forExport(ctx, report).byModel, ctx.options.top)));
    return;
  }

  if (report.totals.requests) {
    ctx.out(renderSummaryHeader(report, ctx.render));
    ctx.out('');
    ctx.out(renderModelTable(report.byModel, ctx.render));
  } else {
    ctx.out(emptyNote(ctx, report));
  }
  unpricedWarning(ctx, report);

  ctx.out('');
  if (orgError) {
    // Org data is optional: never fail the whole run because billing is unavailable.
    ctx.out(renderWarning(`Org billing unavailable: ${orgError}`, ctx.render));
  } else {
    orgs.forEach((org, i) => {
      if (i > 0) ctx.out('');
      ctx.out(renderOrgReport(org, ctx.render));
    });
  }

  // orgNet mixes a monthly seat cost estimate with a usage-window billing total; it is not
  // a single coherent "spend" figure, so the note below spells out what's being added.
  const orgNet = orgs.reduce((sum, o) => sum + o.usageTotals.net + (o.seatCostEstimate ?? 0), 0);
  if (orgNet > 0 || report.totals.cost.total > 0) {
    ctx.out('');
    const { currency, fxRate: rate } = ctx.render;
    ctx.out(
      renderNote(
        `Combined (local token estimate + org premium-request billing + org monthly seat estimate) = ` +
          `${formatUsd(report.totals.cost.total + orgNet, currency, rate)} ` +
          `(local estimated ${formatUsd(report.totals.cost.total, currency, rate)}, ` +
          `org billed/estimated ${formatUsd(orgNet, currency, rate)})`,
        ctx.render,
      ),
    );
  }
}

function cmdPricing(ctx: Context, rest: string[]): void {
  if (rest[0] === 'init') {
    const { path, created } = initUserPricing(rest.includes('--force'));
    ctx.out(
      created
        ? renderNote(`Created pricing override at ${path}`, ctx.render)
        : renderWarning(`Pricing override already exists at ${path} (use --force to overwrite)`, ctx.render),
    );
    return;
  }

  if (ctx.options.format === 'json') {
    ctx.out(
      renderJson(
        jsonEnvelope('pricing', {
          config: ctx.pricing.config,
          sources: ctx.pricing.sources,
          overridden: ctx.pricing.overridden,
          currency: { ...ctx.currency },
          availableCurrencies: availableCurrencies(ctx.pricing.config),
        }),
      ),
    );
    return;
  }
  if (ctx.options.format === 'csv') {
    const rows = Object.entries(ctx.pricing.config.models).map(([model, p]) => ({
      model,
      input: p.input ?? '',
      output: p.output ?? '',
      cacheRead: p.cacheRead ?? '',
      cacheWrite: p.cacheWrite ?? '',
      reasoning: p.reasoning ?? '',
    }));
    ctx.out(toCsv(rows, ['model', 'input', 'output', 'cacheRead', 'cacheWrite', 'reasoning']));
    return;
  }
  ctx.out(
    renderPricingTable(ctx.pricing.config, ctx.pricing.sources, ctx.pricing.overridden, ctx.render),
  );
}

/* ------------------------------ entrypoint ------------------------------ */

export async function run(argv: string[], out: (s: string) => void = console.log): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`${(err as Error).message}\n\nRun \`copilot-stats help\` for usage.\n`);
      return 2;
    }
    throw err;
  }

  const { command, options, rest } = parsed;

  if (command === 'help') {
    out(HELP_TEXT);
    return 0;
  }
  if (command === 'version') {
    out(VERSION);
    return 0;
  }

  const color = shouldUseColor(options.color) && options.format === 'table';

  try {
    const pricing = loadPricing(options.pricingPath);
    const currency: CurrencyContext = {
      code: options.currency,
      rate: fxRate(pricing.config, options.currency),
    };
    const ctx: Context = {
      options,
      pricing,
      currency,
      render: {
        color,
        top: options.top,
        currency: currency.code,
        fxRate: currency.rate,
        redact: options.redact,
      },
      out,
    };

    const dispatch: Record<Exclude<CommandName, 'help' | 'version'>, () => void | Promise<void>> = {
      local: () => cmdLocal(ctx),
      models: () => cmdModels(ctx),
      sessions: () => cmdSessions(ctx),
      repos: () => cmdRepos(ctx),
      daily: () => cmdDaily(ctx),
      org: () => cmdOrg(ctx),
      all: () => cmdAll(ctx),
      pricing: () => cmdPricing(ctx, rest),
    };

    await dispatch[command]();
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${renderError(message, { color, top: 0, currency: 'USD', fxRate: 1, redact: false })}\n`);
    if (options.verbose && err instanceof Error && err.stack) {
      process.stderr.write(`${err.stack}\n`);
    }
    return 1;
  }
}

export { sortByCost };
