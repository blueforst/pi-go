// Keep the embedded Web UI, bundled Host and later publish-desktop invocation
// on one build ID. The installer itself remains unmodified after signing.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultBuildId } from '../scripts/build-id.mjs';

const args = process.argv.slice(2);
const cross = args[0] === '--windows-gnu';
const flag = args.findIndex(arg => arg === '--target' || arg === '-t');
const target = cross ? 'x86_64-pc-windows-gnullvm'
  : flag >= 0 ? args[flag + 1] : args.find(arg => arg.startsWith('--target='))?.slice(9);
const root = process.env.CARGO_TARGET_DIR || path.join('src-tauri', 'target');
const bundle = path.resolve(root, target || '', args.includes('--debug') ? 'debug' : 'release', 'bundle');
const cli = fileURLToPath(import.meta.resolve('@tauri-apps/cli/tauri.js'));
function tauri(...cmd) {
  execFileSync(process.execPath, [cli, ...cmd], { stdio: 'inherit' });
}

function installers() {
  const files = new Map();
  if (!fs.existsSync(bundle)) return files;
  for (const dir of fs.readdirSync(bundle, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const folder = path.join(bundle, dir.name);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.(exe|msi|dmg|appimage|deb|rpm|tar\.gz)$/i.test(entry.name)) continue;
      const file = path.join(folder, entry.name);
      files.set(file, fs.statSync(file, { bigint: true }).mtimeNs);
    }
  }
  return files;
}

const before = installers();
process.env.PI_GO_BUILD_ID = process.env.PI_GO_BUILD_ID?.trim() || defaultBuildId();
if (cross) {
  tauri('build', '--target', target, '--no-bundle');
  tauri('bundle', '--target', target, '--bundles', 'nsis', '--config', 'src-tauri/tauri.gnullvm.conf.json', ...args.slice(1));
} else {
  tauri('build', ...args);
}
for (const [file, modified] of installers()) {
  if (modified === before.get(file)) continue;
  const { version, buildId } = JSON.parse(fs.readFileSync('../packages/web/dist/version.json', 'utf8'));
  if (buildId !== process.env.PI_GO_BUILD_ID) throw new Error('Embedded web build ID does not match desktop build');
  const sha256 = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.writeFileSync(file + '.pigo.json', JSON.stringify({ version, buildId, sha256 }, null, 2) + '\n');
  console.log('[pi-go] Desktop build ' + buildId + ' · ' + file + '.pigo.json');
}
