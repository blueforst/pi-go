import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createDefaultDreamerTasks,
  createDefaultMagicContextSettings,
  DEFAULT_DREAMER_TASK_SCHEDULES,
  MAGIC_CONTEXT_DREAMER_TASK_IDS,
  MAGIC_CONTEXT_EMBEDDING_FALLBACK_PROVIDERS,
  MAGIC_CONTEXT_EMBEDDING_PROVIDERS,
  MAGIC_CONTEXT_LOCAL_DTYPES,
  MAGIC_CONTEXT_LOCAL_RUNTIMES,
  MAGIC_CONTEXT_PI_THINKING_LEVELS,
  MAGIC_CONTEXT_PROMPT_SURFACES,
  MAGIC_CONTEXT_RERANK_PROVIDERS,
  MAGIC_CONTEXT_SCHEMA_URL,
  type CtxCompartmentSummary,
  type CtxStatusDetails,
  type CtxStatusParsedFields,
  type CtxStatusResult,
  type MagicContextConfigResult,
  type MagicContextConfigUpdateParams,
  type MagicContextDreamerTaskConfig,
  type MagicContextEmbeddingFallbackProvider,
  type MagicContextEmbeddingProvider,
  type MagicContextLocalDtype,
  type MagicContextLocalRuntime,
  type MagicContextPiThinkingLevel,
  type MagicContextPromptSurface,
  type MagicContextRerankProvider,
  type MagicContextSettings,
  type SlashCommandInfo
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Strips single-line (`//`) and block (`/* ... *\/`) comments as well as trailing
 * commas outside JSON string literals so valid JSONC (including URLs like `https://...`)
 * parses cleanly with `JSON.parse`.
 */
export function stripJsonc(input: string): string {
  let noComments = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i++;
      if (i < input.length && input[i] === '\n') noComments += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length) {
        if (input[i] === '*' && input[i + 1] === '/') {
          i++;
          break;
        }
        if (input[i] === '\n') noComments += '\n';
        i++;
      }
      continue;
    }
    noComments += ch;
  }

  // Pass 2: remove trailing commas before `}` or `]` outside string literals
  let out = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i]!;
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j]!)) j++;
      if (noComments[j] === '}' || noComments[j] === ']') {
        continue;
      }
    }
    out += ch;
  }
  return out;
}

export function parseJsoncObject(rawText: string): Record<string, unknown> {
  const trimmed = rawText.trim();
  if (!trimmed) return {};
  const parsed = JSON.parse(stripJsonc(trimmed));
  if (!isPlainObject(parsed)) {
    throw new Error('JSONC 根节点必须是对象（{ ... }）');
  }
  return parsed;
}

function readRawMagicContextFile(cfgPath: string): { rawText: string; parsed: Record<string, unknown> } {
  try {
    if (!fs.existsSync(cfgPath)) return { rawText: '', parsed: {} };
    const rawText = fs.readFileSync(cfgPath, 'utf8');
    return { rawText, parsed: parseJsoncObject(rawText) };
  } catch {
    return { rawText: '', parsed: {} };
  }
}

function readRawMagicContextJson(cfgPath: string): Record<string, unknown> {
  return readRawMagicContextFile(cfgPath).parsed;
}

function extractModelSpec(rawModel: unknown): string {
  if (typeof rawModel === 'string') return rawModel.trim();
  if (isPlainObject(rawModel) && typeof rawModel.model === 'string') {
    return rawModel.model.trim();
  }
  return '';
}

function extractModelList(raw: unknown): string[] {
  if (typeof raw === 'string') {
    const s = raw.trim();
    return s ? [s] : [];
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const spec = extractModelSpec(item);
    if (spec && !seen.has(spec)) {
      seen.add(spec);
      out.push(spec);
    }
  }
  return out;
}

function asEnum<T extends string>(val: unknown, allowed: readonly T[], fallback: T): T {
  return typeof val === 'string' && (allowed as readonly string[]).includes(val) ? (val as T) : fallback;
}

function asOptionalEnum<T extends string>(val: unknown, allowed: readonly T[]): T | '' {
  return typeof val === 'string' && (allowed as readonly string[]).includes(val) ? (val as T) : '';
}

function asFiniteNumber(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) ? val : undefined;
}

function clampNum(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function extractThinkingLevel(rawEntryOrLevel: unknown): MagicContextPiThinkingLevel | '' {
  if (typeof rawEntryOrLevel === 'string') {
    return asOptionalEnum(rawEntryOrLevel, MAGIC_CONTEXT_PI_THINKING_LEVELS);
  }
  if (isPlainObject(rawEntryOrLevel)) {
    return asOptionalEnum(rawEntryOrLevel.thinking_level, MAGIC_CONTEXT_PI_THINKING_LEVELS);
  }
  return '';
}

export function extractMagicContextSettings(parsed: Record<string, unknown>): {
  settings: MagicContextSettings;
  perModelMapKeys: string[];
} {
  const defaults = createDefaultMagicContextSettings();
  const perModelMapKeys: string[] = [];

  const historian = isPlainObject(parsed.historian) ? parsed.historian : {};
  const historianPi = isPlainObject(historian.pi) ? historian.pi : {};
  const historianModel = extractModelSpec(historianPi.model ?? historian.model);
  const historianThinking =
    extractThinkingLevel(historianPi.model) ||
    extractThinkingLevel(historianPi.thinking_level) ||
    extractThinkingLevel(historian.thinking_level);
  const historianFallbacks = extractModelList(historianPi.fallback_models ?? historian.fallback_models);

  const dreamer = isPlainObject(parsed.dreamer) ? parsed.dreamer : undefined;
  const dreamerPi = dreamer && isPlainObject(dreamer.pi) ? dreamer.pi : {};
  const dreamerModel = extractModelSpec(dreamerPi.model ?? dreamer?.model);
  const dreamerThinking =
    extractThinkingLevel(dreamerPi.model) ||
    extractThinkingLevel(dreamerPi.thinking_level) ||
    extractThinkingLevel(dreamer?.thinking_level);
  const dreamerFallbacks = extractModelList(dreamerPi.fallback_models ?? dreamer?.fallback_models);
  const dreamerEnabled = Boolean(dreamer && dreamer.disable !== true && dreamerModel);

  const rawDreamerTasks = dreamer && isPlainObject(dreamer.tasks) ? dreamer.tasks : {};
  const tasks = createDefaultDreamerTasks();
  for (const taskId of MAGIC_CONTEXT_DREAMER_TASK_IDS) {
    const rawTask = isPlainObject(rawDreamerTasks[taskId]) ? rawDreamerTasks[taskId] : undefined;
    const base = tasks[taskId];
    if (!rawTask) continue;
    const nextTask: MagicContextDreamerTaskConfig = {
      ...base,
      schedule: typeof rawTask.schedule === 'string' ? rawTask.schedule : base.schedule
    };
    const tb = asFiniteNumber(rawTask.token_budget);
    if (tb !== undefined && tb > 0) nextTask.tokenBudget = Math.round(tb);
    if (taskId === 'retrospective') {
      const rd = asFiniteNumber(rawTask.recency_days);
      if (rd !== undefined) nextTask.recencyDays = Math.round(clampNum(rd, 1, 3650));
    }
    if (taskId === 'maintain-docs') {
      const mt = asFiniteNumber(rawTask.max_tokens);
      if (mt !== undefined && mt > 0) nextTask.maxTokens = Math.round(mt);
    }
    if (taskId === 'promote-primers' || taskId === 'review-user-memories') {
      const pt = asFiniteNumber(rawTask.promotion_threshold);
      if (pt !== undefined) nextTask.promotionThreshold = Math.round(clampNum(pt, 2, 20));
    }
    tasks[taskId] = nextTask;
  }

  // Scalar-or-map fields
  const rawThr = parsed.execute_threshold_percentage;
  let executeThresholdPct = defaults.compaction.executeThresholdPct;
  if (typeof rawThr === 'number' && Number.isFinite(rawThr)) {
    executeThresholdPct = Math.round(clampNum(rawThr, 20, 90));
  } else if (isPlainObject(rawThr)) {
    perModelMapKeys.push('execute_threshold_percentage');
    const defVal = asFiniteNumber(rawThr.default);
    if (defVal !== undefined) executeThresholdPct = Math.round(clampNum(defVal, 20, 90));
  }

  const rawCacheTtl = parsed.cache_ttl;
  let cacheTtl = defaults.compaction.cacheTtl;
  if (typeof rawCacheTtl === 'string' && rawCacheTtl.trim()) {
    cacheTtl = rawCacheTtl.trim();
  } else if (isPlainObject(rawCacheTtl)) {
    perModelMapKeys.push('cache_ttl');
    if (typeof rawCacheTtl.default === 'string' && rawCacheTtl.default.trim()) {
      cacheTtl = rawCacheTtl.default.trim();
    }
  }

  const rawOutputReserve = parsed.output_reserve;
  let outputReserve: number | undefined = undefined;
  if (typeof rawOutputReserve === 'number' && Number.isFinite(rawOutputReserve) && rawOutputReserve >= 0) {
    outputReserve = Math.round(rawOutputReserve);
  } else if (isPlainObject(rawOutputReserve)) {
    perModelMapKeys.push('output_reserve');
    const defVal = asFiniteNumber(rawOutputReserve.default);
    if (defVal !== undefined && defVal >= 0) outputReserve = Math.round(defVal);
  }

  const rawKeepReasoning = parsed.keep_reasoning_tokens;
  let keepReasoningTokens: number | undefined = undefined;
  if (typeof rawKeepReasoning === 'number' && Number.isFinite(rawKeepReasoning) && rawKeepReasoning >= 0) {
    keepReasoningTokens = Math.round(clampNum(rawKeepReasoning, 0, 1_000_000));
  } else if (isPlainObject(rawKeepReasoning)) {
    perModelMapKeys.push('keep_reasoning_tokens');
    const defVal = asFiniteNumber(rawKeepReasoning.default);
    if (defVal !== undefined && defVal >= 0) keepReasoningTokens = Math.round(clampNum(defVal, 0, 1_000_000));
  }

  const rawCompaction = isPlainObject(parsed.compaction) ? parsed.compaction : {};
  const rawCommitCluster = isPlainObject(parsed.commit_cluster_trigger) ? parsed.commit_cluster_trigger : {};
  const rawCaveman = isPlainObject(parsed.caveman_text_compression) ? parsed.caveman_text_compression : {};
  const rawMemory = isPlainObject(parsed.memory) ? parsed.memory : {};
  const rawAutoSearch = isPlainObject(rawMemory.auto_search) ? rawMemory.auto_search : {};
  const rawGitIdx = isPlainObject(rawMemory.git_commit_indexing) ? rawMemory.git_commit_indexing : {};
  const rawSmartNotes = isPlainObject(parsed.smart_notes) ? parsed.smart_notes : {};
  const rawEmbedding = isPlainObject(parsed.embedding) ? parsed.embedding : {};
  const rawRerank = isPlainObject(parsed.rerank) ? parsed.rerank : {};
  const rawPromptSurface = isPlainObject(parsed.prompt_surface) ? parsed.prompt_surface : {};
  const rawSysInject = isPlainObject(parsed.system_prompt_injection) ? parsed.system_prompt_injection : {};
  const rawTodowrite = isPlainObject(parsed.todowrite) ? parsed.todowrite : {};
  const rawStorage = isPlainObject(parsed.storage) ? parsed.storage : {};
  const rawSqlite = isPlainObject(parsed.sqlite) ? parsed.sqlite : {};

  const histBudgetRaw = asFiniteNumber(parsed.history_budget_percentage);
  const protectedTokensRaw = asFiniteNumber(parsed.protected_tokens);
  const histTimeoutRaw = asFiniteNumber(parsed.historian_timeout_ms);
  const toastRaw = asFiniteNumber(parsed.toast_duration_ms);
  const histMaxTokensRaw = asFiniteNumber(historian.maxTokens);
  const histTempRaw = asFiniteNumber(historian.temperature);
  const dreamerMaxTokensRaw = asFiniteNumber(dreamer?.maxTokens);
  const embDimRaw = asFiniteNumber(rawEmbedding.dimensions);
  const embMaxTokRaw = asFiniteNumber(rawEmbedding.max_input_tokens);

  const skipSigs = Array.isArray(rawSysInject.skip_signatures)
    ? rawSysInject.skip_signatures.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : defaults.systemPromptInjection.skipSignatures;

  const settings: MagicContextSettings = {
    enabled: parsed.enabled !== false,
    language: typeof parsed.language === 'string' ? parsed.language.trim() : '',
    allowHomeProject: parsed.allow_home_project === true,
    autoUpdate: parsed.auto_update !== false,
    failClosedBlocking: parsed.fail_closed_blocking !== false,
    toastDurationMs: toastRaw !== undefined ? Math.round(clampNum(toastRaw, 0, 60000)) : defaults.toastDurationMs,
    keepSubagents: parsed.keep_subagents === true,

    historian: {
      disable: historian.disable === true,
      model: historianModel,
      thinkingLevel: historianThinking,
      fallbackModels: historianFallbacks,
      twoPass: historian.two_pass === true,
      ...(histMaxTokensRaw !== undefined && histMaxTokensRaw > 0 ? { maxTokens: Math.round(histMaxTokensRaw) } : {}),
      ...(histTempRaw !== undefined ? { temperature: Number(clampNum(histTempRaw, 0, 2).toFixed(2)) } : {}),
      timeoutMs: histTimeoutRaw !== undefined ? Math.round(Math.max(60000, histTimeoutRaw)) : defaults.historian.timeoutMs
    },

    compaction: {
      enabled: rawCompaction.enabled !== false,
      executeThresholdPct,
      historyBudgetPct:
        histBudgetRaw !== undefined
          ? Number(clampNum(histBudgetRaw, 0.05, 0.5).toFixed(2))
          : defaults.compaction.historyBudgetPct,
      ...(protectedTokensRaw !== undefined
        ? { protectedTokens: Math.round(clampNum(protectedTokensRaw, 4000, 1_000_000)) }
        : {}),
      ...(keepReasoningTokens !== undefined ? { keepReasoningTokens } : {}),
      ...(outputReserve !== undefined ? { outputReserve } : {}),
      cacheTtl,
      temporalAwareness: parsed.temporal_awareness !== false,
      commitClusterTrigger: {
        enabled: rawCommitCluster.enabled !== false,
        minClusters:
          asFiniteNumber(rawCommitCluster.min_clusters) !== undefined
            ? Math.max(1, Math.round(asFiniteNumber(rawCommitCluster.min_clusters)!))
            : defaults.compaction.commitClusterTrigger.minClusters
      },
      cavemanTextCompression: {
        enabled: rawCaveman.enabled === true,
        minChars:
          asFiniteNumber(rawCaveman.min_chars) !== undefined
            ? Math.round(clampNum(asFiniteNumber(rawCaveman.min_chars)!, 100, 10000))
            : defaults.compaction.cavemanTextCompression.minChars
      }
    },

    dreamer: {
      enabled: dreamerEnabled,
      model: dreamerModel,
      thinkingLevel: dreamerThinking,
      fallbackModels: dreamerFallbacks,
      ...(dreamerMaxTokensRaw !== undefined && dreamerMaxTokensRaw > 0
        ? { maxTokens: Math.round(dreamerMaxTokensRaw) }
        : {}),
      injectDocs: dreamer?.inject_docs !== false,
      tasks
    },

    memory: {
      enabled: rawMemory.enabled !== false,
      autoPromote: rawMemory.auto_promote !== false,
      injectionBudgetTokens:
        asFiniteNumber(rawMemory.injection_budget_tokens) !== undefined
          ? Math.round(clampNum(asFiniteNumber(rawMemory.injection_budget_tokens)!, 500, 20000))
          : defaults.memory.injectionBudgetTokens,
      autoSearch: {
        enabled: rawAutoSearch.enabled !== false,
        scoreThreshold:
          asFiniteNumber(rawAutoSearch.score_threshold) !== undefined
            ? Number(clampNum(asFiniteNumber(rawAutoSearch.score_threshold)!, 0.3, 0.95).toFixed(2))
            : defaults.memory.autoSearch.scoreThreshold,
        minPromptChars:
          asFiniteNumber(rawAutoSearch.min_prompt_chars) !== undefined
            ? Math.round(clampNum(asFiniteNumber(rawAutoSearch.min_prompt_chars)!, 5, 500))
            : defaults.memory.autoSearch.minPromptChars
      },
      gitCommitIndexing: {
        enabled: rawGitIdx.enabled === true,
        sinceDays:
          asFiniteNumber(rawGitIdx.since_days) !== undefined
            ? Math.round(clampNum(asFiniteNumber(rawGitIdx.since_days)!, 7, 3650))
            : defaults.memory.gitCommitIndexing.sinceDays,
        maxCommits:
          asFiniteNumber(rawGitIdx.max_commits) !== undefined
            ? Math.round(clampNum(asFiniteNumber(rawGitIdx.max_commits)!, 100, 20000))
            : defaults.memory.gitCommitIndexing.maxCommits
      }
    },

    smartNotes: {
      enabled: rawSmartNotes.enabled !== false,
      retinaHandoff: rawSmartNotes.retina_handoff === true
    },

    embedding: {
      provider: asEnum<MagicContextEmbeddingProvider>(
        rawEmbedding.provider,
        MAGIC_CONTEXT_EMBEDDING_PROVIDERS,
        defaults.embedding.provider
      ),
      fallbackProvider: asOptionalEnum<MagicContextEmbeddingFallbackProvider>(
        rawEmbedding.fallback_provider,
        MAGIC_CONTEXT_EMBEDDING_FALLBACK_PROVIDERS
      ),
      model: typeof rawEmbedding.model === 'string' ? rawEmbedding.model.trim() : '',
      endpoint: typeof rawEmbedding.endpoint === 'string' ? rawEmbedding.endpoint.trim() : '',
      apiKey: typeof rawEmbedding.api_key === 'string' ? rawEmbedding.api_key.trim() : '',
      localRuntime: asEnum<MagicContextLocalRuntime>(
        rawEmbedding.local_runtime,
        MAGIC_CONTEXT_LOCAL_RUNTIMES,
        defaults.embedding.localRuntime
      ),
      localDtype: asOptionalEnum<MagicContextLocalDtype>(rawEmbedding.local_dtype, MAGIC_CONTEXT_LOCAL_DTYPES),
      ...(embDimRaw !== undefined ? { dimensions: Math.round(clampNum(embDimRaw, 1, 8192)) } : {}),
      ...(embMaxTokRaw !== undefined && embMaxTokRaw > 0 ? { maxInputTokens: Math.round(embMaxTokRaw) } : {})
    },

    rerank: {
      provider: asEnum<MagicContextRerankProvider>(
        rawRerank.provider,
        MAGIC_CONTEXT_RERANK_PROVIDERS,
        defaults.rerank.provider
      ),
      endpoint: typeof rawRerank.endpoint === 'string' ? rawRerank.endpoint.trim() : '',
      model: typeof rawRerank.model === 'string' ? rawRerank.model.trim() : '',
      apiKey: typeof rawRerank.api_key === 'string' ? rawRerank.api_key.trim() : '',
      timeoutMs:
        asFiniteNumber(rawRerank.timeout_ms) !== undefined
          ? Math.round(clampNum(asFiniteNumber(rawRerank.timeout_ms)!, 50, 15000))
          : defaults.rerank.timeoutMs,
      topN:
        asFiniteNumber(rawRerank.top_n) !== undefined
          ? Math.round(clampNum(asFiniteNumber(rawRerank.top_n)!, 1, 20))
          : defaults.rerank.topN
    },

    promptSurface: {
      defaultPreset: asEnum<MagicContextPromptSurface>(
        rawPromptSurface.default,
        MAGIC_CONTEXT_PROMPT_SURFACES,
        defaults.promptSurface.defaultPreset
      )
    },

    systemPromptInjection: {
      enabled: rawSysInject.enabled !== false,
      skipSignatures: skipSigs
    },

    todowrite: {
      enabled: rawTodowrite.enabled === true,
      overlay: rawTodowrite.overlay !== false
    },

    storage: {
      enforcePrivatePermissions: rawStorage.enforce_private_permissions !== false
    },

    sqlite: {
      cacheSizeMb:
        asFiniteNumber(rawSqlite.cache_size_mb) !== undefined
          ? Math.round(clampNum(asFiniteNumber(rawSqlite.cache_size_mb)!, 2, 2048))
          : defaults.sqlite.cacheSizeMb,
      mmapSizeMb:
        asFiniteNumber(rawSqlite.mmap_size_mb) !== undefined
          ? Math.round(clampNum(asFiniteNumber(rawSqlite.mmap_size_mb)!, 0, 8192))
          : defaults.sqlite.mmapSizeMb
    }
  };

  return { settings, perModelMapKeys };
}

function readMagicContextConfig(): {
  enabled: boolean;
  historianModel: string;
  dreamerEnabled: boolean;
  dreamerModel: string;
  executeThresholdPct: number;
  settings: MagicContextSettings;
  perModelMapKeys: string[];
  rawJsonc: string;
} {
  const cfgPath = resolveMagicContextConfigPath();
  const { rawText, parsed } = readRawMagicContextFile(cfgPath);
  const { settings, perModelMapKeys } = extractMagicContextSettings(parsed);
  return {
    enabled: settings.enabled,
    historianModel: settings.historian.model,
    dreamerEnabled: settings.dreamer.enabled,
    dreamerModel: settings.dreamer.model,
    executeThresholdPct: settings.compaction.executeThresholdPct,
    settings,
    perModelMapKeys,
    rawJsonc: rawText || JSON.stringify(parsed, null, 2)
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

function writeAtomicJsonc(cfgPath: string, content: string): void {
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const tmpPath = `${cfgPath}.tmp-${process.pid}-${Date.now()}`;
  const normalized = content.endsWith('\n') ? content : `${content}\n`;
  fs.writeFileSync(tmpPath, normalized, { mode: 0o600 });
  fs.renameSync(tmpPath, cfgPath);
}

function setScalarOrMapDefault(
  target: Record<string, unknown>,
  key: string,
  nextVal: number | string | undefined
): void {
  const existing = target[key];
  if (isPlainObject(existing)) {
    if (nextVal === undefined) {
      const nextObj = { ...existing };
      delete nextObj.default;
      if (Object.keys(nextObj).length === 0) delete target[key];
      else target[key] = nextObj;
    } else {
      target[key] = { ...existing, default: nextVal };
    }
    return;
  }
  if (nextVal === undefined) {
    delete target[key];
  } else {
    target[key] = nextVal;
  }
}

function applyStructuredSettings(current: Record<string, unknown>, s: MagicContextSettings): void {
  if (typeof current.$schema !== 'string' || !current.$schema.trim()) {
    current.$schema = MAGIC_CONTEXT_SCHEMA_URL;
  }

  // Core
  current.enabled = Boolean(s.enabled);
  const lang = s.language.trim();
  if (lang) current.language = lang;
  else delete current.language;
  current.allow_home_project = Boolean(s.allowHomeProject);
  current.auto_update = Boolean(s.autoUpdate);
  current.fail_closed_blocking = Boolean(s.failClosedBlocking);
  current.toast_duration_ms = Math.round(clampNum(s.toastDurationMs, 0, 60000));
  current.keep_subagents = Boolean(s.keepSubagents);
  current.temporal_awareness = Boolean(s.compaction.temporalAwareness);
  current.historian_timeout_ms = Math.round(Math.max(60000, s.historian.timeoutMs));

  // Historian (preserve opencode, omp, expand_tools, tools, permission, prompt, etc.)
  const prevHist = isPlainObject(current.historian) ? { ...current.historian } : {};
  delete prevHist.model;
  delete prevHist.fallback_models;
  delete prevHist.thinking_level;
  if (s.historian.disable) prevHist.disable = true;
  else delete prevHist.disable;
  prevHist.two_pass = Boolean(s.historian.twoPass);
  if (s.historian.maxTokens !== undefined && Number.isFinite(s.historian.maxTokens) && s.historian.maxTokens > 0) {
    prevHist.maxTokens = Math.round(s.historian.maxTokens);
  } else {
    delete prevHist.maxTokens;
  }
  if (s.historian.temperature !== undefined && Number.isFinite(s.historian.temperature)) {
    prevHist.temperature = Number(clampNum(s.historian.temperature, 0, 2).toFixed(2));
  } else {
    delete prevHist.temperature;
  }
  const prevHistPi = isPlainObject(prevHist.pi) ? { ...prevHist.pi } : {};
  const histModel = s.historian.model.trim();
  if (histModel) prevHistPi.model = histModel;
  else delete prevHistPi.model;
  const histThinking = asOptionalEnum(s.historian.thinkingLevel, MAGIC_CONTEXT_PI_THINKING_LEVELS);
  if (histThinking) prevHistPi.thinking_level = histThinking;
  else delete prevHistPi.thinking_level;
  const histFallbacks = s.historian.fallbackModels.map((m) => m.trim()).filter(Boolean);
  if (histFallbacks.length > 0) prevHistPi.fallback_models = histFallbacks;
  else delete prevHistPi.fallback_models;
  if (Object.keys(prevHistPi).length > 0) prevHist.pi = prevHistPi;
  else delete prevHist.pi;
  current.historian = prevHist;

  // Compaction & cache
  const prevCompaction = isPlainObject(current.compaction) ? { ...current.compaction } : {};
  prevCompaction.enabled = Boolean(s.compaction.enabled);
  current.compaction = prevCompaction;

  setScalarOrMapDefault(
    current,
    'execute_threshold_percentage',
    Math.round(clampNum(s.compaction.executeThresholdPct, 20, 90))
  );
  current.history_budget_percentage = Number(clampNum(s.compaction.historyBudgetPct, 0.05, 0.5).toFixed(2));
  if (
    s.compaction.protectedTokens !== undefined &&
    Number.isFinite(s.compaction.protectedTokens) &&
    s.compaction.protectedTokens >= 4000
  ) {
    current.protected_tokens = Math.round(clampNum(s.compaction.protectedTokens, 4000, 1_000_000));
  } else {
    delete current.protected_tokens;
  }
  setScalarOrMapDefault(
    current,
    'keep_reasoning_tokens',
    s.compaction.keepReasoningTokens !== undefined && Number.isFinite(s.compaction.keepReasoningTokens)
      ? Math.round(clampNum(s.compaction.keepReasoningTokens, 0, 1_000_000))
      : undefined
  );
  setScalarOrMapDefault(
    current,
    'output_reserve',
    s.compaction.outputReserve !== undefined &&
      Number.isFinite(s.compaction.outputReserve) &&
      s.compaction.outputReserve >= 0
      ? Math.round(s.compaction.outputReserve)
      : undefined
  );
  const ttlClean = s.compaction.cacheTtl.trim() || '5m';
  setScalarOrMapDefault(current, 'cache_ttl', ttlClean);

  current.commit_cluster_trigger = {
    enabled: Boolean(s.compaction.commitClusterTrigger.enabled),
    min_clusters: Math.max(1, Math.round(s.compaction.commitClusterTrigger.minClusters))
  };
  current.caveman_text_compression = {
    enabled: Boolean(s.compaction.cavemanTextCompression.enabled),
    min_chars: Math.round(clampNum(s.compaction.cavemanTextCompression.minChars, 100, 10000))
  };

  // Dreamer (preserve opencode, omp, dreamer.pi.tasks, tools, permission, etc.)
  const prevDreamer = isPlainObject(current.dreamer) ? { ...current.dreamer } : {};
  delete prevDreamer.model;
  delete prevDreamer.fallback_models;
  delete prevDreamer.thinking_level;
  const dreamerModel = s.dreamer.model.trim();
  if (s.dreamer.enabled && dreamerModel) {
    delete prevDreamer.disable;
  } else {
    prevDreamer.disable = true;
  }
  prevDreamer.inject_docs = Boolean(s.dreamer.injectDocs);
  if (s.dreamer.maxTokens !== undefined && Number.isFinite(s.dreamer.maxTokens) && s.dreamer.maxTokens > 0) {
    prevDreamer.maxTokens = Math.round(s.dreamer.maxTokens);
  } else {
    delete prevDreamer.maxTokens;
  }
  const prevDreamerPi = isPlainObject(prevDreamer.pi) ? { ...prevDreamer.pi } : {};
  if (dreamerModel) prevDreamerPi.model = dreamerModel;
  else delete prevDreamerPi.model;
  const dreamerThinking = asOptionalEnum(s.dreamer.thinkingLevel, MAGIC_CONTEXT_PI_THINKING_LEVELS);
  if (dreamerThinking) prevDreamerPi.thinking_level = dreamerThinking;
  else delete prevDreamerPi.thinking_level;
  const dreamerFallbacks = s.dreamer.fallbackModels.map((m) => m.trim()).filter(Boolean);
  if (dreamerFallbacks.length > 0) prevDreamerPi.fallback_models = dreamerFallbacks;
  else delete prevDreamerPi.fallback_models;
  if (Object.keys(prevDreamerPi).length > 0) prevDreamer.pi = prevDreamerPi;
  else delete prevDreamer.pi;

  const prevTasks = isPlainObject(prevDreamer.tasks) ? { ...prevDreamer.tasks } : {};
  const nextTasks: Record<string, unknown> = { ...prevTasks };
  for (const taskId of MAGIC_CONTEXT_DREAMER_TASK_IDS) {
    const t = s.dreamer.tasks[taskId];
    if (!t) continue;
    const prevT = isPlainObject(prevTasks[taskId]) ? { ...prevTasks[taskId] } : {};
    const taskObj: Record<string, unknown> = {
      ...prevT,
      schedule: typeof t.schedule === 'string' ? t.schedule.trim() : DEFAULT_DREAMER_TASK_SCHEDULES[taskId]
    };
    if (t.tokenBudget !== undefined && Number.isFinite(t.tokenBudget) && t.tokenBudget > 0) {
      taskObj.token_budget = Math.round(t.tokenBudget);
    } else {
      delete taskObj.token_budget;
    }
    if (taskId === 'retrospective' && t.recencyDays !== undefined && Number.isFinite(t.recencyDays)) {
      taskObj.recency_days = Math.round(clampNum(t.recencyDays, 1, 3650));
    }
    if (taskId === 'maintain-docs' && t.maxTokens !== undefined && Number.isFinite(t.maxTokens) && t.maxTokens > 0) {
      taskObj.max_tokens = Math.round(t.maxTokens);
    }
    if (
      (taskId === 'promote-primers' || taskId === 'review-user-memories') &&
      t.promotionThreshold !== undefined &&
      Number.isFinite(t.promotionThreshold)
    ) {
      taskObj.promotion_threshold = Math.round(clampNum(t.promotionThreshold, 2, 20));
    }
    nextTasks[taskId] = taskObj;
  }
  prevDreamer.tasks = nextTasks;
  current.dreamer = prevDreamer;

  // Memory & Smart Notes
  const prevMem = isPlainObject(current.memory) ? { ...current.memory } : {};
  current.memory = {
    ...prevMem,
    enabled: Boolean(s.memory.enabled),
    auto_promote: Boolean(s.memory.autoPromote),
    injection_budget_tokens: Math.round(clampNum(s.memory.injectionBudgetTokens, 500, 20000)),
    auto_search: {
      enabled: Boolean(s.memory.autoSearch.enabled),
      score_threshold: Number(clampNum(s.memory.autoSearch.scoreThreshold, 0.3, 0.95).toFixed(2)),
      min_prompt_chars: Math.round(clampNum(s.memory.autoSearch.minPromptChars, 5, 500))
    },
    git_commit_indexing: {
      enabled: Boolean(s.memory.gitCommitIndexing.enabled),
      since_days: Math.round(clampNum(s.memory.gitCommitIndexing.sinceDays, 7, 3650)),
      max_commits: Math.round(clampNum(s.memory.gitCommitIndexing.maxCommits, 100, 20000))
    }
  };
  current.smart_notes = {
    enabled: Boolean(s.smartNotes.enabled),
    retina_handoff: Boolean(s.smartNotes.retinaHandoff)
  };

  // Embedding (preserve extra remote params like input_type / query_instruction / document_prefix)
  const prevEmb = isPlainObject(current.embedding) ? { ...current.embedding } : {};
  const embProvider = asEnum(s.embedding.provider, MAGIC_CONTEXT_EMBEDDING_PROVIDERS, 'local');
  prevEmb.provider = embProvider;
  const embFallback = asOptionalEnum(s.embedding.fallbackProvider, MAGIC_CONTEXT_EMBEDDING_FALLBACK_PROVIDERS);
  if (embProvider === 'synapse' && embFallback) prevEmb.fallback_provider = embFallback;
  else delete prevEmb.fallback_provider;

  const embModel = s.embedding.model.trim();
  if (embModel) prevEmb.model = embModel;
  else delete prevEmb.model;
  const embEndpoint = s.embedding.endpoint.trim();
  if (embProvider === 'openai-compatible' && embEndpoint) prevEmb.endpoint = embEndpoint;
  else if (embProvider !== 'openai-compatible') delete prevEmb.endpoint;
  else delete prevEmb.endpoint;
  const embKey = s.embedding.apiKey.trim();
  if (embProvider === 'openai-compatible' && embKey) prevEmb.api_key = embKey;
  else if (embProvider !== 'openai-compatible') delete prevEmb.api_key;
  else delete prevEmb.api_key;

  if (embProvider === 'local') {
    prevEmb.local_runtime = asEnum(s.embedding.localRuntime, MAGIC_CONTEXT_LOCAL_RUNTIMES, 'auto');
    const dtype = asOptionalEnum(s.embedding.localDtype, MAGIC_CONTEXT_LOCAL_DTYPES);
    if (dtype) prevEmb.local_dtype = dtype;
    else delete prevEmb.local_dtype;
  } else {
    delete prevEmb.local_runtime;
    delete prevEmb.local_dtype;
  }
  if (s.embedding.dimensions !== undefined && Number.isFinite(s.embedding.dimensions) && s.embedding.dimensions >= 1) {
    prevEmb.dimensions = Math.round(clampNum(s.embedding.dimensions, 1, 8192));
  } else {
    delete prevEmb.dimensions;
  }
  if (
    s.embedding.maxInputTokens !== undefined &&
    Number.isFinite(s.embedding.maxInputTokens) &&
    s.embedding.maxInputTokens > 0
  ) {
    prevEmb.max_input_tokens = Math.round(s.embedding.maxInputTokens);
  } else {
    delete prevEmb.max_input_tokens;
  }
  current.embedding = prevEmb;

  // Rerank
  const prevRerank = isPlainObject(current.rerank) ? { ...current.rerank } : {};
  const rerankProvider = asEnum(s.rerank.provider, MAGIC_CONTEXT_RERANK_PROVIDERS, 'synapse');
  prevRerank.provider = rerankProvider;
  if (rerankProvider === 'remote') {
    const rEp = s.rerank.endpoint.trim();
    const rModel = s.rerank.model.trim();
    const rKey = s.rerank.apiKey.trim();
    if (rEp) prevRerank.endpoint = rEp;
    else delete prevRerank.endpoint;
    if (rModel) prevRerank.model = rModel;
    else delete prevRerank.model;
    if (rKey) prevRerank.api_key = rKey;
    else delete prevRerank.api_key;
    prevRerank.timeout_ms = Math.round(clampNum(s.rerank.timeoutMs, 50, 15000));
    prevRerank.top_n = Math.round(clampNum(s.rerank.topN, 1, 20));
  } else {
    delete prevRerank.endpoint;
    delete prevRerank.model;
    delete prevRerank.api_key;
    delete prevRerank.timeout_ms;
    delete prevRerank.top_n;
  }
  current.rerank = prevRerank;

  // Prompt surface & system prompt injection
  const prevPs = isPlainObject(current.prompt_surface) ? { ...current.prompt_surface } : {};
  prevPs.default = asEnum(s.promptSurface.defaultPreset, MAGIC_CONTEXT_PROMPT_SURFACES, 'full');
  current.prompt_surface = prevPs;

  const cleanSigs = s.systemPromptInjection.skipSignatures.map((x) => x.trim()).filter(Boolean);
  current.system_prompt_injection = {
    enabled: Boolean(s.systemPromptInjection.enabled),
    skip_signatures: cleanSigs.length > 0 ? cleanSigs : ['<!-- magic-context: skip -->']
  };

  // Pi todowrite, storage & SQLite
  current.todowrite = {
    enabled: Boolean(s.todowrite.enabled),
    overlay: Boolean(s.todowrite.overlay)
  };
  current.storage = {
    enforce_private_permissions: Boolean(s.storage.enforcePrivatePermissions)
  };
  current.sqlite = {
    cache_size_mb: Math.round(clampNum(s.sqlite.cacheSizeMb, 2, 2048)),
    mmap_size_mb: Math.round(clampNum(s.sqlite.mmapSizeMb, 0, 8192))
  };
}

export function updateMagicContextConfig(
  patch: MagicContextConfigUpdateParams,
  agentDir?: string
): MagicContextConfigResult {
  const cfgPath = resolveMagicContextConfigPath();

  // Direct JSONC replacement path (validated before write)
  if (typeof patch.rawJsonc === 'string') {
    parseJsoncObject(patch.rawJsonc);
    writeAtomicJsonc(cfgPath, patch.rawJsonc);
    return getMagicContextConfig(agentDir);
  }

  const current = readRawMagicContextJson(cfgPath);

  // Full structured configuration path
  if (patch.settings) {
    applyStructuredSettings(current, patch.settings);
    writeAtomicJsonc(cfgPath, JSON.stringify(current, null, 2));
    return getMagicContextConfig(agentDir);
  }

  // Legacy flat-field patch path (backward compatible)
  if (patch.enabled !== undefined) {
    current.enabled = Boolean(patch.enabled);
  } else if (current.enabled === undefined) {
    current.enabled = true;
  }

  if (patch.historianModel !== undefined) {
    const clean = patch.historianModel.trim();
    const prevHist = isPlainObject(current.historian) ? { ...current.historian } : {};
    const prevPi = isPlainObject(prevHist.pi) ? { ...prevHist.pi } : {};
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
    const prevDreamer = isPlainObject(current.dreamer) ? { ...current.dreamer } : {};
    if (nextEnabled && nextModel) {
      delete prevDreamer.disable;
      const prevPi = isPlainObject(prevDreamer.pi) ? { ...prevDreamer.pi } : {};
      prevPi.model = nextModel;
      prevDreamer.pi = prevPi;
      current.dreamer = prevDreamer;
    } else {
      prevDreamer.disable = true;
      current.dreamer = prevDreamer;
    }
  }

  if (patch.executeThresholdPct !== undefined && Number.isFinite(patch.executeThresholdPct)) {
    const clamped = Math.round(clampNum(patch.executeThresholdPct, 20, 90));
    setScalarOrMapDefault(current, 'execute_threshold_percentage', clamped);
  }

  writeAtomicJsonc(cfgPath, JSON.stringify(current, null, 2));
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
