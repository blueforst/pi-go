#!/usr/bin/env node
/**
 * Pi-Go Offline-Signed Release Packaging CLI
 *
 * Distributes Ed25519-signed updates through self-hosted @pi-go/relay (`UPDATES_DIR`)
 * while preserving the Zero-Trust Relay security boundary (private signing key stays offline).
 *
 * Commands:
 *   keygen          [--out <path>]
 *   publish-host    --key <path> [--out ./updates] [--version <ver>] [--build-id <id>] [--notes "..."]
 *   publish-desktop --key <path> --platform <os-arch> --file <artifact> [--out ./updates] [--version <ver>] [--native-sig "..."] [--notes "..."]
 *   publish-mobile  --key <path> [--out ./updates] [--version <ver>] [--min-native <ver>] [--bundle <zip>] [--apk <apk>] [--ios-url <url>] [--notes "..."]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  generateIdentityKeyPair,
  sha256Hex,
  signUpdateManifest
} from '../packages/protocol/dist/index.js';
import { packTarGz } from '../packages/host/dist/tarball.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function getArg(args, flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJsonAtomic(filePath, data, mode = 0o644) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode });
  fs.renameSync(tmp, filePath);
}

function defaultBuildId() {
  let sha = '';
  try {
    sha = execSync('git rev-parse --short HEAD', { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString('utf8')
      .trim();
  } catch {
    sha = '';
  }
  const stamp = Math.floor(Date.now() / 1000).toString(36);
  return sha ? `${sha}-${stamp}` : `rel-${stamp}`;
}

function loadSigningKey(keyPath) {
  if (!keyPath) {
    throw new Error('Missing --key <signing-key.json>. Run `keygen` first to create an offline Ed25519 signing key.');
  }
  const resolved = path.resolve(keyPath.replace(/^~(?=\/|$)/, os.homedir()));
  const key = readJson(resolved);
  if (!key?.publicKey || !key?.privateKey) {
    throw new Error(`Invalid signing key file: ${resolved}`);
  }
  return key;
}

function collectFilesRecursively(baseDir, tarPrefix, entries, filter = () => true) {
  const walk = (dir) => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, dirent.name);
      const rel = path.relative(baseDir, full).replace(/\\/g, '/');
      if (!filter(rel, dirent)) continue;
      if (dirent.isDirectory()) {
        walk(full);
      } else if (dirent.isFile()) {
        const st = fs.statSync(full);
        entries.push({
          path: `${tarPrefix}/${rel}`,
          content: fs.readFileSync(full),
          mode: st.mode & 0o111 ? 0o755 : 0o644
        });
      }
    }
  };
  walk(baseDir);
}

function resolvePackageDir(pkgName, fromPkgJson) {
  let dir = path.dirname(path.resolve(fromPkgJson));
  while (true) {
    const candidate = path.join(dir, 'node_modules', ...pkgName.split('/'));
    if (fs.existsSync(path.join(candidate, 'package.json'))) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const req = createRequire(fromPkgJson);
  const entry = req.resolve(pkgName);
  let cur = path.dirname(entry);
  while (cur !== path.dirname(cur)) {
    if (fs.existsSync(path.join(cur, 'package.json'))) return fs.realpathSync(cur);
    cur = path.dirname(cur);
  }
  throw new Error(`Could not resolve package directory for ${pkgName}`);
}

/** Minimal store-mode ZIP writer (no external `zip` binary required) for Capacitor web bundles */
function createZipBuffer(files) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.path.replace(/\\/g, '/'), 'utf8');
    const raw = Buffer.from(file.content);
    const data = zlib.deflateRawSync(raw, { level: 6 });
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10); // deflate
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function cmdKeygen(args) {
  const outPath = path.resolve(
    (getArg(args, '--out') || path.join(os.homedir(), '.config', 'pi-go-release', 'signing-key.json')).replace(
      /^~(?=\/|$)/,
      os.homedir()
    )
  );
  if (fs.existsSync(outPath) && !args.includes('--force')) {
    throw new Error(`Signing key already exists at ${outPath}. Pass --force to overwrite.`);
  }
  const key = generateIdentityKeyPair();
  writeJsonAtomic(outPath, { ...key, createdAt: new Date().toISOString() }, 0o600);
  console.log(`[pi-go-release] Generated offline Ed25519 release signing key: ${outPath}`);
  console.log(`  keyId     : ${key.id}`);
  console.log(`  publicKey : ${key.publicKey}`);
  console.log('\nKeep the signing-key.json file OFFLINE (never copy it to the Relay server).');
  console.log('Configure the publicKey on each Host via:');
  console.log(`  PI_GO_UPDATE_PUBLIC_KEYS="${key.publicKey}"`);
  console.log(`  # or locally: pi-go update trust-key "${key.publicKey}"`);
}

function cmdPublishHost(args) {
  const key = loadSigningKey(getArg(args, '--key'));
  const outRoot = path.resolve(getArg(args, '--out') || path.join(repoRoot, 'updates'));
  const hostPkgPath = path.join(repoRoot, 'packages/host/package.json');
  const protoPkgPath = path.join(repoRoot, 'packages/protocol/package.json');
  const hostPkg = readJson(hostPkgPath);
  const protoPkg = readJson(protoPkgPath);
  const version = getArg(args, '--version') || hostPkg.version || '0.1.0';
  const buildId = getArg(args, '--build-id') || defaultBuildId();
  const notes = getArg(args, '--notes');

  const hostDistDir = path.join(repoRoot, 'packages/host/dist');
  const protoDistDir = path.join(repoRoot, 'packages/protocol/dist');
  if (!fs.existsSync(path.join(hostDistDir, 'cli.js')) || !fs.existsSync(path.join(protoDistDir, 'index.js'))) {
    throw new Error('Build @pi-go/protocol and @pi-go/host first (`pnpm build`).');
  }

  const entries = [
    {
      path: 'release.json',
      content: Buffer.from(
        JSON.stringify({ version, buildId, builtAt: new Date().toISOString() }, null, 2) + '\n',
        'utf8'
      )
    }
  ];
  // 1. Host & Protocol package metadata + compiled dist
  const cleanHostPkg = { ...hostPkg, version };
  entries.push({
    path: 'packages/host/package.json',
    content: Buffer.from(JSON.stringify(cleanHostPkg, null, 2) + '\n', 'utf8')
  });
  collectFilesRecursively(hostDistDir, 'packages/host/dist', entries, (rel) => !rel.startsWith('__tests__/'));

  const cleanProtoPkg = { ...protoPkg, version };
  const protoPkgBuf = Buffer.from(JSON.stringify(cleanProtoPkg, null, 2) + '\n', 'utf8');
  entries.push({ path: 'packages/protocol/package.json', content: protoPkgBuf });
  collectFilesRecursively(protoDistDir, 'packages/protocol/dist', entries, (rel) => !rel.startsWith('__tests__/'));

  // 2. Self-contained node_modules (no symlinks so extracted slot runs identically anywhere)
  entries.push({ path: 'node_modules/@pi-go/protocol/package.json', content: protoPkgBuf });
  collectFilesRecursively(protoDistDir, 'node_modules/@pi-go/protocol/dist', entries, (rel) => !rel.startsWith('__tests__/'));

  const runtimeDeps = [
    { name: 'ws', from: hostPkgPath },
    { name: '@noble/ciphers', from: protoPkgPath },
    { name: '@noble/curves', from: protoPkgPath },
    { name: '@noble/hashes', from: protoPkgPath }
  ];
  for (const dep of runtimeDeps) {
    const depDir = resolvePackageDir(dep.name, dep.from);
    collectFilesRecursively(depDir, `node_modules/${dep.name}`, entries, (rel) => {
      return !rel.startsWith('test/') && !rel.startsWith('tests/') && !rel.endsWith('.map');
    });
  }

  const archiveBytes = packTarGz(entries);
  const safeVer = version.replace(/[^0-9A-Za-z._-]/g, '_');
  const safeBuild = buildId.replace(/[^0-9A-Za-z._-]/g, '_');
  const fileName = `pi-go-host-${safeVer}-${safeBuild}.tar.gz`;
  const hostOutDir = path.join(outRoot, 'host');
  fs.mkdirSync(hostOutDir, { recursive: true });
  fs.writeFileSync(path.join(hostOutDir, fileName), archiveBytes);

  const manifest = signUpdateManifest(
    {
      schemaVersion: 1,
      target: 'host',
      version,
      buildId,
      publishedAt: new Date().toISOString(),
      ...(notes ? { notes } : {}),
      artifact: {
        url: `/updates/host/${fileName}`,
        sha256: sha256Hex(archiveBytes),
        size: archiveBytes.byteLength
      }
    },
    key
  );
  writeJsonAtomic(path.join(hostOutDir, 'manifest.json'), manifest);

  console.log(`[pi-go-release] Published Host release v${version} (${buildId})`);
  console.log(`  bundle   : ${path.join(hostOutDir, fileName)} (${(archiveBytes.byteLength / 1024).toFixed(1)} KiB)`);
  console.log(`  manifest : ${path.join(hostOutDir, 'manifest.json')}`);
  console.log(`  sha256   : ${manifest.payload.artifact.sha256}`);
}

function cmdPublishDesktop(args) {
  const key = loadSigningKey(getArg(args, '--key'));
  const outRoot = path.resolve(getArg(args, '--out') || path.join(repoRoot, 'updates'));
  const platform = getArg(args, '--platform');
  const fileArg = getArg(args, '--file');
  if (!platform || !fileArg) {
    throw new Error('Usage: publish-desktop --key <key.json> --platform <darwin-aarch64|linux-x86_64|windows-x86_64> --file <artifact>');
  }
  const srcFile = path.resolve(fileArg);
  if (!fs.existsSync(srcFile)) throw new Error(`Artifact not found: ${srcFile}`);

  const desktopPkg = readJson(path.join(repoRoot, 'desktop/package.json'));
  const version = getArg(args, '--version') || desktopPkg.version || '0.1.0';
  const buildId = getArg(args, '--build-id') || defaultBuildId();
  const notes = getArg(args, '--notes');
  const nativeSig = getArg(args, '--native-sig');

  const outDir = path.join(outRoot, 'desktop');
  fs.mkdirSync(outDir, { recursive: true });
  const fileName = path.basename(srcFile);
  const bytes = fs.readFileSync(srcFile);
  fs.writeFileSync(path.join(outDir, fileName), bytes);

  // Merge with existing platforms if publishing same version for multiple OS/arch targets
  let platforms = {};
  const manifestPath = path.join(outDir, 'manifest.json');
  if (fs.existsSync(manifestPath)) {
    try {
      const prev = readJson(manifestPath);
      if (prev?.payload?.version === version && prev?.payload?.platforms) {
        platforms = { ...prev.payload.platforms };
      }
    } catch {
      // start fresh
    }
  }

  platforms[platform] = {
    url: `/updates/desktop/${fileName}`,
    sha256: sha256Hex(bytes),
    size: bytes.byteLength,
    ...(nativeSig ? { nativeSignature: nativeSig } : {})
  };

  const manifest = signUpdateManifest(
    {
      schemaVersion: 1,
      target: 'desktop',
      version,
      buildId,
      publishedAt: new Date().toISOString(),
      ...(notes ? { notes } : {}),
      platforms
    },
    key
  );
  writeJsonAtomic(manifestPath, manifest);

  console.log(`[pi-go-release] Published Desktop release v${version} (${platform})`);
  console.log(`  artifact : ${path.join(outDir, fileName)} (${(bytes.byteLength / 1024).toFixed(1)} KiB)`);
  console.log(`  manifest : ${manifestPath}`);
}

function cmdPublishMobile(args) {
  const key = loadSigningKey(getArg(args, '--key'));
  const outRoot = path.resolve(getArg(args, '--out') || path.join(repoRoot, 'updates'));
  const mobilePkg = readJson(path.join(repoRoot, 'mobile/package.json'));
  const version = getArg(args, '--version') || mobilePkg.version || '0.1.0';
  const buildId = getArg(args, '--build-id') || defaultBuildId();
  const minNativeVersion = getArg(args, '--min-native') || '0.1.0';
  const notes = getArg(args, '--notes');
  const explicitBundle = getArg(args, '--bundle');
  const apkArg = getArg(args, '--apk');
  const iosUrl = getArg(args, '--ios-url');

  const outDir = path.join(outRoot, 'mobile');
  fs.mkdirSync(outDir, { recursive: true });

  const safeVer = version.replace(/[^0-9A-Za-z._-]/g, '_');
  const safeBuild = buildId.replace(/[^0-9A-Za-z._-]/g, '_');
  let bundleBytes;
  let bundleFileName;

  if (explicitBundle) {
    const src = path.resolve(explicitBundle);
    bundleBytes = fs.readFileSync(src);
    bundleFileName = path.basename(src);
  } else {
    const webDistDir = path.join(repoRoot, 'packages/web/dist');
    if (!fs.existsSync(path.join(webDistDir, 'index.html'))) {
      throw new Error('Build @pi-go/web first (`pnpm --filter @pi-go/web build`).');
    }
    const zipEntries = [];
    collectFilesRecursively(webDistDir, '', zipEntries);
    const cleaned = zipEntries.map((e) => ({ ...e, path: e.path.replace(/^\/+/, '') }));
    bundleBytes = createZipBuffer(cleaned);
    bundleFileName = `pi-go-mobile-web-${safeVer}-${safeBuild}.zip`;
  }
  fs.writeFileSync(path.join(outDir, bundleFileName), bundleBytes);

  const platforms = {
    'web-bundle': {
      url: `/updates/mobile/${bundleFileName}`,
      sha256: sha256Hex(bundleBytes),
      size: bundleBytes.byteLength
    }
  };

  if (apkArg) {
    const apkSrc = path.resolve(apkArg);
    const apkBytes = fs.readFileSync(apkSrc);
    const apkName = path.basename(apkSrc);
    fs.writeFileSync(path.join(outDir, apkName), apkBytes);
    platforms['android-apk'] = {
      url: `/updates/mobile/${apkName}`,
      sha256: sha256Hex(apkBytes),
      size: apkBytes.byteLength
    };
  }

  if (iosUrl) {
    platforms['ios-store'] = {
      url: iosUrl,
      sha256: '0'.repeat(64),
      size: 0
    };
  }

  const manifest = signUpdateManifest(
    {
      schemaVersion: 1,
      target: 'mobile',
      version,
      buildId,
      publishedAt: new Date().toISOString(),
      minNativeVersion,
      ...(notes ? { notes } : {}),
      artifact: platforms['web-bundle'],
      platforms
    },
    key
  );
  writeJsonAtomic(path.join(outDir, 'manifest.json'), manifest);

  console.log(`[pi-go-release] Published Mobile OTA release v${version} (${buildId}, minNative=${minNativeVersion})`);
  console.log(`  bundle   : ${path.join(outDir, bundleFileName)} (${(bundleBytes.byteLength / 1024).toFixed(1)} KiB)`);
  console.log(`  manifest : ${path.join(outDir, 'manifest.json')}`);
}

const args = process.argv.slice(2);
const cmd = args[0];

try {
  if (cmd === 'keygen') cmdKeygen(args.slice(1));
  else if (cmd === 'publish-host') cmdPublishHost(args.slice(1));
  else if (cmd === 'publish-desktop') cmdPublishDesktop(args.slice(1));
  else if (cmd === 'publish-mobile') cmdPublishMobile(args.slice(1));
  else {
    console.log('Usage: node scripts/release-update.mjs <keygen|publish-host|publish-desktop|publish-mobile> [options]');
    process.exit(cmd ? 1 : 0);
  }
} catch (err) {
  console.error(`[pi-go-release] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
