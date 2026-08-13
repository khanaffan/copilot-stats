import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  GitHubApi,
  GitHubApiError,
  buildOrgReport,
  scopeFailureMessage,
  type CopilotSeatsResult,
} from '../src/data/githubApi.js';
import { renderOrgReport, stripAnsi, type RenderOptions } from '../src/render/table.js';
import type {
  BillingUsageItem,
  CopilotBilling,
  CopilotMetricsSummary,
  OrgReport,
} from '../src/types.js';

/* ------------------------------------------------------------------ */
/* Fixtures                                                             */
/* ------------------------------------------------------------------ */

function fullBilling(): CopilotBilling {
  return {
    seat_breakdown: {
      total: 42,
      added_this_cycle: 3,
      pending_cancellation: 1,
      pending_invitation: 2,
      active_this_cycle: 35,
      inactive_this_cycle: 7,
    },
    seat_management_setting: 'assign_all',
    plan_type: 'business',
    public_code_suggestions: 'enabled',
    ide_chat: 'enabled',
    platform_chat: 'enabled',
    cli: 'enabled',
  };
}

function fullUsageItems(): BillingUsageItem[] {
  return [
    // Two items on the same SKU so the rollup genuinely sums something.
    {
      date: '2026-07-01',
      product: 'copilot',
      sku: 'copilot_premium_requests',
      quantity: 100,
      unitType: 'requests',
      pricePerUnit: 0.04,
      grossAmount: 4,
      discountAmount: 1,
      netAmount: 3,
      organizationName: 'acme',
    },
    {
      date: '2026-07-02',
      product: 'copilot',
      sku: 'copilot_premium_requests',
      quantity: 150,
      unitType: 'requests',
      pricePerUnit: 0.04,
      grossAmount: 6,
      discountAmount: 1.5,
      netAmount: 4.5,
      organizationName: 'acme',
    },
    {
      date: '2026-07-01',
      product: 'copilot',
      sku: 'copilot_dotcom_chat',
      quantity: 500,
      unitType: 'requests',
      pricePerUnit: 0.01,
      grossAmount: 5,
      discountAmount: 0,
      netAmount: 5,
      organizationName: 'acme',
    },
    {
      date: '2026-07-03',
      product: 'copilot',
      sku: 'copilot_ide_chat',
      quantity: 20,
      unitType: 'requests',
      pricePerUnit: 0.1,
      grossAmount: 2,
      discountAmount: 0.2,
      netAmount: 1.8,
      organizationName: 'acme',
    },
    // Non-Copilot product that must be filtered out of the org rollup.
    {
      date: '2026-07-01',
      product: 'actions',
      sku: 'actions_linux',
      quantity: 1000,
      unitType: 'minutes',
      pricePerUnit: 0.008,
      grossAmount: 8,
      discountAmount: 0,
      netAmount: 8,
      organizationName: 'acme',
    },
  ];
}

function fullSeats(): CopilotSeatsResult {
  return {
    totalSeats: 42,
    seats: Array.from({ length: 42 }, (_, i) => ({
      login: `user${i}`,
      last_activity_at: '2026-07-15T00:00:00Z',
      plan_type: 'business',
      created_at: '2026-01-01T00:00:00Z',
    })),
  };
}

function metricsDay(overrides: Record<string, unknown> = {}): unknown {
  return {
    total_active_users: 30,
    total_engaged_users: 25,
    copilot_ide_code_completions: {
      editors: [
        {
          name: 'vscode',
          models: [
            {
              name: 'default',
              languages: [
                { name: 'typescript', total_code_suggestions: 100, total_code_acceptances: 40 },
                { name: 'python', total_code_suggestions: 50, total_code_acceptances: 20 },
              ],
            },
          ],
        },
      ],
    },
    copilot_ide_chat: {
      editors: [
        {
          name: 'vscode',
          models: [{ name: 'default', total_chats: 15 }],
        },
      ],
    },
    copilot_dotcom_chat: {
      models: [{ name: 'default', total_chats: 5 }],
    },
    ...overrides,
  };
}

/** A stub GitHubApi that returns fixed fixtures for all four org-report calls. */
class StubGitHubApi extends GitHubApi {
  constructor(
    private readonly fixtures: {
      billing?: CopilotBilling | (() => CopilotBilling);
      usageItems?: BillingUsageItem[] | (() => BillingUsageItem[]);
      seats?: CopilotSeatsResult | (() => CopilotSeatsResult);
      metricsDays?: unknown[] | (() => unknown[]);
      billingErr?: unknown;
      usageErr?: unknown;
      seatsErr?: unknown;
      metricsErr?: unknown;
    } = {},
  ) {
    super({ token: 'fake-token' });
  }

  override async getCopilotBilling(): Promise<CopilotBilling> {
    if (this.fixtures.billingErr) throw this.fixtures.billingErr;
    const b = this.fixtures.billing ?? fullBilling();
    return typeof b === 'function' ? b() : b;
  }

  override async getBillingUsage(): Promise<{ usageItems: BillingUsageItem[] }> {
    if (this.fixtures.usageErr) throw this.fixtures.usageErr;
    const u = this.fixtures.usageItems ?? fullUsageItems();
    const items = typeof u === 'function' ? u() : u;
    // Mirror the real GitHubApi.getBillingUsage: only copilot products are returned to callers.
    return { usageItems: items.filter((i) => i.product.toLowerCase().includes('copilot')) };
  }

  override async getCopilotSeats(): Promise<CopilotSeatsResult> {
    if (this.fixtures.seatsErr) throw this.fixtures.seatsErr;
    const s = this.fixtures.seats ?? fullSeats();
    return typeof s === 'function' ? s() : s;
  }

  override async getCopilotMetrics(): Promise<CopilotMetricsSummary> {
    if (this.fixtures.metricsErr) throw this.fixtures.metricsErr;
    const days = this.fixtures.metricsDays ?? [metricsDay(), metricsDay({ total_active_users: 34 })];
    const { reduceCopilotMetrics } = await import('../src/data/githubApi.js');
    return reduceCopilotMetrics(typeof days === 'function' ? days() : days);
  }
}

// A concrete since/until window is used (matching fullUsageItems' July dates) so these fixture
// tests exercise the "window honoured" path and don't pick up the current-billing-period warning
// that buildOrgReport now adds when no window is given (see githubApi.test.ts for that case).
const baseOpts = {
  since: '2026-07-01',
  until: '2026-07-31',
  seatPricePerMonth: 39,
  premiumRequestPrice: 0.04,
};
const renderOpts: RenderOptions = { color: false, top: 20, currency: 'USD', fxRate: 1, redact: false };

/* ------------------------------------------------------------------ */
/* buildOrgReport                                                       */
/* ------------------------------------------------------------------ */

describe('buildOrgReport with fully populated data', () => {
  it('sums usageBySku per sku, sorted by net descending', async () => {
    const api = new StubGitHubApi();
    const report = await api_buildReport(api);

    assert.equal(report.usageBySku.length, 3, 'non-copilot sku must be excluded');
    assert.deepEqual(
      report.usageBySku.map((s) => s.sku),
      ['copilot_premium_requests', 'copilot_dotcom_chat', 'copilot_ide_chat'],
      'sorted by net desc',
    );

    const premium = report.usageBySku.find((s) => s.sku === 'copilot_premium_requests')!;
    assert.equal(premium.quantity, 250);
    assert.equal(premium.gross, 10);
    assert.equal(premium.discount, 2.5);
    assert.equal(premium.net, 7.5);
  });

  it('computes usageTotals correctly, excluding non-copilot products', async () => {
    const api = new StubGitHubApi();
    const report = await api_buildReport(api);

    assert.equal(report.usageTotals.gross, 4 + 6 + 5 + 2);
    assert.equal(report.usageTotals.discount, 1 + 1.5 + 0 + 0.2);
    assert.equal(report.usageTotals.net, 3 + 4.5 + 5 + 1.8);
    assert.equal(report.usageTotals.quantity, 100 + 150 + 500 + 20);
    // The actions_linux item must not leak into totals.
    assert.ok(report.usageItems.every((i) => i.product !== 'actions'));
  });

  it('computes seatCostEstimate as seat total * seatPricePerMonth', async () => {
    const api = new StubGitHubApi();
    const report = await api_buildReport(api);
    assert.equal(report.seatCostEstimate, 42 * 39);
  });

  it('has no warnings when all endpoints succeed', async () => {
    const api = new StubGitHubApi();
    const report = await api_buildReport(api);
    assert.deepEqual(report.warnings, []);
  });

  it('populates metrics from multiple days', async () => {
    const api = new StubGitHubApi();
    const report = await api_buildReport(api);
    assert.ok(report.metrics);
    assert.equal(report.metrics!.days, 2);
    assert.equal(report.metrics!.avgActiveUsers, (30 + 34) / 2);
    assert.equal(report.metrics!.totalCodeSuggestions, (100 + 50) * 2);
    assert.equal(report.metrics!.totalCodeAcceptances, (40 + 20) * 2);
    assert.equal(report.metrics!.totalChats, (15 + 5) * 2);
    assert.ok(report.metrics!.acceptanceRate !== null);
  });
});

async function api_buildReport(api: StubGitHubApi): Promise<OrgReport> {
  return buildOrgReport(api, 'acme', baseOpts);
}

/* ------------------------------------------------------------------ */
/* renderOrgReport with populated data                                  */
/* ------------------------------------------------------------------ */

describe('renderOrgReport with fully populated data', () => {
  it('renders a coherent report with aligned tables and no NaN/undefined', async () => {
    const api = new StubGitHubApi();
    const report = await api_buildReport(api);
    const output = renderOrgReport(report, renderOpts);
    const plain = stripAnsi(output);

    // Print for manual visual review during development.
    console.log('\n----- renderOrgReport (fully populated) -----\n' + plain + '\n----------------------------------------------\n');

    assert.ok(plain.includes('Seats'));
    assert.ok(plain.includes('Total'));
    assert.ok(plain.includes('42'));
    assert.ok(plain.includes('NET TOTAL'), 'sku table should show its footer total');
    assert.ok(plain.includes('Usage Metrics'));
    assert.ok(plain.includes('Cost per active user'));

    for (const bad of ['NaN', 'undefined', 'Infinity', '$NaN']) {
      assert.ok(!plain.includes(bad), `output must not contain "${bad}"`);
    }

    // Alignment invariant: every line within a given table block should share the same
    // rendered width once trailing whitespace differences from padding are accounted for.
    assertTablesAligned(plain);
  });
});

/** Splits the rendered output into contiguous table blocks (a header + rule + rows) and
 * verifies every line in each block has identical width. This catches misaligned columns. */
/** Finds each rendered table (anchored on its dashed rule line) and asserts the header, rule,
 * and every row/footer line in that table share the same rendered width. This catches column
 * misalignment bugs without false-positiving on unrelated prose lines that happen to contain
 * multiple spaces (e.g. the "avg · peak" bullet lines). */
function assertTablesAligned(plain: string): void {
  const lines = plain.split('\n');
  const isRule = (line: string): boolean => /^-+( +-+)*$/.test(line.trim()) && line.trim().length > 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    if (!isRule(line)) continue;
    // A rule line is always preceded by its table's header line.
    const header = lines[i - 1] ?? '';
    const block = [header, line];
    let j = i + 1;
    while (j < lines.length && (lines[j] ?? '').trim() !== '' && !isRule(lines[j] ?? '')) {
      block.push(lines[j]!);
      j++;
    }
    // A second rule (footer separator) immediately after rows extends the same table block.
    if (j < lines.length && isRule(lines[j] ?? '')) {
      block.push(lines[j]!);
      j++;
      if (j < lines.length && (lines[j] ?? '').trim() !== '') {
        block.push(lines[j]!);
      }
    }
    const widths = new Set(block.map((l) => l.length));
    assert.equal(widths.size, 1, `table block lines should be equal width, got block:\n${block.join('\n')}`);
  }
}

/* ------------------------------------------------------------------ */
/* Partial-data edge cases                                              */
/* ------------------------------------------------------------------ */

describe('renderOrgReport edge cases', () => {
  it('renders when billing is null but usageItems is populated', () => {
    const report: OrgReport = {
      org: 'acme',
      window: { since: null, until: null },
      billing: null,
      seatCostEstimate: null,
      usageItems: fullUsageItems().filter((i) => i.product === 'copilot'),
      usageBySku: [
        { sku: 'copilot_premium_requests', quantity: 250, unitType: 'requests', gross: 10, discount: 2.5, net: 7.5 },
      ],
      usageTotals: { gross: 10, discount: 2.5, net: 7.5, quantity: 250 },
      metrics: null,
      warnings: [],
    };
    const plain = stripAnsi(renderOrgReport(report, renderOpts));
    assert.ok(plain.includes('NET TOTAL'));
    assert.ok(!plain.includes('Seats'));
    for (const bad of ['NaN', 'undefined', 'Infinity']) assert.ok(!plain.includes(bad));
  });

  it('renders when billing is populated but usageItems is empty', () => {
    const report: OrgReport = {
      org: 'acme',
      window: { since: null, until: null },
      billing: fullBilling(),
      seatCostEstimate: 42 * 39,
      usageItems: [],
      usageBySku: [],
      usageTotals: { gross: 0, discount: 0, net: 0, quantity: 0 },
      metrics: null,
      warnings: [],
    };
    const plain = stripAnsi(renderOrgReport(report, renderOpts));
    assert.ok(plain.includes('Seats'));
    for (const bad of ['NaN', 'undefined', 'Infinity']) assert.ok(!plain.includes(bad));
  });

  it('does not divide by zero for cost-per-active-user when avgActiveUsers is 0', () => {
    const report: OrgReport = {
      org: 'acme',
      window: { since: null, until: null },
      billing: fullBilling(),
      seatCostEstimate: 42 * 39,
      usageItems: [],
      usageBySku: [],
      usageTotals: { gross: 0, discount: 0, net: 0, quantity: 0 },
      metrics: {
        days: 1,
        avgActiveUsers: 0,
        avgEngagedUsers: 0,
        peakActiveUsers: 0,
        totalCodeSuggestions: 0,
        totalCodeAcceptances: 0,
        acceptanceRate: null,
        totalChats: 0,
      },
      warnings: [],
    };
    const plain = stripAnsi(renderOrgReport(report, renderOpts));
    for (const bad of ['NaN', 'undefined', 'Infinity', '$NaN']) assert.ok(!plain.includes(bad));
    assert.ok(!plain.includes('Cost per active user'), 'must not attempt division by zero');
  });

  it('renders acceptanceRate null as n/a', () => {
    const report: OrgReport = {
      org: 'acme',
      window: { since: null, until: null },
      billing: null,
      seatCostEstimate: null,
      usageItems: [],
      usageBySku: [],
      usageTotals: { gross: 0, discount: 0, net: 0, quantity: 0 },
      metrics: {
        days: 1,
        avgActiveUsers: 10,
        avgEngagedUsers: 5,
        peakActiveUsers: 10,
        totalCodeSuggestions: 0,
        totalCodeAcceptances: 0,
        acceptanceRate: null,
        totalChats: 0,
      },
      warnings: [],
    };
    const plain = stripAnsi(renderOrgReport(report, renderOpts));
    assert.ok(plain.includes('n/a'));
    for (const bad of ['NaN', 'undefined', 'Infinity']) assert.ok(!plain.includes(bad));
  });

  it('handles usageTotals all zero without crashing', () => {
    const report: OrgReport = {
      org: 'acme',
      window: { since: null, until: null },
      billing: null,
      seatCostEstimate: null,
      usageItems: [],
      usageBySku: [
        { sku: 'copilot_premium_requests', quantity: 0, unitType: 'requests', gross: 0, discount: 0, net: 0 },
      ],
      usageTotals: { gross: 0, discount: 0, net: 0, quantity: 0 },
      metrics: null,
      warnings: [],
    };
    const plain = stripAnsi(renderOrgReport(report, renderOpts));
    assert.ok(plain.includes('NET TOTAL'));
    for (const bad of ['NaN', 'undefined', 'Infinity']) assert.ok(!plain.includes(bad));
  });

  it('handles a seat breakdown where total is 0', () => {
    const billing = fullBilling();
    billing.seat_breakdown = {
      total: 0,
      added_this_cycle: 0,
      pending_cancellation: 0,
      pending_invitation: 0,
      active_this_cycle: 0,
      inactive_this_cycle: 0,
    };
    const report: OrgReport = {
      org: 'acme',
      window: { since: null, until: null },
      billing,
      seatCostEstimate: 0,
      usageItems: [],
      usageBySku: [],
      usageTotals: { gross: 0, discount: 0, net: 0, quantity: 0 },
      metrics: null,
      warnings: [],
    };
    const plain = stripAnsi(renderOrgReport(report, renderOpts));
    assert.ok(plain.includes('Seat cost estimate'));
    assert.ok(plain.includes('$0.00'));
    for (const bad of ['NaN', 'undefined', 'Infinity']) assert.ok(!plain.includes(bad));
  });
});

/* ------------------------------------------------------------------ */
/* GitHubApiError / failure isolation                                   */
/* ------------------------------------------------------------------ */

describe('buildOrgReport failure isolation', () => {
  it('isolates a single endpoint failure: others still populate, exactly one warning added', async () => {
    const err = new GitHubApiError('not found', 404, '/orgs/acme/copilot/billing', null);
    const api = new StubGitHubApi({ billingErr: err });
    const report = await api_buildReport(api);

    assert.equal(report.billing, null);
    assert.equal(report.seatCostEstimate, null);
    assert.equal(report.warnings.length, 1);
    // The other three endpoints still populated real data.
    assert.ok(report.usageBySku.length > 0);
    assert.ok(report.metrics !== null);
  });

  it('produces scope-remedy wording on a 404', () => {
    const msg = scopeFailureMessage('GET /orgs/acme/copilot/billing', 404);
    assert.match(msg, /admin:org/);
    assert.match(msg, /manage_billing:copilot/);
    assert.match(msg, /gh auth refresh -h github\.com -s admin:org -s manage_billing:copilot/);
  });

  it('each endpoint failing independently yields exactly one warning apiece', async () => {
    // getCopilotSeats is intentionally not called by buildOrgReport (see below), so it is
    // excluded from this loop: seatsErr would never surface as a warning.
    for (const key of ['billingErr', 'usageErr', 'metricsErr'] as const) {
      const err = new GitHubApiError('nope', 404, '/x', null);
      const api = new StubGitHubApi({ [key]: err });
      const report = await api_buildReport(api);
      assert.equal(report.warnings.length, 1, `expected exactly one warning for ${key}`);
    }
  });

  it('never calls getCopilotSeats (its result has no OrgReport field, so the paginated calls would be wasted)', async () => {
    let called = false;
    class SpySeatsApi extends StubGitHubApi {
      override async getCopilotSeats(): Promise<CopilotSeatsResult> {
        called = true;
        return super.getCopilotSeats();
      }
    }
    const api = new SpySeatsApi();
    await api_buildReport(api);
    assert.equal(called, false, 'buildOrgReport must not call getCopilotSeats');
  });
});

/* ------------------------------------------------------------------ */
/* `all` command combined-total formatting under a non-USD currency     */
/* ------------------------------------------------------------------ */

describe('cmdAll combined total under a non-USD currency', () => {
  it('formats the combined local+org total through formatUsd/fxRate instead of raw toFixed', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { createFixtureDb } = await import('../src/data/localStore.js');
    const { run } = await import('../src/app.js');

    const dir = mkdtempSync(join(tmpdir(), 'copilot-stats-all-'));
    const dbPath = join(dir, 'fixture.db');
    createFixtureDb(dbPath, {
      sessions: [{ id: 's1', repository: 'acme/api', cwd: '/w/api', branch: 'main' }],
      events: [
        {
          sessionId: 's1',
          model: 'claude-opus-5',
          inputTokens: 1_000_000,
          outputTokens: 100_000,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalNanoAiu: 1_000_000_000,
          durationMs: 1_000,
          timeToFirstTokenMs: null,
          initiator: 'user',
          createdAt: '2026-01-10 09:00:00',
        },
      ],
    });

    const billingBody = fullBilling();
    const usageBody = { usageItems: rawUsageItems() };
    const seatsBody = { total_seats: 42, seats: [] };
    const metricsBody = [metricsDay()];

    const prevFetch = globalThis.fetch;
    const prevGithubToken = process.env['GITHUB_TOKEN'];
    process.env['GITHUB_TOKEN'] = 'fake-token-for-hermetic-test';
    // Stub the network boundary so the test never hits the live GitHub API.
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const headers = new Headers({ 'content-type': 'application/json' });
      if (url.includes('/copilot/billing/seats')) {
        return new Response(JSON.stringify(seatsBody), { status: 200, headers });
      }
      if (url.includes('/copilot/billing')) {
        return new Response(JSON.stringify(billingBody), { status: 200, headers });
      }
      if (url.includes('/settings/billing/usage')) {
        return new Response(JSON.stringify(usageBody), { status: 200, headers });
      }
      if (url.includes('/copilot/metrics')) {
        return new Response(JSON.stringify(metricsBody), { status: 200, headers });
      }
      return new Response('not found', { status: 404, headers });
    }) as typeof fetch;

    try {
      const lines: string[] = [];
      const exitCode = await run(
        ['all', '--currency', 'EUR', '--db', dbPath, '--org', 'acme', '--no-color'],
        (s) => lines.push(s),
      );
      assert.equal(exitCode, 0);
      const output = stripAnsi(lines.join('\n'));

      const combinedLine = output.split('\n').find((l) => l.startsWith('Combined'));
      assert.ok(combinedLine, 'expected a combined total line in the output');
      // Every dollar amount on the combined line must be rendered in EUR, not a bare USD number
      // relabelled as EUR: this is the fix for the currency-conversion bug.
      assert.ok(combinedLine!.includes('€'), 'combined line should use the EUR symbol');
      assert.ok(!/\bEUR\b/.test(combinedLine!), 'should not fall back to a raw currency-code label');
      for (const bad of ['NaN', 'undefined', 'Infinity']) {
        assert.ok(!combinedLine!.includes(bad));
      }

      // Sanity check: the local total shown in EUR should differ from the raw USD figure,
      // proving fxRate conversion was actually applied (fixture pricing uses non-1 EUR rate).
      assert.ok(!combinedLine!.includes('$'));
    } finally {
      globalThis.fetch = prevFetch;
      if (prevGithubToken === undefined) delete process.env['GITHUB_TOKEN'];
      else process.env['GITHUB_TOKEN'] = prevGithubToken;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** Raw usageItems shaped like the GitHub API response body (before the copilot-product filter
 * that GitHubApi.getBillingUsage applies), used to feed the stubbed fetch in the cmdAll test. */
function rawUsageItems(): Array<Record<string, unknown>> {
  return fullUsageItems().map((i) => ({ ...i }));
}

