import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { sendFile } from './send-file.js';
import {
  checkUploadSize, prunePartialUploads, stageUpload, verifyArtifacts, verifyArtifactsSync,
  writeFileAtomic, writeReleaseFiles, type LocalArtifacts
} from './artifact-storage.js';
import {
  isUpdateTarget,
  MAX_UPDATE_MANIFEST_BYTES,
  resolveRelayUpdateUrl,
  UPDATE_TARGETS,
  validateRelayTrustedManifest,
  type RelayHubTargetSummary,
  type SignedUpdateManifest,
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

function readMetadata(file: string): string | undefined {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > MAX_UPDATE_MANIFEST_BYTES) {
    throw new Error(`Invalid or oversized update metadata: ${path.basename(file)}`);
  }
  return fs.readFileSync(file, 'utf8');
}

export class RelayUpdateStore {
  readonly updatesDir?: string;
  readonly webDistDir?: string;
  private readonly lastSeen = new Map<UpdateTarget, string>();

  constructor(opts: { updatesDir?: string; webDistDir?: string }) {
    this.updatesDir = opts.updatesDir ? path.resolve(opts.updatesDir) : undefined;
    this.webDistDir = opts.webDistDir ? path.resolve(opts.webDistDir) : undefined;
    this.seedInitialSnapshot();
    if (this.updatesDir) {
      for (const target of UPDATE_TARGETS) {
        void prunePartialUploads(path.join(this.updatesDir, target)).catch(() => {});
      }
    }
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
        const raw = readMetadata(file);
        if (!raw) continue;
        const parsed = JSON.parse(raw) as Partial<WebVersionInfo>;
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

  private readStoredManifest(target: UpdateTarget, previous = false): {
    raw: string; manifest: UpdateManifestEnvelope; signed: boolean
  } | null {
    if (!this.updatesDir) return null;
    const manifestPath = path.join(this.updatesDir, target, previous ? 'manifest.prev.json' : 'manifest.json');
    const raw = readMetadata(manifestPath);
    if (!raw) return null;
    // A broken legacy manifest can be replaced by a verified release, but
    // must never displace the last usable rollback copy. I/O errors propagate.
    try {
      const parsed = JSON.parse(raw) as unknown;
      const checked = validateRelayTrustedManifest(parsed, target);
      if (!checked.ok) return null;
      return { raw, manifest: checked.manifest, signed: checked.signed };
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  }

  readManifest(target: UpdateTarget): { raw: string; manifest: UpdateManifestEnvelope; signed: boolean } | null {
    try {
      return this.readStoredManifest(target);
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
        ...(target === 'host' && entry.manifest.payload.artifact ? { sha256: entry.manifest.payload.artifact.sha256 } : {}),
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
    if (RESERVED_MANIFEST_FILENAMES.has(filename.toLowerCase())) return false;
    if (filename.includes('..') || filename.includes('/') || filename.includes('\\') || filename.includes('\0')) {
      return false;
    }
    return true;
  }

  private artifactPath(target: UpdateTarget, filename: string): string {
    if (!this.updatesDir) throw new Error('Relay UPDATES_DIR is not configured');
    if (!this.isValidArtifactFilename(filename)) throw new Error(`Invalid update artifact filename: ${filename}`);
    return path.join(this.updatesDir, target, filename);
  }

  private localArtifacts(target: UpdateTarget, manifest: UpdateManifestEnvelope): LocalArtifacts {
    const files: LocalArtifacts = new Map();
    const { artifact, platforms } = manifest.payload;
    const entries = Object.values(platforms ?? {});
    if (artifact) entries.push(artifact);
    const prefix = 'updates/' + target + '/';
    for (const entry of entries) {
      const url = entry.url.replace(/^\/+/, '');
      if (!url.startsWith(prefix)) continue;
      const file = this.artifactPath(target, url.slice(prefix.length));
      const prior = files.get(file);
      if (prior && (prior.size !== entry.size || prior.sha256.toLowerCase() !== entry.sha256.toLowerCase())) {
        throw new Error(`Conflicting manifest entries for ${entry.url}`);
      }
      files.set(file, entry);
    }
    return files;
  }

  private prepareArtifact(
    target: UpdateTarget, filename: string, size: number, sha256: string, expectedSha256?: string
  ): PublishedArtifactResult {
    if (expectedSha256 && expectedSha256.trim().toLowerCase() !== sha256) {
      throw new Error(`Artifact SHA-256 mismatch: expected ${expectedSha256}, actual ${sha256}`);
    }
    // A retry can repair a missing or damaged package. Reusing its URL for
    // different bytes would break installed clients and the rollback slot.
    const file = this.artifactPath(target, filename);
    for (const previous of [false, true]) {
      const stored = this.readStoredManifest(target, previous);
      const reference = stored && this.localArtifacts(target, stored.manifest).get(file);
      if (reference && (reference.size !== size || reference.sha256.toLowerCase() !== sha256)) {
        throw new Error(`Artifact ${filename} is referenced by a release. Publish different bytes under a new name.`);
      }
    }
    return { target, filename, size, sha256, url: `/updates/${target}/${filename}` };
  }

  writeArtifact(
    target: UpdateTarget, filename: string, bytes: Uint8Array, expectedSha256?: string
  ): PublishedArtifactResult {
    const file = this.artifactPath(target, filename);
    checkUploadSize(bytes.byteLength);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const result = this.prepareArtifact(target, filename, bytes.byteLength, sha256, expectedSha256);
    writeFileAtomic(file, bytes);
    return result;
  }

  async writeArtifactStream(
    target: UpdateTarget, filename: string, chunks: AsyncIterable<Uint8Array>, expectedSha256?: string, signal?: AbortSignal
  ): Promise<PublishedArtifactResult> {
    const file = this.artifactPath(target, filename);
    return stageUpload(file, chunks, signal,
      (size, sha256) => this.prepareArtifact(target, filename, size, sha256, expectedSha256));
  }

  private preparePublication(target: UpdateTarget, action: { raw: unknown } | { rollback: true }) {
    if (!this.updatesDir) throw new Error('Relay UPDATES_DIR is not configured');
    const dir = path.join(this.updatesDir, target);
    const current = this.readStoredManifest(target);
    const rollback = 'rollback' in action;
    const previous = rollback ? this.readStoredManifest(target, true) : null;
    if (rollback && !previous) throw new Error(`No previous manifest backup found for target "${target}"`);
    const checked = validateRelayTrustedManifest(rollback ? previous?.manifest : structuredClone(action.raw), target);
    if (!checked.ok) throw new Error(`${checked.code}: ${checked.error}`);
    const { manifest, signed } = checked;
    const next = previous?.raw ?? JSON.stringify(manifest, null, 2) + '\n';
    if (Buffer.byteLength(next) > MAX_UPDATE_MANIFEST_BYTES) throw new Error('Update manifest is too large');
    const { version, buildId } = manifest.payload;
    const files = this.localArtifacts(target, manifest);
    const commit = (): PublishedManifestResult => {
      if (current?.raw !== this.readStoredManifest(target)?.raw ||
          (rollback && previous?.raw !== this.readStoredManifest(target, true)?.raw)) {
        throw new Error('Release changed during verification. Retry with the latest manifest.');
      }
      const backup = current && (rollback ||
        current.manifest.payload.version !== version || current.manifest.payload.buildId !== buildId);
      writeReleaseFiles(dir, next, backup ? current.raw : undefined);
      return { target, manifest, signed, previousBackedUp: Boolean(backup) };
    };
    return { files, commit };
  }

  writeManifest(target: UpdateTarget, raw: unknown): PublishedManifestResult {
    const { files, commit } = this.preparePublication(target, { raw });
    verifyArtifactsSync(files);
    return commit();
  }

  rollbackManifest(target: UpdateTarget): PublishedManifestResult {
    const { files, commit } = this.preparePublication(target, { rollback: true });
    verifyArtifactsSync(files);
    return commit();
  }

  async publishManifest(
    target: UpdateTarget, action: { raw: unknown } | { rollback: true }, signal?: AbortSignal
  ): Promise<PublishedManifestResult> {
    const { files, commit } = this.preparePublication(target, action);
    return verifyArtifacts(files, commit, signal);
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

  private writeCorsHeaders(res: ServerResponse, extra: Record<string, string | number>, status = 200): void {
    res.writeHead(status, {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, HEAD, OPTIONS',
      'access-control-allow-headers': 'content-type, if-none-match, range',
      'access-control-expose-headers': 'content-range, accept-ranges, content-encoding',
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
        'access-control-allow-headers': 'content-type, if-none-match, range',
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

    const ext = path.extname(resolvedFile);
    const isManifest = filename === 'manifest.json' || filename === 'latest.json' || filename === 'version.json';
    void sendFile(req, res, resolvedFile, ({ status, length, contentRange }) => {
      this.writeCorsHeaders(res, {
        'content-type': UPDATE_MIME_TYPES[ext] ?? 'application/octet-stream',
        'cache-control': isManifest || status === 416 ? 'no-store' : 'public, max-age=31536000, immutable',
        'content-length': length,
        ...(!isManifest && { 'accept-ranges': 'bytes' }),
        ...(contentRange && { 'content-range': contentRange })
      }, status);
    }, status => {
      // Fall back to the desktop manifest only when latest.json is absent.
      if (status === 404 && rawTarget === 'desktop' && filename === 'latest.json') {
        this.writeDesktopLatest(req, res);
        return;
      }
      this.writeJsonError(res, status, status === 404 ? 'Update artifact not found' : 'Update artifact temporarily unavailable');
    }, !isManifest);
    return true;
  }

  private writeDesktopLatest(req: IncomingMessage, res: ServerResponse): void {
    const entry = this.readManifest('desktop');
    if (!entry || !entry.manifest.payload.platforms) {
      this.writeJsonError(res, 404, 'Desktop update manifest not available');
      return;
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
    res.end(req.method === 'HEAD' ? undefined : body);
  }
}
