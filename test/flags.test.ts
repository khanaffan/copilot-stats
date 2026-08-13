import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createFixtureDb } from '../src/data/localStore.js';
import { run } from '../src/app.js';
import { formatPercent, formatUsd, redactPath, stripAnsi } from '../src/render/table.js';

let dir: string;
let dbPath: string;

const RAW_REPO = 'acme/secret-repo';
const RAW_CWD = '/Users/someone/private';
const RAW_BRANCH = 'feature/secret-branch';
const RAW_SUMMARY = 'Migrate acme/secret-repo billing for ClientCorp';

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'copilot-stats-flags-'));
  dbPath = join(dir, 'fixture.db');
  createFixtureDb(dbPath, {
    sessions: [
      { id: 's1', repository: RAW_REPO, cwd: RAW_CWD, branch: RAW_BRANCH, summary: RAW_SUMMARY },
      { id: 's2', repository: 'acme/public-repo', cwd: '/work/public', branch: 'main' },
      { id: 's3', repository: 'acme/other-repo', cwd: '/work/other', branch: 'main' },
      { id: 's4', repository: null, cwd: '/work/scratch', branch: null },
    ],
    events: [
      // One model per session, one request each, input-only so cost is exact
      // and deterministic: opus(15) > sonnet(3) > gpt-sol(1.25) > gpt-mini(0.25).
      {
        sessionId: 's1',
        model: 'claude-opus-5',
        inputTokens: 1_000_000,
        createdAt: '2026-01-05 09:00:00',
      },
      {
        sessionId: 's2',
        model: 'claude-sonnet-5',
        inputTokens: 1_000_000,
        createdAt: '2026-01-10 09:00:00',
      },
      {
        sessionId: 's3',
        model: 'gpt-5.6-sol',
        inputTokens: 1_000_000,
        createdAt: '2026-01-15 09:00:00',
      },
      {
        sessionId: 's4',
        model: 'gpt-5.4-mini',
        inputTokens: 1_000_000,
        createdAt: '2026-01-20 09:00:00',
      },
    ],
  });
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** Captures both the `out` callback and anything `run()` writes to stderr (errors go there). */
async function withCapturedStderr<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
  const orig = process.stderr.write.bind(process.stderr);
  let stderr = '';
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    stderr += typeof chunk === 'string' ? chunk : chunk.toString();
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await fn();
    return { result, stderr };
  } finally {
    process.stderr.write = orig;
  }
}

/** Runs the CLI against the fixture DB and returns (exitCode, capturedOutput incl. stderr). */
async function cli(args: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const { result: code, stderr } = await withCapturedStderr(() =>
    run([...args, '--db', dbPath, '--no-color'], (s) => lines.push(s)),
  );
  return { code, out: [lines.join('\n'), stderr].filter(Boolean).join('\n') };
}

/** Same as `cli`, but does not force --db, for testing the --db error path. */
async function cliRaw(args: string[]): Promise<{ code: number; out: string }> {
  const lines: string[] = [];
  const { result: code, stderr } = await withCapturedStderr(() => run(args, (s) => lines.push(s)));
  return { code, out: [lines.join('\n'), stderr].filter(Boolean).join('\n') };
}

const TOTAL_COST = 15 + 3 + 1.25 + 0.25; // 19.5

/**
 * An empty override file, so currency-listing assertions see only the bundled
 * defaults rather than whatever the developer has in ~/.copilot-stats.
 */
function bundledOnlyPricing(): string {
  const path = join(dir, 'bundled-only.json');
  writeFileSync(path, '{}', 'utf8');
  return path;
}

describe('--redact', () => {
  it('hashes the repo label in the sessions table', async () => {
    const { out } = await cli(['sessions', '--redact']);
    assert.ok(!out.includes(RAW_REPO), 'raw repo leaked in sessions table');
    assert.ok(!out.includes(RAW_CWD), 'raw cwd leaked in sessions table');
    assert.ok(out.includes(redactPath(RAW_REPO)), 'expected stable repo hash in sessions table');
  });

  it('hashes the branch column in the sessions table', async () => {
    const { out } = await cli(['sessions', '--redact']);
    assert.ok(!out.includes(RAW_BRANCH), 'raw branch leaked in sessions table');
    assert.ok(out.includes(redactPath(RAW_BRANCH, 'branch')), 'expected stable branch hash');
  });

  it('hashes labels in the repos table', async () => {
    const { out } = await cli(['repos', '--redact']);
    assert.ok(!out.includes(RAW_REPO));
    assert.ok(out.includes(redactPath(RAW_REPO)));
  });

  it('does not leak the db path in the empty-result note', async () => {
    const { out } = await cli(['local', '--redact', '--since', '2099-01-01']);
    assert.ok(!out.includes(dbPath), 'raw db path leaked in empty note');
  });

  it('leaks nothing raw in --redact --json (regression: json bypassed redaction)', async () => {
    const { out } = await cli(['sessions', '--redact', '--json']);
    assert.ok(!out.includes(RAW_REPO), 'raw repo leaked in json');
    assert.ok(!out.includes(RAW_CWD), 'raw cwd leaked in json');
    assert.ok(!out.includes(RAW_BRANCH), 'raw branch leaked in json');
    const parsed = JSON.parse(out);
    assert.equal(parsed.tool, 'copilot-stats');
    assert.equal(parsed.kind, 'sessions');
    const labels = parsed.data.rows.map((r: { label: string }) => r.label);
    assert.ok(labels.some((l: string) => l === redactPath(RAW_REPO)), 'expected hashed label in json rows');
  });

  it('leaks nothing raw in --redact --csv (regression: csv bypassed redaction)', async () => {
    const { out } = await cli(['sessions', '--redact', '--csv']);
    assert.ok(!out.includes(RAW_REPO), 'raw repo leaked in csv');
    assert.ok(!out.includes(RAW_CWD), 'raw cwd leaked in csv');
    assert.ok(!out.includes(RAW_BRANCH), 'raw branch leaked in csv');
    assert.ok(out.includes(redactPath(RAW_REPO)), 'expected hashed label in csv');
  });

  it('redacts the local report json envelope, including dbPath', async () => {
    const { out } = await cli(['local', '--redact', '--json']);
    assert.ok(!out.includes(RAW_REPO));
    assert.ok(!out.includes(dbPath));
    const parsed = JSON.parse(out);
    assert.match(parsed.data.dbPath, /^path:[0-9a-f]{8}$/);
  });

  it('redacts the repos table json/csv too', async () => {
    const json = await cli(['repos', '--redact', '--json']);
    assert.ok(!json.out.includes(RAW_REPO));
    const csv = await cli(['repos', '--redact', '--csv']);
    assert.ok(!csv.out.includes(RAW_REPO));
  });

  it('is stable across formats and runs', async () => {
    const stripGeneratedAt = (s: string): string => s.replace(/"generatedAt":\s*"[^"]*"/, '"generatedAt":"x"');
    const a = await cli(['sessions', '--redact', '--json']);
    const b = await cli(['sessions', '--redact', '--json']);
    assert.equal(stripGeneratedAt(a.out), stripGeneratedAt(b.out));
    const table = await cli(['sessions', '--redact']);
    assert.ok(table.out.includes(redactPath(RAW_REPO)), 'same hash used in table format too');
  });

  it('leaves output unredacted without the flag', async () => {
    const { out } = await cli(['sessions', '--json']);
    assert.ok(out.includes(RAW_REPO));
  });
});

describe('--currency', () => {
  it('converts the summary header, model table and totals footer consistently', async () => {
    const { out } = await cli(['local', '--currency', 'EUR']);
    const fx = 0.92;
    assert.ok(out.includes(formatUsd(TOTAL_COST, 'EUR', fx)), 'summary header total not converted');
    assert.ok(out.includes(formatUsd(15, 'EUR', fx)), 'opus row cost not converted');
    assert.ok(!out.includes(formatUsd(TOTAL_COST, 'USD', 1)), 'USD figure leaked in EUR output');
  });

  it('leaves USD output unchanged', async () => {
    const { out } = await cli(['local', '--currency', 'USD']);
    assert.ok(out.includes(formatUsd(TOTAL_COST, 'USD', 1)));
  });

  it('rejects an unknown currency with a clear error and exit code 1', async () => {
    const { code, out } = await cli(['local', '--currency', 'xyz']);
    assert.equal(code, 1);
    assert.match(out, /Unknown currency/i);
  });

  it('names the available currencies in the unknown-currency error', async () => {
    const { out } = await cli(['local', '--currency', 'xyz', '--pricing', bundledOnlyPricing()]);
    assert.match(out, /Available: USD, AUD, CAD, EUR, GBP, INR, JPY/);
  });

  it('accepts a lowercase code', async () => {
    const { out } = await cli(['local', '--currency', 'eur']);
    assert.ok(out.includes(formatUsd(TOTAL_COST, 'EUR', 0.92)));
  });

  it('converts JSON amounts and stamps the currency', async () => {
    const { out } = await cli(['local', '--currency', 'EUR', '--json']);
    const { data } = JSON.parse(out);
    assert.deepEqual(data.currency, { code: 'EUR', rate: 0.92 });
    assert.equal(data.totals.cost.total, TOTAL_COST * 0.92);
    assert.equal(data.byModel[0].cost.total, 15 * 0.92);
  });

  it('defaults JSON output to USD at rate 1 with untouched amounts', async () => {
    const { out } = await cli(['local', '--json']);
    const { data } = JSON.parse(out);
    assert.deepEqual(data.currency, { code: 'USD', rate: 1 });
    assert.equal(data.totals.cost.total, TOTAL_COST);
  });

  it('converts CSV amounts and labels them with cost_currency', async () => {
    const { out } = await cli(['models', '--currency', 'EUR', '--csv']);
    const [header = '', first = ''] = out.trim().split('\n');
    const cols = header.split(',');
    const values = first.split(',');
    assert.equal(values[cols.indexOf('cost_currency')], 'EUR');
    assert.equal(Number(values[cols.indexOf('cost_total')]), 15 * 0.92);
  });

  it('marks CSV output as USD by default', async () => {
    const { out } = await cli(['models', '--csv']);
    const [header = '', first = ''] = out.trim().split('\n');
    const cols = header.split(',');
    const values = first.split(',');
    assert.equal(values[cols.indexOf('cost_currency')], 'USD');
    assert.equal(Number(values[cols.indexOf('cost_total')]), 15);
  });

  it('converts the daily report in JSON', async () => {
    const { out } = await cli(['daily', '--currency', 'EUR', '--json']);
    const { data } = JSON.parse(out);
    assert.deepEqual(data.currency, { code: 'EUR', rate: 0.92 });
    const summed = data.rows.reduce((a: number, r: any) => a + r.cost.total, 0);
    assert.ok(Math.abs(summed - TOTAL_COST * 0.92) < 1e-6);
  });

  it('lists the available currencies in the pricing table', async () => {
    const { out } = await cli(['pricing', '--pricing', bundledOnlyPricing()]);
    assert.match(out, /Display currency: USD \(default\)/);
    assert.match(out, /Available via --currency: USD, AUD, CAD, EUR, GBP, INR, JPY/);
  });

  it('honours a user-defined currency from a pricing override', async () => {
    const pricingPath = join(dir, 'custom-fx.json');
    writeFileSync(pricingPath, JSON.stringify({ fxRates: { chf: 0.88 } }), 'utf8');
    const { out } = await cli(['local', '--currency', 'CHF', '--json', '--pricing', pricingPath]);
    const { data } = JSON.parse(out);
    assert.deepEqual(data.currency, { code: 'CHF', rate: 0.88 });
    assert.equal(data.totals.cost.total, TOTAL_COST * 0.88);
  });
});

describe('--top', () => {
  it('limits displayed rows and labels the footer with (top N of M)', async () => {
    const { out } = await cli(['models', '--top', '2']);
    assert.match(out, /TOTAL \(top 2 of 4\)/);
  });

  it('computes Share % against the full result set, not just displayed rows', async () => {
    const { out } = await cli(['models', '--top', '2']);
    // opus (15) and sonnet (3) are shown; full total is 19.5, so their true
    // share is ~76.9% and ~15.4% — they must NOT sum to (close to) 100%,
    // which would indicate share was computed only over the displayed rows.
    assert.ok(out.includes(formatPercent(15 / TOTAL_COST)), 'expected opus share relative to full total');
    assert.ok(out.includes(formatPercent(3 / TOTAL_COST)), 'expected sonnet share relative to full total');
    assert.ok(!out.includes(formatPercent(15 / (15 + 3))), 'share must not be relative to only the shown rows');
  });

  it('--all shows every row', async () => {
    const { out } = await cli(['models', '--all']);
    assert.match(out, /^TOTAL\s/m);
    assert.ok(!out.includes('top 2 of'));
    for (const model of ['claude-opus-5', 'claude-sonnet-5', 'gpt-5.6-sol', 'gpt-5.4-mini']) {
      assert.ok(out.includes(model), `expected ${model} row with --all`);
    }
  });

  it('--top all shows every row', async () => {
    const { out } = await cli(['models', '--top', 'all']);
    for (const model of ['claude-opus-5', 'claude-sonnet-5', 'gpt-5.6-sol', 'gpt-5.4-mini']) {
      assert.ok(out.includes(model));
    }
  });
});

describe('--since / --until window filtering', () => {
  it('narrows totals to the given window', async () => {
    const { out } = await cli(['local', '--since', '2026-01-08', '--until', '2026-01-18']);
    // Only the sonnet (3) and gpt-5.6-sol (1.25) events fall in this window.
    assert.ok(out.includes(formatUsd(3 + 1.25)));
    assert.ok(!out.includes(formatUsd(TOTAL_COST)));
  });

  it('--until is inclusive of its day', async () => {
    const { out } = await cli(['local', '--since', '2026-01-20', '--until', '2026-01-20']);
    assert.ok(out.includes(formatUsd(0.25)), 'the 01-20 event should be included');
  });
});

describe('--db', () => {
  it('errors clearly on a nonexistent db path with exit code 1', async () => {
    const { code, out } = await cliRaw(['local', '--db', join(dir, 'does-not-exist.db')]);
    assert.equal(code, 1);
    assert.match(out, /not found/i);
  });
});

describe('output format integrity', () => {
  const kinds: Array<[string, string]> = [
    ['local', 'local'],
    ['models', 'models'],
    ['sessions', 'sessions'],
    ['repos', 'repos'],
    ['daily', 'daily'],
  ];

  for (const [command, kind] of kinds) {
    it(`${command} --json parses with the expected envelope`, async () => {
      const { out } = await cli([command, '--json']);
      const parsed = JSON.parse(out);
      assert.equal(parsed.tool, 'copilot-stats');
      assert.equal(parsed.kind, kind);
      assert.ok(typeof parsed.version === 'string');
      assert.ok(typeof parsed.generatedAt === 'string');
      assert.ok('data' in parsed);
      assert.equal(stripAnsi(out), out, 'json output must contain no ANSI codes');
    });

    it(`${command} --csv has a header row and consistent column counts`, async () => {
      const { out } = await cli([command, '--csv']);
      const lines = out.split('\n').filter((l) => l.length > 0);
      assert.ok(lines.length >= 2, 'expected a header row plus at least one data row');
      const headerCols = lines[0]!.split(',').length;
      for (const line of lines.slice(1)) {
        assert.equal(line.split(',').length, headerCols, `row has different column count: ${line}`);
      }
      assert.equal(stripAnsi(out), out, 'csv output must contain no ANSI codes');
    });
  }
});

describe('--no-color / NO_COLOR', () => {
  it('produces zero ANSI escapes in table output', async () => {
    const { out } = await cli(['local']);
    assert.equal(stripAnsi(out), out);
  });

  it('NO_COLOR env var disables color even without --no-color', async () => {
    const prev = process.env.NO_COLOR;
    process.env.NO_COLOR = '1';
    try {
      const lines: string[] = [];
      await run(['local', '--db', dbPath, '--color'], (s) => lines.push(s));
      const out = lines.join('\n');
      assert.equal(stripAnsi(out), out);
    } finally {
      if (prev === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prev;
    }
  });
});

describe('--redact (leak regressions found during integration)', () => {
  it('hashes the free-text session summary', async () => {
    const { out } = await cli(['sessions', '--redact', '--json']);
    assert.ok(!out.includes(RAW_SUMMARY), 'raw session summary leaked');
    assert.ok(!out.includes('ClientCorp'), 'client name leaked via summary');
    assert.ok(out.includes(redactPath(RAW_SUMMARY, 'summary')), 'expected stable summary hash');
  });

  it('hashes absolute pricing source paths, which contain the OS username', async () => {
    const { out } = await cli(['local', '--redact', '--json']);
    const sources = JSON.parse(out).data.pricing.sources as string[];
    assert.ok(sources.length > 0, 'expected at least one pricing source');
    for (const s of sources) {
      assert.ok(!s.includes('/'), `pricing source path leaked: ${s}`);
      assert.ok(s.startsWith('path:'), `expected hashed pricing source, got ${s}`);
    }
  });

  it('leaves pricing sources readable without --redact', async () => {
    const { out } = await cli(['local', '--json']);
    const sources = JSON.parse(out).data.pricing.sources as string[];
    assert.ok(
      sources.some((s) => s.includes('pricing.default.json')),
      'expected a real pricing path when not redacting',
    );
  });
});

describe('redactOrgReport', () => {
  const baseOrgReport = () => ({
    org: 'AcmeCorp',
    window: { since: '2026-01-01', until: '2026-01-31' },
    billing: null,
    seatCostEstimate: null,
    usageItems: [
      {
        date: '2026-01-05',
        product: 'copilot',
        sku: 'premium_request',
        quantity: 10,
        unitType: 'request',
        pricePerUnit: 0.04,
        grossAmount: 0.4,
        discountAmount: 0,
        netAmount: 0.4,
        organizationName: 'AcmeCorp',
        repositoryName: 'AcmeCorp/secret-service',
      },
    ],
    usageBySku: [],
    usageTotals: { gross: 0.4, discount: 0, net: 0.4, quantity: 10 },
    metrics: null,
    warnings: ['AcmeCorp: token lacks scope'],
  });

  it('hashes the org name, per-item attribution and warning text', async () => {
    const { redactOrgReport } = await import('../src/report.js');
    const out = redactOrgReport(baseOrgReport());
    const blob = JSON.stringify(out);

    assert.ok(!blob.includes('AcmeCorp'), 'org name leaked');
    assert.ok(!blob.includes('secret-service'), 'repository attribution leaked');
    assert.equal(out.org, redactPath('AcmeCorp', 'org'));
    assert.equal(out.usageItems[0]?.organizationName, redactPath('AcmeCorp', 'org'));
    assert.equal(
      out.usageItems[0]?.repositoryName,
      redactPath('AcmeCorp/secret-service'),
    );
  });

  it('preserves the monetary figures, which are the point of the report', async () => {
    const { redactOrgReport } = await import('../src/report.js');
    const out = redactOrgReport(baseOrgReport());
    assert.equal(out.usageTotals.net, 0.4);
    assert.equal(out.usageItems[0]?.netAmount, 0.4);
    assert.equal(out.usageItems[0]?.sku, 'premium_request');
    assert.equal(out.usageItems[0]?.date, '2026-01-05');
  });
});
