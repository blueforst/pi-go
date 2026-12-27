import { execFileSync } from 'node:child_process';

export function defaultBuildId() {
  let sha = 'rel';
  try {
    sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: new URL('../', import.meta.url), stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8'
    }).trim();
  } catch {
    // Building from a source archive.
  }
  return sha + '-' + Math.floor(Date.now() / 1000).toString(36);
}
