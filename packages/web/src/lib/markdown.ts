export type MdBlock =
  | { type: 'code'; lang: string; content: string; unclosed?: boolean }
  | { type: 'heading'; level: 3 | 4; text: string }
  | { type: 'hr' }
  | { type: 'quote'; lines: string[] }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'table'; headers: string[]; rows: string[][] }
  | { type: 'p'; lines: string[] };

export function parseMarkdownBlocks(md: string): MdBlock[] {
  const lines = String(md || '').replace(/\r\n/g, '\n').split('\n');
  const ast: MdBlock[] = [];

  const isBlockStart = (l: string, nextL?: string): boolean => {
    const t = l.trim();
    if (!t) return true;
    if (/^```/.test(t)) return true;
    if (/^#{1,6}\s+/.test(t)) return true;
    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(t)) return true;
    if (/^>\s?/.test(t)) return true;
    if (/^[-*+]\s+/.test(t)) return true;
    if (/^\d+\.\s+/.test(t)) return true;
    if (/^\|.*\|$/.test(t) && nextL && /^\|[\s:|-]+\|$/.test(nextL.trim())) return true;
    return false;
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed) {
      i++;
      continue;
    }

    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'text';
      const buf: string[] = [];
      i++;
      let closed = false;
      while (i < lines.length) {
        if (/^```\s*$/.test(lines[i]!.trim())) {
          closed = true;
          i++;
          break;
        }
        buf.push(lines[i]!);
        i++;
      }
      ast.push({ type: 'code', lang, content: buf.join('\n'), unclosed: !closed });
      continue;
    }

    const hMatch = trimmed.match(/^(#{1,6})\s+(.*)$/);
    if (hMatch) {
      ast.push({
        type: 'heading',
        level: hMatch[1]!.length <= 3 ? 3 : 4,
        text: hMatch[2]!
      });
      i++;
      continue;
    }

    if (/^(?:---+|\*\*\*+|___+)\s*$/.test(trimmed)) {
      ast.push({ type: 'hr' });
      i++;
      continue;
    }

    if (/^\|.*\|$/.test(trimmed) && i + 1 < lines.length && /^\|[\s:|-]+\|$/.test(lines[i + 1]!.trim())) {
      const parseRow = (r: string) => r.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
      const headers = parseRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && /^\|.*\|$/.test(lines[i]!.trim())) {
        rows.push(parseRow(lines[i]!));
        i++;
      }
      ast.push({ type: 'table', headers, rows });
      continue;
    }

    if (/^>\s?/.test(trimmed)) {
      const qLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!.trim())) {
        qLines.push(lines[i]!.trim().replace(/^>\s?/, ''));
        i++;
      }
      ast.push({ type: 'quote', lines: qLines });
      continue;
    }

    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^[-*+]\s+/, ''));
        i++;
      }
      ast.push({ type: 'ul', items });
      continue;
    }

    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i]!.trim())) {
        items.push(lines[i]!.trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      ast.push({ type: 'ol', items });
      continue;
    }

    const pLines: string[] = [];
    while (i < lines.length && !isBlockStart(lines[i]!, lines[i + 1])) {
      pLines.push(lines[i]!);
      i++;
    }
    if (pLines.length > 0) ast.push({ type: 'p', lines: pLines });
    else i++;
  }

  return ast;
}

export interface CodeToken {
  kind: 'plain' | 'kw' | 'str' | 'num' | 'type' | 'cm';
  text: string;
}

export function tokenizeCode(raw: string, lang: string): CodeToken[] {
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
    pos = tokenRe.lastIndex;
  }
  if (pos < raw.length) out.push({ kind: 'plain', text: raw.slice(pos) });
  return out;
}
