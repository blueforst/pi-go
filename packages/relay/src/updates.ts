import fs from 'node:fs';
import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isUpdateTarget,
  resolveRelayUpdateUrl,
  UPDATE_TARGETS,
  type SignedUpdateManifest,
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

export interface UpdateSummaryEntry {
  version: string;
  buildId: string;
  publishedAt?: string;
  notes?: string;
}

export interface UpdateChangeEvent {
  target: UpdateTarget;
  version: string;
  buildId: string;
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

  readSignedManifest(target: UpdateTarget): { raw: string; manifest: SignedUpdateManifest } | null {
    if (!this.updatesDir) return null;
    const manifestPath = path.join(this.updatesDir, target, 'manifest.json');
    try {
      if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) return null;
      const raw = fs.readFileSync(manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as SignedUpdateManifest;
      if (!parsed?.payload?.version || !parsed?.payload?.buildId) return null;
      return { raw, manifest: parsed };
    } catch {
      return null;
    }
  }

  getTargetSummary(target: UpdateTarget): UpdateSummaryEntry | null {
    const signed = this.readSignedManifest(target);
    if (signed) {
      return {
        version: signed.manifest.payload.version,
        buildId: signed.manifest.payload.buildId,
        publishedAt: signed.manifest.payload.publishedAt,
        ...(signed.manifest.payload.notes ? { notes: signed.manifest.payload.notes } : {})
      };
    }
    if (target === 'web') {
      const webVer = this.getWebVersion();
      if (webVer) {
        return {
          version: webVer.version,
          buildId: webVer.buildId,
          publishedAt: webVer.builtAt,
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
      filename.includes('/') ||
      filename.includes('\\') ||
      filename.includes('..') ||
      filename.includes('\0')
    ) {
      this.writeJsonError(res, 403, 'Forbidden filename');
      return true;
    }

    // Native Tauri v2 updater endpoint: serve explicit latest.json or synthesize from signed desktop manifest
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
      const signed = this.readSignedManifest('desktop');
      if (!signed || !signed.manifest.payload.platforms) {
        this.writeJsonError(res, 404, 'Desktop update manifest not available');
        return true;
      }
      const baseUrl = this.getRequestBaseUrl(req);
      const tauriPlatforms: Record<string, { signature: string; url: string }> = {};
      for (const [plat, entry] of Object.entries(signed.manifest.payload.platforms)) {
        tauriPlatforms[plat] = {
          signature: entry.nativeSignature ?? '',
          url: resolveRelayUpdateUrl(baseUrl, entry.url)
        };
      }
      const latest = {
        version: signed.manifest.payload.version,
        notes: signed.manifest.payload.notes ?? '',
        pub_date: signed.manifest.payload.publishedAt,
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
