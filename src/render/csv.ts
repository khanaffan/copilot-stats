import type { CostedAggregate } from '../types.js';

function needsQuoting(field: string): boolean {
  return field.includes(',') || field.includes('"') || field.includes('\n') || field.includes('\r');
}

function escapeField(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = typeof value === 'string' ? value : String(value);
  if (needsQuoting(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/** RFC 4180 compliant CSV serialization. Uses LF line endings. */
export function toCsv(rows: Array<Record<string, unknown>>, columns?: string[]): string {
  // Union keys across all rows (not just rows[0]) so a key that's absent
  // from the first row (e.g. optional meta_* fields) isn't dropped for the
  // whole export.
  const cols = columns ?? unionKeys(rows);
  const lines: string[] = [];
  lines.push(cols.map(escapeField).join(','));
  for (const row of rows) {
    lines.push(cols.map((col) => escapeField(row[col])).join(','));
  }
  return lines.join('\n');
}

function unionKeys(rows: Array<Record<string, unknown>>): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        ordered.push(key);
      }
    }
  }
  return ordered;
}

/** Flattens a CostedAggregate (including nested cost/meta) into a flat record for CSV export. */
export function aggregatesToCsvRows(
  rows: CostedAggregate[],
  currency = 'USD',
): Array<Record<string, unknown>> {
  return rows.map((row) => {
    const flat: Record<string, unknown> = {
      key: row.key,
      label: row.label,
      model: row.model,
      requests: row.requests,
      sessions: row.sessions,
      input: row.input,
      output: row.output,
      cacheRead: row.cacheRead,
      cacheWrite: row.cacheWrite,
      reasoning: row.reasoning,
      nanoAiu: row.nanoAiu,
      billedUnits: row.billedUnits,
      durationMs: row.durationMs,
      timeToFirstTokenMs: row.timeToFirstTokenMs,
      ttftSamples: row.ttftSamples,
      firstSeen: row.firstSeen,
      lastSeen: row.lastSeen,
      cost_basis: row.cost.basis,
      cost_currency: currency,
      cost_input: row.cost.input,
      cost_output: row.cost.output,
      cost_cacheRead: row.cost.cacheRead,
      cost_cacheWrite: row.cost.cacheWrite,
      cost_reasoning: row.cost.reasoning,
      cost_total: row.cost.total,
      cost_cacheSavings: row.cost.cacheSavings,
    };
    if (row.meta) {
      for (const [k, v] of Object.entries(row.meta)) {
        flat[`meta_${k}`] = v;
      }
    }
    return flat;
  });
}
