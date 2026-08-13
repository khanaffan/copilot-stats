import { createHash } from 'node:crypto';
import type { CostedAggregate, LocalReport, OrgReport, PricingConfig } from '../types.js';

/* ------------------------------------------------------------------ */
/* Colors / ANSI                                                        */
/* ------------------------------------------------------------------ */

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

export function shouldUseColor(flag: boolean): boolean {
  if (!flag) return false;
  if (process.env.NO_COLOR !== undefined) return false;
  if (process.env.TERM === 'dumb') return false;
  if (!process.stdout.isTTY) return false;
  return true;
}

function wrap(code: string): (s: string, enabled: boolean) => string {
  return (s: string, enabled: boolean) => (enabled ? `\x1b[${code}m${s}\x1b[0m` : s);
}

export const bold = wrap('1');
export const dim = wrap('2');
export const green = wrap('32');
export const yellow = wrap('33');
export const red = wrap('31');
export const cyan = wrap('36');
export const magenta = wrap('35');
export const gray = wrap('90');

/* ------------------------------------------------------------------ */
/* Formatters                                                          */
/* ------------------------------------------------------------------ */

const CURRENCY_SYMBOLS: Record<string, string> = {
  USD: '$',
  EUR: '€',
  GBP: '£',
  JPY: '¥',
};

export function formatUsd(n: number, currency = 'USD', fxRate = 1): string {
  const converted = n * fxRate;
  const neg = converted < 0;
  const abs = Math.abs(converted);
  const dp = abs !== 0 && abs < 0.01 ? 4 : 2;
  const body = abs.toLocaleString('en-US', {
    minimumFractionDigits: dp,
    maximumFractionDigits: dp,
  });
  const symbol = CURRENCY_SYMBOLS[currency];
  const prefix = symbol ? symbol : `${currency} `;
  return `${neg ? '-' : ''}${prefix}${body}`;
}

export function formatNumber(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function formatCompact(n: number): string {
  const neg = n < 0;
  const abs = Math.abs(n);
  let out: string;
  if (abs >= 1e9) out = `${(abs / 1e9).toFixed(1)}B`;
  else if (abs >= 1e6) out = `${(abs / 1e6).toFixed(1)}M`;
  else if (abs >= 1e3) out = `${(abs / 1e3).toFixed(1)}K`;
  else out = `${Math.round(abs)}`;
  return neg ? `-${out}` : out;
}

export function formatPercent(n: number, dp = 1): string {
  return `${(n * 100).toFixed(dp)}%`;
}

export function formatAiu(nanoAiu: number): string {
  return formatCompact(nanoAiu / 1e9);
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) return `${totalSeconds.toFixed(1)}s`;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const seconds = Math.round(totalSeconds - totalMinutes * 60);
  if (totalMinutes < 60) return `${totalMinutes}m ${seconds}s`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes - hours * 60;
  return `${hours}h ${minutes}m`;
}

export function truncate(s: string, max: number): string {
  if (max <= 0) return '';
  // Code-point aware: Array.from splits on Unicode code points rather than
  // UTF-16 code units, so this can't split a surrogate pair (e.g. an emoji)
  // into two lone surrogates.
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  if (max <= 1) return chars.slice(0, max).join('');
  return `${chars.slice(0, max - 1).join('')}…`;
}

export function redactPath(
  s: string,
  kind: 'repo' | 'branch' | 'path' | 'summary' | 'org' = 'repo',
): string {
  const hash = createHash('sha256').update(s).digest('hex').slice(0, 8);
  return `${kind}:${hash}`;
}

/* ------------------------------------------------------------------ */
/* Table primitives                                                     */
/* ------------------------------------------------------------------ */

export interface Column<T> {
  header: string;
  align?: 'left' | 'right';
  get: (row: T) => string;
  color?: (row: T, text: string) => string;
  /** Minimum width to preserve when the table has to shrink to fit. */
  min?: number;
}

export interface RenderOptions {
  color: boolean;
  top: number;
  currency: string;
  fxRate: number;
  /**
   * True when --redact was passed. Renderers trust that identifying fields
   * (label, key, meta.repository/cwd/branch) have already been hashed via
   * `redactReport` before the data reaches them, so this flag is informational
   * here rather than triggering redaction itself — that keeps table, JSON and
   * CSV output consistently redacted from a single source of truth.
   */
  redact: boolean;
}

function visibleLen(s: string): number {
  return stripAnsi(s).length;
}

function pad(s: string, width: number, align: 'left' | 'right'): string {
  const len = visibleLen(s);
  const gap = Math.max(0, width - len);
  const fill = ' '.repeat(gap);
  return align === 'right' ? fill + s : s + fill;
}

export function renderTable<T>(
  rows: T[],
  columns: Column<T>[],
  opts: { color: boolean; footer?: string[] },
): string {
  if (rows.length === 0) {
    return dim('(no data)', opts.color);
  }

  const cells: string[][] = rows.map((row) =>
    columns.map((col) => {
      const text = col.get(row);
      return col.color ? col.color(row, text) : text;
    }),
  );
  // The footer participates in width computation so it stays aligned with the body.
  const footer = opts.footer;
  const measured = footer ? [...cells, footer] : cells;

  const widths = columns.map((col, i) => {
    const headerLen = col.header.length;
    const maxCellLen = measured.reduce((max, r) => Math.max(max, visibleLen(r[i] ?? '')), 0);
    return Math.max(headerLen, maxCellLen);
  });

  const termWidth = process.stdout.columns ?? 120;
  const sep = '  ';
  let totalWidth = widths.reduce((a, b) => a + b, 0) + sep.length * (columns.length - 1);

  if (totalWidth > termWidth && columns.length > 0) {
    let overflow = totalWidth - termWidth;
    // Only text columns are shrunk: a truncated number reads as a wrong value, so a
    // numeric column keeps its natural width even if that overflows the terminal.
    const floors = columns.map((col, i) =>
      col.align === 'right' ? (widths[i] ?? 4) : Math.max(col.min ?? 4, 4),
    );
    while (overflow > 0) {
      let widestIdx = -1;
      for (let i = 0; i < widths.length; i++) {
        const w = widths[i] ?? 0;
        if (w <= (floors[i] ?? 4)) continue;
        if (widestIdx === -1 || w > (widths[widestIdx] ?? 0)) widestIdx = i;
      }
      if (widestIdx === -1) break;
      widths[widestIdx] = (widths[widestIdx] ?? 0) - 1;
      overflow--;
    }

    for (let i = 0; i < columns.length; i++) {
      const w = widths[i] ?? 0;
      for (const row of measured) {
        const cellText = row[i] ?? '';
        if (visibleLen(cellText) > w) {
          row[i] = truncate(stripAnsi(cellText), w);
        }
      }
    }
  }

  const headerLine = columns
    .map((col, i) =>
      pad(truncate(col.header, widths[i] ?? 0), widths[i] ?? 0, col.align === 'right' ? 'right' : 'left'),
    )
    .join(sep);
  const ruleLine = widths.map((w) => '-'.repeat(w)).join(sep);

  const layout = (row: string[]): string =>
    columns
      .map((col, i) => pad(row[i] ?? '', widths[i] ?? 0, col.align === 'right' ? 'right' : 'left'))
      .join(sep);

  const lines: string[] = [];
  lines.push(bold(headerLine, opts.color));
  lines.push(dim(ruleLine, opts.color));
  for (const row of cells) lines.push(layout(row));
  if (footer) {
    lines.push(dim(ruleLine, opts.color));
    lines.push(layout(footer));
  }

  return lines.join('\n');
}

/* ------------------------------------------------------------------ */
/* Composite renderers                                                  */
/* ------------------------------------------------------------------ */

function sumTotals(rows: CostedAggregate[]): { requests: number; cost: number } {
  return rows.reduce(
    (acc, r) => ({ requests: acc.requests + r.requests, cost: acc.cost + r.cost.total }),
    { requests: 0, cost: 0 },
  );
}

export function sparkline(values: number[]): string {
  const blocks = '▁▂▃▄▅▆▇█';
  if (values.length === 0) return '';
  const max = Math.max(...values);
  if (max <= 0) return blocks[0]!.repeat(values.length);
  return values
    .map((v) => {
      const idx = Math.min(blocks.length - 1, Math.floor((v / max) * (blocks.length - 1)));
      return blocks[idx];
    })
    .join('');
}

export function renderWarning(msg: string, opts: RenderOptions): string {
  return yellow(`⚠ ${msg}`, opts.color);
}

export function renderError(msg: string, opts: RenderOptions): string {
  return red(`✖ ${msg}`, opts.color);
}

export function renderNote(msg: string, opts: RenderOptions): string {
  return dim(msg, opts.color);
}

export function renderSummaryHeader(report: LocalReport, opts: RenderOptions): string {
  const c = opts.color;
  const t = report.totals;
  const totalTokens = t.input + t.output + t.cacheRead + t.cacheWrite + t.reasoning;
  const cacheHitRatio = t.input + t.cacheRead > 0 ? t.cacheRead / (t.input + t.cacheRead) : 0;
  const avgCost = t.requests > 0 ? t.cost.total / t.requests : 0;
  const modelCount = report.byModel.length;
  const since = report.window.since ?? 'the beginning';
  const until = report.window.until ?? 'now';

  const lines: string[] = [];
  lines.push(bold(`Copilot Usage Summary`, c));
  lines.push('');
  lines.push(`  ${bold(green(formatUsd(t.cost.total, opts.currency, opts.fxRate), c), c)}  estimated cost`);
  lines.push(
    `  ${formatNumber(t.requests)} requests across ${modelCount} model${modelCount === 1 ? '' : 's'}, ${formatNumber(
      t.sessions,
    )} session${t.sessions === 1 ? '' : 's'}`,
  );
  lines.push(`  Window: ${since} → ${until}`);
  if (Math.round(t.billedUnits) !== t.requests) {
    // Billed request units apply GitHub's per-request premium multiplier
    // (COALESCE(request_multiplier, 1) summed); shown only when it actually
    // differs from the raw request count, since it is informational only and
    // is not folded into token cost above.
    lines.push(`  Billed request units: ${formatNumber(t.billedUnits)} (premium-multiplier weighted)`);
  }
  lines.push(
    `  Tokens: ${formatCompact(t.input)} in / ${formatCompact(t.output)} out / ${formatCompact(
      t.cacheRead,
    )} cache-read / ${formatCompact(t.cacheWrite)} cache-write / ${formatCompact(t.reasoning)} reasoning (${formatCompact(
      totalTokens,
    )} total)`,
  );
  lines.push(`  AIU: ${formatAiu(t.nanoAiu)}`);
  lines.push(
    `  Cache hit ratio: ${formatPercent(cacheHitRatio)}  ·  Cache savings: ${green(
      formatUsd(t.cost.cacheSavings, opts.currency, opts.fxRate),
      c,
    )}`,
  );
  lines.push(`  Avg cost/request: ${formatUsd(avgCost, opts.currency, opts.fxRate)}`);
  lines.push(`  Total duration: ${formatDurationMs(t.durationMs)}`);
  if (report.unpricedModels.length > 0) {
    lines.push(renderWarning(`Unpriced models (cost excluded): ${report.unpricedModels.join(', ')}`, opts));
  }
  lines.push('');
  lines.push(dim('Estimated from configurable rates — not a GitHub invoice.', c));
  return lines.join('\n');
}

export function renderModelTable(rows: CostedAggregate[], opts: RenderOptions): string {
  const c = opts.color;
  const top = rows.slice(0, opts.top > 0 ? opts.top : rows.length);
  const totals = sumTotals(rows);
  const shownTotals = sumTotals(top);
  const hasAiuBasis = top.some((r) => r.cost.basis === 'aiu' || r.cost.basis === 'mixed');

  const columns: Column<CostedAggregate>[] = [
    { header: 'Model', min: 16, get: (r) => r.model ?? r.label },
    { header: 'Requests', align: 'right', get: (r) => formatNumber(r.requests) },
    { header: 'Billed Reqs', align: 'right', get: (r) => formatNumber(r.billedUnits) },
    { header: 'Input', align: 'right', get: (r) => formatCompact(r.input) },
    { header: 'Output', align: 'right', get: (r) => formatCompact(r.output) },
    { header: 'Cache R', align: 'right', get: (r) => formatCompact(r.cacheRead) },
    { header: 'Cache W', align: 'right', get: (r) => formatCompact(r.cacheWrite) },
    { header: 'Reasoning', align: 'right', get: (r) => formatCompact(r.reasoning) },
    { header: 'AIU', align: 'right', get: (r) => formatAiu(r.nanoAiu) },
    {
      header: 'Cost',
      align: 'right',
      get: (r) =>
        `${r.cost.basis === 'aiu' || r.cost.basis === 'mixed' ? '~' : ''}${formatUsd(r.cost.total, opts.currency, opts.fxRate)}`,
      color: (r, text) => (r === undefined ? text : green(text, c)),
    },
    {
      header: 'Share %',
      align: 'right',
      get: (r) => formatPercent(totals.cost > 0 ? r.cost.total / totals.cost : 0),
    },
    {
      header: 'Avg $/req',
      align: 'right',
      get: (r) => formatUsd(r.requests > 0 ? r.cost.total / r.requests : 0, opts.currency, opts.fxRate),
    },
  ];

  const totalAggregate: CostedAggregate = {
    key: 'TOTAL',
    label: 'TOTAL',
    model: 'TOTAL',
    requests: shownTotals.requests,
    sessions: 0,
    nanoAiu: top.reduce((a, r) => a + r.nanoAiu, 0),
    billedUnits: top.reduce((a, r) => a + r.billedUnits, 0),
    durationMs: 0,
    timeToFirstTokenMs: 0,
    ttftSamples: 0,
    firstSeen: null,
    lastSeen: null,
    input: top.reduce((a, r) => a + r.input, 0),
    output: top.reduce((a, r) => a + r.output, 0),
    cacheRead: top.reduce((a, r) => a + r.cacheRead, 0),
    cacheWrite: top.reduce((a, r) => a + r.cacheWrite, 0),
    reasoning: top.reduce((a, r) => a + r.reasoning, 0),
    cost: {
      basis: hasAiuBasis ? 'mixed' : 'tokens',
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      reasoning: 0,
      total: shownTotals.cost,
      cacheSavings: top.reduce((a, r) => a + r.cost.cacheSavings, 0),
    },
  };
  const totalLabel = top.length < rows.length ? `TOTAL (top ${top.length} of ${rows.length})` : 'TOTAL';
  const totalRow = columns
    .map((col) => col.get(totalAggregate))
    .map((text, i) => (i === 0 ? bold(totalLabel, c) : bold(text, c)));

  const out: string[] = [renderTable(top, columns, { color: c, footer: totalRow })];
  if (hasAiuBasis) {
    out.push(dim('~ estimated via AIU fallback rate (no per-token pricing for this model)', c));
  }
  return out.join('\n');
}

function renderMetaTable(
  rows: CostedAggregate[],
  opts: RenderOptions,
  headerLabel: string,
  extraColumns: Column<CostedAggregate>[],
): string {
  const c = opts.color;
  const top = rows.slice(0, opts.top > 0 ? opts.top : rows.length);
  const tokensOf = (r: CostedAggregate): number =>
    r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning;

  const columns: Column<CostedAggregate>[] = [
    { header: headerLabel, min: 18, get: (r) => r.label },
    ...extraColumns,
    { header: 'Requests', align: 'right', get: (r) => formatNumber(r.requests) },
    { header: 'Tokens', align: 'right', get: (r) => formatCompact(tokensOf(r)) },
    {
      header: 'Cost',
      align: 'right',
      get: (r) => formatUsd(r.cost.total, opts.currency, opts.fxRate),
      color: (_r, text) => green(text, c),
    },
    { header: 'Duration', align: 'right', get: (r) => formatDurationMs(r.durationMs) },
    { header: 'Last used', get: (r) => r.lastSeen ?? '-' },
  ];

  const shown = rows.length > top.length ? `TOTAL (top ${top.length} of ${rows.length})` : 'TOTAL';
  const footer = [
    bold(shown, c),
    ...extraColumns.map(() => ''),
    bold(formatNumber(top.reduce((a, r) => a + r.requests, 0)), c),
    bold(formatCompact(top.reduce((a, r) => a + tokensOf(r), 0)), c),
    bold(formatUsd(top.reduce((a, r) => a + r.cost.total, 0), opts.currency, opts.fxRate), c),
    bold(formatDurationMs(top.reduce((a, r) => a + r.durationMs, 0)), c),
    '',
  ];

  return renderTable(top, columns, { color: c, footer });
}

export function renderSessionTable(rows: CostedAggregate[], opts: RenderOptions): string {
  return renderMetaTable(rows, opts, 'Session', [
    { header: 'Branch', min: 10, get: (r) => r.meta?.branch ?? '-' },
  ]);
}

export function renderRepoTable(rows: CostedAggregate[], opts: RenderOptions): string {
  return renderMetaTable(rows, opts, 'Repository / path', []);
}

export function renderInitiatorTable(rows: CostedAggregate[], opts: RenderOptions): string {
  return renderMetaTable(rows, opts, 'Initiator', []);
}

export function renderDailyTable(rows: CostedAggregate[], opts: RenderOptions): string {
  const c = opts.color;
  const top = rows.slice(0, opts.top > 0 ? opts.top : rows.length);
  const maxCost = top.reduce((max, r) => Math.max(max, r.cost.total), 0);
  const barWidth = 20;

  const columns: Column<CostedAggregate>[] = [
    { header: 'Date', get: (r) => r.label },
    { header: 'Requests', align: 'right', get: (r) => formatNumber(r.requests) },
    {
      header: 'Tokens',
      align: 'right',
      get: (r) => formatCompact(r.input + r.output + r.cacheRead + r.cacheWrite + r.reasoning),
    },
    {
      header: 'Cost',
      align: 'right',
      get: (r) => formatUsd(r.cost.total, opts.currency, opts.fxRate),
      color: (_r, text) => green(text, c),
    },
    {
      header: 'Chart',
      get: (r) => {
        const filled = maxCost > 0 ? Math.round((r.cost.total / maxCost) * barWidth) : 0;
        return cyan('█'.repeat(filled) + '░'.repeat(barWidth - filled), c);
      },
    },
  ];
  return renderTable(top, columns, { color: c });
}

/* ------------------------------------------------------------------ */
/* Org report                                                           */
/* ------------------------------------------------------------------ */

export function renderOrgReport(report: OrgReport, opts: RenderOptions): string {
  const c = opts.color;
  const lines: string[] = [];
  lines.push(bold(`Org Report: ${report.org}`, c));
  lines.push('');

  if (report.billing) {
    const b = report.billing;
    lines.push(`Plan: ${b.plan_type ?? 'unknown'}`);
    lines.push('');
    lines.push(bold('Seats', c));
    const seatRows = [
      { label: 'Total', value: b.seat_breakdown.total },
      { label: 'Active', value: b.seat_breakdown.active_this_cycle },
      { label: 'Inactive', value: b.seat_breakdown.inactive_this_cycle },
      { label: 'Pending invitation', value: b.seat_breakdown.pending_invitation },
      { label: 'Pending cancellation', value: b.seat_breakdown.pending_cancellation },
    ];
    lines.push(
      renderTable(
        seatRows,
        [
          { header: 'Seats', get: (r) => r.label },
          { header: 'Count', align: 'right', get: (r) => formatNumber(r.value) },
        ],
        { color: c },
      ),
    );
    if (report.seatCostEstimate !== null) {
      lines.push('');
      lines.push(`Seat cost estimate: ${bold(green(formatUsd(report.seatCostEstimate, opts.currency, opts.fxRate), c), c)}`);
    }
    lines.push('');
  }

  if (report.usageBySku.length > 0) {
    lines.push(bold('Premium Requests', c));
    const skuColumns: Column<(typeof report.usageBySku)[number]>[] = [
      { header: 'SKU', get: (r) => r.sku },
      { header: 'Quantity', align: 'right', get: (r) => formatNumber(r.quantity) },
      { header: 'Unit', get: (r) => r.unitType },
      {
        header: 'Unit price',
        align: 'right',
        get: (r) => formatUsd(r.quantity > 0 ? r.gross / r.quantity : 0, opts.currency, opts.fxRate),
      },
      { header: 'Gross', align: 'right', get: (r) => formatUsd(r.gross, opts.currency, opts.fxRate) },
      { header: 'Discount', align: 'right', get: (r) => formatUsd(r.discount, opts.currency, opts.fxRate) },
      {
        header: 'Net',
        align: 'right',
        get: (r) => formatUsd(r.net, opts.currency, opts.fxRate),
        color: (_r, text) => green(text, c),
      },
    ];
    const t = report.usageTotals;
    const totalCells = [
      bold('NET TOTAL', c),
      bold(formatNumber(t.quantity), c),
      '',
      '',
      bold(formatUsd(t.gross, opts.currency, opts.fxRate), c),
      bold(formatUsd(t.discount, opts.currency, opts.fxRate), c),
      bold(formatUsd(t.net, opts.currency, opts.fxRate), c),
    ];
    lines.push(renderTable(report.usageBySku, skuColumns, { color: c, footer: totalCells }));
    lines.push('');
  }

  if (report.metrics) {
    const m = report.metrics;
    lines.push(bold('Usage Metrics', c));
    lines.push(`  Avg active users: ${formatNumber(m.avgActiveUsers)}  ·  Peak active users: ${formatNumber(m.peakActiveUsers)}`);
    lines.push(`  Avg engaged users: ${formatNumber(m.avgEngagedUsers)}`);
    lines.push(
      `  Suggestions: ${formatNumber(m.totalCodeSuggestions)}  ·  Acceptances: ${formatNumber(
        m.totalCodeAcceptances,
      )}  ·  Acceptance rate: ${m.acceptanceRate !== null ? formatPercent(m.acceptanceRate) : 'n/a'}`,
    );
    lines.push(`  Chats: ${formatNumber(m.totalChats)}`);
    if (report.seatCostEstimate !== null && m.avgActiveUsers > 0) {
      const costPerActive = report.seatCostEstimate / m.avgActiveUsers;
      lines.push(`  Cost per active user: ${formatUsd(costPerActive, opts.currency, opts.fxRate)}`);
    }
    lines.push('');
  }

  if (report.warnings.length > 0) {
    lines.push(bold(yellow('WARNINGS', c), c));
    for (const w of report.warnings) {
      lines.push(renderWarning(w, opts));
    }
    lines.push('');
  }

  return lines.join('\n').trimEnd();
}

/* ------------------------------------------------------------------ */
/* Pricing                                                              */
/* ------------------------------------------------------------------ */

export function renderPricingTable(
  config: PricingConfig,
  sources: string[],
  overridden: boolean,
  opts: RenderOptions,
): string {
  const c = opts.color;
  const lines: string[] = [];
  lines.push(bold(`Pricing (v${config.pricingVersion}, updated ${config.updated})`, c));
  lines.push('');

  const modelRows = Object.entries(config.models).map(([name, p]) => ({
    name,
    input: p.input,
    output: p.output,
    cacheRead: p.cacheRead,
    cacheWrite: p.cacheWrite,
    reasoning: p.reasoning,
    usdPerAiu: p.usdPerAiu,
  }));

  const money = (n: number | undefined) => (n === undefined ? '-' : formatUsd(n, opts.currency, opts.fxRate));

  lines.push(
    renderTable(
      modelRows,
      [
        { header: 'Model', get: (r) => r.name },
        { header: 'Input /1M', align: 'right', get: (r) => money(r.input) },
        { header: 'Output /1M', align: 'right', get: (r) => money(r.output) },
        { header: 'Cache R /1M', align: 'right', get: (r) => money(r.cacheRead) },
        { header: 'Cache W /1M', align: 'right', get: (r) => money(r.cacheWrite) },
        { header: 'Reasoning /1M', align: 'right', get: (r) => money(r.reasoning) },
        { header: 'AIU override', align: 'right', get: (r) => (r.usdPerAiu === undefined ? '-' : formatUsd(r.usdPerAiu, opts.currency, opts.fxRate)) },
      ],
      { color: c },
    ),
  );
  lines.push('');
  lines.push(`AIU fallback rate: ${formatUsd(config.usdPerAiu, opts.currency, opts.fxRate)} / AIU`);
  lines.push(`Seat price: ${formatUsd(config.seatPricePerMonth, opts.currency, opts.fxRate)} / month`);
  lines.push(`Premium request price: ${formatUsd(config.premiumRequestPrice, opts.currency, opts.fxRate)}`);
  const currencies = ['USD', ...Object.keys(config.fxRates ?? {}).map((c2) => c2.toUpperCase())]
    .filter((code, i, all) => all.indexOf(code) === i)
    .sort((a, b) => (a === 'USD' ? -1 : b === 'USD' ? 1 : a.localeCompare(b)));
  lines.push(
    `Display currency: ${opts.currency}${opts.currency === 'USD' ? ' (default)' : ` @ ${opts.fxRate} per USD`}`,
  );
  lines.push(dim(`Available via --currency: ${currencies.join(', ')}`, c));
  lines.push('');
  lines.push(dim(`Sources: ${sources.join(', ')}${overridden ? ' (overridden by user config)' : ''}`, c));
  return lines.join('\n');
}
