import path from 'node:path';
import { WORKSPACE_PREVIEW_LINES, type WorkspaceGitChangesResult, type WorkspaceGitOptions } from '@pi-go/protocol';
import { ListingSnapshots } from './listing-snapshots.js';

export const MAX_DIFF_CHARS = 32_000;
type Range = { start: number; end: number; firstLine: number; lastLine: number };
interface Patch {
  root: string;
  mode: WorkspaceGitOptions['patchMode'];
  result: WorkspaceGitChangesResult;
  ranges: Range[];
}

// Keep offsets into one bounded string instead of an array of every line.
// Split only overlong lines, preserving UTF-16 pairs and CRLF boundaries.
function rangesFor(text: string) {
  const ranges: Range[] = [];
  let start = 0;
  let firstLine = 1;
  while (start < text.length) {
    const limit = Math.min(text.length, start + MAX_DIFF_CHARS);
    let end = start;
    let lines = 0;
    while (lines < WORKSPACE_PREVIEW_LINES && end < limit) {
      const lf = text.indexOf('\n', end);
      if (lf < 0 || lf >= limit) {
        if (end === start || limit === text.length) {
          end = limit;
          if (end < text.length && (text[end - 1] === '\r' || /[\ud800-\udbff]/.test(text[end - 1]!))) end--;
        }
        break;
      }
      end = lf + 1;
      lines++;
    }
    ranges.push({ start, end, firstLine, lastLine: firstLine + lines - Number(text[end - 1] === '\n') });
    firstLine += lines;
    start = end;
  }
  return ranges;
}

function render(patch: Patch, id: string, index: number): WorkspaceGitChangesResult {
  const { result, ranges } = patch;
  const file = result.files[0]!;
  const { start, end, firstLine, lastLine } = ranges[index]!;
  return { ...result, files: [{
    ...file, diff: file.diff.slice(start, end),
    diffPage: { id, index, pages: ranges.length, firstLine, lastLine, totalLines: ranges.at(-1)!.lastLine }
  }] };
}

/** Only paged, single-file previews are retained. Reopening the file
 * requests fresh status and content, even while its old snapshot exists. */
export class GitPatchPages {
  private readonly snapshots: ListingSnapshots<Patch>;
  private generation = 0;

  constructor(ttlMs: number) {
    this.snapshots = new ListingSnapshots(3 * 1024 * 1024, ttlMs);
  }

  clear() {
    this.generation++;
    this.snapshots.clear();
  }

  // A checkout, workspace removal or shutdown may race a pending file read.
  begin(root: string, mode: Patch['mode']) {
    const generation = this.generation;
    return (result: WorkspaceGitChangesResult) => {
      if (generation !== this.generation) throw new Error('工作区已变化，请刷新 Git 改动');
      return this.first(root, mode, result);
    };
  }

  private first(root: string, mode: Patch['mode'], result: WorkspaceGitChangesResult) {
    const file = result.files[0];
    if (!file?.diff || result.files.length !== 1) return result;
    const ranges = rangesFor(file.diff);
    if (ranges.length <= 1) return result;
    const patch = { root: path.resolve(root), mode, result, ranges };
    const id = this.snapshots.retain(patch, file.diff.length * 2 + ranges.length * 64 + 1024);
    if (!id) throw new Error('文件差异超过预览缓存上限');
    return render(patch, id, 0);
  }

  read(root: string, options: WorkspaceGitOptions) {
    const page = options.patchPage;
    if (!page || page === 'first' || typeof page.id !== 'string' || !Number.isInteger(page.index)) {
      throw new Error('差异页码无效');
    }
    const patch = this.snapshots.get(path.resolve(root), page.id)?.index;
    const file = patch?.result.files[0];
    if (!patch || !file || file.path !== options.file || file.status !== options.fileStatus ||
        patch.mode !== options.patchMode) throw new Error('文件差异预览已过期，请重新读取');
    if (page.index < 0 || page.index >= patch.ranges.length) throw new Error('差异页码无效');
    return render(patch, page.id, page.index);
  }
}
