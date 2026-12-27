import { sha256 } from '@noble/hashes/sha256';
import { deriveKeyIdFromB64, signB64, verifyB64, type IdentityKeyPair } from './crypto.js';
import { bytesToHex, utf8ToBytes } from './encoding.js';

export type UpdateTarget = 'host' | 'web' | 'desktop' | 'mobile';

export const UPDATE_TARGETS: readonly UpdateTarget[] = ['host', 'web', 'desktop', 'mobile'] as const;

export interface UpdateArtifactEntry {
  /** The embedded build of this platform, when platforms ship separately. */
  buildId?: string;
  /** Relative path under Relay `/updates/...` or absolute http(s) URL */
  url: string;
  /** Lowercase hex SHA-256 of the artifact bytes */
  sha256: string;
  /** Exact byte size of the artifact */
  size: number;
  /** Optional native updater signature (e.g. Tauri minisign signature) */
  nativeSignature?: string;
  /** Optional minimum compatible runtime/shell version */
  minRuntimeVersion?: string;
}

export interface UpdateManifestPayload {
  schemaVersion: 1;
  target: UpdateTarget;
  version: string;
  buildId: string;
  publishedAt: string;
  notes?: string;
  /** Primary artifact (e.g. host tarball or mobile web bundle zip) */
  artifact?: UpdateArtifactEntry;
  /** Platform-keyed artifacts (e.g. darwin-aarch64, linux-x86_64, windows-x86_64, android-apk, web-bundle) */
  platforms?: Record<string, UpdateArtifactEntry>;
  /** Minimum native shell version required before applying OTA web bundle */
  minNativeVersion?: string;
  /** External TestFlight or App Store navigation, independent of downloadable artifacts. */
  iosStoreUrl?: string;
}

export interface SignedUpdateManifest {
  payload: UpdateManifestPayload;
  /** Base64url key ID (`deriveKeyIdFromB64(publicKey)`) */
  keyId: string;
  /** Base64url Ed25519 signature over canonical UTF-8 payload */
  signature: string;
}

export interface RelayTrustedManifest {
  payload: UpdateManifestPayload;
  /** Self-hosted mode: issued and authenticated via RELAY_SECRET on the trusted Relay */
  trust: 'relay';
}

export type UpdateManifestEnvelope = SignedUpdateManifest | RelayTrustedManifest;

export interface WebVersionInfo {
  version: string;
  buildId: string;
  builtAt: string;
  notes?: string;
}

export type HostUpdateTrustMode = 'signed' | 'relay';
export type RelayHostUpdateMode = 'auto' | 'manual' | 'paused';
export type RelayRolloutStrategy = 'rolling' | 'parallel';

export type HostUpdateState =
  | 'disabled'
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'staged'
  | 'waiting_idle'
  | 'restarting'
  | 'error';

export interface HostUpdateStatus {
  currentVersion: string;
  currentBuildId: string;
  autoUpdate: boolean;
  managedBySupervisor: boolean;
  trustedPublicKeysCount: number;
  trustMode?: HostUpdateTrustMode;
  relayManaged?: boolean;
  relayPolicyMode?: RelayHostUpdateMode;
  state: HostUpdateState;
  availableVersion?: string;
  availableBuildId?: string;
  availableNotes?: string;
  stagedVersion?: string;
  stagedBuildId?: string;
  /** Why a staged Host cannot restart yet. No session or device details. */
  waitingReason?: string;
  lastCheckedAt?: string;
  lastError?: string;
  rollbackFrom?: string;
  activeWorkerCount: number;
}

export interface RelayHubPolicy {
  hostUpdateMode: RelayHostUpdateMode;
  rolloutStrategy: RelayRolloutStrategy;
  pauseOnRollback: boolean;
  pausedReleaseId?: string;
  pausedReason?: string;
  piTargetSpec?: string;
  piAutoUpdate: boolean;
  /** When not false, hosts connected to this private Relay sync trusted client devices across the fleet. */
  fleetDeviceSync?: boolean;
  updatedAt: string;
}

export interface HostHubTelemetry {
  hostVersion: string;
  hostBuildId: string;
  managedBySupervisor: boolean;
  trustMode: HostUpdateTrustMode;
  updateState: HostUpdateState;
  autoUpdate: boolean;
  availableVersion?: string;
  availableBuildId?: string;
  stagedVersion?: string;
  stagedBuildId?: string;
  rollbackFrom?: string;
  lastError?: string;
  lastCheckedAt?: string;
  activeWorkerCount: number;
  piInstalled?: boolean;
  piPackage?: string;
  piVersion?: string;
  piLatestVersion?: string;
  piUpdateAvailable?: boolean;
  piUpdating?: boolean;
  piError?: string;
  platform?: string;
  arch?: string;
  nodeVersion?: string;
  startedAt?: string;
}

/** Captured by the scheduler, before a Host fetches its manifest. */
export interface RelayHostRolloutRequest {
  version: string;
  buildId: string;
  sha256?: string;
  automatic: boolean;
}

export type RelayHubCommand =
  | { action: 'host_check_update'; applyIfAvailable?: boolean; force?: boolean; rollout?: RelayHostRolloutRequest }
  | { action: 'host_apply_update'; force?: boolean }
  | { action: 'pi_inspect'; checkLatest?: boolean; packageName?: string }
  | { action: 'pi_update'; packageSpec?: string };

export interface RelayHubCommandResult {
  commandId: string;
  hostId: string;
  hostName?: string;
  ok: boolean;
  message?: string;
  error?: string;
  telemetry?: HostHubTelemetry;
}

export interface RelayHubHostInfo {
  hostId: string;
  hostName: string;
  hostSignPub: string;
  online: boolean;
  connectedAt: string;
  lastSeenAt: string;
  allowedClientsCount: number;
  telemetry?: HostHubTelemetry;
}

export interface RelayHubRolloutStatus {
  targetReleaseId: string;
  targetVersion: string;
  targetBuildId: string;
  strategy: RelayRolloutStrategy;
  inFlightHostId?: string;
  inFlightStartedAt?: string;
  completedHostIds: string[];
  failedHostIds: string[];
  paused: boolean;
  pausedReason?: string;
}

export interface RelayHubTargetSummary {
  version: string;
  buildId: string;
  sha256?: string;
  publishedAt?: string;
  notes?: string;
  signed: boolean;
}

export interface RelayHubSnapshot {
  relayTime: string;
  policy: RelayHubPolicy;
  piDefaults?: import('./pi-settings.js').PiProfileEnvelope | null;
  catalog: {
    web: WebVersionInfo | null;
    targets: Partial<Record<UpdateTarget, RelayHubTargetSummary>>;
  };
  hosts: RelayHubHostInfo[];
  activeRollout?: RelayHubRolloutStatus;
}

export function sanitizeUpdateReleaseId(version: string, buildId: string): string {
  const safeVer = version.replace(/[^0-9A-Za-z._-]/g, '_');
  const safeBuild = buildId.replace(/[^0-9A-Za-z._-]/g, '_');
  return `${safeVer}-${safeBuild}`;
}

export const DEFAULT_PI_PACKAGE = '@earendil-works/pi-coding-agent';
export const ALLOWED_PI_PACKAGES: readonly string[] = [
  '@earendil-works/pi-coding-agent',
  '@mariozechner/pi-coding-agent'
] as const;

// Cover the Host's inner deadlines as well as validation and activation.
// Host downloads allow 15s for metadata + 120s for the archive. Pi allows
// 180s for npm install, plus probes before, during and after the swap.
export const HOST_UPDATE_TIMEOUT_MS = 155_000;
export const PI_UPDATE_TIMEOUT_MS = 240_000;
export const PI_INSPECT_TIMEOUT_MS = 30_000;

export interface PiRuntimeInfo {
  installed: boolean;
  /** How the Host resolves Pi for a new worker. Absent on older Hosts. */
  source?: 'host' | 'desktop' | 'env' | 'path' | 'custom';
  packageName: string;
  currentVersion?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  binaryPath?: string;
  managed: boolean;
  managedDir?: string;
  checkedAt: string;
  error?: string;
}

export interface PiUpdateResult {
  ok: boolean;
  previousVersion?: string;
  currentVersion?: string;
  packageSpec: string;
  binaryPath?: string;
  output: string;
  error?: string;
}

const VALID_PI_SPEC_RE =
  /^@(?:earendil-works|mariozechner)\/pi-coding-agent(?:@[0-9A-Za-z][0-9A-Za-z._-]{0,63})?$/;

export function isValidPiPackageSpec(spec: string): boolean {
  return VALID_PI_SPEC_RE.test(spec.trim());
}

export function extractPiPackageName(spec?: string): string {
  const trimmed = (spec || '').trim();
  if (!trimmed) return DEFAULT_PI_PACKAGE;
  const atIdx = trimmed.indexOf('@', 1);
  const pkg = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed;
  return (ALLOWED_PI_PACKAGES as readonly string[]).includes(pkg) ? pkg : DEFAULT_PI_PACKAGE;
}

export type VerifyUpdateManifestResult =
  | { ok: true; manifest: SignedUpdateManifest; keyId: string; publicKey: string }
  | { ok: false; code: 'INVALID_FORMAT' | 'TARGET_MISMATCH' | 'NO_TRUSTED_KEYS' | 'UNTRUSTED_KEY' | 'INVALID_SIGNATURE'; error: string };

export type ValidateRelayManifestResult =
  | { ok: true; manifest: UpdateManifestEnvelope; signed: boolean }
  | { ok: false; code: 'INVALID_FORMAT' | 'TARGET_MISMATCH'; error: string };

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = canonicalizeValue(v);
      }
    }
    return out;
  }
  return value;
}

export function canonicalizeManifestPayload(payload: UpdateManifestPayload): Uint8Array {
  return utf8ToBytes(`pigo-update-v1|${JSON.stringify(canonicalizeValue(payload))}`);
}

export function sha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

export function signUpdateManifest(
  payload: UpdateManifestPayload,
  keyPair: Pick<IdentityKeyPair, 'publicKey' | 'privateKey'>
): SignedUpdateManifest {
  const canonical = canonicalizeManifestPayload(payload);
  return {
    payload,
    keyId: deriveKeyIdFromB64(keyPair.publicKey),
    signature: signB64(canonical, keyPair.privateKey)
  };
}

export function createRelayManifest(payload: UpdateManifestPayload): RelayTrustedManifest {
  return {
    payload,
    trust: 'relay'
  };
}

function isValidArtifactEntry(v: unknown): v is UpdateArtifactEntry {
  if (!v || typeof v !== 'object') return false;
  const obj = v as Record<string, unknown>;
  return (
    typeof obj.url === 'string' &&
    obj.url.trim().length > 0 &&
    typeof obj.sha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(obj.sha256) &&
    typeof obj.size === 'number' &&
    Number.isSafeInteger(obj.size) &&
    obj.size > 0 &&
    (obj.buildId === undefined || (typeof obj.buildId === 'string' && obj.buildId.trim().length > 0)) &&
    (obj.minRuntimeVersion === undefined || typeof obj.minRuntimeVersion === 'string')
  );
}

export function isUpdateTarget(value: unknown): value is UpdateTarget {
  return typeof value === 'string' && (UPDATE_TARGETS as readonly string[]).includes(value);
}

function isMobileStoreLink(value: unknown): boolean {
  if (typeof value !== 'string' || !/^https:\/\//i.test(value) || /[\\\s\0]/.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

function validateManifestPayload(
  payload: unknown,
  expectedTarget?: UpdateTarget
):
  | { ok: true; payload: UpdateManifestPayload }
  | { ok: false; code: 'INVALID_FORMAT' | 'TARGET_MISMATCH'; error: string } {
  const p = payload as Partial<UpdateManifestPayload> | undefined;
  if (
    !p ||
    typeof p !== 'object' ||
    p.schemaVersion !== 1 ||
    !isUpdateTarget(p.target) ||
    typeof p.version !== 'string' ||
    !p.version.trim() ||
    typeof p.buildId !== 'string' ||
    !p.buildId.trim() ||
    (p.notes !== undefined && typeof p.notes !== 'string') ||
    typeof p.publishedAt !== 'string' ||
    !p.publishedAt.trim()
  ) {
    return { ok: false, code: 'INVALID_FORMAT', error: 'Manifest payload fields are missing or malformed' };
  }

  if (p.artifact !== undefined && !isValidArtifactEntry(p.artifact)) {
    return { ok: false, code: 'INVALID_FORMAT', error: 'Invalid artifact entry in manifest' };
  }
  if (p.iosStoreUrl !== undefined && (p.target !== 'mobile' || !isMobileStoreLink(p.iosStoreUrl))) {
    return { ok: false, code: 'INVALID_FORMAT', error: 'Invalid iOS store URL in manifest' };
  }
  if (p.minNativeVersion !== undefined && (typeof p.minNativeVersion !== 'string' || !p.minNativeVersion.trim())) {
    return { ok: false, code: 'INVALID_FORMAT', error: 'Invalid minimum native version in manifest' };
  }
  if (p.platforms !== undefined) {
    if (!p.platforms || typeof p.platforms !== 'object' || Array.isArray(p.platforms)) {
      return { ok: false, code: 'INVALID_FORMAT', error: 'Invalid platforms map in manifest' };
    }
    for (const entry of Object.values(p.platforms)) {
      if (!isValidArtifactEntry(entry)) {
        return { ok: false, code: 'INVALID_FORMAT', error: 'Invalid platform artifact entry in manifest' };
      }
    }
  }

  if (expectedTarget && p.target !== expectedTarget) {
    return {
      ok: false,
      code: 'TARGET_MISMATCH',
      error: `Expected target "${expectedTarget}", received "${p.target}"`
    };
  }

  return { ok: true, payload: p as UpdateManifestPayload };
}

/**
 * Validates either an Ed25519-signed manifest or a Relay-trusted manifest
 * (self-hosted mode where the Host trusts updates served by its RELAY_SECRET-authenticated Relay
 * and still enforces strict payload validation + SHA-256 + exact size verification).
 */
export function validateRelayTrustedManifest(
  raw: unknown,
  expectedTarget?: UpdateTarget
): ValidateRelayManifestResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'INVALID_FORMAT', error: 'Manifest must be a JSON object' };
  }
  const candidate = raw as Partial<SignedUpdateManifest & RelayTrustedManifest>;
  const checked = validateManifestPayload(candidate.payload, expectedTarget);
  if (!checked.ok) return checked;

  const hasSignature =
    typeof candidate.keyId === 'string' &&
    candidate.keyId.trim().length > 0 &&
    typeof candidate.signature === 'string' &&
    candidate.signature.trim().length > 0;

  if (hasSignature) {
    return {
      ok: true,
      manifest: {
        payload: checked.payload,
        keyId: candidate.keyId!.trim(),
        signature: candidate.signature!.trim()
      },
      signed: true
    };
  }

  if (candidate.trust === 'relay' || (candidate.keyId === undefined && candidate.signature === undefined)) {
    return {
      ok: true,
      manifest: {
        payload: checked.payload,
        trust: 'relay'
      },
      signed: false
    };
  }

  return { ok: false, code: 'INVALID_FORMAT', error: 'Manifest signature fields are incomplete' };
}

export function verifyUpdateManifest(
  raw: unknown,
  trustedPublicKeys: readonly string[],
  expectedTarget?: UpdateTarget
): VerifyUpdateManifestResult {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, code: 'INVALID_FORMAT', error: 'Manifest must be a JSON object' };
  }
  const candidate = raw as Partial<SignedUpdateManifest>;
  const checked = validateManifestPayload(candidate.payload, expectedTarget);
  if (!checked.ok) return checked;

  if (
    typeof candidate.keyId !== 'string' ||
    !candidate.keyId.trim() ||
    typeof candidate.signature !== 'string' ||
    !candidate.signature.trim()
  ) {
    return { ok: false, code: 'INVALID_FORMAT', error: 'Manifest signature fields are missing or malformed' };
  }

  const normalizedKeys = trustedPublicKeys.map((k) => k.trim()).filter(Boolean);
  if (normalizedKeys.length === 0) {
    return {
      ok: false,
      code: 'NO_TRUSTED_KEYS',
      error: 'No trusted release signing public keys are configured'
    };
  }

  const matchingKeys = normalizedKeys.filter((pub) => {
    try {
      return deriveKeyIdFromB64(pub) === candidate.keyId;
    } catch {
      return false;
    }
  });
  if (matchingKeys.length === 0) {
    return {
      ok: false,
      code: 'UNTRUSTED_KEY',
      error: `Signing key "${candidate.keyId}" is not in trusted public keys`
    };
  }

  const canonical = canonicalizeManifestPayload(checked.payload);
  for (const pub of matchingKeys) {
    if (verifyB64(candidate.signature, canonical, pub)) {
      return {
        ok: true,
        manifest: candidate as SignedUpdateManifest,
        keyId: candidate.keyId,
        publicKey: pub
      };
    }
  }

  return {
    ok: false,
    code: 'INVALID_SIGNATURE',
    error: 'Ed25519 signature verification failed for update manifest'
  };
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim().replace(/^v/i, '');
  const withoutBuild = trimmed.split('+')[0] ?? '';
  const dashIdx = withoutBuild.indexOf('-');
  const core = dashIdx >= 0 ? withoutBuild.slice(0, dashIdx) : withoutBuild;
  const pre = dashIdx >= 0 ? withoutBuild.slice(dashIdx + 1) : '';
  const parts = core.split('.');
  if (parts.length < 1 || parts.length > 3) return null;
  const nums = [0, 0, 0];
  for (let i = 0; i < parts.length; i++) {
    if (!/^\d+$/.test(parts[i]!)) return null;
    nums[i] = Number(parts[i]);
  }
  return {
    major: nums[0]!,
    minor: nums[1]!,
    patch: nums[2]!,
    prerelease: pre ? pre.split('.').filter(Boolean) : []
  };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    if (a === b) return 0;
    return a > b ? 1 : -1;
  }
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const segA = aPre[i];
    const segB = bPre[i];
    if (segA === undefined) return -1;
    if (segB === undefined) return 1;
    if (segA === segB) continue;
    const numA = /^\d+$/.test(segA) ? Number(segA) : null;
    const numB = /^\d+$/.test(segB) ? Number(segB) : null;
    if (numA !== null && numB !== null) return numA > numB ? 1 : -1;
    if (numA !== null) return -1;
    if (numB !== null) return 1;
    return segA > segB ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(
  candidateVersion: string,
  currentVersion: string,
  candidateBuildId?: string,
  currentBuildId?: string
): boolean {
  const cmp = compareSemver(candidateVersion, currentVersion);
  if (cmp > 0) return true;
  if (cmp < 0) return false;
  return Boolean(
    candidateBuildId &&
      currentBuildId &&
      candidateBuildId.trim() &&
      currentBuildId.trim() &&
      candidateBuildId.trim() !== currentBuildId.trim()
  );
}

/**
 * Normalizes a Relay HTTP/WS URL (including subpath reverse-proxy prefixes like
 * `https://example.com/pi-go`) to an HTTP(S) base URL without trailing slash.
 */
export function normalizeRelayHttpBase(relayUrl: string): string {
  const trimmed = relayUrl.trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/^ws(s?):/i, 'http$1:')
    .replace(/\/ws\/(host|client)\/?$/i, '')
    .replace(/\/+$/, '');
}

/**
 * Resolves a manifest artifact path (e.g. `/updates/host/pkg.tar.gz`) against
 * a Relay base URL while preserving subpath prefixes such as `/pi-go`.
 */
export function resolveRelayUpdateUrl(relayUrl: string, artifactPathOrUrl: string): string {
  const raw = artifactPathOrUrl.trim();
  if (/^https?:\/\//i.test(raw)) return raw;
  const base = normalizeRelayHttpBase(relayUrl);
  const rel = raw.replace(/^\/+/, '');
  return base ? `${base}/${rel}` : `/${rel}`;
}
