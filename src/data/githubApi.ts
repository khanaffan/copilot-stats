import type {
  BillingUsageItem,
  CopilotBilling,
  CopilotMetricsSummary,
  OrgReport,
} from '../types.js';

const DEFAULT_BASE_URL = 'https://api.github.com';
const REMEDY_CMD = 'gh auth refresh -h github.com -s admin:org -s manage_billing:copilot';

export interface GitHubApiOptions {
  token: string;
  baseUrl?: string;
  verbose?: boolean;
}

export class GitHubApiError extends Error {
  status: number;
  endpoint: string;
  scopes: string[] | null;

  constructor(message: string, status: number, endpoint: string, scopes: string[] | null) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.endpoint = endpoint;
    this.scopes = scopes;
  }
}

export interface CopilotSeatsResult {
  totalSeats: number;
  seats: Array<{ login: string; last_activity_at: string | null; plan_type?: string; created_at?: string }>;
}

function parseLinkHeader(link: string | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!link) return out;
  for (const part of link.split(',')) {
    const match = /<([^>]+)>;\s*rel="([^"]+)"/.exec(part.trim());
    if (match && match[1] && match[2]) {
      out[match[2]] = match[1];
    }
  }
  return out;
}

function isCopilotFailure(status: number): boolean {
  return status === 403 || status === 404;
}

/** Builds a human-readable remediation message for a scope/permission failure. */
export function scopeFailureMessage(endpoint: string, status: number): string {
  return (
    `${endpoint} failed with ${status} — this usually means the token lacks the required scope ` +
    `(admin:org / manage_billing:copilot), or the org has no Copilot subscription. ` +
    `Try: ${REMEDY_CMD}`
  );
}

export class GitHubApi {
  private readonly token: string;
  private readonly baseUrl: string;
  private readonly verbose: boolean;
  /** Scopes recorded from the most recent response's x-oauth-scopes header. */
  lastScopes: string[] | null = null;

  constructor(opts: GitHubApiOptions) {
    this.token = opts.token;
    this.baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
    this.verbose = opts.verbose ?? false;
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async request<T>(
    path: string,
    params?: Record<string, string | number | undefined>,
    init?: { method?: string }
  ): Promise<{ data: T; headers: Headers }> {
    const url = new URL(path.startsWith('http') ? path : `${this.baseUrl}${path}`);
    if (params) {
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }

    const method = init?.method ?? 'GET';
    let attempt = 0;
    const maxAttempts = 3;

    for (;;) {
      attempt += 1;
      const res = await fetch(url.toString(), {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'copilot-stats',
        },
      });

      const scopesHeader = res.headers.get('x-oauth-scopes');
      if (scopesHeader !== null) {
        this.lastScopes = scopesHeader
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      }

      if (this.verbose) {
        process.stderr.write(`[githubApi] ${method} ${url.pathname}${url.search} -> ${res.status}\n`);
      }

      const remaining = res.headers.get('x-ratelimit-remaining');
      const isRateLimited = (res.status === 403 || res.status === 429) && remaining === '0';

      if (isRateLimited) {
        const resetHeader = res.headers.get('x-ratelimit-reset');
        const resetEpochSec = resetHeader ? Number(resetHeader) : NaN;
        const waitMs = Number.isFinite(resetEpochSec) ? resetEpochSec * 1000 - Date.now() : NaN;
        if (Number.isFinite(waitMs) && waitMs > 0 && waitMs <= 60_000 && attempt < maxAttempts) {
          await this.sleep(waitMs + 250);
          continue;
        }
        const resetDate = Number.isFinite(resetEpochSec) ? new Date(resetEpochSec * 1000).toISOString() : 'unknown';
        throw new GitHubApiError(
          `Rate limited by GitHub API. Limit resets at ${resetDate}.`,
          res.status,
          url.pathname,
          this.lastScopes
        );
      }

      const retryAfter = res.headers.get('retry-after');
      if (res.status === 429 && retryAfter) {
        const retryMs = Number(retryAfter) * 1000;
        if (Number.isFinite(retryMs) && retryMs > 0 && attempt < maxAttempts) {
          await this.sleep(retryMs);
          continue;
        }
      }

      if (res.status >= 500 && res.status < 600 && attempt < maxAttempts) {
        await this.sleep(2 ** attempt * 250);
        continue;
      }

      if (!res.ok) {
        let bodyMessage = '';
        try {
          const body = await res.json();
          if (body && typeof body === 'object' && 'message' in body) {
            bodyMessage = String((body as { message?: unknown }).message ?? '');
          }
        } catch {
          // ignore body parse errors
        }
        const message = bodyMessage
          ? `${method} ${url.pathname} failed: ${res.status} ${bodyMessage}`
          : `${method} ${url.pathname} failed with status ${res.status}`;
        throw new GitHubApiError(message, res.status, url.pathname, this.lastScopes);
      }

      if (res.status === 204) {
        return { data: undefined as T, headers: res.headers };
      }

      const data = (await res.json()) as T;
      return { data, headers: res.headers };
    }
  }

  private async paginate<T>(
    path: string,
    params: Record<string, string | number | undefined>,
    extract: (data: unknown) => T[]
  ): Promise<T[]> {
    const results: T[] = [];
    let nextUrl: string | null = path;
    let nextParams: Record<string, string | number | undefined> | undefined = { per_page: 100, ...params };

    while (nextUrl) {
      const { data, headers } = await this.request<unknown>(nextUrl, nextParams);
      results.push(...extract(data));
      const links = parseLinkHeader(headers.get('link'));
      const next = links['next'];
      if (next) {
        nextUrl = next;
        nextParams = undefined;
      } else {
        nextUrl = null;
      }
    }
    return results;
  }

  async getBillingUsage(
    org: string,
    opts: { year?: number; month?: number; day?: number; hour?: number } = {}
  ): Promise<{ usageItems: BillingUsageItem[] }> {
    const params: Record<string, string | number | undefined> = {
      year: opts.year,
      month: opts.month,
      day: opts.day,
      hour: opts.hour,
    };

    const primary = `/organizations/${org}/settings/billing/usage`;
    const fallback = `/orgs/${org}/settings/billing/usage`;

    let raw: unknown;
    try {
      const { data } = await this.request<{ usageItems?: unknown[] }>(primary, params);
      raw = data;
    } catch (err) {
      if (err instanceof GitHubApiError && err.status === 404) {
        const { data } = await this.request<{ usageItems?: unknown[] }>(fallback, params);
        raw = data;
      } else {
        throw err;
      }
    }

    const items = Array.isArray((raw as { usageItems?: unknown[] })?.usageItems)
      ? ((raw as { usageItems: unknown[] }).usageItems as Record<string, unknown>[])
      : [];

    const usageItems: BillingUsageItem[] = items
      .filter((item) => {
        const product = String(item['product'] ?? '');
        return product.toLowerCase().includes('copilot');
      })
      .map((item) => ({
        date: String(item['date'] ?? ''),
        product: String(item['product'] ?? ''),
        sku: String(item['sku'] ?? ''),
        quantity: Number(item['quantity'] ?? 0),
        unitType: String(item['unitType'] ?? ''),
        pricePerUnit: Number(item['pricePerUnit'] ?? 0),
        grossAmount: Number(item['grossAmount'] ?? 0),
        discountAmount: Number(item['discountAmount'] ?? 0),
        netAmount: Number(item['netAmount'] ?? 0),
        organizationName: item['organizationName'] !== undefined ? String(item['organizationName']) : undefined,
        repositoryName: item['repositoryName'] !== undefined ? String(item['repositoryName']) : undefined,
      }));

    return { usageItems };
  }

  async getCopilotBilling(org: string): Promise<CopilotBilling> {
    const { data } = await this.request<CopilotBilling>(`/orgs/${org}/copilot/billing`);
    return data;
  }

  async getCopilotSeats(org: string): Promise<CopilotSeatsResult> {
    interface SeatsPage {
      total_seats?: number;
      seats?: Array<{ login?: string; assignee?: { login?: string }; last_activity_at?: string | null; plan_type?: string; created_at?: string }>;
    }

    let totalSeats = 0;
    const seats = await this.paginate<{ login: string; last_activity_at: string | null; plan_type?: string; created_at?: string }>(
      `/orgs/${org}/copilot/billing/seats`,
      {},
      (data) => {
        const page = data as SeatsPage;
        if (typeof page.total_seats === 'number') totalSeats = page.total_seats;
        const rawSeats = Array.isArray(page.seats) ? page.seats : [];
        return rawSeats.map((s) => ({
          login: s.login ?? s.assignee?.login ?? 'unknown',
          last_activity_at: s.last_activity_at ?? null,
          plan_type: s.plan_type,
          created_at: s.created_at,
        }));
      }
    );

    return { totalSeats, seats };
  }

  async getCopilotMetrics(
    org: string,
    opts: { since?: string | null; until?: string | null } = {}
  ): Promise<CopilotMetricsSummary> {
    const params: Record<string, string | number | undefined> = {
      since: opts.since ?? undefined,
      until: opts.until ?? undefined,
    };
    const { data } = await this.request<unknown[]>(`/orgs/${org}/copilot/metrics`, params);
    return reduceCopilotMetrics(Array.isArray(data) ? data : []);
  }

  async getUserOrgs(): Promise<string[]> {
    const orgs = await this.paginate<{ login?: string }>('/user/orgs', {}, (data) =>
      Array.isArray(data) ? (data as { login?: string }[]) : []
    );
    return orgs.map((o) => o.login).filter((login): login is string => Boolean(login));
  }
}

/** Defensively walks the nested Copilot metrics daily shape, summing suggestion/acceptance/chat counts. */
export function reduceCopilotMetrics(days: unknown[]): CopilotMetricsSummary {
  let totalActive = 0;
  let totalEngaged = 0;
  let peakActive = 0;
  let totalSuggestions = 0;
  let totalAcceptances = 0;
  let totalChats = 0;

  const asRecord = (v: unknown): Record<string, unknown> =>
    typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const asNumber = (v: unknown): number => {
    const n = Number(v ?? 0);
    return Number.isFinite(n) ? n : 0;
  };

  const dayEntries = Array.isArray(days) ? days : [];

  for (const rawDay of dayEntries) {
    const day = asRecord(rawDay);
    const activeUsers = asNumber(day['total_active_users']);
    const engagedUsers = asNumber(day['total_engaged_users']);
    totalActive += activeUsers;
    totalEngaged += engagedUsers;
    if (activeUsers > peakActive) peakActive = activeUsers;

    const completions = asRecord(day['copilot_ide_code_completions']);
    const editors = Array.isArray(completions['editors']) ? (completions['editors'] as unknown[]) : [];
    for (const rawEditor of editors) {
      const editor = asRecord(rawEditor);
      const models = Array.isArray(editor['models']) ? (editor['models'] as unknown[]) : [];
      for (const rawModel of models) {
        const model = asRecord(rawModel);
        const languages = Array.isArray(model['languages']) ? (model['languages'] as unknown[]) : [];
        for (const rawLanguage of languages) {
          const language = asRecord(rawLanguage);
          totalSuggestions += asNumber(language['total_code_suggestions']);
          totalAcceptances += asNumber(language['total_code_acceptances']);
        }
      }
    }

    const chat = asRecord(day['copilot_ide_chat']);
    const chatEditors = Array.isArray(chat['editors']) ? (chat['editors'] as unknown[]) : [];
    for (const rawEditor of chatEditors) {
      const editor = asRecord(rawEditor);
      const models = Array.isArray(editor['models']) ? (editor['models'] as unknown[]) : [];
      for (const rawModel of models) {
        totalChats += asNumber(asRecord(rawModel)['total_chats']);
      }
    }

    const platformChat = asRecord(day['copilot_dotcom_chat']);
    const platformModels = Array.isArray(platformChat['models']) ? (platformChat['models'] as unknown[]) : [];
    for (const rawModel of platformModels) {
      totalChats += asNumber(asRecord(rawModel)['total_chats']);
    }
  }

  const dayCount = dayEntries.length;
  return {
    days: dayCount,
    avgActiveUsers: dayCount > 0 ? totalActive / dayCount : 0,
    avgEngagedUsers: dayCount > 0 ? totalEngaged / dayCount : 0,
    peakActiveUsers: peakActive,
    totalCodeSuggestions: totalSuggestions,
    totalCodeAcceptances: totalAcceptances,
    acceptanceRate: totalSuggestions > 0 ? totalAcceptances / totalSuggestions : null,
    totalChats,
  };
}

/**
 * Expands a `YYYY-MM-DD` since/until window into the list of `{ year, month }` billing
 * periods that must be queried to cover it (the billing usage API only accepts a single
 * year/month/day/hour, not a range). Falls back to using whichever bound is present when
 * the other is missing, so a one-sided window still resolves to a single month.
 */
export function monthsInRange(
  since: string | null,
  until: string | null
): Array<{ year: number; month: number }> {
  const start = since ?? until;
  const end = until ?? since;
  if (!start || !end) return [];

  const [startYear, startMonth] = start.split('-').map(Number) as [number, number];
  const [endYear, endMonth] = end.split('-').map(Number) as [number, number];

  const months: Array<{ year: number; month: number }> = [];
  let year = startYear;
  let month = startMonth;
  // Guard against pathological/inverted input producing an unbounded loop.
  for (let i = 0; i < 1200 && (year < endYear || (year === endYear && month <= endMonth)); i++) {
    months.push({ year, month });
    month += 1;
    if (month > 12) {
      month = 1;
      year += 1;
    }
  }
  return months;
}

export interface BuildOrgReportOptions {
  since: string | null;
  until: string | null;
  seatPricePerMonth: number;
  premiumRequestPrice: number;
}

export async function buildOrgReport(api: GitHubApi, org: string, opts: BuildOrgReportOptions): Promise<OrgReport> {
  const warnings: string[] = [];

  let billing: CopilotBilling | null = null;
  try {
    billing = await api.getCopilotBilling(org);
  } catch (err) {
    warnings.push(describeFailure(err, `GET /orgs/${org}/copilot/billing`));
  }

  let usageItems: BillingUsageItem[] = [];
  try {
    if (opts.since || opts.until) {
      const months = monthsInRange(opts.since, opts.until);
      const seen: BillingUsageItem[] = [];
      for (const { year, month } of months) {
        const result = await api.getBillingUsage(org, { year, month });
        seen.push(...result.usageItems);
      }
      // Monthly queries return whole-month data; trim to the exact requested window.
      usageItems = seen.filter((item) => {
        if (opts.since && item.date < opts.since) return false;
        if (opts.until && item.date > opts.until) return false;
        return true;
      });
    } else {
      const result = await api.getBillingUsage(org);
      usageItems = result.usageItems;
      warnings.push(
        'No --since/--until given: org usage reflects the current GitHub billing period, not a custom window.',
      );
    }
  } catch (err) {
    warnings.push(describeFailure(err, `GET /organizations/${org}/settings/billing/usage`));
  }

  let metrics: CopilotMetricsSummary | null = null;
  try {
    metrics = await api.getCopilotMetrics(org, { since: opts.since, until: opts.until });
  } catch (err) {
    warnings.push(describeFailure(err, `GET /orgs/${org}/copilot/metrics`));
  }

  const seatCostEstimate = billing ? billing.seat_breakdown.total * opts.seatPricePerMonth : null;

  const bySkuMap = new Map<
    string,
    { sku: string; quantity: number; unitType: string; gross: number; discount: number; net: number }
  >();
  for (const item of usageItems) {
    const existing = bySkuMap.get(item.sku);
    if (existing) {
      existing.quantity += item.quantity;
      existing.gross += item.grossAmount;
      existing.discount += item.discountAmount;
      existing.net += item.netAmount;
    } else {
      bySkuMap.set(item.sku, {
        sku: item.sku,
        quantity: item.quantity,
        unitType: item.unitType,
        gross: item.grossAmount,
        discount: item.discountAmount,
        net: item.netAmount,
      });
    }
  }
  const usageBySku = Array.from(bySkuMap.values()).sort((a, b) => b.net - a.net);

  const usageTotals = usageItems.reduce(
    (acc, item) => {
      acc.gross += item.grossAmount;
      acc.discount += item.discountAmount;
      acc.net += item.netAmount;
      acc.quantity += item.quantity;
      return acc;
    },
    { gross: 0, discount: 0, net: 0, quantity: 0 }
  );

  return {
    org,
    window: { since: opts.since, until: opts.until },
    billing,
    seatCostEstimate,
    usageItems,
    usageBySku,
    usageTotals,
    metrics,
    warnings,
  };
}

function describeFailure(err: unknown, endpoint: string): string {
  if (err instanceof GitHubApiError && isCopilotFailure(err.status)) {
    return scopeFailureMessage(endpoint, err.status);
  }
  if (err instanceof Error) {
    return `${endpoint} failed: ${err.message}`;
  }
  return `${endpoint} failed: ${String(err)}`;
}
