import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function makeRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pigo-git-'));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true
  }).trim();
  const write = (name: string, content: string) => {
    const file = path.join(cwd, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const commit = (message = 'first') => {
    git('add', '--all');
    git('commit', '-qm', message);
  };
  const cleanup = () => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  git('init', '-q', '-b', 'main');
  for (const [name, value] of Object.entries({
    'user.name': 'Pi-Go Test', 'user.email': 'test@example.invalid',
    'core.autocrlf': 'false', 'commit.gpgSign': 'false', 'tag.gpgSign': 'false',
    'core.hooksPath': path.join(root, 'hooks')
  })) git('config', name, value);
  return { root, cwd, git, write, commit, cleanup };
}
