import { describe, expect, it } from 'vitest';
import { resolveAdaptiveLayout } from '../lib/layout';
import { parseMarkdownBlocks, tokenizeCode } from '../lib/markdown';

describe('@pi-go/web layout & markdown core', () => {
  it('defaults portrait tablet (820px) to 2 columns and never auto-pops left sidebar on medium screens', () => {
    const tablet = resolveAdaptiveLayout({
      width: 820,
      height: 1180,
      settingsOpen: false,
      leftPref: 'auto',
      rightOpen: true,
      rightExpanded: false,
      leftWidth: 284,
      rightWidth: 0,
      resizingSide: null
    });
    expect(tablet.tier).toBe('tablet');
    expect(tablet.leftMode).toBe('none');
    expect(tablet.rightIsDocked).toBe(true);
    expect(tablet.rightWidth).toBe(320);

    // Medium screen (1050px) opening Settings must keep left as 68px rail (no surprise popup!)
    const mediumSettings = resolveAdaptiveLayout({
      width: 1050,
      height: 800,
      settingsOpen: true,
      leftPref: 'auto',
      rightOpen: true,
      rightExpanded: false,
      leftWidth: 284,
      rightWidth: 0,
      resizingSide: null
    });
    expect(mediumSettings.leftMode).toBe('rail');

    // Wide desktop (1360px) defaults to 3 columns
    const wide = resolveAdaptiveLayout({
      width: 1360,
      height: 860,
      settingsOpen: false,
      leftPref: 'auto',
      rightOpen: true,
      rightExpanded: false,
      leftWidth: 284,
      rightWidth: 0,
      resizingSide: null
    });
    expect(wide.leftMode).toBe('sidebar');
    expect(wide.rightIsDocked).toBe(true);
    expect(wide.effectiveRightOpen).toBe(true);
  });

  it('parses adjacent heading + list + code + mermaid blocks cleanly without leaking raw markdown', () => {
    const blocks = parseMarkdownBlocks(`### 主要改动
- 第一条
- 第二条

\`\`\`ts
const mode = "snapshot";
\`\`\`

\`\`\`mermaid
flowchart LR
  A[Start] --> B[End]
\`\`\``);
    expect(blocks.map((b) => b.type)).toEqual(['heading', 'ul', 'code', 'code']);
    expect(blocks[3]).toMatchObject({ type: 'code', lang: 'mermaid' });

    const toks = tokenizeCode('const mode = "snapshot";', 'ts');
    expect(toks.some((t) => t.kind === 'str' && t.text === '"snapshot"')).toBe(true);
  });
});
