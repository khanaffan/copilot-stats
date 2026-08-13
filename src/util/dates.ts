/**
 * Date parsing and formatting helpers used across the CLI.
 * Everything here is deterministic and UTC-based to avoid timezone flakiness.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const RELATIVE_RE = /^(\d+)([dwmy])$/i;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

/** Formats a UTC Date as a YYYY-MM-DD string. */
function formatDateKey(d: Date): string {
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

/** Returns today's date (UTC) as YYYY-MM-DD. */
export function todayKey(): string {
  return formatDateKey(new Date());
}

function parseDateKeyStrict(input: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null;
  }
  return d;
}

/** Number of days in the given UTC year/month (monthIndex0 is 0-based). */
function daysInMonth(year: number, monthIndex0: number): number {
  return new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
}

/**
 * Subtracts a whole number of months from `d`, clamping the day-of-month to
 * the last valid day of the target month instead of letting it overflow into
 * the following month (the behaviour of naive `setUTCMonth`/`setUTCFullYear`
 * arithmetic). E.g. Aug 31 − 6 months -> Feb 28/29, not Mar 1-3.
 */
function subtractMonthsClamped(d: Date, months: number): Date {
  const day = d.getUTCDate();
  const totalMonths = d.getUTCFullYear() * 12 + d.getUTCMonth() - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const clampedDay = Math.min(day, daysInMonth(targetYear, targetMonth));
  return new Date(Date.UTC(targetYear, targetMonth, clampedDay));
}

/**
 * Resolves a date-ish input (YYYY-MM-DD, relative like `7d`/`12w`/`6m`/`1y`, or
 * the words `today`/`yesterday`) into a UTC Date, or null for empty input.
 * Throws a descriptive Error on unparseable input.
 */
function resolveDateInput(input: string | null): Date | null {
  if (input === null) return null;
  const trimmed = input.trim();
  if (trimmed === '') return null;

  const lower = trimmed.toLowerCase();
  if (lower === 'today') {
    return new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate()));
  }
  if (lower === 'yesterday') {
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    return new Date(today.getTime() - DAY_MS);
  }

  const strict = parseDateKeyStrict(trimmed);
  if (strict) return strict;

  const relMatch = RELATIVE_RE.exec(trimmed);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = (relMatch[2] ?? '').toLowerCase();
    const now = new Date();
    const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    switch (unit) {
      case 'd':
        return new Date(today.getTime() - amount * DAY_MS);
      case 'w':
        return new Date(today.getTime() - amount * 7 * DAY_MS);
      case 'm':
        return subtractMonthsClamped(today, amount);
      case 'y':
        return subtractMonthsClamped(today, amount * 12);
      default:
        break;
    }
  }

  throw new Error(
    `Unable to parse date "${input}". Expected YYYY-MM-DD, a relative form like "7d"/"12w"/"6m"/"1y", or "today"/"yesterday".`
  );
}

/** Parses a `--since` style input into a YYYY-MM-DD string, or null. */
export function parseSince(input: string | null): string | null {
  const d = resolveDateInput(input);
  return d ? formatDateKey(d) : null;
}

/** Parses a `--until` style input into a YYYY-MM-DD string, or null. */
export function parseUntil(input: string | null): string | null {
  const d = resolveDateInput(input);
  return d ? formatDateKey(d) : null;
}

/**
 * Returns the YYYY-MM-DD prefix of a mixed-format timestamp string. Handles
 * both SQLite's `YYYY-MM-DD HH:MM:SS` and ISO `YYYY-MM-DDTHH:MM:SS.sssZ` forms
 * since both share the same first 10 characters.
 */
export function toDayKey(ts: string): string {
  return ts.slice(0, 10);
}

/** Returns the Monday (UTC) of the ISO week containing the given day key. */
function isoWeekStart(dayKey: string): string {
  const d = parseDateKeyStrict(dayKey);
  if (!d) return dayKey;
  // getUTCDay(): 0 = Sunday .. 6 = Saturday. ISO week starts Monday.
  const dow = d.getUTCDay();
  const diffToMonday = dow === 0 ? 6 : dow - 1;
  const monday = new Date(d.getTime() - diffToMonday * DAY_MS);
  return formatDateKey(monday);
}

function monthKey(dayKey: string): string {
  return dayKey.slice(0, 7);
}

/** Re-buckets a YYYY-MM-DD day key into a day/week/month bucket key. */
export function bucketKey(dayKey: string, bucket: 'day' | 'week' | 'month'): string {
  switch (bucket) {
    case 'day':
      return dayKey;
    case 'week':
      return isoWeekStart(dayKey);
    case 'month':
      return monthKey(dayKey);
    default:
      return dayKey;
  }
}

/** Formats a millisecond duration as a compact human-readable string. */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) ms = 0;
  if (ms < 1000) return `${Math.round(ms)}ms`;

  const totalSeconds = ms / 1000;
  if (totalSeconds < 60) {
    // One decimal place for sub-minute durations, e.g. "1.2s".
    return `${(Math.round(totalSeconds * 10) / 10).toFixed(1)}s`;
  }

  const totalMinutes = Math.floor(totalSeconds / 60);
  const remSeconds = Math.round(totalSeconds - totalMinutes * 60);
  if (totalMinutes < 60) {
    return remSeconds > 0 ? `${totalMinutes}m ${remSeconds}s` : `${totalMinutes}m`;
  }

  const totalHours = Math.floor(totalMinutes / 60);
  const remMinutes = totalMinutes - totalHours * 60;
  return remMinutes > 0 ? `${totalHours}h ${remMinutes}m` : `${totalHours}h`;
}
