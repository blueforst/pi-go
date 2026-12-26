// Invoked only by check-pi-install with a temporary profile and local registry.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { basename, join } from 'node:path';
import { PiRuntimeManager } from '../../packages/host/dist/pi-runtime.js';
import { installRuntime } from '../../packages/host/dist/runtime-install.js';

const [root, phase] = process.argv.slice(2);
assert(process.send && basename(root).startsWith('Pi 更新 & 100% '));
assert(process.env.npm_config_registry?.startsWith('http://127.0.0.1:'));
const runtime = new PiRuntimeManager({ configDir: root, desktopRuntimeDir: join(root, 'empty') });
if (phase === 'prepare') {
  await installRuntime(runtime.managedDir, async stage => {
    fs.writeFileSync(join(stage, 'partial'), 'incomplete');
    process.send(stage);
    await new Promise((_, reject) => setTimeout(() => reject(new Error('Installer was not terminated')), 30_000));
  });
}
const rename = fs.renameSync;
fs.renameSync = (source, target) => {
  rename(source, target);
  // Exit immediately, skipping ordinary error handling and finally blocks.
  if (phase === 'backup' && source === runtime.managedDir) process.exit(41);
  if (phase === 'publish' && target === runtime.managedDir) process.exit(41);
};
throw new Error(JSON.stringify(await runtime.installOrUpdate()));
