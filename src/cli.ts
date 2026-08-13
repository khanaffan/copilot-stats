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

const { run } = await import('./app.js');

const code = await run(process.argv.slice(2));
process.exitCode = code;
