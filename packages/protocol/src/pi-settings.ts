/**
 * Shared Pi runtime profile schema, normalization, and CLI spawn-flag derivation.
 *
 * Maps 1-to-1 to Pi 1.11.0 `settings.json` fields (`defaultTools`, `extensions`,
 * `enableSkillCommands`, `compaction.enabled`, `retry`, `cacheWarming`, `transport`,
 * `steeringMode`, `followUpMode`, `images`, `codemode.mode`, `defaultProjectTrust`)
 * and per-spawn RPC flags (`--no-tools`, `--exclude-tools`, `--no-extensions`,
 * `--no-mcp`, `--no-skills`, `--no-prompt-templates`, `--no-context-files`, `--offline`).
 */

export const PI_BUILTIN_TOOL_NAMES = [
  'read',
  'bash',
  'edit',
  'write',
  'grep',
  'find',
  'ls',
  'codemode',
  'tool_search',
  'powershell'
] as const;

export type PiBuiltinToolName = (typeof PI_BUILTIN_TOOL_NAMES)[number];

export const PI_DEFAULT_ENABLED_TOOLS: readonly PiBuiltinToolName[] = ['read', 'bash', 'edit', 'write'] as const;

export const PI_BUILTIN_EXTENSION_NAMES = ['mcp', 'codemode', 'tool-search', 'llama.cpp'] as const;

export type PiBuiltinExtensionName = (typeof PI_BUILTIN_EXTENSION_NAMES)[number];

export type PiCacheWarmingMode = 'off' | 'streaming' | 'idle';
export type PiTransportMode = 'auto' | 'sse' | 'websocket' | 'websocket-cached';
export type PiQueueMode = 'one-at-a-time' | 'all';
export type PiProjectTrustMode = 'ask' | 'always' | 'never';
export type PiCodemodeMode = 'on' | 'only';

export interface PiRuntimeProfile {
  /** Master tools toggle; false passes `--no-tools` (disables all built-in, extension & MCP tools) */
  toolsEnabled: boolean;
  /** Enabled built-in and inactive-by-default extension tools (written to `settings.json` `defaultTools`) */
  enabledTools: PiBuiltinToolName[];
  /** Optional denylist of tool names or wildcard patterns passed to `--exclude-tools` */
  excludeTools: string[];
  /** Built-in extension toggles (`-builtin:<name>` in `settings.json` `extensions` when false) */
  builtinExtensions: Record<PiBuiltinExtensionName, boolean>;
  /** Master extensions discovery toggle (`--no-extensions` when false) */
  extensionsEnabled: boolean;
  /** Skills discovery toggle (`--no-skills` when false) */
  skillsEnabled: boolean;
  /** Register skills as `/skill:name` slash commands (`settings.json` `enableSkillCommands`) */
  enableSkillCommands: boolean;
  /** Prompt templates discovery toggle (`--no-prompt-templates` when false) */
  promptTemplatesEnabled: boolean;
  /** AGENTS.md / CLAUDE.md discovery toggle (`--no-context-files` when false) */
  contextFilesEnabled: boolean;
  /** Automatic compaction (`settings.json` `compaction.enabled`) */
  autoCompaction: boolean;
  /** Automatic agent-level retries (`settings.json` `retry.enabled`) */
  autoRetry: boolean;
  /** Max retry attempts (`settings.json` `retry.maxRetries`, clamped 0..10) */
  maxRetries: number;
  /** Prompt cache warming mode (`settings.json` `cacheWarming`) */
  cacheWarming: PiCacheWarmingMode;
  /** Preferred provider transport (`settings.json` `transport`) */
  transport: PiTransportMode;
  /** Queued steering delivery mode (`settings.json` `steeringMode`) */
  steeringMode: PiQueueMode;
  /** Queued follow-up delivery mode (`settings.json` `followUpMode`) */
  followUpMode: PiQueueMode;
  /** Prevent images from being sent to models (`settings.json` `images.blockImages`) */
  blockImages: boolean;
  /** Resize large images before sending (`settings.json` `images.autoResize`) */
  autoResizeImages: boolean;
  /** CodeMode tool presentation (`settings.json` `codemode.mode`) */
  codemodeMode: PiCodemodeMode;
  /** Fallback project-local trust behavior (`settings.json` `defaultProjectTrust`) */
  defaultProjectTrust: PiProjectTrustMode;
  /** Disable startup network operations (`--offline` when true) */
  offline: boolean;
}

export interface PiProfileEnvelope {
  profile: PiRuntimeProfile;
  revision: number;
  updatedAt: string;
  updatedByHostId?: string;
  updatedByHostName?: string;
}

export interface PiSettingsState {
  hostId: string;
  hostName: string;
  platform: string;
  /** Whether the host is currently synced through a Relay Hub for fleet-wide defaults */
  relaySynced: boolean;
  /** Whether a fleet global default profile has ever been explicitly saved */
  globalConfigured: boolean;
  /** Global default profile shared across all hosts (fallback to current settings baseline if not yet saved) */
  globalDefaults: PiProfileEnvelope;
  /** Whether THIS host overrides the global default profile */
  overrideEnabled: boolean;
  /** Per-host custom profile (when overrideEnabled is true, or last saved draft) */
  hostOverride: PiRuntimeProfile | null;
  /** Effective profile currently applied on this host */
  effective: PiRuntimeProfile;
  /** Whether Magic Context extension is installed on this host (advisory for autoCompaction) */
  magicContextInstalled?: boolean;
}

export interface PiSettingsApplyResult {
  state: PiSettingsState;
  recycledIdleWorkers: number;
  activeRunningWorkers: number;
  syncedToRelay: boolean;
}

export const DEFAULT_PI_RUNTIME_PROFILE: PiRuntimeProfile = {
  toolsEnabled: true,
  enabledTools: [...PI_DEFAULT_ENABLED_TOOLS],
  excludeTools: [],
  builtinExtensions: {
    mcp: true,
    codemode: true,
    'tool-search': true,
    'llama.cpp': true
  },
  extensionsEnabled: true,
  skillsEnabled: true,
  enableSkillCommands: true,
  promptTemplatesEnabled: true,
  contextFilesEnabled: true,
  autoCompaction: true,
  autoRetry: true,
  maxRetries: 3,
  cacheWarming: 'idle',
  transport: 'auto',
  steeringMode: 'one-at-a-time',
  followUpMode: 'one-at-a-time',
  blockImages: false,
  autoResizeImages: true,
  codemodeMode: 'on',
  defaultProjectTrust: 'ask',
  offline: false
};

const VALID_TOOL_SET = new Set<string>(PI_BUILTIN_TOOL_NAMES);
const VALID_EXCLUDE_PATTERN_RE = /^[A-Za-z0-9_.*:/-]{1,120}$/;

export function clonePiRuntimeProfile(p: PiRuntimeProfile): PiRuntimeProfile {
  return {
    ...p,
    enabledTools: [...p.enabledTools],
    excludeTools: [...p.excludeTools],
    builtinExtensions: { ...p.builtinExtensions }
  };
}

export function normalizePiRuntimeProfile(
  input: unknown,
  fallback: PiRuntimeProfile = DEFAULT_PI_RUNTIME_PROFILE
): PiRuntimeProfile {
  const base = clonePiRuntimeProfile(fallback);
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return base;
  }
  const raw = input as Record<string, unknown>;

  if (typeof raw.toolsEnabled === 'boolean') base.toolsEnabled = raw.toolsEnabled;

  if (Array.isArray(raw.enabledTools)) {
    const picked = new Set<PiBuiltinToolName>();
    for (const item of raw.enabledTools) {
      if (typeof item === 'string' && VALID_TOOL_SET.has(item)) {
        picked.add(item as PiBuiltinToolName);
      }
    }
    base.enabledTools = PI_BUILTIN_TOOL_NAMES.filter((t) => picked.has(t));
  }

  if (Array.isArray(raw.excludeTools)) {
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const item of raw.excludeTools) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || !VALID_EXCLUDE_PATTERN_RE.test(trimmed) || seen.has(trimmed)) continue;
      seen.add(trimmed);
      clean.push(trimmed);
      if (clean.length >= 64) break;
    }
    base.excludeTools = clean;
  }

  if (raw.builtinExtensions && typeof raw.builtinExtensions === 'object' && !Array.isArray(raw.builtinExtensions)) {
    const extObj = raw.builtinExtensions as Record<string, unknown>;
    for (const name of PI_BUILTIN_EXTENSION_NAMES) {
      if (typeof extObj[name] === 'boolean') {
        base.builtinExtensions[name] = extObj[name] as boolean;
      }
    }
  }

  if (typeof raw.extensionsEnabled === 'boolean') base.extensionsEnabled = raw.extensionsEnabled;
  if (typeof raw.skillsEnabled === 'boolean') base.skillsEnabled = raw.skillsEnabled;
  if (typeof raw.enableSkillCommands === 'boolean') base.enableSkillCommands = raw.enableSkillCommands;
  if (typeof raw.promptTemplatesEnabled === 'boolean') base.promptTemplatesEnabled = raw.promptTemplatesEnabled;
  if (typeof raw.contextFilesEnabled === 'boolean') base.contextFilesEnabled = raw.contextFilesEnabled;
  if (typeof raw.autoCompaction === 'boolean') base.autoCompaction = raw.autoCompaction;
  if (typeof raw.autoRetry === 'boolean') base.autoRetry = raw.autoRetry;

  if (typeof raw.maxRetries === 'number' && Number.isFinite(raw.maxRetries)) {
    base.maxRetries = Math.max(0, Math.min(10, Math.round(raw.maxRetries)));
  }

  if (raw.cacheWarming === 'off' || raw.cacheWarming === 'streaming' || raw.cacheWarming === 'idle') {
    base.cacheWarming = raw.cacheWarming;
  }

  if (
    raw.transport === 'auto' ||
    raw.transport === 'sse' ||
    raw.transport === 'websocket' ||
    raw.transport === 'websocket-cached'
  ) {
    base.transport = raw.transport;
  }

  if (raw.steeringMode === 'one-at-a-time' || raw.steeringMode === 'all') {
    base.steeringMode = raw.steeringMode;
  }

  if (raw.followUpMode === 'one-at-a-time' || raw.followUpMode === 'all') {
    base.followUpMode = raw.followUpMode;
  }

  if (typeof raw.blockImages === 'boolean') base.blockImages = raw.blockImages;
  if (typeof raw.autoResizeImages === 'boolean') base.autoResizeImages = raw.autoResizeImages;

  if (raw.codemodeMode === 'on' || raw.codemodeMode === 'only') {
    base.codemodeMode = raw.codemodeMode;
  }

  if (raw.defaultProjectTrust === 'ask' || raw.defaultProjectTrust === 'always' || raw.defaultProjectTrust === 'never') {
    base.defaultProjectTrust = raw.defaultProjectTrust;
  }

  if (typeof raw.offline === 'boolean') base.offline = raw.offline;

  return base;
}

export function normalizePiProfileEnvelope(input: unknown): PiProfileEnvelope | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Record<string, unknown>;
  if (!raw.profile || typeof raw.profile !== 'object' || Array.isArray(raw.profile)) return null;
  const revision =
    typeof raw.revision === 'number' && Number.isFinite(raw.revision) && raw.revision >= 0
      ? Math.floor(raw.revision)
      : 1;
  const updatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt : new Date().toISOString();
  return {
    profile: normalizePiRuntimeProfile(raw.profile),
    revision,
    updatedAt,
    ...(typeof raw.updatedByHostId === 'string' && raw.updatedByHostId.trim()
      ? { updatedByHostId: raw.updatedByHostId.trim() }
      : {}),
    ...(typeof raw.updatedByHostName === 'string' && raw.updatedByHostName.trim()
      ? { updatedByHostName: raw.updatedByHostName.trim() }
      : {})
  };
}

/**
 * Derive Pi CLI flags appended when spawning `pi --mode rpc --session <file>`.
 * Note: tool selection (`defaultTools`), built-in extensions (`-builtin:<name>`),
 * compaction, retry, cacheWarming, transport, queue modes, images, and project trust
 * are materialized directly into `~/.pi/agent/settings.json`; CLI flags enforce
 * behaviors that Pi only exposes at invocation time (`--no-tools`, `--exclude-tools`,
 * `--no-extensions`, `--no-mcp`, `--no-skills`, `--no-prompt-templates`,
 * `--no-context-files`, `--offline`).
 */
export function buildPiSpawnArgs(profile: PiRuntimeProfile): string[] {
  const args: string[] = [];
  if (!profile.toolsEnabled) {
    args.push('--no-tools');
  } else if (profile.excludeTools.length > 0) {
    args.push('--exclude-tools', profile.excludeTools.join(','));
  }
  if (!profile.extensionsEnabled) {
    args.push('--no-extensions');
  } else if (!profile.builtinExtensions.mcp) {
    args.push('--no-mcp');
  }
  if (!profile.skillsEnabled) args.push('--no-skills');
  if (!profile.promptTemplatesEnabled) args.push('--no-prompt-templates');
  if (!profile.contextFilesEnabled) args.push('--no-context-files');
  if (profile.offline) args.push('--offline');
  return args;
}

export function arePiRuntimeProfilesEqual(a: PiRuntimeProfile, b: PiRuntimeProfile): boolean {
  if (
    a.toolsEnabled !== b.toolsEnabled ||
    a.extensionsEnabled !== b.extensionsEnabled ||
    a.skillsEnabled !== b.skillsEnabled ||
    a.enableSkillCommands !== b.enableSkillCommands ||
    a.promptTemplatesEnabled !== b.promptTemplatesEnabled ||
    a.contextFilesEnabled !== b.contextFilesEnabled ||
    a.autoCompaction !== b.autoCompaction ||
    a.autoRetry !== b.autoRetry ||
    a.maxRetries !== b.maxRetries ||
    a.cacheWarming !== b.cacheWarming ||
    a.transport !== b.transport ||
    a.steeringMode !== b.steeringMode ||
    a.followUpMode !== b.followUpMode ||
    a.blockImages !== b.blockImages ||
    a.autoResizeImages !== b.autoResizeImages ||
    a.codemodeMode !== b.codemodeMode ||
    a.defaultProjectTrust !== b.defaultProjectTrust ||
    a.offline !== b.offline
  ) {
    return false;
  }
  if (a.enabledTools.length !== b.enabledTools.length) return false;
  for (let i = 0; i < a.enabledTools.length; i++) {
    if (a.enabledTools[i] !== b.enabledTools[i]) return false;
  }
  if (a.excludeTools.length !== b.excludeTools.length) return false;
  for (let i = 0; i < a.excludeTools.length; i++) {
    if (a.excludeTools[i] !== b.excludeTools[i]) return false;
  }
  for (const ext of PI_BUILTIN_EXTENSION_NAMES) {
    if (a.builtinExtensions[ext] !== b.builtinExtensions[ext]) return false;
  }
  return true;
}
