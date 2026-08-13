import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { parseArgs, UsageError } from '../src/args.js';
import { bucketKey, formatDuration, parseSince, parseUntil, toDayKey } from '../src/util/dates.js';
import { aggregatesToCsvRows, toCsv } from '../src/render/csv.js';
import { jsonEnvelope, renderJson } from '../src/render/json.js';
import { formatCompact, formatUsd, stripAnsi, renderTable, type Column } from '../src/render/table.js';
import { reduceCopilotMetrics } from '../src/data/githubApi.js';
import { emptyAggregate } from '../src/cost/calculator.js';
import type { CostedAggregate } from '../src/types.js';

describe('argument parsing', () => {
  it('defaults to the local command', () => {
    assert.equal(parseArgs([]).command, 'local');
  });

  it('parses commands and flags', () => {
    const { command, options } = parseArgs(['models', '--since', '30d', '--top', '5', '--json']);
    assert.equal(command, 'models');
    assert.equal(options.since, '30d');
    assert.equal(options.top, 5);
    assert.equal(options.format, 'json');
  });

  it('supports --flag=value syntax', () => {
    const { options } = parseArgs(['--since=2026-01-01', '--currency=eur']);
    assert.equal(options.since, '2026-01-01');
    assert.equal(options.currency, 'EUR');
  });

  it('accumulates repeatable and comma-separated filters', () => {
    const { options } = parseArgs(['-m', 'a,b', '--model', 'c', '-r', 'x']);
    assert.deepEqual(options.models, ['a', 'b', 'c']);
    assert.deepEqual(options.repos, ['x']);
  });

  it('treats --top all as unlimited', () => {
    assert.equal(parseArgs(['--top', 'all']).options.top, Number.POSITIVE_INFINITY);
    assert.equal(parseArgs(['--all']).options.top, Number.POSITIVE_INFINITY);
  });

  it('maps bucket flags', () => {
    assert.equal(parseArgs(['daily', '--weekly']).options.bucket, 'week');
    assert.equal(parseArgs(['daily', '--monthly']).options.bucket, 'month');
    assert.equal(parseArgs(['daily']).options.bucket, 'day');
  });

  it('short-circuits to help and version', () => {
    assert.equal(parseArgs(['--help']).command, 'help');
    assert.equal(parseArgs(['local', '-V']).command, 'version');
  });

  it('rejects unknown commands, options and bad values', () => {
    assert.throws(() => parseArgs(['nonsense']), UsageError);
    assert.throws(() => parseArgs(['--nope']), UsageError);
    assert.throws(() => parseArgs(['--since']), UsageError);
    assert.throws(() => parseArgs(['--top', '0']), UsageError);
    assert.throws(() => parseArgs(['--json', '--csv']), UsageError);
  });
});

describe('date handling', () => {
  it('accepts absolute dates', () => {
    assert.equal(parseSince('2026-03-04'), '2026-03-04');
    assert.equal(parseUntil('2026-03-04'), '2026-03-04');
    assert.equal(parseSince(null), null);
  });

  it('accepts relative windows', () => {
    for (const input of ['7d', '4w', '6m', '1y', 'today', 'yesterday']) {
      const result = parseSince(input);
      assert.match(result!, /^\d{4}-\d{2}-\d{2}$/, `${input} should resolve to a date`);
    }
    assert.ok(parseSince('30d')! < parseSince('7d')!);
  });

  it('rejects nonsense', () => {
    assert.throws(() => parseSince('last tuesday'));
    assert.throws(() => parseSince('2026-13-45'));
  });

  it('extracts a day key from both timestamp formats', () => {
    assert.equal(toDayKey('2026-01-12 10:30:00'), '2026-01-12');
    assert.equal(toDayKey('2026-01-12T10:30:00.000Z'), '2026-01-12');
  });

  it('buckets by day, week and month', () => {
    assert.equal(bucketKey('2026-01-14', 'day'), '2026-01-14');
    assert.equal(bucketKey('2026-01-14', 'month'), '2026-01');
    // 2026-01-14 is a Wednesday; the ISO week starts Monday 2026-01-12.
    assert.equal(bucketKey('2026-01-14', 'week'), '2026-01-12');
    assert.equal(bucketKey('2026-01-12', 'week'), '2026-01-12');
  });

  it('formats durations compactly', () => {
    assert.match(formatDuration(1200), /1\.2s/);
    assert.match(formatDuration(184_000), /3m/);
    assert.match(formatDuration(7_500_000), /2h/);
  });
});

describe('csv rendering', () => {
  it('escapes commas, quotes and newlines per RFC 4180', () => {
    const csv = toCsv([{ a: 'x,y', b: 'he said "hi"', c: 'line1\nline2', d: null }]);
    const lines = csv.split('\n');
    assert.equal(lines[0], 'a,b,c,d');
    assert.ok(csv.includes('"x,y"'));
    assert.ok(csv.includes('"he said ""hi"""'));
    assert.ok(csv.includes('"line1\nline2"'));
    assert.ok(csv.endsWith(',') || csv.includes(',""') || /,\s*$/.test(csv), 'null renders empty');
  });

  it('honours an explicit column list', () => {
    const csv = toCsv([{ a: 1, b: 2 }], ['b']);
    assert.equal(csv.split('\n')[0], 'b');
    assert.equal(csv.split('\n')[1], '2');
  });

  it('flattens costed aggregates including nested cost fields', () => {
    const row: CostedAggregate = {
      ...emptyAggregate('k', 'Label'),
      model: 'alpha',
      requests: 3,
      meta: { branch: 'main' },
      cost: {
        basis: 'tokens',
        input: 1,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        reasoning: 0,
        total: 3,
        cacheSavings: 0,
      },
    };
    const [flat] = aggregatesToCsvRows([row]);
    assert.ok(flat);
    assert.equal(flat['requests'], 3);
    assert.equal(flat['cost_total'], 3);
    assert.equal(flat['meta_branch'], 'main');
  });
});

describe('json rendering', () => {
  it('serialises BigInt safely', () => {
    const out = renderJson({ big: BigInt('9007199254740993') });
    assert.ok(out.includes('9007199254740993'));
  });

  it('wraps payloads in a stable envelope', () => {
    const env = jsonEnvelope('models', { a: 1 }) as Record<string, unknown>;
    assert.equal(env['tool'], 'copilot-stats');
    assert.equal(env['kind'], 'models');
    assert.ok(env['generatedAt']);
    assert.deepEqual(env['data'], { a: 1 });
  });
});

describe('table rendering', () => {
  const columns: Column<{ name: string; n: number }>[] = [
    { header: 'Name', get: (r) => r.name },
    { header: 'N', align: 'right', get: (r) => String(r.n) },
  ];

  it('aligns columns and renders a footer', () => {
    const out = stripAnsi(
      renderTable([{ name: 'a', n: 1 }, { name: 'longer', n: 1000 }], columns, {
        color: false,
        footer: ['TOTAL', '1001'],
      }),
    );
    const lines = out.split('\n');
    // Header, rule, two rows, rule, footer.
    assert.equal(lines.length, 6);
    const widths = new Set(lines.map((l) => l.length));
    assert.equal(widths.size, 1, 'all lines share the same width');
    assert.ok(lines[5]!.startsWith('TOTAL'));
    assert.ok(lines[5]!.endsWith('1001'));
  });

  it('handles an empty row set', () => {
    assert.equal(stripAnsi(renderTable([], columns, { color: false })), '(no data)');
  });

  it('emits no ANSI codes when color is off', () => {
    const out = renderTable([{ name: 'a', n: 1 }], columns, { color: false });
    assert.equal(out, stripAnsi(out));
  });

  it('formats money adaptively and numbers compactly', () => {
    assert.equal(formatUsd(0), '$0.00');
    assert.ok(formatUsd(0.0001).includes('0.0001'), 'sub-cent values keep precision');
    assert.equal(formatUsd(1234.5), '$1,234.50');
    assert.equal(formatCompact(1500), '1.5K');
    assert.equal(formatCompact(528_298_727), '528.3M');
  });
});

describe('copilot metrics reducer', () => {
  it('sums nested suggestion and acceptance counts defensively', () => {
    const summary = reduceCopilotMetrics([
      {
        date: '2026-01-01',
        total_active_users: 10,
        total_engaged_users: 8,
        copilot_ide_code_completions: {
          editors: [
            {
              models: [
                { languages: [{ total_code_suggestions: 100, total_code_acceptances: 40 }] },
              ],
            },
          ],
        },
        copilot_ide_chat: { editors: [{ models: [{ total_chats: 5 }] }] },
      },
      { date: '2026-01-02', total_active_users: 20, total_engaged_users: 12 },
    ]);

    assert.equal(summary.days, 2);
    assert.equal(summary.avgActiveUsers, 15);
    assert.equal(summary.peakActiveUsers, 20);
    assert.equal(summary.totalCodeSuggestions, 100);
    assert.equal(summary.totalCodeAcceptances, 40);
    assert.equal(summary.acceptanceRate, 0.4);
    assert.equal(summary.totalChats, 5);
  });

  it('returns a null acceptance rate with no suggestions', () => {
    const summary = reduceCopilotMetrics([]);
    assert.equal(summary.days, 0);
    assert.equal(summary.acceptanceRate, null);
  });

  it('ignores malformed day entries', () => {
    const summary = reduceCopilotMetrics([null, 'nope', { copilot_ide_chat: {} }]);
    assert.equal(summary.totalChats, 0);
    assert.equal(summary.totalCodeSuggestions, 0);
  });
});
