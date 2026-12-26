import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_PI_PACKAGE } from '@pi-go/protocol';

export function writeInstalledPi(root: string, version: string, command = version) {
  const pkg = path.join(root, 'node_modules', DEFAULT_PI_PACKAGE);
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: DEFAULT_PI_PACKAGE, version }));
  const file = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'pi.cmd' : 'pi');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, command, { mode: 0o755 });
  return file;
}
