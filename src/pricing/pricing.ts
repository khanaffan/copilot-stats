import { readFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ModelPricing, PricingConfig, ResolvedPricing } from '../types.js';

const HERE = dirname(fileURLToPath(import.meta.url));

export function defaultPricingPath(): string {
  return join(HERE, 'pricing.default.json');
}

export function userPricingPath(): string {
  return join(homedir(), '.copilot-stats', 'pricing.json');
}

const RATE_KEYS: Array<keyof ModelPricing> = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'reasoning',
  'usdPerAiu',
];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function readJsonFile(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(`Unable to read pricing file at ${path}: ${(err as Error).message}`);
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) throw new Error('top-level value must be a JSON object');
    return parsed;
  } catch (err) {
    throw new Error(`Invalid JSON in pricing file ${path}: ${(err as Error).message}`);
  }
}

function mergeModelPricing(base: ModelPricing, override: Record<string, unknown>): ModelPricing {
  const out: ModelPricing = { ...base };
  for (const key of RATE_KEYS) {
    const value = override[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`pricing: models.*.${key} must be a non-negative number, got ${String(value)}`);
    }
    out[key] = value;
  }
  return out;
}

/** Deep-merges a partial override object over a complete base config. */
export function mergePricing(base: PricingConfig, override: Record<string, unknown>): PricingConfig {
  const merged: PricingConfig = {
    ...base,
    models: { ...base.models },
    fxRates: { ...(base.fxRates ?? {}) },
  };

  for (const key of ['pricingVersion', 'updated', 'currency'] as const) {
    const value = override[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') throw new Error(`pricing: ${key} must be a string`);
    merged[key] = value;
  }

  for (const key of ['usdPerAiu', 'seatPricePerMonth', 'premiumRequestPrice'] as const) {
    const value = override[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw new Error(`pricing: ${key} must be a non-negative number, got ${String(value)}`);
    }
    merged[key] = value;
  }

  const fx = override['fxRates'];
  if (fx !== undefined) {
    if (!isRecord(fx)) throw new Error('pricing: fxRates must be an object');
    for (const [code, rate] of Object.entries(fx)) {
      if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) {
        throw new Error(`pricing: fxRates.${code} must be a positive number`);
      }
      merged.fxRates![code.toUpperCase()] = rate;
    }
  }

  const models = override['models'];
  if (models !== undefined) {
    if (!isRecord(models)) throw new Error('pricing: models must be an object');
    for (const [name, value] of Object.entries(models)) {
      if (!isRecord(value)) throw new Error(`pricing: models.${name} must be an object`);
      merged.models[name] = mergeModelPricing(merged.models[name] ?? {}, value);
    }
  }

  return merged;
}

function validate(config: PricingConfig, source: string): PricingConfig {
  if (typeof config.usdPerAiu !== 'number' || config.usdPerAiu < 0) {
    throw new Error(`pricing (${source}): usdPerAiu must be a non-negative number`);
  }
  if (!isRecord(config.models)) {
    throw new Error(`pricing (${source}): models must be an object`);
  }
  config.fxRates = { USD: 1, ...(config.fxRates ?? {}) };
  return config;
}

/**
 * Loads the bundled defaults and deep-merges the user override on top.
 * `explicitPath`, when given, replaces the user override location and is required to exist.
 */
export function loadPricing(explicitPath?: string | null): ResolvedPricing {
  const defaultPath = defaultPricingPath();
  const base = validate(readJsonFile(defaultPath) as unknown as PricingConfig, defaultPath);
  const sources = [defaultPath];

  const overridePath = explicitPath ?? userPricingPath();
  let config = base;
  let overridden = false;

  if (existsSync(overridePath)) {
    config = validate(mergePricing(base, readJsonFile(overridePath)), overridePath);
    sources.push(overridePath);
    overridden = true;
  } else if (explicitPath) {
    throw new Error(`Pricing file not found: ${explicitPath}`);
  }

  return { config, sources, overridden, overridePath };
}

/** Resolves rates for a model, tolerating version suffixes and case differences. */
export function rateFor(config: PricingConfig, model: string): ModelPricing | null {
  const direct = config.models[model];
  if (direct) return direct;

  const lower = model.toLowerCase();
  for (const [name, rates] of Object.entries(config.models)) {
    if (name.toLowerCase() === lower) return rates;
  }

  // Fall back to the longest registered model name that prefixes this one,
  // so e.g. "claude-opus-5-20260101" resolves to "claude-opus-5".
  let best: { name: string; rates: ModelPricing } | null = null;
  for (const [name, rates] of Object.entries(config.models)) {
    const n = name.toLowerCase();
    if (lower.startsWith(n) && (!best || n.length > best.name.length)) {
      best = { name: n, rates };
    }
  }
  return best ? best.rates : null;
}

/**
 * A model is considered "token-priced" only when it has at least `input` and
 * `output` rates configured. Requiring both (rather than any one of the five
 * rate keys) prevents a partial override — e.g. `{ input: 3 }` alone — from
 * silently billing output/cache tokens (usually the bulk of spend) at $0
 * while still being treated as "priced" and excluded from warnings.
 */
export function hasTokenRates(rates: ModelPricing | null): boolean {
  if (!rates) return false;
  return typeof rates.input === 'number' && typeof rates.output === 'number';
}

/** Rate keys required for `basis: 'tokens'` pricing; see hasTokenRates. */
const REQUIRED_RATE_KEYS: Array<keyof ModelPricing> = ['input', 'output'];

/**
 * Names the required rate keys missing from `rates` (or all of them, when
 * `rates` is null). Used to produce an actionable "partially priced" warning
 * instead of silently falling back with no explanation.
 */
export function missingRateKeys(rates: ModelPricing | null): Array<keyof ModelPricing> {
  return REQUIRED_RATE_KEYS.filter((key) => typeof rates?.[key] !== 'number');
}

/** ISO codes that can be passed to `--currency`, USD first then alphabetical. */
export function availableCurrencies(config: PricingConfig): string[] {
  const codes = new Set(['USD', ...Object.keys(config.fxRates ?? {}).map((c) => c.toUpperCase())]);
  codes.delete('USD');
  return ['USD', ...[...codes].sort()];
}

export function fxRate(config: PricingConfig, currency: string): number {
  const code = currency.toUpperCase();
  if (code === 'USD') return 1;
  const rate = config.fxRates?.[code];
  if (typeof rate !== 'number') {
    throw new Error(
      `Unknown currency "${currency}". Available: ${availableCurrencies(config).join(', ')}. ` +
        `Add an fxRates."${code}" entry to ${userPricingPath()} to use another one.`,
    );
  }
  return rate;
}

/** Writes a commented starter override file. Returns the path written. */
export function initUserPricing(force = false): { path: string; created: boolean } {
  const path = userPricingPath();
  if (existsSync(path) && !force) return { path, created: false };
  mkdirSync(dirname(path), { recursive: true });
  const starter = {
    _comment:
      'copilot-stats pricing override. Values here are deep-merged over the bundled defaults. Token rates are USD per 1,000,000 tokens.',
    usdPerAiu: 0.05,
    seatPricePerMonth: 39,
    models: {
      'claude-opus-5': { input: 15, output: 75, cacheRead: 1.5, cacheWrite: 18.75 },
    },
  };
  writeFileSync(path, `${JSON.stringify(starter, null, 2)}\n`, 'utf8');
  return { path, created: true };
}
