import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isUpdateTarget,
  resolveRelayUpdateUrl,
  sha256Hex,
  UPDATE_TARGETS,
  validateRelayTrustedManifest,
  type RelayHubTargetSummary,
  type SignedUpdateManifest,
  type UpdateArtifactEntry,
  type UpdateManifestEnvelope,
  type UpdateTarget,
  type WebVersionInfo
} from '@pi-go/protocol';

const UPDATE_MIME_TYPES: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.gz': 'application/gzip',
  '.tgz': 'application/gzip',
  '.zip': 'application/zip',
  '.apk': 'application/vnd.android.package-archive',
  '.dmg': 'application/octet-stream',
  '.exe': 'application/octet-stream',
  '.msi': 'application/octet-stream',
  '.AppImage': 'application/octet-stream',
  '.sig': 'text/plain; charset=utf-8'
};

const MAX_UPLOAD_ARTIFACT_BYTES = 256 * 1024 * 1024;
const SAFE_ARTIFACT_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,179}$/;
const RESERVED_MANIFEST_FILENAMES = new Set(['manifest.json', 'manifest.prev.json', 'latest.json', 'version.json']);

export type UpdateSummaryEntry = RelayHubTargetSummary;

export interface UpdateChangeEvent {
  target: UpdateTarget;
  version: string;
  buildId: string;
}

export interface PublishedArtifactResult {
  target: UpdateTarget;
  filename: string;
  size: number;
  sha256: string;
  url: string;
}

export interface PublishedManifestResult {
  target: UpdateTarget;
  manifest: UpdateManifestEnvelope;
  signed: boolean;
  previousBackedUp: boolean;
}

function writeFileAtomic(filePath: string, content: Uint8Array | string, mode = 0o644): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.writeFileSync(tmp, content, { mode });
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export class RelayUpdateStore {
  readonly updatesDir?: string;
  readonly webDistDir?: string;
  private readonly lastSeen = new Map<UpdateTarget, string>();

  constructor(opts: { updatesDir?: string; webDistDir?: string }) {
    this.updatesDir = opts.updatesDir ? path.resolve(opts.updatesDir) : undefined;
    this.webDistDir = opts.webDistDir ? path.resolve(opts.webDistDir) : undefined;
    this.seedInitialSnapshot();
  }

  private seedInitialSnapshot(): void {
    for (const target of UPDATE_TARGETS) {
      const info = this.getTargetSummary(target);
      if (info) {
        this.lastSeen.set(target, `${info.version}|${info.buildId}`);
      }
    }
  }

  getWebVersion(): WebVersionInfo | null {
    const candidates = [
      this.webDistDir ? path.join(this.webDistDir, 'version.json') : null,
      this.updatesDir ? path.join(this.updatesDir, 'web', 'version.json') : null
    ].filter((p): p is string => Boolean(p));

    for (const file of candidates) {
      try {
        if (!fs.existsSync(file)) continue;
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<WebVersionInfo>;
        if (typeof parsed.version === 'string' && parsed.version.trim() && typeof parsed.buildId === 'string' && parsed.buildId.trim()) {
          return {
            version: parsed.version.trim(),
            buildId: parsed.buildId.trim(),
            builtAt: typeof parsed.builtAt === 'string' ? parsed.builtAt : new Date(fs.statSync(file).mtimeMs).toISOString(),
            ...(typeof parsed.notes === 'string' && parsed.notes.trim() ? { notes: parsed.notes.trim() } : {})
          };
        }
      } catch {
        // ignore invalid version.json
      }
    }
    return null;
  }

  readManifest(target: UpdateTarget): { raw: string; manifest: UpdateManifestEnvelope; signed: boolean } | null {
    if (!this.updatesDir) return null;
    const manifestPath = path.join(this.updatesDir, target, 'manifest.json');
    try {
      if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) return null;
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      const checked = validateRelayTrustedManifest(parsed, target);
      if (!checked.ok) return null;
      return { raw, manifest: checked.manifest, signed: checked.signed };
    } catch {
      return null;
    }
  }

  readSignedManifest(target: UpdateTarget): { raw: string; manifest: SignedUpdateManifest } | null {
    const entry = this.readManifest(target);
    if (!entry || !entry.signed) return null;
    return { raw: entry.raw, manifest: entry.manifest as SignedUpdateManifest };
  }

  getTargetSummary(target: UpdateTarget): UpdateSummaryEntry | null {
    const entry = this.readManifest(target);
    if (entry) {
      return {
        version: entry.manifest.payload.version,
        buildId: entry.manifest.payload.buildId,
        publishedAt: entry.manifest.payload.publishedAt,
        signed: entry.signed,
        ...(entry.manifest.payload.notes ? { notes: entry.manifest.payload.notes } : {})
      };
    }
    if (target === 'web') {
      const webVer = this.getWebVersion();
      if (webVer) {
        return {
          version: webVer.version,
          buildId: webVer.buildId,
          publishedAt: webVer.builtAt,
          signed: false,
          ...(webVer.notes ? { notes: webVer.notes } : {})
        };
      }
    }
    return null;
  }

  getIndex(): { web: WebVersionInfo | null; targets: Partial<Record<UpdateTarget, UpdateSummaryEntry>> } {
    const targets: Partial<Record<UpdateTarget, UpdateSummaryEntry>> = {};
    for (const target of UPDATE_TARGETS) {
      const summary = this.getTargetSummary(target);
      if (summary) targets[target] = summary;
    }
    return {
      web: this.getWebVersion(),
      targets
    };
  }

  scanChanges(): UpdateChangeEvent[] {
    const changes: UpdateChangeEvent[] = [];
    for (const target of UPDATE_TARGETS) {
      const summary = this.getTargetSummary(target);
      if (!summary) {
        this.lastSeen.delete(target);
        continue;
      }
      const sig = `${summary.version}|${summary.buildId}`;
      const prev = this.lastSeen.get(target);
      if (prev !== sig) {
        this.lastSeen.set(target, sig);
        changes.push({ target, version: summary.version, buildId: summary.buildId });
      }
    }
    return changes;
  }

  isValidArtifactFilename(filename: string): boolean {
    if (!SAFE_ARTIFACT_FILENAME_RE.test(filename)) return false;
    if (RESERVED_MANIFEST_FILENAMES.has(filename)) return false;
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.includes('\0')) {
      return false;
    }
    return true;
  }

  writeArtifact(
    target: UpdateTarget,
    filename: string,
    bytes: Uint8Array,
    expectedSha256?: string
  ): PublishedArtifactResult {
    if (!this.updatesDir) {
      throw new Error('Relay UPDATES_DIR is not configured');
    }
    if (!this.isValidArtifactFilename(filename)) {
      throw new Error(`Invalid update artifact filename: ${filename}`);
    }
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_UPLOAD_ARTIFACT_BYTES) {
      throw new Error(`Update artifact size out of bounds (${bytes.byteLength} bytes)`);
    }
    const actualSha = sha256Hex(bytes);
    if (expectedSha256 && expectedSha256.trim().toLowerCase() !== actualSha) {
      throw new Error(`Artifact SHA-256 mismatch: expected ${expectedSha256}, actual ${actualSha}`);
    }

    const targetDir = path.resolve(this.updatesDir, target);
    const destPath = path.resolve(targetDir, filename);
    if (!destPath.startsWith(targetDir + path.sep)) {
      throw new Error('Artifact path escapes target directory');
    }
    writeFileAtomic(destPath, bytes, 0o644);
    return {
      target,
      filename,
      size: bytes.byteLength,
      sha256: actualSha,
      url: `/updates/${target}/${filename}`
    };
  }

  private verifyReferencedArtifact(target: UpdateTarget, entry: UpdateArtifactEntry): void {
    if (!this.updatesDir) return;
    const prefix = `/updates/${target}/`;
    if (!entry.url.startsWith(prefix)) return;
    const filename = entry.url.slice(prefix.length);
    if (!this.isValidArtifactFilename(filename)) {
      throw new Error(`Manifest references invalid local artifact filename: ${filename}`);
    }
    const targetDir = path.resolve(this.updatesDir, target);
    const full = path.resolve(targetDir, filename);
    if (!full.startsWith(targetDir + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new Error(`Referenced artifact not found on Relay: ${entry.url} (upload artifact before manifest)`);
    }
    const raw = fs.readFileSync(full);
    if (raw.byteLength !== entry.size) {
      throw new Error(`Artifact size mismatch for ${filename}: manifest=${entry.size}, disk=${raw.byteLength}`);
    }
    const actualSha = sha256Hex(raw);
    if (actualSha !== entry.sha256.toLowerCase()) {
      throw new Error(`Artifact SHA-256 mismatch for ${filename}: manifest=${entry.sha256}, disk=${actualSha}`);
    }
  }

  writeManifest(target: UpdateTarget, rawManifest: unknown): PublishedManifestResult {
    if (!this.updatesDir) {
      throw new Error('Relay UPDATES_DIR is not configured');
    }
    const checked = validateRelayTrustedManifest(rawManifest, target);
    if (!checked.ok) {
      throw new Error(`${checked.code}: ${checked.error}`);
    }
    const { payload } = checked.manifest;
    if (payload.artifact) {
      this.verifyReferencedArtifact(target, payload.artifact);
    }
    if (payload.platforms) {
      for (const entry of Object.values(payload.platforms)) {
        this.verifyReferencedArtifact(target, entry);
      }
    }

    const targetDir = path.resolve(this.updatesDir, target);
    const manifestPath = path.join(targetDir, 'manifest.json');
    const prevPath = path.join(targetDir, 'manifest.prev.json');

    let previousBackedUp = false;
    const existing = this.readManifest(target);
    if (
      existing &&
      (existing.manifest.payload.version !== payload.version || existing.manifest.payload.buildId !== payload.buildId)
    ) {
      writeFileAtomic(prevPath, existing.raw, 0o644);
      previousBackedUp = true;
    }

    writeFileAtomic(manifestPath, JSON.stringify(checked.manifest, null, 2) + '\n', 0o644);
    return {
      target,
      manifest: checked.manifest,
      signed: checked.signed,
      previousBackedUp
    };
  }

  rollbackManifest(target: UpdateTarget): PublishedManifestResult {
    if (!this.updatesDir) {
      throw new Error('Relay UPDATES_DIR is not configured');
    }
    const targetDir = path.resolve(this.updatesDir, target);
    const manifestPath = path.join(targetDir, 'manifest.json');
    const prevPath = path.join(targetDir, 'manifest.prev.json');
    if (!fs.existsSync(prevPath) || !fs.statSync(prevPath).isFile()) {
      throw new Error(`No previous manifest backup found for target "${target}"`);
    }
    const prevRaw = fs.readFileSync(prevPath, 'utf8');
    const checked = validateRelayTrustedManifest(JSON.parse(prevRaw), target);
    if (!checked.ok) {
      throw new Error(`Backup manifest for "${target}" is invalid: ${checked.error}`);
    }
    const current = this.readManifest(target);
    writeFileAtomic(manifestPath, prevRaw, 0o644);
    if (current) {
      writeFileAtomic(prevPath, current.raw, 0o644);
    }
    return {
      target,
      manifest: checked.manifest,
      signed: checked.signed,
      previousBackedUp: Boolean(current)
    };
  }

  private getRequestBaseUrl(req: IncomingMessage): string {
    const protoHeader = req.headers['x-forwarded-proto']?.toString().split(',')[0]?.trim();
    const proto = protoHeader || 'http';
    const hostHeader =
      req.headers['x-forwarded-host']?.toString().split(',')[0]?.trim() ||
      req.headers.host ||
      'localhost';
    const prefixHeader = req.headers['x-forwarded-prefix']?.toString().trim() || '';
    const cleanPrefix = prefixHeader ? `/${prefixHeader.replace(/^\/+|\/+$/g, '')}` : '';
    return `${proto}://${hostHeader}${cleanPrefix}`;
  }

  private writeCorsHeaders(res: ServerResponse, extra: Record<string, string | number>): void {
    res.writeHead(200, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': 'content-type, if-none-match',
      ...extra
    });
  }

  private writeJsonError(res: ServerResponse, status: number, error: string): void {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'access-control-allow-origin': '*'
    });
    res.end(JSON.stringify({ ok: false, error }));
  }

  /**
   * Handles `/version.json` and `/updates/*` routes.
   * Returns true if the request was handled.
   */
  handleHttp(req: IncomingMessage, res: ServerResponse, pathname: string): boolean {
    const isVersionRoute = pathname === '/version.json';
    const isUpdatesRoute = pathname === '/updates' || pathname.startsWith('/updates/');
    if (!isVersionRoute && !isUpdatesRoute) return false;

    const method = (req.method || 'GET').toUpperCase();
    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, HEAD, OPTIONS',
        'access-control-allow-headers': 'content-type, if-none-match',
        'access-control-max-age': '86400'
      });
      res.end();
      return true;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      this.writeJsonError(res, 405, 'Method Not Allowed');
      return true;
    }

    if (isVersionRoute) {
      const info = this.getWebVersion();
      if (!info) {
        this.writeJsonError(res, 404, 'Web version metadata not available');
        return true;
      }
      const body = JSON.stringify(info);
      this.writeCorsHeaders(res, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body)
      });
      res.end(method === 'HEAD' ? undefined : body);
      return true;
    }

    if (pathname === '/updates' || pathname === '/updates/' || pathname === '/updates/index.json') {
      const body = JSON.stringify(this.getIndex());
      this.writeCorsHeaders(res, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body)
      });
      res.end(method === 'HEAD' ? undefined : body);
      return true;
    }

    const segments = pathname.slice('/updates/'.length).split('/').filter(Boolean);
    if (segments.length !== 2) {
      this.writeJsonError(res, 404, 'Not Found');
      return true;
    }

    const [rawTarget, rawFilename] = segments as [string, string];
    if (!isUpdateTarget(rawTarget)) {
      this.writeJsonError(res, 404, 'Unknown update target');
      return true;
    }

    let filename: string;
    try {
      filename = decodeURIComponent(rawFilename);
    } catch {
      this.writeJsonError(res, 400, 'Invalid filename encoding');
      return true;
    }
    if (
      !filename ||
      filename.startsWith('.') ||
      filename === 'manifest.prev.json' ||
      filename.includes('/') ||
      filename.includes('\\') ||
      filename.includes('..') ||
      filename.includes('\0')
    ) {
      this.writeJsonError(res, 403, 'Forbidden filename');
      return true;
    }

    // Native Tauri v2 updater endpoint: serve explicit latest.json or synthesize from desktop manifest
    if (rawTarget === 'desktop' && filename === 'latest.json') {
      const explicitFile = this.updatesDir ? path.join(this.updatesDir, 'desktop', 'latest.json') : null;
      if (explicitFile && fs.existsSync(explicitFile) && fs.statSync(explicitFile).isFile()) {
        const body = fs.readFileSync(explicitFile);
        this.writeCorsHeaders(res, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': body.byteLength
        });
        res.end(method === 'HEAD' ? undefined : body);
        return true;
      }
      const entry = this.readManifest('desktop');
      if (!entry || !entry.manifest.payload.platforms) {
        this.writeJsonError(res, 404, 'Desktop update manifest not available');
        return true;
      }
      const baseUrl = this.getRequestBaseUrl(req);
      const tauriPlatforms: Record<string, { signature: string; url: string }> = {};
      for (const [plat, platEntry] of Object.entries(entry.manifest.payload.platforms)) {
        tauriPlatforms[plat] = {
          signature: platEntry.nativeSignature ?? '',
          url: resolveRelayUpdateUrl(baseUrl, platEntry.url)
        };
      }
      const latest = {
        version: entry.manifest.payload.version,
        notes: entry.manifest.payload.notes ?? '',
        pub_date: entry.manifest.payload.publishedAt,
        platforms: tauriPlatforms
      };
      const body = JSON.stringify(latest);
      this.writeCorsHeaders(res, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body)
      });
      res.end(method === 'HEAD' ? undefined : body);
      return true;
    }

    if (!this.updatesDir) {
      this.writeJsonError(res, 404, 'Updates directory not configured');
      return true;
    }

    const targetDir = path.resolve(this.updatesDir, rawTarget);
    const resolvedFile = path.resolve(targetDir, filename);
    if (!resolvedFile.startsWith(targetDir + path.sep)) {
      this.writeJsonError(res, 403, 'Forbidden');
      return true;
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(resolvedFile);
    } catch {
      this.writeJsonError(res, 404, 'Update artifact not found');
      return true;
    }
    if (!stat.isFile()) {
      this.writeJsonError(res, 404, 'Update artifact not found');
      return true;
    }

    const ext = path.extname(resolvedFile);
    const isManifest = filename === 'manifest.json' || filename === 'latest.json' || filename === 'version.json';
    this.writeCorsHeaders(res, {
      'content-type': UPDATE_MIME_TYPES[ext] ?? 'application/octet-stream',
      'cache-control': isManifest ? 'no-store' : 'public, max-age=31536000, immutable',
      'content-length': stat.size
    });
    if (method === 'HEAD') {
      res.end();
      return true;
    }
    fs.createReadStream(resolvedFile).pipe(res);
    return true;
  }
}
