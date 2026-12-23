#!/usr/bin/env node
/**
 * Pi-Go Release & Relay Host Hub CLI
 *
 * Distributes Host / Desktop / Mobile updates to @pi-go/relay (locally to `UPDATES_DIR`
 * or remotely via `PUT /api/hub/publish/...` authenticated by RELAY_SECRET) and operates
 * the Relay Host Control Hub (fleet status, policy, rolling rollout, Pi kernel batch updates).
 *
 * Release Commands (`--key` is optional; omit for self-hosted Relay-trusted mode):
 *   keygen          [--out <path>]
 *   publish-host    [--key <path>] [--out ./updates] [--relay <url> --secret <sec>] [--version <ver>] [--build-id <id>] [--notes "..."]
 *   publish-desktop [--key <path>] --platform <os-arch> --file <artifact> [--out ./updates] [--relay <url> --secret <sec>] [--version <ver>] [--native-sig "..."] [--notes "..."]
 *   publish-mobile  [--key <path>] [--out ./updates] [--relay <url> --secret <sec>] [--version <ver>] [--min-native <ver>] [--bundle <zip>] [--apk <apk>] [--ios-url <url>] [--notes "..."]
 *
 * Relay Host Hub Commands (`--relay` defaults to $PI_GO_RELAY_URL, `--secret` defaults to $RELAY_SECRET):
 *   hub-status      [--relay <url>] [--secret <sec>] [--json]
 *   hub-policy      [--relay <url>] [--secret <sec>] [--mode auto|manual|paused] [--strategy rolling|parallel] [--pause-on-rollback on|off] [--pi-spec <spec|clear>] [--pi-auto on|off] [--clear-breaker]
 *   hub-rollout     [--relay <url>] [--secret <sec>] [--hosts id1,id2] [--force] [--clear-breaker]
 *   hub-command     [--relay <url>] [--secret <sec>] --action <host_check_update|host_apply_update|pi_inspect|pi_update> [--hosts id1,id2] [--apply] [--force] [--check-latest] [--pi-spec <spec>]
 *   hub-pi-update   [--relay <url>] [--secret <sec>] [--hosts id1,id2] [--spec <pkg@ver>]
 *   hub-rollback    [--relay <url>] [--secret <sec>] [--target host|desktop|mobile]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import {
  createRelayManifest,
  generateIdentityKeyPair,
  normalizeRelayHttpBase,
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

function loadOptionalSigningKey(keyPath) {
  if (!keyPath) return null;
  const resolved = path.resolve(keyPath.replace(/^~(?=\/|$)/, os.homedir()));
  const key = readJson(resolved);
  if (!key?.publicKey || !key?.privateKey) {
    throw new Error(`Invalid signing key file: ${resolved}`);
  }
  return key;
}

function wrapManifest(payload, key) {
  return key ? signUpdateManifest(payload, key) : createRelayManifest(payload);
}

function resolveRelayAuth(args, required = false) {
  const relayRaw = getArg(args, '--relay') || process.env.PI_GO_RELAY_URL || '';
  const secret = getArg(args, '--secret') || process.env.RELAY_SECRET || '';
  const relayBase = normalizeRelayHttpBase(relayRaw);
  if (required) {
    if (!relayBase) throw new Error('Missing --relay <url> (or PI_GO_RELAY_URL env var).');
    if (!secret) throw new Error('Missing --secret <RELAY_SECRET> (or RELAY_SECRET env var).');
  } else if (relayBase && !secret) {
    throw new Error('Passed --relay without --secret (or RELAY_SECRET env var).');
  }
  return { relayBase, secret };
}

async function relayFetchJson(relayBase, secret, apiPath, init = {}) {
  const url = `${relayBase}${apiPath}`;
  const res = await fetch(url, {
    ...init,
    headers: {
      'x-relay-secret': secret,
      ...(init.body && typeof init.body === 'string' ? { 'content-type': 'application/json' } : {}),
      ...(init.headers || {})
    }
  });
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { ok: false, error: text || `HTTP ${res.status}` };
  }
  if (!res.ok) {
    throw new Error(`Relay ${init.method || 'GET'} ${apiPath} failed (HTTP ${res.status}): ${parsed?.error || text}`);
  }
  return parsed;
}

async function uploadArtifactToRelay(relayBase, secret, target, fileName, bytes) {
  const hash = sha256Hex(bytes);
  return relayFetchJson(relayBase, secret, `/api/hub/publish/${target}/${encodeURIComponent(fileName)}`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/octet-stream',
      'x-sha256': hash
    },
    body: bytes
  });
}

async function uploadManifestToRelay(relayBase, secret, target, manifest) {
  return relayFetchJson(relayBase, secret, `/api/hub/publish/${target}/manifest.json`, {
    method: 'PUT',
    body: JSON.stringify(manifest)
  });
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

/** Minimal deflate ZIP writer (no external `zip` binary required) for Capacitor web bundles */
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
    local.writeUInt16LE(8, 8);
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
    central.writeUInt16LE(8, 10);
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
  console.log(`[pi-go-release] Generated optional offline Ed25519 signing key: ${outPath}`);
  console.log(`  keyId     : ${key.id}`);
  console.log(`  publicKey : ${key.publicKey}`);
  console.log('\nOptional strict mode: pin this publicKey on Hosts via PI_GO_UPDATE_PUBLIC_KEYS.');
  console.log('In default self-hosted Relay-trusted mode, Hosts automatically trust updates from their Relay.');
}

async function cmdPublishHost(args) {
  const key = loadOptionalSigningKey(getArg(args, '--key'));
  const { relayBase, secret } = resolveRelayAuth(args, false);
  const outArg = getArg(args, '--out');
  const writeLocal = Boolean(outArg || !relayBase);
  const outRoot = path.resolve(outArg || path.join(repoRoot, 'updates'));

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

  // Self-contained node_modules (no symlinks so extracted slot runs identically anywhere)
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
  const manifest = wrapManifest(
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

  if (writeLocal) {
    const hostOutDir = path.join(outRoot, 'host');
    fs.mkdirSync(hostOutDir, { recursive: true });
    fs.writeFileSync(path.join(hostOutDir, fileName), archiveBytes);
    writeJsonAtomic(path.join(hostOutDir, 'manifest.json'), manifest);
    console.log(`[pi-go-release] Wrote local Host release v${version} (${buildId}, ${key ? 'signed' : 'relay-trusted'})`);
    console.log(`  bundle   : ${path.join(hostOutDir, fileName)} (${(archiveBytes.byteLength / 1024).toFixed(1)} KiB)`);
    console.log(`  manifest : ${path.join(hostOutDir, 'manifest.json')}`);
    console.log(`  sha256   : ${manifest.payload.artifact.sha256}`);
  }

  if (relayBase) {
    await uploadArtifactToRelay(relayBase, secret, 'host', fileName, archiveBytes);
    const res = await uploadManifestToRelay(relayBase, secret, 'host', manifest);
    console.log(`[pi-go-release] Uploaded Host release v${version} (${buildId}) to Relay ${relayBase}`);
    console.log(`  mode     : ${res.signed ? 'signed' : 'relay-trusted'} (hosts online: ${res.snapshot?.hosts?.length ?? 0})`);
    if (res.snapshot?.activeRollout) {
      const r = res.snapshot.activeRollout;
      console.log(`  rollout  : strategy=${r.strategy} inFlight=${r.inFlightHostId || 'none'} paused=${r.paused}`);
    }
  }
}

async function cmdPublishDesktop(args) {
  const key = loadOptionalSigningKey(getArg(args, '--key'));
  const { relayBase, secret } = resolveRelayAuth(args, false);
  const outArg = getArg(args, '--out');
  const writeLocal = Boolean(outArg || !relayBase);
  const outRoot = path.resolve(outArg || path.join(repoRoot, 'updates'));

  const platform = getArg(args, '--platform');
  const fileArg = getArg(args, '--file');
  if (!platform || !fileArg) {
    throw new Error('Usage: publish-desktop [--key <key.json>] --platform <darwin-aarch64|linux-x86_64|windows-x86_64> --file <artifact>');
  }
  const srcFile = path.resolve(fileArg);
  if (!fs.existsSync(srcFile)) throw new Error(`Artifact not found: ${srcFile}`);

  const desktopPkg = readJson(path.join(repoRoot, 'desktop/package.json'));
  const version = getArg(args, '--version') || desktopPkg.version || '0.1.0';
  const buildId = getArg(args, '--build-id') || defaultBuildId();
  const notes = getArg(args, '--notes');
  const nativeSig = getArg(args, '--native-sig');

  const outDir = path.join(outRoot, 'desktop');
  const fileName = path.basename(srcFile);
  const bytes = fs.readFileSync(srcFile);

  let platforms = {};
  const manifestPath = path.join(outDir, 'manifest.json');
  if (relayBase) {
    try {
      const remoteRes = await fetch(`${relayBase}/updates/desktop/manifest.json`);
      if (remoteRes.ok) {
        const prev = await remoteRes.json();
        if (prev?.payload?.version === version && prev?.payload?.platforms) {
          platforms = { ...prev.payload.platforms };
        }
      }
    } catch {
      // start fresh
    }
  } else if (fs.existsSync(manifestPath)) {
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

  const manifest = wrapManifest(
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

  if (writeLocal) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, fileName), bytes);
    writeJsonAtomic(manifestPath, manifest);
    console.log(`[pi-go-release] Wrote local Desktop release v${version} (${platform}, ${key ? 'signed' : 'relay-trusted'})`);
    console.log(`  artifact : ${path.join(outDir, fileName)} (${(bytes.byteLength / 1024).toFixed(1)} KiB)`);
    console.log(`  manifest : ${manifestPath}`);
  }

  if (relayBase) {
    await uploadArtifactToRelay(relayBase, secret, 'desktop', fileName, bytes);
    await uploadManifestToRelay(relayBase, secret, 'desktop', manifest);
    console.log(`[pi-go-release] Uploaded Desktop release v${version} (${platform}) to Relay ${relayBase}`);
  }
}

async function cmdPublishMobile(args) {
  const key = loadOptionalSigningKey(getArg(args, '--key'));
  const { relayBase, secret } = resolveRelayAuth(args, false);
  const outArg = getArg(args, '--out');
  const writeLocal = Boolean(outArg || !relayBase);
  const outRoot = path.resolve(outArg || path.join(repoRoot, 'updates'));

  const mobilePkg = readJson(path.join(repoRoot, 'mobile/package.json'));
  const version = getArg(args, '--version') || mobilePkg.version || '0.1.0';
  const buildId = getArg(args, '--build-id') || defaultBuildId();
  const minNativeVersion = getArg(args, '--min-native') || '0.1.0';
  const notes = getArg(args, '--notes');
  const explicitBundle = getArg(args, '--bundle');
  const apkArg = getArg(args, '--apk');
  const iosUrl = getArg(args, '--ios-url');

  const outDir = path.join(outRoot, 'mobile');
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

  const platforms = {
    'web-bundle': {
      url: `/updates/mobile/${bundleFileName}`,
      sha256: sha256Hex(bundleBytes),
      size: bundleBytes.byteLength
    }
  };

  let apkUpload = null;
  if (apkArg) {
    const apkSrc = path.resolve(apkArg);
    const apkBytes = fs.readFileSync(apkSrc);
    const apkName = path.basename(apkSrc);
    apkUpload = { name: apkName, bytes: apkBytes };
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

  const manifest = wrapManifest(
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

  if (writeLocal) {
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, bundleFileName), bundleBytes);
    if (apkUpload) fs.writeFileSync(path.join(outDir, apkUpload.name), apkUpload.bytes);
    writeJsonAtomic(path.join(outDir, 'manifest.json'), manifest);
    console.log(`[pi-go-release] Wrote local Mobile OTA release v${version} (${buildId}, ${key ? 'signed' : 'relay-trusted'})`);
    console.log(`  bundle   : ${path.join(outDir, bundleFileName)} (${(bundleBytes.byteLength / 1024).toFixed(1)} KiB)`);
    console.log(`  manifest : ${path.join(outDir, 'manifest.json')}`);
  }

  if (relayBase) {
    await uploadArtifactToRelay(relayBase, secret, 'mobile', bundleFileName, bundleBytes);
    if (apkUpload) await uploadArtifactToRelay(relayBase, secret, 'mobile', apkUpload.name, apkUpload.bytes);
    await uploadManifestToRelay(relayBase, secret, 'mobile', manifest);
    console.log(`[pi-go-release] Uploaded Mobile OTA release v${version} (${buildId}) to Relay ${relayBase}`);
  }
}

function parseHostIdList(args) {
  const hostFlags = args.filter(arg => arg === '--hosts' || arg.startsWith('--hosts='));
  if (hostFlags.length === 0) return undefined;
  if (hostFlags.length > 1) throw new Error('Specify --hosts only once.');
  const raw = hostFlags[0] === '--hosts' ? getArg(args, '--hosts') : hostFlags[0].slice('--hosts='.length);
  const list = (raw || '').split(',').map((s) => s.trim());
  if (list.some(id => !id || id.startsWith('--'))) {
    throw new Error('Expected --hosts id1,id2. Omit --hosts to target all hosts.');
  }
  return list;
}

function printHubSnapshot(snap) {
  console.log(`Relay Time : ${snap.relayTime}`);
  const p = snap.policy;
  console.log(
    `Policy     : mode=${p.hostUpdateMode} strategy=${p.rolloutStrategy} pauseOnRollback=${p.pauseOnRollback} piAuto=${p.piAutoUpdate}${p.piTargetSpec ? ` piTarget=${p.piTargetSpec}` : ''}`
  );
  if (p.pausedReleaseId) {
    console.log(`BREAKER    : PAUSED on ${p.pausedReleaseId} (${p.pausedReason || 'rollback detected'})`);
  }
  const hostCat = snap.catalog?.targets?.host;
  const webCat = snap.catalog?.web;
  console.log(
    `Catalog    : host=${hostCat ? `v${hostCat.version}/${hostCat.buildId} (${hostCat.signed ? 'signed' : 'relay'})` : '(none)'} | web=${webCat ? `v${webCat.version}/${webCat.buildId}` : '(none)'}`
  );
  if (snap.activeRollout) {
    const r = snap.activeRollout;
    console.log(
      `Rollout    : target=${r.targetReleaseId} inFlight=${r.inFlightHostId || '-'} done=${r.completedHostIds.length} failed=${r.failedHostIds.length} paused=${r.paused}`
    );
  }
  console.log(`Hosts (${snap.hosts.length} online):`);
  if (snap.hosts.length === 0) {
    console.log('  (no online hosts)');
    return;
  }
  for (const h of snap.hosts) {
    const t = h.telemetry;
    const hostVer = t ? `v${t.hostVersion}/${t.hostBuildId}` : 'unknown';
    const piVer = t?.piInstalled ? `pi=${t.piVersion || 'installed'}${t.piUpdateAvailable && t.piLatestVersion ? `->${t.piLatestVersion}` : ''}` : 'pi=?';
    const state = t ? `${t.updateState}${t.trustMode ? `/${t.trustMode}` : ''}${t.managedBySupervisor ? '/sup' : '/nosup'}` : 'no-telemetry';
    const workers = t ? `workers=${t.activeWorkerCount}` : '';
    const extra = [
      t?.rollbackFrom ? `rollback=${t.rollbackFrom}` : '',
      t?.lastError ? `err=${t.lastError}` : '',
      t?.platform ? `${t.platform}-${t.arch}` : ''
    ]
      .filter(Boolean)
      .join(' ');
    console.log(`  - ${h.hostName} [${h.hostId}]  ${hostVer}  ${state}  ${piVer}  ${workers}${extra ? `  ${extra}` : ''}`);
  }
}

async function cmdHubStatus(args) {
  const { relayBase, secret } = resolveRelayAuth(args, true);
  const snap = await relayFetchJson(relayBase, secret, '/api/hub/status');
  if (args.includes('--json')) {
    console.log(JSON.stringify(snap, null, 2));
  } else {
    printHubSnapshot(snap);
  }
}

async function cmdHubPolicy(args) {
  const { relayBase, secret } = resolveRelayAuth(args, true);
  const patch = {};
  const mode = getArg(args, '--mode');
  if (mode) patch.hostUpdateMode = mode;
  const strategy = getArg(args, '--strategy');
  if (strategy) patch.rolloutStrategy = strategy;
  const pauseOnRollback = getArg(args, '--pause-on-rollback');
  if (pauseOnRollback === 'on' || pauseOnRollback === 'true') patch.pauseOnRollback = true;
  if (pauseOnRollback === 'off' || pauseOnRollback === 'false') patch.pauseOnRollback = false;
  const piSpec = getArg(args, '--pi-spec');
  if (piSpec !== undefined) patch.piTargetSpec = piSpec === 'clear' ? null : piSpec;
  const piAuto = getArg(args, '--pi-auto');
  if (piAuto === 'on' || piAuto === 'true') patch.piAutoUpdate = true;
  if (piAuto === 'off' || piAuto === 'false') patch.piAutoUpdate = false;
  if (args.includes('--clear-breaker')) patch.clearCircuitBreaker = true;

  const res = await relayFetchJson(relayBase, secret, '/api/hub/policy', {
    method: 'PATCH',
    body: JSON.stringify(patch)
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log('[pi-go-hub] Policy updated and broadcast to online Hosts.');
    printHubSnapshot(res.snapshot);
  }
}

async function cmdHubRollout(args) {
  const { relayBase, secret } = resolveRelayAuth(args, true);
  const res = await relayFetchJson(relayBase, secret, '/api/hub/rollout', {
    method: 'POST',
    body: JSON.stringify({
      hostIds: parseHostIdList(args),
      force: args.includes('--force'),
      clearCircuitBreaker: args.includes('--clear-breaker')
    })
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`[pi-go-hub] Dispatched rollout to ${res.dispatchedHostIds.length} host(s): ${res.dispatchedHostIds.join(', ') || '(none eligible)'}`);
    printHubSnapshot(res.snapshot);
  }
}

async function cmdHubCommand(args) {
  const { relayBase, secret } = resolveRelayAuth(args, true);
  const action = getArg(args, '--action');
  if (!action) {
    throw new Error('Missing --action <host_check_update|host_apply_update|pi_inspect|pi_update>');
  }
  const command = { action };
  if (action === 'host_check_update') {
    command.applyIfAvailable = args.includes('--apply');
    command.force = args.includes('--force');
  } else if (action === 'host_apply_update') {
    command.force = args.includes('--force');
  } else if (action === 'pi_inspect') {
    command.checkLatest = args.includes('--check-latest');
    const pkg = getArg(args, '--pi-spec');
    if (pkg) command.packageName = pkg;
  } else if (action === 'pi_update') {
    const spec = getArg(args, '--pi-spec') || getArg(args, '--spec');
    if (spec) command.packageSpec = spec;
  }
  const res = await relayFetchJson(relayBase, secret, '/api/hub/hosts/command', {
    method: 'POST',
    body: JSON.stringify({
      hostIds: parseHostIdList(args),
      command
    })
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const item of res.results || []) {
      console.log(`  [${item.ok ? 'OK' : 'ERR'}] ${item.hostName || item.hostId}: ${item.message || item.error || ''}`);
    }
  }
}

async function cmdHubPiUpdate(args) {
  const forwarded = ['--action', 'pi_update', ...args];
  return cmdHubCommand(forwarded);
}

async function cmdHubRollback(args) {
  const { relayBase, secret } = resolveRelayAuth(args, true);
  const target = getArg(args, '--target') || 'host';
  const res = await relayFetchJson(relayBase, secret, `/api/hub/publish/${target}/rollback`, {
    method: 'POST'
  });
  if (args.includes('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(`[pi-go-hub] Rolled back ${res.target} manifest to v${res.version} (${res.buildId})`);
    printHubSnapshot(res.snapshot);
  }
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === 'keygen') cmdKeygen(args.slice(1));
  else if (cmd === 'publish-host') await cmdPublishHost(args.slice(1));
  else if (cmd === 'publish-desktop') await cmdPublishDesktop(args.slice(1));
  else if (cmd === 'publish-mobile') await cmdPublishMobile(args.slice(1));
  else if (cmd === 'hub-status') await cmdHubStatus(args.slice(1));
  else if (cmd === 'hub-policy') await cmdHubPolicy(args.slice(1));
  else if (cmd === 'hub-rollout') await cmdHubRollout(args.slice(1));
  else if (cmd === 'hub-command') await cmdHubCommand(args.slice(1));
  else if (cmd === 'hub-pi-update') await cmdHubPiUpdate(args.slice(1));
  else if (cmd === 'hub-rollback') await cmdHubRollback(args.slice(1));
  else {
    console.log(
      'Usage: node scripts/release-update.mjs <keygen|publish-host|publish-desktop|publish-mobile|hub-status|hub-policy|hub-rollout|hub-command|hub-pi-update|hub-rollback> [options]'
    );
    process.exit(cmd ? 1 : 0);
  }
}

main().catch((err) => {
  console.error(`[pi-go-release] Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});

