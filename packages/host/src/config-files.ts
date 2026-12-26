import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function readRaw(file: string, prefix = 'PI_CONFIG'): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`${prefix}_UNREADABLE: 无法读取 ${path.basename(file)}，请检查磁盘和权限`);
  }
}

// Validate only the fields we rely on. Preserve unknown Pi / extension keys.
const optionalString = (value: unknown) => value === undefined || typeof value === 'string';
const optionalStrings = (value: unknown) =>
  value === undefined || (Array.isArray(value) && value.every(item => typeof item === 'string'));
const validHeaders = (value: unknown) =>
  value === undefined || (record(value) && Object.values(value).every(entry => typeof entry === 'string'));
const validModel = (item: unknown) => record(item) && optionalString(item.name) && optionalStrings(item.input) &&
  optionalString(item.api) && optionalString(item.baseUrl) && validHeaders(item.headers);

function usable(name: string, obj: Record<string, unknown>): boolean {
  switch (name) {
    case 'auth.json':
      return Object.values(obj).every(entry => !record(entry) || (optionalString(entry.key) && optionalString(entry.access)));
    case 'models.json':
      return obj.providers === undefined || (record(obj.providers) && Object.values(obj.providers).every(p =>
        record(p) && optionalString(p.name) && optionalString(p.api) && optionalString(p.baseUrl) && optionalString(p.apiKey) &&
        validHeaders(p.headers) &&
        (p.modelOverrides === undefined || (record(p.modelOverrides) && Object.values(p.modelOverrides).every(validModel))) &&
        (p.models === undefined || (Array.isArray(p.models) && p.models.every(m => validModel(m) && typeof m.id === 'string')))
      ));
    case 'settings.json':
      return optionalStrings(obj.enabledModels) && optionalString(obj.defaultProvider) && optionalString(obj.defaultModel);
    case 'pi-go-model-meta.json':
      return Object.values(obj).every(m => record(m) && optionalStrings(m.thinkingLevels));
    default:
      return true;
  }
}

function parseObject(file: string, raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  const name = path.basename(file);
  try {
    const obj: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!record(obj) || !usable(name, obj)) throw new Error();
    return obj;
  } catch {
    // JSON.parse errors can include a snippet of auth.json. Keep it out of
    // the logs as well as RPC errors sent to the client.
    throw new Error(`PI_CONFIG_INVALID: 无法解析 ${name}，请检查格式或从备份恢复`);
  }
}

export function readPiObject<T extends object>(file: string): T {
  return parseObject(file, readRaw(file)) as T;
}

interface Edit {
  file: string;
  raw: string | null;
  original: string;
  data: object;
  mode: number;
}

/**
 * Some Pi settings live in two files (e.g. provider key and endpoint).
 * Validate all inputs and stage the files before replacing either original.
 * This handles ordinary I/O errors, not a power failure across two renames.
 */
export class PiConfigEdits {
  private readonly edits = new Map<string, Edit>();

  constructor(private readonly prefix: 'PI_CONFIG' | 'HOST_STORE' = 'PI_CONFIG') {}

  edit<T extends object>(
    file: string,
    mode = 0o600,
    parse: (file: string, raw: string | null) => object = parseObject
  ): T {
    const existing = this.edits.get(file);
    if (existing) return existing.data as T;
    const raw = readRaw(file, this.prefix);
    const data = parse(file, raw);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    // Edit the target of a linked config without replacing the link.
    const target = stat?.isSymbolicLink() ? fs.realpathSync(file) : file;
    const permissions = stat?.isSymbolicLink() ? fs.statSync(target).mode : stat?.mode;
    this.edits.set(file, {
      file: target, raw, data, original: JSON.stringify(data), mode: (permissions ?? mode) & mode
    });
    return data as T;
  }

  commit(): void {
    const staged = [...this.edits.values()]
      .filter(e => JSON.stringify(e.data) !== e.original)
      .map(e => ({ ...e, tmp: e.file + '.tmp.' + randomUUID(), body: JSON.stringify(e.data, null, 2) + '\n' }));
    const replaced: typeof staged = [];
    try {
      for (const { file, tmp, body, mode } of staged) {
        fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        fs.writeFileSync(tmp, body, { flag: 'wx', mode, flush: true });
      }
      for (const edit of staged) {
        if (readRaw(edit.file, this.prefix) !== edit.raw) {
          throw new Error(`${this.prefix}_CHANGED: ${path.basename(edit.file)} 已被其他进程修改，请刷新后重试`);
        }
        fs.renameSync(edit.tmp, edit.file);
        replaced.push(edit);
      }
    } catch (error) {
      const failed: string[] = [];
      for (const { file, raw, tmp, body, mode } of replaced.reverse()) {
        try {
          // Never overwrite a newer external edit during rollback.
          if (readRaw(file, this.prefix) !== body) throw new Error();
          if (raw === null) fs.unlinkSync(file);
          else {
            fs.writeFileSync(tmp, raw, { flag: 'wx', mode, flush: true });
            fs.renameSync(tmp, file);
          }
        } catch {
          failed.push(path.basename(file));
        }
      }
      if (failed.length) throw new Error(`${this.prefix}_RESTORE_FAILED: 保存失败，需检查 ${failed.join('、')}`);
      throw error;
    } finally {
      for (const { tmp } of staged) {
        try { fs.rmSync(tmp, { force: true }); } catch { /* retain the original error */ }
      }
    }
  }
}
