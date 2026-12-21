import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CtxCompartmentSummary,
  CtxStatusDetails,
  CtxStatusParsedFields,
  CtxStatusResult,
  MagicContextConfigResult,
  SlashCommandInfo
} from '@pi-go/protocol';

export const MAGIC_CONTEXT_COMMANDS: SlashCommandInfo[] = [
  { name: '/ctx-status', description: '查看 Magic Context 上下文状态、缓存与历史分区', source: 'extension' },
  { name: '/ctx-flush', description: '立即执行 Magic Context 队列中的待处理操作', source: 'extension' },
  { name: '/ctx-wrapup', description: '归档旧对话历史并保留最近 N 条原文', source: 'extension', usage: '/ctx-wrapup [数量]' },
  { name: '/ctx-recomp', description: '从原始历史重建 Magic Context 分区摘要', source: 'extension' },
  { name: '/ctx-dream', description: '立即触发 Dreamer 记忆维护与整理', source: 'extension' },
  { name: '/ctx-embed', description: '管理 Magic Context 向量索引任务', source: 'extension' }
];

export function resolveMagicContextConfigPath(): string {
  const xdgConfig = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(xdgConfig, 'cortexkit', 'magic-context.jsonc');
}

export function resolveMagicContextDbPath(): string {
  const explicitDir = process.env.MAGIC_CONTEXT_STORAGE_DIR?.trim();
  if (explicitDir) return path.join(explicitDir, 'context.db');
  const xdgData = process.env.XDG_DATA_HOME?.trim() || path.join(os.homedir(), '.local', 'share');
  return path.join(xdgData, 'cortexkit', 'magic-context', 'context.db');
}

function readRawMagicContextJson(cfgPath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(cfgPath)) return {};
    const raw = fs
      .readFileSync(cfgPath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractModelSpec(rawModel: unknown): string {
  if (typeof rawModel === 'string') return rawModel.trim();
  if (rawModel && typeof rawModel === 'object' && typeof (rawModel as { model?: unknown }).model === 'string') {
    return String((rawModel as { model: string }).model).trim();
  }
  return '';
}

function readMagicContextConfig(): {
  enabled: boolean;
  historianModel: string;
  dreamerEnabled: boolean;
  dreamerModel: string;
  executeThresholdPct: number;
} {
  const parsed = readRawMagicContextJson(resolveMagicContextConfigPath());
  const historian = parsed.historian as Record<string, unknown> | undefined;
  const historianPi = historian?.pi as Record<string, unknown> | undefined;
  const historianModel = extractModelSpec(historianPi?.model ?? historian?.model);

  const dreamer = parsed.dreamer as Record<string, unknown> | undefined;
  const dreamerPi = dreamer?.pi as Record<string, unknown> | undefined;
  const dreamerModel = extractModelSpec(dreamerPi?.model ?? dreamer?.model);
  const dreamerEnabled = Boolean(dreamer && dreamer.disable !== true && dreamerModel);

  const thr = parsed.execute_threshold_percentage;
  const executeThresholdPct =
    typeof thr === 'number'
      ? thr
      : thr && typeof thr === 'object' && typeof (thr as { default?: unknown }).default === 'number'
        ? Number((thr as { default: number }).default)
        : 65;

  return {
    enabled: parsed.enabled !== false,
    historianModel,
    dreamerEnabled,
    dreamerModel,
    executeThresholdPct
  };
}

export function getMagicContextConfig(agentDir?: string): MagicContextConfigResult {
  const cfgPath = resolveMagicContextConfigPath();
  const cfg = readMagicContextConfig();
  return {
    installed: isMagicContextInstalled(agentDir),
    configPath: cfgPath,
    ...cfg
  };
}

export function updateMagicContextConfig(
  patch: {
    enabled?: boolean;
    historianModel?: string;
    dreamerEnabled?: boolean;
    dreamerModel?: string;
    executeThresholdPct?: number;
  },
  agentDir?: string
): MagicContextConfigResult {
  const cfgPath = resolveMagicContextConfigPath();
  const current = readRawMagicContextJson(cfgPath);

  if (patch.enabled !== undefined) {
    current.enabled = Boolean(patch.enabled);
  } else if (current.enabled === undefined) {
    current.enabled = true;
  }

  if (patch.historianModel !== undefined) {
    const clean = patch.historianModel.trim();
    const prevHist =
      current.historian && typeof current.historian === 'object'
        ? { ...(current.historian as Record<string, unknown>) }
        : {};
    const prevPi =
      prevHist.pi && typeof prevHist.pi === 'object' ? { ...(prevHist.pi as Record<string, unknown>) } : {};
    if (clean) {
      prevPi.model = clean;
      prevHist.pi = prevPi;
      current.historian = prevHist;
    } else {
      delete prevPi.model;
      prevHist.pi = prevPi;
      current.historian = prevHist;
    }
  }

  if (patch.dreamerEnabled !== undefined || patch.dreamerModel !== undefined) {
    const existingCfg = readMagicContextConfig();
    const nextEnabled = patch.dreamerEnabled ?? existingCfg.dreamerEnabled;
    const nextModel = (patch.dreamerModel ?? existingCfg.dreamerModel).trim();
    if (nextEnabled && nextModel) {
      const prevDreamer =
        current.dreamer && typeof current.dreamer === 'object'
          ? { ...(current.dreamer as Record<string, unknown>) }
          : {};
      delete prevDreamer.disable;
      const prevPi =
        prevDreamer.pi && typeof prevDreamer.pi === 'object'
          ? { ...(prevDreamer.pi as Record<string, unknown>) }
          : {};
      prevPi.model = nextModel;
      prevDreamer.pi = prevPi;
      current.dreamer = prevDreamer;
    } else {
      current.dreamer = { disable: true };
    }
  }

  if (patch.executeThresholdPct !== undefined && Number.isFinite(patch.executeThresholdPct)) {
    const clamped = Math.max(25, Math.min(95, Math.round(patch.executeThresholdPct)));
    current.execute_threshold_percentage = clamped;
  }

  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const tmpPath = `${cfgPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(current, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmpPath, cfgPath);

  return getMagicContextConfig(agentDir);
}

/**
 * Checks whether @cortexkit/pi-magic-context (or any magic-context Pi extension)
 * is installed in Pi's settings.json or CortexKit config.
 */
export function isMagicContextInstalled(agentDir?: string): boolean {
  const dir = agentDir || process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent');
  const settingsPath = path.join(dir, 'settings.json');
  try {
    if (fs.existsSync(settingsPath)) {
      const parsed = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
        packages?: Array<string | { source?: string; package?: string }>;
        extensions?: string[];
      };
      const pkgs = Array.isArray(parsed.packages) ? parsed.packages : [];
      for (const pkg of pkgs) {
        const str = typeof pkg === 'string' ? pkg : `${pkg?.source ?? ''} ${pkg?.package ?? ''}`;
        if (str.toLowerCase().includes('magic-context')) return true;
      }
      const exts = Array.isArray(parsed.extensions) ? parsed.extensions : [];
      for (const ext of exts) {
        if (typeof ext === 'string' && ext.toLowerCase().includes('magic-context')) return true;
      }
    }
  } catch {
    // ignore malformed settings.json
  }

  const cortexConfig = path.join(os.homedir(), '.config', 'cortexkit', 'magic-context.jsonc');
  if (fs.existsSync(cortexConfig)) {
    const pkgDir = path.join(dir, 'npm', 'node_modules', '@cortexkit', 'pi-magic-context');
    if (fs.existsSync(pkgDir)) return true;
  }

  return false;
}

/**
 * Parses plain or markdown `/ctx-status` text emitted by `@cortexkit/pi-magic-context`
 * (`renderUserStatusSummary` + `formatPiStatusSummary`) into structured fields.
 */
export function parseCtxStatusText(rawText: string): CtxStatusParsedFields {
  const fields: CtxStatusParsedFields = { warnings: [] };
  if (!rawText.trim()) return fields;

  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim().replace(/^-\s*/, '').replace(/^\*\*([^*]+)\*\*:?\s*/, '$1: ');
    if (!line || /^#+\s*Magic/i.test(line) || /^Magic Context Status$/i.test(line)) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim().toLowerCase();
    const val = line.slice(colonIdx + 1).trim();
    if (!val) continue;

    if (key === 'context') {
      fields.contextText = val;
      const pctMatch = val.match(/(\d+(?:\.\d+)?)%/);
      if (pctMatch) fields.usagePercentage = Number(pctMatch[1]);
      const tokMatch = val.match(/\(([\d,]+)\s*\/\s*([\d,]+)\s*tokens?/i);
      if (tokMatch) {
        fields.inputTokens = Number(tokMatch[1]!.replace(/,/g, ''));
        fields.usableContextTokens = Number(tokMatch[2]!.replace(/,/g, ''));
      }
    } else if (key === 'cache lifetime') {
      fields.cacheLifetime = val;
    } else if (key === 'automatic compression') {
      fields.automaticCompression = val;
    } else if (key === 'history compression') {
      fields.historyCompression = val;
    } else if (key === 'reclaimable') {
      fields.reclaimable = val;
    } else if (key === 'memory') {
      fields.memorySummary = val;
    } else if (key === 'search indexing') {
      fields.searchIndexing = val;
    } else if (key === 'window source') {
      fields.windowSource = val;
    } else if (key === 'config generation') {
      fields.configGeneration = val;
    } else if (key === 'historian runner') {
      fields.historianRunner = val;
    } else if (key === 'dreamer runner') {
      fields.dreamerRunner = val;
    } else if (key === 'warning' || key === 'warnings') {
      fields.warnings.push(val);
    }
  }

  return fields;
}

export interface ExtractedCtxStatusEntry {
  timestamp?: number;
  level?: 'info' | 'success' | 'warning' | 'error';
  text: string;
  details?: CtxStatusDetails;
}

/**
 * Extracts the newest `customType === "ctx-status"` custom entry from Pi session JSONL entries.
 */
export function extractLatestCtxStatusEntry(
  entries: Array<Record<string, unknown>>
): ExtractedCtxStatusEntry | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    if (e.type !== 'custom' || e.customType !== 'ctx-status') continue;
    const data = e.data as Record<string, unknown> | undefined;
    if (!data || typeof data !== 'object') continue;
    const text = typeof data.text === 'string' ? data.text : '';
    const title = typeof data.title === 'string' ? data.title : '';
    if (title && title !== '/ctx-status' && !text.includes('Magic Context Status')) continue;
    const levelRaw = data.level;
    const level =
      levelRaw === 'info' || levelRaw === 'success' || levelRaw === 'warning' || levelRaw === 'error'
        ? levelRaw
        : undefined;
    const tsRaw = e.timestamp;
    const timestamp =
      typeof tsRaw === 'number'
        ? tsRaw
        : typeof tsRaw === 'string'
          ? Date.parse(tsRaw) || undefined
          : undefined;
    const details =
      data.details && typeof data.details === 'object' ? (data.details as CtxStatusDetails) : undefined;
    return {
      timestamp,
      level,
      text,
      details
    };
  }
  return null;
}

interface SqliteDbSnapshot {
  fields: CtxStatusParsedFields;
  details: CtxStatusDetails;
  rawText: string;
}

/**
 * Reads live Magic Context state directly from its shared SQLite database (`context.db`)
 * in read-only mode via Node 22 built-in `node:sqlite`. Zero LLM calls, < 5ms latency.
 */
export async function readMagicContextFromDb(opts: {
  sessionId: string | null;
  statusLine?: string;
  dbPath?: string;
}): Promise<SqliteDbSnapshot | null> {
  const dbPath = opts.dbPath || resolveMagicContextDbPath();
  if (!fs.existsSync(dbPath)) return null;

  try {
    const sqlite = (await import('node:sqlite')) as {
      DatabaseSync: new (
        filename: string,
        options?: { readOnly?: boolean }
      ) => {
        prepare: (sql: string) => {
          get: (...args: unknown[]) => Record<string, unknown> | undefined;
          all: (...args: unknown[]) => Array<Record<string, unknown>>;
        };
        close: () => void;
      };
    };

    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const cfg = readMagicContextConfig();
      const sid = opts.sessionId;
      let meta: Record<string, unknown> | undefined;
      if (sid) {
        meta = db
          .prepare('SELECT * FROM session_meta WHERE session_id = ? AND harness = ? LIMIT 1')
          .get(sid, 'pi');
      }

      let activeTags = 0;
      let droppedTags = 0;
      let totalBytes = 0;
      let pendingOps = 0;
      let compartmentCount = 0;
      let lastCompartmentRange: string | null = null;
      let compartments: CtxCompartmentSummary[] = [];
      let historianRuns = 0;
      let noteCount = 0;

      if (sid) {
        const tagRows = db
          .prepare(
            'SELECT status, COUNT(*) as cnt, COALESCE(SUM(byte_size), 0) as bytes FROM tags WHERE session_id = ? AND harness = ? GROUP BY status'
          )
          .all(sid, 'pi');
        for (const row of tagRows) {
          const st = String(row.status || '');
          const cnt = Number(row.cnt ?? 0);
          const bytes = Number(row.bytes ?? 0);
          if (st === 'dropped') droppedTags += cnt;
          else {
            activeTags += cnt;
            totalBytes += bytes;
          }
        }

        const pendingRow = db
          .prepare('SELECT COUNT(*) as cnt FROM pending_ops WHERE session_id = ? AND harness = ?')
          .get(sid, 'pi');
        pendingOps = Number(pendingRow?.cnt ?? 0);

        const compRows = db
          .prepare(
            'SELECT sequence, start_message, end_message, title, importance, episode_type FROM compartments WHERE session_id = ? AND harness = ? ORDER BY sequence DESC LIMIT 10'
          )
          .all(sid, 'pi');
        const compCountRow = db
          .prepare(
            'SELECT COUNT(*) as cnt, MIN(start_message) as min_m, MAX(end_message) as max_m FROM compartments WHERE session_id = ? AND harness = ?'
          )
          .get(sid, 'pi');
        compartmentCount = Number(compCountRow?.cnt ?? 0);
        if (compartmentCount > 0 && compCountRow?.min_m != null && compCountRow?.max_m != null) {
          lastCompartmentRange = `${compCountRow.min_m}-${compCountRow.max_m}`;
        }
        compartments = compRows.map((r) => ({
          sequence: Number(r.sequence ?? 0),
          startMessage: Number(r.start_message ?? 0),
          endMessage: Number(r.end_message ?? 0),
          title: String(r.title || `分区 #${r.sequence ?? 0}`),
          ...(r.importance != null ? { importance: Number(r.importance) } : {}),
          ...(r.episode_type ? { episodeType: String(r.episode_type) } : {})
        }));

        const histRow = db
          .prepare('SELECT COUNT(*) as cnt FROM historian_runs WHERE session_id = ? AND harness = ?')
          .get(sid, 'pi');
        historianRuns = Number(histRow?.cnt ?? 0);

        const noteRow = db
          .prepare(
            "SELECT COUNT(*) as cnt FROM notes WHERE session_id = ? AND harness = ? AND status IN ('active', 'ready')"
          )
          .get(sid, 'pi');
        noteCount = Number(noteRow?.cnt ?? 0);
      }

      const projectIdentity =
        typeof meta?.cached_m0_project_identity === 'string' && meta.cached_m0_project_identity
          ? meta.cached_m0_project_identity
          : undefined;
      const memRow = projectIdentity
        ? db
            .prepare("SELECT COUNT(*) as cnt FROM memories WHERE project_path = ? AND status = 'active'")
            .get(projectIdentity)
        : db.prepare("SELECT COUNT(*) as cnt FROM memories WHERE status = 'active'").get();
      const memoryCount = Number(memRow?.cnt ?? 0);

      const inputTokens =
        (Number(meta?.last_input_tokens) > 0 ? Number(meta?.last_input_tokens) : 0) ||
        (Number(meta?.total_input_tokens) > 0 ? Number(meta?.total_input_tokens) : 0);
      const rawPct = typeof meta?.last_context_percentage === 'number' ? Number(meta.last_context_percentage) : 0;
      const usableContextTokens =
        (Number(meta?.detected_context_limit) > 0 ? Number(meta?.detected_context_limit) : 0) ||
        (Number(meta?.last_usage_context_limit) > 0 ? Number(meta?.last_usage_context_limit) : 0) ||
        (rawPct > 0 && inputTokens > 0 ? Math.round(inputTokens / (rawPct / 100)) : 0);
      const usagePercentage =
        rawPct > 0
          ? rawPct
          : usableContextTokens > 0
            ? Number(((inputTokens / usableContextTokens) * 100).toFixed(1))
            : 0;
      const cacheLifetime = typeof meta?.cache_ttl === 'string' && meta.cache_ttl ? meta.cache_ttl : '5m (default)';
      const historianInProgress = Boolean(meta?.compartment_in_progress);
      const historianFailureCount = Number(meta?.historian_failure_count ?? 0) || 0;
      const historianLastError =
        typeof meta?.historian_last_error === 'string' && meta.historian_last_error
          ? meta.historian_last_error
          : null;
      const historianLastFailureAt =
        typeof meta?.historian_last_failure_at === 'number' && meta.historian_last_failure_at > 0
          ? meta.historian_last_failure_at
          : null;
      const lastTransformError =
        typeof meta?.last_transform_error === 'string' && meta.last_transform_error
          ? meta.last_transform_error
          : null;

      const historyCompression = historianInProgress
        ? `Compressing history · ${compartmentCount} history blocks`
        : compartmentCount > 0
          ? `Ready · ${compartmentCount} history blocks`
          : 'Waiting for enough conversation history';
      const thresholdPct = cfg.executeThresholdPct ?? 65;
      const automaticCompression = `at ${thresholdPct.toFixed(1)}% of usable context`;
      const memorySummary = `${memoryCount.toLocaleString()} memories · ${noteCount.toLocaleString()} notes`;
      const contextText = `${usagePercentage.toFixed(1)}% of usable context (${Math.round(inputTokens).toLocaleString()} / ${
        usableContextTokens > 0 ? Math.round(usableContextTokens).toLocaleString() : '?'
      } tokens)`;

      const warnings: string[] = [];
      if (lastTransformError) warnings.push(`Transform error: ${lastTransformError}`);
      if (historianLastError && historianFailureCount > 0) {
        warnings.push(`Historian (${historianFailureCount}): ${historianLastError}`);
      }

      const summaryLines = [
        'Magic Context Status',
        `Context: ${contextText}`,
        `Cache lifetime: ${cacheLifetime}`,
        `Automatic compression: ${automaticCompression}`,
        `History compression: ${historyCompression}`,
        `Reclaimable: ${pendingOps > 0 ? `${pendingOps} queued op(s)` : 'none'}`,
        `Memory: ${memorySummary}`,
        ...(cfg.historianModel ? [`Historian runner: ${cfg.historianModel}`] : []),
        ...(opts.statusLine ? [`Status line: ${opts.statusLine}`] : []),
        ...warnings.map((w) => `Warning: ${w}`)
      ];

      const details: CtxStatusDetails = {
        sessionId: sid ?? undefined,
        projectIdentity,
        statusLine: opts.statusLine,
        historianModel: cfg.historianModel,
        activeTags,
        droppedTags,
        totalBytes,
        pendingOps,
        compartmentCount,
        lastCompartmentRange,
        compartments,
        memoryCount,
        noteCount,
        systemPromptTokens: Number(meta?.system_prompt_tokens ?? 0) || 0,
        conversationTokens: Number(meta?.conversation_tokens ?? 0) || 0,
        toolCallTokens: Number(meta?.tool_call_tokens ?? 0) || 0,
        protectedTokens: Number(meta?.protected_tokens_effective ?? 0) || 0,
        dreamer: {
          enabled: Boolean(cfg.dreamerEnabled),
          scheduleSummary: cfg.dreamerEnabled ? '已启用' : '未启用',
          lastRunAt: null
        },
        historian: {
          runs: historianRuns,
          inProgress: historianInProgress,
          lastFailureAt: historianLastFailureAt,
          lastError: historianLastError,
          failureCount: historianFailureCount
        }
      };

      const fields: CtxStatusParsedFields = {
        contextText,
        usagePercentage,
        inputTokens,
        usableContextTokens,
        cacheLifetime,
        automaticCompression,
        historyCompression,
        reclaimable: pendingOps > 0 ? `${pendingOps} queued op(s)` : 'none',
        memorySummary,
        historianRunner: cfg.historianModel,
        warnings
      };

      return { fields, details, rawText: summaryLines.join('\n') };
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

export function buildCtxStatusResult(opts: {
  installed: boolean;
  sessionId: string | null;
  entry?: ExtractedCtxStatusEntry | null;
  dbSnapshot?: SqliteDbSnapshot | null;
  fallbackText?: string;
  statusLine?: string;
  error?: string;
}): CtxStatusResult {
  const rawText = opts.entry?.text || opts.fallbackText || opts.dbSnapshot?.rawText || '';
  const parsedFromText = rawText ? parseCtxStatusText(rawText) : { warnings: [] };
  const dbFields = opts.dbSnapshot?.fields;
  const fields: CtxStatusParsedFields = {
    ...(dbFields ?? { warnings: [] }),
    ...Object.fromEntries(Object.entries(parsedFromText).filter(([, v]) => v !== undefined && !(Array.isArray(v) && v.length === 0))),
    warnings: [...new Set([...(dbFields?.warnings ?? []), ...(parsedFromText.warnings ?? [])])]
  };

  const mergedDetails: CtxStatusDetails | undefined =
    opts.dbSnapshot?.details || opts.entry?.details || opts.statusLine
      ? {
          ...(opts.dbSnapshot?.details ?? {}),
          ...(opts.entry?.details ?? {}),
          ...(opts.statusLine ? { statusLine: opts.statusLine } : {})
        }
      : undefined;

  return {
    installed: opts.installed,
    sessionId: opts.sessionId,
    fetchedAt: opts.entry?.timestamp ?? Date.now(),
    level: opts.entry?.level ?? (opts.error || fields.warnings.length > 0 ? 'warning' : 'info'),
    rawText,
    fields,
    details: mergedDetails,
    availableCommands: opts.installed ? MAGIC_CONTEXT_COMMANDS.map((c) => c.name) : [],
    ...(opts.error ? { error: opts.error } : {})
  };
}
