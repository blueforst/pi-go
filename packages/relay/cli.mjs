#!/usr/bin/env node
// pnpm links workspace commands before TypeScript has produced dist/cli.js.
import { existsSync } from 'node:fs';

if (!existsSync(new URL('./dist/cli.js', import.meta.url))) {
  console.error('[pi-go-relay] Relay is not built yet. Run pnpm build at the workspace root.');
  process.exitCode = 1;
} else {
  await import('./dist/cli.js');
}
