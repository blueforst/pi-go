import { findBinInDir, findExecutable, isExecutableFile } from '../../cli-command.js';
import os from 'node:os';
import path from 'node:path';

/**
 * Shared real Pi CLI locator for portable host tests.
 * Search order:
 * 1. Explicit `PI_BIN` env var
 * 2. `pi` on `PATH`
 * 3. Common user/system install locations
 *
 * When `REQUIRE_REAL_PI=1` is set (e.g. in CI), throws immediately if Pi CLI is missing
 * instead of silently skipping real-Pi tests.
 */
export function findRealPiBinary(): string | null {
  const explicit = (process.env.PI_BIN || '').trim();
  if (explicit && isExecutableFile(explicit)) {
    return explicit;
  }

  const fromPath = findExecutable('pi');
  if (fromPath) return fromPath;

  for (const dir of [
    path.join(os.homedir(), '.pi-go', 'runtime', 'pi', 'node_modules', '.bin'),
    path.join(os.homedir(), '.local', 'pi-cli', 'node_modules', '.bin'),
    '/usr/local/bin',
    '/usr/bin'
  ]) {
    const candidate = findBinInDir(dir, 'pi');
    if (candidate) return candidate;
  }

  if (process.env.REQUIRE_REAL_PI === '1') {
    throw new Error(
      'REQUIRE_REAL_PI=1 is set, but no executable Pi CLI was found via PI_BIN, PATH, or default install paths'
    );
  }

  return null;
}
