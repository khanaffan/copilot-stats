import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { GitHubApi, GitHubApiError, buildOrgReport, monthsInRange } from '../src/data/githubApi.js';

/* ------------------------------------------------------------------ */
/* monthsInRange                                                        */
/* ------------------------------------------------------------------ */

describe('monthsInRange', () => {
  it('returns a single month when since and until fall in the same month', () => {
    assert.deepEqual(monthsInRange('2026-01-05', '2026-01-20'), [{ year: 2026, month: 1 }]);
  });

  it('spans multiple months inclusively', () => {
    assert.deepEqual(monthsInRange('2025-11-15', '2026-02-03'), [
      { year: 2025, month: 11 },
      { year: 2025, month: 12 },
      { year: 2026, month: 1 },
      { year: 2026, month: 2 },
    ]);
  });

  it('falls back to a single month when only one bound is given', () => {
    assert.deepEqual(monthsInRange('2026-03-10', null), [{ year: 2026, month: 3 }]);
    assert.deepEqual(monthsInRange(null, '2026-03-10'), [{ year: 2026, month: 3 }]);
  });

  it('returns an empty list when neither bound is given', () => {
    assert.deepEqual(monthsInRange(null, null), []);
  });
});

/* ------------------------------------------------------------------ */
/* Bug 1: --since/--until must drive the billing usage query, not just  */
/* the report's displayed window.                                      */
/* ------------------------------------------------------------------ */

describe('buildOrgReport honours --since/--until for billing usage', () => {
  it('queries getBillingUsage per requested month and concatenates usageItems', async () => {
    const calls: Array<{ year?: number; month?: number }> = [];

    class SpyApi extends GitHubApi {
      constructor() {
        super({ token: 'fake' });
      }
      override async getCopilotBilling(): Promise<never> {
        throw new GitHubApiError('nope', 404, '/x', null);
      }
      override async getBillingUsage(
        _org: string,
        opts: { year?: number; month?: number } = {},
      ): Promise<{ usageItems: import('../src/types.js').BillingUsageItem[] }> {
        calls.push({ year: opts.year, month: opts.month });
        // One item inside the requested window, one outside — proves post-fetch trimming.
        return {
          usageItems: [
            {
              date: `2026-${String(opts.month).padStart(2, '0')}-05`,
              product: 'copilot',
              sku: 'copilot_premium_requests',
              quantity: 1,
              unitType: 'requests',
              pricePerUnit: 0.04,
              grossAmount: 0.04,
              discountAmount: 0,
              netAmount: 0.04,
            },
            {
              date: `2026-${String(opts.month).padStart(2, '0')}-28`,
              product: 'copilot',
              sku: 'copilot_premium_requests',
              quantity: 1,
              unitType: 'requests',
              pricePerUnit: 0.04,
              grossAmount: 0.04,
              discountAmount: 0,
              netAmount: 0.04,
            },
          ],
        };
      }
      override async getCopilotMetrics(): Promise<never> {
        throw new GitHubApiError('nope', 404, '/x', null);
      }
    }

    const api = new SpyApi();
    const report = await buildOrgReport(api, 'acme', {
      since: '2026-01-01',
      until: '2026-02-10',
      seatPricePerMonth: 39,
      premiumRequestPrice: 0.04,
    });

    assert.deepEqual(calls, [
      { year: 2026, month: 1 },
      { year: 2026, month: 2 },
    ]);
    // Jan-05, Jan-28 (within since..until) and Feb-05 survive; only Feb-28 (past --until) is trimmed.
    assert.equal(report.usageItems.length, 3);
    assert.ok(report.usageItems.every((i) => i.date <= '2026-02-10'));
    assert.ok(!report.usageItems.some((i) => i.date === '2026-02-28'));
    assert.deepEqual(report.window, { since: '2026-01-01', until: '2026-02-10' });
    // No warning about mislabelling since the window was actually honoured.
    assert.ok(!report.warnings.some((w) => w.includes('current GitHub billing period')));
  });

  it('adds a clarifying warning instead of mislabelling when no window is given', async () => {
    class NoDatesApi extends GitHubApi {
      constructor() {
        super({ token: 'fake' });
      }
      override async getCopilotBilling(): Promise<never> {
        throw new GitHubApiError('nope', 404, '/x', null);
      }
      override async getBillingUsage(): Promise<{ usageItems: import('../src/types.js').BillingUsageItem[] }> {
        return { usageItems: [] };
      }
      override async getCopilotMetrics(): Promise<never> {
        throw new GitHubApiError('nope', 404, '/x', null);
      }
    }

    const report = await buildOrgReport(new NoDatesApi(), 'acme', {
      since: null,
      until: null,
      seatPricePerMonth: 39,
      premiumRequestPrice: 0.04,
    });

    assert.ok(
      report.warnings.some((w) => w.includes('current GitHub billing period')),
      'expected a warning clarifying the report reflects the current billing period',
    );
  });
});

/* ------------------------------------------------------------------ */
/* Bug 2: rate-limit retries must be bounded, not infinite.             */
/* ------------------------------------------------------------------ */

describe('GitHubApi rate-limit retry bound', () => {
  it('rejects within a bounded number of attempts instead of hanging forever', async () => {
    const prevFetch = globalThis.fetch;
    let callCount = 0;
    globalThis.fetch = (async () => {
      callCount += 1;
      // Always rate-limited, resetting shortly in the future so any retry sleep stays short but
      // stays comfortably positive despite integer-second rounding.
      const resetEpochSec = Math.ceil((Date.now() + 2000) / 1000);
      return new Response('{}', {
        status: 403,
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(resetEpochSec),
          'content-type': 'application/json',
        },
      });
    }) as typeof fetch;

    try {
      const api = new GitHubApi({ token: 'fake' });
      const start = Date.now();
      await assert.rejects(
        () => api.getCopilotBilling('acme'),
        (err: unknown) => err instanceof GitHubApiError,
      );
      const elapsedMs = Date.now() - start;

      // Bounded: must not retry indefinitely. A handful of short sleeps at most.
      assert.ok(callCount > 1 && callCount <= 5, `expected a bounded number of attempts, got ${callCount}`);
      assert.ok(elapsedMs < 10_000, `expected the bounded retries to resolve quickly, took ${elapsedMs}ms`);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

/* ------------------------------------------------------------------ */
/* Bug 3: pagination must use the `per_page` query parameter.           */
/* ------------------------------------------------------------------ */

describe('GitHubApi pagination query parameters', () => {
  it('sends per_page (not perPage) on the first paginated request', async () => {
    const prevFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      seenUrls.push(url);
      return new Response(JSON.stringify({ total_seats: 0, seats: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const api = new GitHubApi({ token: 'fake' });
      await api.getCopilotSeats('acme');
      assert.equal(seenUrls.length, 1);
      const url = new URL(seenUrls[0]!);
      assert.equal(url.searchParams.get('per_page'), '100');
      assert.equal(url.searchParams.get('perPage'), null);
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});

/* ------------------------------------------------------------------ */
/* Bug 4: buildOrgReport must not perform the wasted seats pagination.  */
/* ------------------------------------------------------------------ */

describe('GitHubApi.getCopilotSeats remains public but unused by buildOrgReport', () => {
  it('buildOrgReport never issues a request to the seats endpoint', async () => {
    const prevFetch = globalThis.fetch;
    const seenUrls: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/copilot/billing/seats')) {
        throw new Error('buildOrgReport must not call the seats endpoint');
      }
      return new Response('not found', { status: 404, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    try {
      const api = new GitHubApi({ token: 'fake' });
      await buildOrgReport(api, 'acme', {
        since: null,
        until: null,
        seatPricePerMonth: 39,
        premiumRequestPrice: 0.04,
      });
      assert.ok(!seenUrls.some((u) => u.includes('/copilot/billing/seats')));
    } finally {
      globalThis.fetch = prevFetch;
    }
  });
});
