import type { GlobalOptions, OutputFormat } from './types.js';

export const COMMANDS = [
  'local',
  'org',
  'all',
  'models',
  'sessions',
  'repos',
  'daily',
  'pricing',
  'help',
  'version',
] as const;

export type CommandName = (typeof COMMANDS)[number];

export interface ParsedArgs {
  command: CommandName;
  options: GlobalOptions;
  /** Sub-arguments consumed by specific commands, e.g. `pricing init`. */
  rest: string[];
}

export class UsageError extends Error {}

function defaults(): GlobalOptions {
  return {
    since: null,
    until: null,
    models: [],
    repos: [],
    orgs: [],
    currency: 'USD',
    format: 'table',
    color: true,
    top: 20,
    dbPath: null,
    pricingPath: null,
    token: null,
    redact: false,
    verbose: false,
    bucket: 'day',
  };
}

function requireValue(flag: string, value: string | undefined): string {
  if (value === undefined || value.startsWith('-')) {
    throw new UsageError(`Option ${flag} requires a value.`);
  }
  return value;
}

function parseTop(raw: string): number {
  if (raw === 'all') return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new UsageError(`--top expects a positive number or "all", got "${raw}".`);
  }
  return Math.floor(n);
}

export function parseArgs(argv: string[]): ParsedArgs {
  const options = defaults();
  const rest: string[] = [];
  let command: CommandName | null = null;
  let formatSet = false;

  const setFormat = (fmt: OutputFormat): void => {
    if (formatSet && options.format !== fmt) {
      throw new UsageError('Only one of --json, --csv or --table may be given.');
    }
    options.format = fmt;
    formatSet = true;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    if (arg === '--') {
      rest.push(...argv.slice(i + 1));
      break;
    }

    if (!arg.startsWith('-')) {
      if (command === null && (COMMANDS as readonly string[]).includes(arg)) {
        command = arg as CommandName;
      } else if (command === null) {
        throw new UsageError(`Unknown command "${arg}". Run \`copilot-stats help\`.`);
      } else {
        rest.push(arg);
      }
      continue;
    }

    // Support --flag=value as well as --flag value.
    let flag = arg;
    let inlineValue: string | undefined;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq !== -1) {
      flag = arg.slice(0, eq);
      inlineValue = arg.slice(eq + 1);
    }
    const next = (): string => {
      if (inlineValue !== undefined) return inlineValue;
      const value = requireValue(flag, argv[i + 1]);
      i++;
      return value;
    };

    switch (flag) {
      case '--since':
      case '-s':
        options.since = next();
        break;
      case '--until':
      case '-u':
        options.until = next();
        break;
      case '--model':
      case '-m':
        options.models.push(...next().split(',').map((v) => v.trim()).filter(Boolean));
        break;
      case '--repo':
      case '-r':
        options.repos.push(...next().split(',').map((v) => v.trim()).filter(Boolean));
        break;
      case '--org':
      case '-o':
        options.orgs.push(...next().split(',').map((v) => v.trim()).filter(Boolean));
        break;
      case '--currency':
        options.currency = next().toUpperCase();
        break;
      case '--json':
        setFormat('json');
        break;
      case '--csv':
        setFormat('csv');
        break;
      case '--table':
        setFormat('table');
        break;
      case '--format':
      case '-f': {
        const value = next().toLowerCase();
        if (value !== 'table' && value !== 'json' && value !== 'csv') {
          throw new UsageError(`--format expects table, json or csv, got "${value}".`);
        }
        setFormat(value);
        break;
      }
      case '--no-color':
        options.color = false;
        break;
      case '--color':
        options.color = true;
        break;
      case '--top':
      case '-n':
        options.top = parseTop(next());
        break;
      case '--all':
        options.top = Number.POSITIVE_INFINITY;
        break;
      case '--db':
        options.dbPath = next();
        break;
      case '--pricing':
        options.pricingPath = next();
        break;
      case '--token':
        options.token = next();
        break;
      case '--redact':
        options.redact = true;
        break;
      case '--verbose':
      case '-v':
        options.verbose = true;
        break;
      case '--daily':
        options.bucket = 'day';
        break;
      case '--weekly':
        options.bucket = 'week';
        break;
      case '--monthly':
        options.bucket = 'month';
        break;
      case '--help':
      case '-h':
        return { command: 'help', options, rest };
      case '--version':
      case '-V':
        return { command: 'version', options, rest };
      default:
        throw new UsageError(`Unknown option "${flag}". Run \`copilot-stats help\`.`);
    }
  }

  return { command: command ?? 'local', options, rest };
}

export const HELP_TEXT = `copilot-stats — GitHub Copilot usage statistics and costs in USD

USAGE
  copilot-stats [command] [options]

COMMANDS
  local       Personal usage from the local Copilot CLI session store (default)
  org         Org-level Copilot billing: seats and premium requests (real USD)
  all         Local and org reports together with a combined total
  models      Per-model breakdown: tokens, requests, AIU, USD, avg $/request
  sessions    Per-session breakdown: repo, branch, tokens, USD, duration
  repos       Cost rolled up by repository or working directory
  daily       Time series by day (also --weekly / --monthly)
  pricing     Show the effective pricing table, or run \`pricing init\` to
              create an override file at ~/.copilot-stats/pricing.json
  help        Show this help
  version     Show the version

OPTIONS
  -s, --since <date>      Start of window: YYYY-MM-DD, 7d, 4w, 6m, 1y, today
  -u, --until <date>      End of window (inclusive)
  -m, --model <name>      Filter by model; repeatable or comma-separated
  -r, --repo <name>       Filter by repository or working-directory substring
  -o, --org <name>        Org for billing commands; defaults to all your orgs
      --currency <code>   Display currency (default USD). Any code with an
                          fxRates entry: EUR, GBP, CAD, AUD, INR, JPY, or your
                          own. Applies to table, JSON and CSV output.
  -f, --format <fmt>      table | json | csv
      --json              Shorthand for --format json
      --csv               Shorthand for --format csv
  -n, --top <n>           Limit ranked table rows (or "all")
      --daily             Bucket the daily report by day (default)
      --weekly            Bucket the daily report by ISO week
      --monthly           Bucket the daily report by month
      --db <path>         Override the session store path
      --pricing <path>    Override the pricing config path
      --token <token>     GitHub token (else GITHUB_TOKEN, GH_TOKEN, gh auth token)
      --redact            Hash repository and path names in the output
      --no-color          Disable ANSI color
  -v, --verbose           Show diagnostics, API calls and warnings
  -h, --help              Show this help
  -V, --version           Show the version

EXAMPLES
  copilot-stats                          Summary of all local usage
  copilot-stats models --since 30d       Model costs for the last 30 days
  copilot-stats sessions --top 10        Ten most expensive sessions
  copilot-stats repos --since 2026-01-01 --csv > repos.csv
  copilot-stats daily --weekly           Weekly cost trend
  copilot-stats org --org my-org         Org Copilot seat and premium-request spend
  copilot-stats all --json               Everything, machine readable
  copilot-stats --currency EUR           Same report converted to euros
  copilot-stats pricing                  Effective rates and available currencies
  copilot-stats pricing init             Create a pricing override file

NOTE
  Local USD figures are ESTIMATES derived from configurable per-model rates in
  the bundled pricing config. All amounts are computed in USD and converted for
  display via the fxRates in the pricing config; add or edit entries there to
  support more currencies or use your own rates. GitHub Copilot is seat-licensed,
  so these numbers
  represent equivalent API cost, not an invoice. Org figures from the GitHub
  billing API are real amounts. Org commands need a token with the admin:org or
  manage_billing:copilot scope:
    gh auth refresh -h github.com -s admin:org -s manage_billing:copilot
`;
