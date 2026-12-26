// Build optional, relocatable installation media. No registry credentials,
// npm cache metadata, user configuration or installed node_modules are copied.
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { execFile } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const { values } = parseArgs({ options: {
  target: { type: 'string' }, out: { type: 'string' }, 'pi-only': { type: 'boolean' }
} });
const desktop = fileURLToPath(new URL('../desktop/', import.meta.url));
const catalog = async name => JSON.parse(await readFile(join(desktop, 'src-tauri/src/dependencies', name), 'utf8'));
const os = { win32: 'windows', linux: 'linux', darwin: 'macos' }[process.platform];
const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
const target = values.target ?? `${os}-${arch}`;
const sources = await catalog('packages.json');
if (!Object.hasOwn(sources, target)) throw new Error(`Unsupported target ${target}`);
const out = values.out ? resolve(values.out) : join(desktop, 'build/dependencies');
const lock = await catalog('pi-npm.lock.json');
const version = lock.packages[''].dependencies['@earendil-works/pi-coding-agent'];
const registry = 'https://registry.npmjs.org/';

async function check(file, algorithm, expected) {
  const hash = createHash(algorithm);
  for await (const part of createReadStream(file)) hash.update(part);
  if (hash.digest('hex') !== expected) throw new Error(`Checksum mismatch for ${file}`);
}

const download = promisify(execFile);
async function acquire({ url, file, algorithm, digest }) {
  await mkdir(dirname(file), { recursive: true });
  try {
    return await check(file, algorithm, digest);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temp = file + '.' + process.pid + '.part';
  try {
    await download('curl', [
      '--disable', '--fail', '--silent', '--show-error', '--location', '--proto', '=https',
      '--proto-redir', '=https', '--retry', '2', '--connect-timeout', '15', '--max-time', '180',
      '--max-filesize', '100663296', '--output', temp, '--', url
    ], { windowsHide: true });
    await check(temp, algorithm, digest);
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

const npm = new Map();
for (const [name, info] of Object.entries(lock.packages)) {
  if (!name) continue;
  if (!info.resolved?.startsWith(registry) || !info.integrity?.startsWith('sha512-')) {
    throw new Error(`Unexpected dependency in the Pi lock file: ${name}`);
  }
  const digest = Buffer.from(info.integrity.slice(7), 'base64').toString('hex');
  if (digest.length !== 128) throw new Error(`Invalid integrity for ${name}`);
  const file = join(out, 'pi-' + version, digest.slice(0, 32) + '.tgz');
  npm.set(digest, { file, url: info.resolved, algorithm: 'sha512', digest });
}
const tools = values['pi-only'] ? [] : Object.values(sources[target]).map(({ url, sha256 }) =>
  ({ url, file: join(out, new URL(url).pathname.split('/').at(-1)), algorithm: 'sha256', digest: sha256 }));
const files = [...tools, ...npm.values()];
console.log(`Preparing ${tools.length} tools and ${npm.size} npm archives for Pi ${version} (${target})`);
let index = 0;
await Promise.all(Array.from({ length: 4 }, async () => {
  while (index < files.length) await acquire(files[index++]);
}));
console.log('Verified offline files in', out);
