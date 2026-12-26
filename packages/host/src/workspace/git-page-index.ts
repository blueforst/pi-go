import type { PageCodec } from './page-index.js';
import type { Change } from './git-status.js';

export const GIT_INDEX_BUDGET = 24 * 1024 * 1024;

export function pathQuery(query?: string) {
  if (query === undefined) return '';
  if (typeof query !== 'string' || query.length > 512) throw new Error('改动筛选内容过长');
  const value = query.trim().toLowerCase();
  return process.platform === 'win32' ? value.replaceAll('\\', '/') : value;
}

export function matchesPath(change: Change, query: string) {
  return !query || change.path.toLowerCase().includes(query) || !!change.originalPath?.toLowerCase().includes(query);
}

// Git usually lists adjacent paths in the same directory. Store their
// common prefix once per page. Like Git's -z format, NUL keeps whitespace
// and quotes literal. Only staged records need an extra byte before status.
export const changePageCodec: PageCodec<Change> = {
  encode(rows) {
    const first = rows[0]!.path;
    let length = first.length;
    for (const { path } of rows) {
      let i = 0;
      while (i < length && path.charCodeAt(i) === first.charCodeAt(i)) i++;
      length = i;
      if (!length) break;
    }
    // A UTF-8 buffer cannot round-trip a surrogate pair split across fields.
    const prefix = first.slice(0, length).replace(/[\ud800-\udbff]$/, '');
    const fields = [prefix];
    for (const row of rows) {
      const flag = row.staging === 'mixed' ? '*' : row.staging === 'staged' ? '+' : '';
      fields.push(flag + row.status + row.path.slice(prefix.length), row.originalPath ?? '');
    }
    return fields.join('\0');
  },
  decode(page) {
    const fields = page.split('\0');
    const rows: Change[] = [];
    for (let i = 1; i < fields.length; i += 2) {
      const pair = fields[i]!;
      const staging = pair[0] === '*' ? 'mixed' : pair[0] === '+' ? 'staged' : undefined;
      const start = staging ? 1 : 0;
      const row: Change = { path: fields[0]! + pair.slice(start + 1), status: pair[start] as Change['status'] };
      if (staging) row.staging = staging;
      if (fields[i + 1]) row.originalPath = fields[i + 1];
      rows.push(row);
    }
    return rows;
  }
};
