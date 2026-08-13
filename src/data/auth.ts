import { execFile } from 'node:child_process';
import { GitHubApi } from './githubApi.js';

const REMEDY_CMD = 'gh auth refresh -h github.com -s admin:org -s manage_billing:copilot';

export interface ResolvedToken {
  token: string;
  source: string;
}

/**
 * Resolves a GitHub token in priority order:
 * 1. Explicit `--token` CLI value
 * 2. `GITHUB_TOKEN` env var
 * 3. `GH_TOKEN` env var
 * 4. `gh auth token` (GitHub CLI), if installed and authenticated
 * Returns null (never throws) when no token can be found.
 */
export async function resolveToken(explicit: string | null): Promise<ResolvedToken | null> {
  if (explicit && explicit.trim().length > 0) {
    return { token: explicit.trim(), source: 'explicit --token flag' };
  }

  const githubToken = process.env['GITHUB_TOKEN'];
  if (githubToken && githubToken.trim().length > 0) {
    return { token: githubToken.trim(), source: 'GITHUB_TOKEN environment variable' };
  }

  const ghToken = process.env['GH_TOKEN'];
  if (ghToken && ghToken.trim().length > 0) {
    return { token: ghToken.trim(), source: 'GH_TOKEN environment variable' };
  }

  const fromGhCli = await tokenFromGhCli();
  if (fromGhCli) {
    return { token: fromGhCli, source: 'gh auth token (GitHub CLI)' };
  }

  return null;
}

function tokenFromGhCli(): Promise<string | null> {
  return new Promise((resolve) => {
    // On Windows `gh` is frequently a .cmd/.bat shim (scoop, Chocolatey, npm),
    // which execFile cannot spawn without a shell. The argv is a fixed
    // constant, so there is no injection surface here.
    const options = { timeout: 10_000, shell: process.platform === 'win32' };
    execFile('gh', ['auth', 'token'], options, (error, stdout) => {
      if (error) {
        resolve(null);
        return;
      }
      const token = stdout.trim();
      resolve(token.length > 0 ? token : null);
    });
  });
}

/** Fetches the authenticated user's org memberships (login names). */
export async function listUserOrgs(token: string): Promise<string[]> {
  const api = new GitHubApi({ token });
  return api.getUserOrgs();
}

/** Parses the `x-oauth-scopes` response header into a list of scope names. */
export function scopesFromHeaders(h: Headers): string[] {
  const raw = h.get('x-oauth-scopes');
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Builds an actionable message describing which required scopes are missing for an endpoint,
 * naming the exact remedy command to run.
 */
export function missingScopeMessage(required: string[], have: string[] | null, endpoint: string): string {
  const haveSet = new Set(have ?? []);
  const missing = required.filter((scope) => !haveSet.has(scope));
  const missingList = missing.length > 0 ? missing : required;
  const haveDescription = have && have.length > 0 ? have.join(', ') : 'none detected';
  return (
    `${endpoint} requires the scope(s) [${missingList.join(', ')}] but the current token has: ${haveDescription}. ` +
    `Run: ${REMEDY_CMD}`
  );
}
