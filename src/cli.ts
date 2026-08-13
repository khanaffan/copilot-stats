#!/usr/bin/env node
// node:sqlite is stable enough for our read-only use; silence its experimental notice.
const originalEmit = process.emit.bind(process);
process.emit = ((event: string, ...args: unknown[]) => {
  const warning = args[0];
  if (
    event === 'warning' &&
    warning instanceof Error &&
    warning.name === 'ExperimentalWarning' &&
    warning.message.includes('SQLite')
  ) {
    return false;
  }
  return originalEmit(event as never, ...(args as never[]));
}) as typeof process.emit;

/**
 * `node:sqlite` shipped in 22.5.0 but stayed behind --experimental-sqlite until
 * 22.13.0 / 23.4.0. Importing it on an older runtime throws a bare
 * ERR_UNKNOWN_BUILTIN_MODULE from deep inside the module graph, so check first
 * and explain the actual problem.
 */
function supportsNodeSqlite(version: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map((n) => Number.parseInt(n, 10));
  if (major >= 24) return true;
  if (major === 23) return minor >= 4;
  if (major === 22) return minor >= 13;
  return false;
}

if (!supportsNodeSqlite(process.versions.node)) {
  process.stderr.write(
    `copilot-stats needs Node 22.13+ (or 23.4+) for the built-in node:sqlite module.\n` +
      `You are running Node ${process.versions.node}.\n` +
      `Upgrade Node, or on Node 22.5–22.12 run: node --experimental-sqlite $(which copilot-stats)\n`,
  );
  process.exitCode = 1;
} else {
  const { run } = await import('./app.js');

  const code = await run(process.argv.slice(2));
  process.exitCode = code;
}
