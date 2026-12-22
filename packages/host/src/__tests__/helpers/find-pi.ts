import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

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
  if (explicit && isExecutable(explicit)) {
    return explicit;
  }

  const pathEnv = process.env.PATH || '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, `pi${ext}`);
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }

  const fallbacks = [
    path.join(os.homedir(), '.local', 'pi-cli', 'node_modules', '.bin', 'pi'),
    '/usr/local/bin/pi',
    '/usr/bin/pi'
  ];
  for (const candidate of fallbacks) {
    if (isExecutable(candidate)) {
      return candidate;
    }
  }

  if (process.env.REQUIRE_REAL_PI === '1') {
    throw new Error(
      'REQUIRE_REAL_PI=1 is set, but no executable Pi CLI was found via PI_BIN, PATH, or default install paths'
    );
  }

  return null;
}
