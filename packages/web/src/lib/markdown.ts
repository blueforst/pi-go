export type MdBlock =
  | { type: 'code'; lang: string; content: string; unclosed?: boolean }
  | { type: 'heading'; level: 3 | 4; text: string }
  | { type: 'hr' }
  | { type: 'quote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'p'; lines: string[] };

export interface ParsedMdBlock {
  block: MdBlock;
  startOffset: number;
  endOffset: number;
}

export interface IncrementalMarkdownState {
  text: string;
  items: ParsedMdBlock[];
}

const tableLine = /^\|.*\|$/;
const tableDivider = /^\|[\s:|-]+\|$/;

function parseTableRow(line: string) {
  return line.trim().slice(1, -1).split('|').map(cell => cell.trim());
}

function openingFence(trimmed: string) {
  const marker = /^(?:`{3,}|~{3,})/.exec(trimmed)?.[0];
  if (!marker) return null;
  const info = trimmed.slice(marker.length).trim();
  // An inline code span at the start of a paragraph isn't an opening fence.
  if (marker[0] === '`' && info.includes('`')) return null;
  const lang = /^[a-zA-Z0-9_+#.-]{1,64}(?=\s|$)/.exec(info)?.[0] || 'text';
  return { marker, lang };
}

export function parseMarkdownBlocksWithOffsets(md: string, baseOffset = 0): ParsedMdBlock[] {
  const src = String(md || '');
  // Split into line records preserving exact source character offsets (works for LF and CRLF)
  const rawLines: Array<{ text: string; start: number; end: number }> = [];
  let pos = 0;
  while (pos <= src.length) {
    const nl = src.indexOf('\n', pos);
    if (nl === -1) {
      const rawEnd = src.length;
      const lineText = rawEnd > pos && src.charCodeAt(rawEnd - 1) === 0x0d ? src.slice(pos, rawEnd - 1) : src.slice(pos, rawEnd);
      rawLines.push({ text: lineText, start: baseOffset + pos, end: baseOffset + rawEnd });
      break;
    }
    const lineEnd = nl > pos && src.charCodeAt(nl - 1) === 0x0d ? nl - 1 : nl;
    rawLines.push({ text: src.slice(pos, lineEnd), start: baseOffset + pos, end: baseOffset + nl + 1 });
    pos = nl + 1;
    if (pos === src.length) {
      rawLines.push({ text: '', start: baseOffset + pos, end: baseOffset + pos });
      break;
    }
  }

  const ast: ParsedMdBlock[] = [];

  const isBlockStart = (l: string, nextL?: string): boolean => {
    const t = l.trim();
    if (!t) return true;
    if (openingFence(t)) return true;
    if (/^#{1,6}\s+/.test(t)) return true;
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(t)) return true;
    if (/^>\s?/.test(t)) return true;
    if (/^[-*+]\s+/.test(t)) return true;
    if (/^\d+\.\s+/.test(t)) return true;
    if (tableLine.test(t) && nextL && tableDivider.test(nextL.trim())) return true;
    return false;
  };

  let i = 0;
  while (i < rawLines.length) {
    const lineObj = rawLines[i]!;
    const line = lineObj.text;
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }
    const blockStart = lineObj.start;

    const fence = openingFence(trimmed);
    if (fence) {
      const { marker, lang } = fence;
      const buf: string[] = [];
      let blockEnd = lineObj.end;
      i++;
      let closed = false;
      while (i < rawLines.length) {
        const cur = rawLines[i]!;
        blockEnd = cur.end;
        const candidate = cur.text.trim();
        if (candidate.startsWith(marker) && /^(?:`+|~+)$/.test(candidate)) {
          closed = true;
          i++;
          break;
        }
        buf.push(cur.text);
        i++;
      }
      ast.push({
        block: { type: 'code', lang, content: buf.join('\n'), unclosed: !closed },
        startOffset: blockStart,
        endOffset: blockEnd
      });
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (hMatch) {
      ast.push({
        block: {
          type: 'heading',
          level: hMatch[1]!.length <= 3 ? 3 : 4,
          text: hMatch[2]!
        },
        startOffset: blockStart,
        endOffset: lineObj.end
      });
      i++;
      continue;
    }

    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      ast.push({ block: { type: 'hr' }, startOffset: blockStart, endOffset: lineObj.end });
      i++;
      continue;
    }

    if (tableLine.test(trimmed) && i + 1 < rawLines.length && tableDivider.test(rawLines[i + 1]!.text.trim())) {
      const headers = parseTableRow(trimmed);
      let blockEnd = rawLines[i + 1]!.end;
      i += 2;
      const rows: string[][] = [];
      while (i < rawLines.length && tableLine.test(rawLines[i]!.text.trim())) {
        rows.push(parseTableRow(rawLines[i]!.text));
        blockEnd = rawLines[i]!.end;
        i++;
      }
      ast.push({ block: { type: 'table', headers, rows }, startOffset: blockStart, endOffset: blockEnd });
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const qLines: string[] = [];
      let blockEnd = lineObj.end;
      while (i < rawLines.length && /^>\s?/.test(rawLines[i]!.text.trim())) {
        qLines.push(rawLines[i]!.text.trim().replace(/^>\s?/, ''));
        blockEnd = rawLines[i]!.end;
        i++;
      }
      ast.push({ block: { type: 'quote', lines: qLines }, startOffset: blockStart, endOffset: blockEnd });
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      let blockEnd = lineObj.end;
      while (i < rawLines.length && /^[-*+]\s+/.test(rawLines[i]!.text.trim())) {
        items.push(rawLines[i]!.text.trim().replace(/^[-*+]\s+/, ''));
        blockEnd = rawLines[i]!.end;
        i++;
      }
      ast.push({ block: { type: 'ul', items }, startOffset: blockStart, endOffset: blockEnd });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      let blockEnd = lineObj.end;
      while (i < rawLines.length && /^\d+\.\s+/.test(rawLines[i]!.text.trim())) {
        items.push(rawLines[i]!.text.trim().replace(/^\d+\.\s+/, ''));
        blockEnd = rawLines[i]!.end;
        i++;
      }
      ast.push({ block: { type: 'ol', items }, startOffset: blockStart, endOffset: blockEnd });
      continue;
    }

    const pLines: string[] = [];
    let blockEnd = lineObj.end;
    while (i < rawLines.length && !isBlockStart(rawLines[i]!.text, rawLines[i + 1]?.text)) {
      pLines.push(rawLines[i]!.text);
      blockEnd = rawLines[i]!.end;
      i++;
    }
    if (pLines.length > 0) ast.push({ block: { type: 'p', lines: pLines }, startOffset: blockStart, endOffset: blockEnd });
    else i++;
  }

  return ast;
}

function isSelfTerminatingBlock(block: MdBlock): boolean {
  return block.type === 'heading' || block.type === 'hr' || (block.type === 'code' && !block.unclosed);
}

// A trailing pipe may still turn into an interior cell separator. Only reuse
// rows terminated by LF, and let the regular parser handle a non-row suffix.
function extendTable(item: ParsedMdBlock, text: string): ParsedMdBlock | null {
  const { block, endOffset } = item;
  if (block.type !== 'table' || !block.rows.length) return null;
  const sealed = text.charCodeAt(endOffset - 1) === 0x0a;
  let pos = sealed ? endOffset : text.lastIndexOf('\n', endOffset - 1) + 1;
  let rows = sealed ? null : block.rows.slice(0, -1);
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos);
    const line = text.slice(pos, nl < 0 ? text.length : nl).trim();
    if (!tableLine.test(line)) break;
    rows ??= block.rows.slice();
    rows.push(parseTableRow(line));
    pos = nl < 0 ? text.length : nl + 1;
  }
  if (!rows) return item;
  return { ...item, block: { ...block, rows }, endOffset: pos };
}

export function parseMarkdownBlocksIncremental(
  prev: IncrementalMarkdownState | null,
  nextText: string
): IncrementalMarkdownState {
  const text = String(nextText || '');
  if (prev && prev.text === text) {
    return prev;
  }
  if (
    prev &&
    prev.items.length > 0 &&
    prev.text.length > 0 &&
    text.length > prev.text.length &&
    text.startsWith(prev.text)
  ) {
    // A multi-line block (ul/ol/table/quote/p) can merge with a partial next line
    // (e.g. "-" becoming "- item" or "| a" becoming "| a | b |") unless separated
    // by a blank line or preceded by a self-terminating block (heading/hr/closed fence).
    let cut = 0;
    for (let k = prev.items.length - 1; k >= 0; k--) {
      const cur = prev.items[k]!;
      const next = prev.items[k + 1];
      if (next && (cur.endOffset < next.startOffset || isSelfTerminatingBlock(cur.block) ||
        (cur.block.type === 'table' && prev.text.indexOf('\n', cur.endOffset) !== -1))) {
        cut = k + 1;
        break;
      }
      const table = extendTable(cur, text);
      if (table) {
        const suffix = parseMarkdownBlocksWithOffsets(text.slice(table.endOffset), table.endOffset);
        return { text, items: [...prev.items.slice(0, k), table, ...suffix] };
      }
    }
    if (cut > 0) {
      const tailStart = prev.items[cut]!.startOffset;
      if (tailStart > 0 && tailStart < prev.text.length && text.charCodeAt(tailStart - 1) === 0x0a) {
        const stable = prev.items.slice(0, cut);
        const reparsedTail = parseMarkdownBlocksWithOffsets(text.slice(tailStart), tailStart);
        return { text, items: [...stable, ...reparsedTail] };
      }
    }
  }
  return { text, items: parseMarkdownBlocksWithOffsets(text, 0) };
}

export function parseMarkdownBlocks(md: string): MdBlock[] {
  return parseMarkdownBlocksWithOffsets(md, 0).map((item) => item.block);
}

export interface CodeToken {
  kind: 'plain' | 'kw' | 'str' | 'num' | 'type' | 'cm';
  text: string;
}

// A dense array or minified source can generate more DOM nodes than a
// whole conversation. Keep the original string available for copy/search.
export function tokenizeCode(raw: string, lang: string, maxTokens = 2000): CodeToken[] {
  const plain = (): CodeToken[] => [{ kind: 'plain', text: raw }];
  if (raw.length > 32_768) return plain();
  const isPy = /^(py|python)$/i.test(lang || '');
  const tokenRe = isPy
    ? /(#[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|@[A-Za-z_][\w.]*|\b(?:def|return|for|in|with|if|else|elif|import|from|as|class|pass|yield|lambda|and|or|not|True|False|None|sum)\b|\b\d+(?:\.\d+)?\b)/g
    : /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\b(?:export|function|return|if|else|const|let|var|async|await|import|from|class|new|interface|type|extends|implements|throw|try|catch|true|false|null|undefined)\b|\b[A-Z][A-Za-z0-9_]*\b|\b\d+(?:\.\d+)?\b)/g;
  const out: CodeToken[] = [];
  let pos = 0;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(raw)) !== null) {
    if (m.index > pos) out.push({ kind: 'plain', text: raw.slice(pos, m.index) });
    const tok = m[0];
    if (tok.startsWith('//') || tok.startsWith('/*') || tok.startsWith('#')) out.push({ kind: 'cm', text: tok });
    else if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith('`')) out.push({ kind: 'str', text: tok });
    else if (tok.startsWith('@')) out.push({ kind: 'type', text: tok });
    else if (/^\d/.test(tok)) out.push({ kind: 'num', text: tok });
    else if (/^[A-Z]/.test(tok) && !['True', 'False', 'None'].includes(tok)) out.push({ kind: 'type', text: tok });
    else out.push({ kind: 'kw', text: tok });
    if (out.length > maxTokens) return plain();
    pos = tokenRe.lastIndex;
  }
  if (pos < raw.length) out.push({ kind: 'plain', text: raw.slice(pos) });
  return out.length > maxTokens ? plain() : out;
}

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'ref'; text: string }
  | { kind: 'link'; href: string; children: InlineToken[] }
  | { kind: 'strong' | 'em' | 'del'; children: InlineToken[] };

// Order matters: code spans win over everything, then links, then emphasis.
const INLINE_RE =
  /(`[^`\n]+`)|\[([^\[\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)|(https?:\/\/[^\s<>"'`，。、；：！？）】」]+)|\*\*([^*\n]+?)\*\*|~~([^~\n]+?)~~|(^|[^*\w])\*([^*\s](?:[^*\n]*?[^*\s])?)\*(?![*\w])|(§\d+§)/g;

// Count parentheses once. Recounting the surviving URL after stripping
// each unmatched ')' stalls rendering on long pasted logs.
function trimBareUrl(url: string): string {
  if (!/[.,;:!?)\]]$/.test(url)) return url;
  let extra = 0;
  for (let i = 0; i < url.length; i++) {
    if (url[i] === '(') extra--;
    else if (url[i] === ')') extra++;
  }
  let end = url.length;
  while (end > 0 && '.,;:!?)]'.includes(url.charAt(end - 1))) {
    if (url[end - 1] === ')' && extra-- <= 0) break;
    end--;
  }
  return url.slice(0, end);
}

/** Tokenize a single line of inline Markdown (code, links, autolinks, bold, italic, strike). */
export function tokenizeInline(text: string, depth = 0): InlineToken[] {
  const out: InlineToken[] = [];
  if (!text) return out;
  const re = new RegExp(INLINE_RE.source, 'g');
  let pos = 0;
  const pushText = (t: string) => {
    if (!t) return;
    const last = out[out.length - 1];
    if (last && last.kind === 'text') last.text += t;
    else out.push({ kind: 'text', text: t });
  };
  const nest = (inner: string): InlineToken[] => (depth >= 3 ? [{ kind: 'text', text: inner }] : tokenizeInline(inner, depth + 1));
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    let start = m.index;
    let end = re.lastIndex;
    if (m[1] !== undefined) {
      pushText(text.slice(pos, start));
      out.push({ kind: 'code', text: m[1].slice(1, -1) });
    } else if (m[2] !== undefined && m[3] !== undefined) {
      pushText(text.slice(pos, start));
      out.push({ kind: 'link', href: m[3], children: nest(m[2]) });
    } else if (m[4] !== undefined) {
      // Trim trailing punctuation and unbalanced closing brackets from bare URLs.
      const url = trimBareUrl(m[4]);
      end = start + url.length;
      re.lastIndex = end;
      pushText(text.slice(pos, start));
      if (url.length > 'https://'.length) out.push({ kind: 'link', href: url, children: [{ kind: 'text', text: url }] });
      else pushText(url);
    } else if (m[5] !== undefined) {
      pushText(text.slice(pos, start));
      out.push({ kind: 'strong', children: nest(m[5]) });
    } else if (m[6] !== undefined) {
      pushText(text.slice(pos, start));
      out.push({ kind: 'del', children: nest(m[6]) });
    } else if (m[8] !== undefined) {
      const lead = m[7] ?? '';
      start += lead.length;
      pushText(text.slice(pos, start));
      out.push({ kind: 'em', children: nest(m[8]) });
    } else if (m[9] !== undefined) {
      pushText(text.slice(pos, start));
      out.push({ kind: 'ref', text: m[9] });
    }
    if (out.length > 2000) return [{ kind: 'text', text }];
    pos = end;
  }
  pushText(text.slice(pos));
  return out;
}
