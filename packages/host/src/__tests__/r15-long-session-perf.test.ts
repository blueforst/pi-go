import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ReadOnlySessionIndexer } from '../jsonl-indexer.js';
import { EventRingBuffer } from '../ring-buffer.js';

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('R15: Long-session host pagination, caching, tool compaction, and O(1) ring buffer', () => {
  it('paginates a 120-turn JSONL session on turn boundaries, compacts huge tool payloads, and caches tree/summaries', () => {
    const root = makeTempDir('pigo-r15-');
    const sessDir = path.join(root, 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    const sessionId = 'long-sess-120';
    const cwd = path.join(root, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
    const filePath = path.join(sessDir, `${sessionId}.jsonl`);

    const lines: string[] = [
      JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd })
    ];
    const hugeToolDump = 'X'.repeat(50_000);
    const hugeWriteContent = 'W'.repeat(40_000);

    for (let t = 1; t <= 120; t++) {
      if (t === 45 || t === 95) {
        lines.push(JSON.stringify({ type: 'compaction', id: `cmp-${t}`, timestamp: new Date().toISOString() }));
      }
      lines.push(
        JSON.stringify({
          type: 'message',
          id: `u-${t}`,
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: `Turn ${t} prompt` }
        })
      );
      lines.push(
        JSON.stringify({
          type: 'message',
          id: `a-call-${t}`,
          parentId: `u-${t}`,
          timestamp: new Date().toISOString(),
          message: {
            role: 'assistant',
            content: [
              {
                type: 'toolCall',
                id: `call-${t}`,
                name: 'write',
                arguments: { path: `src/file-${t}.ts`, content: t === 120 ? hugeWriteContent : 'small' }
              }
            ]
          }
        })
      );
      lines.push(
        JSON.stringify({
          type: 'message',
          id: `tr-${t}`,
          parentId: `a-call-${t}`,
          timestamp: new Date().toISOString(),
          message: {
            role: 'toolResult',
            toolCallId: `call-${t}`,
            toolName: 'write',
            content: [{ type: 'text', text: t === 120 ? hugeToolDump : `ok-${t}` }]
          }
        })
      );
      lines.push(
        JSON.stringify({
          type: 'message',
          id: `a-reply-${t}`,
          parentId: `tr-${t}`,
          timestamp: new Date().toISOString(),
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `Reply ${t}` }],
            usage: { input: 100, output: 20, totalTokens: 120 }
          }
        })
      );
    }
    fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');

    const indexer = new ReadOnlySessionIndexer(sessDir);

    // 1. Initial tail page (40 turns) with tool compaction
    const page1 = indexer.readSessionPage(sessionId, { tailTurns: 40, compactToolResults: true });
    expect(page1.totalTurns).toBe(120);
    expect(page1.totalCompactions).toBe(2);
    expect(page1.hasMore).toBe(true);
    expect(page1.startEntryIndex).toBeGreaterThan(0);

    const p1Users = page1.entries
      .filter((e) => e.type === 'message' && e.message?.role === 'user')
      .map((e) => e.message?.content);
    expect(p1Users).toHaveLength(40);
    expect(p1Users[0]).toBe('Turn 81 prompt');
    expect(p1Users[39]).toBe('Turn 120 prompt');

    // Verify giant toolResult & toolCall argument payloads were compacted
    const lastToolRes = page1.entries.find((e) => e.id === 'tr-120');
    const trParts = lastToolRes?.message?.content as Array<{ text?: string }>;
    expect(trParts[0]!.text!.length).toBeLessThan(3000);
    expect(trParts[0]!.text).toContain('truncated');

    const lastToolCall = page1.entries.find((e) => e.id === 'a-call-120');
    const tcParts = lastToolCall?.message?.content as Array<{ arguments?: { path?: string; content?: string } }>;
    expect(tcParts[0]!.arguments!.path).toBe('src/file-120.ts');
    expect(tcParts[0]!.arguments!.content!.length).toBeLessThan(3000);

    // 2. Second page (turns 41..80)
    const page2 = indexer.readSessionPage(sessionId, {
      tailTurns: 40,
      beforeEntryIndex: page1.startEntryIndex,
      compactToolResults: true
    });
    expect(page2.hasMore).toBe(true);
    const p2Users = page2.entries
      .filter((e) => e.type === 'message' && e.message?.role === 'user')
      .map((e) => e.message?.content);
    expect(p2Users).toHaveLength(40);
    expect(p2Users[0]).toBe('Turn 41 prompt');
    expect(p2Users[39]).toBe('Turn 80 prompt');

    // 3. Third page (turns 1..40, reaches start)
    const page3 = indexer.readSessionPage(sessionId, {
      tailTurns: 40,
      beforeEntryIndex: page2.startEntryIndex,
      compactToolResults: true
    });
    expect(page3.hasMore).toBe(false);
    expect(page3.startEntryIndex).toBe(0);
    const p3Users = page3.entries
      .filter((e) => e.type === 'message' && e.message?.role === 'user')
      .map((e) => e.message?.content);
    expect(p3Users).toHaveLength(40);
    expect(p3Users[0]).toBe('Turn 1 prompt');
    expect(p3Users[39]).toBe('Turn 40 prompt');

    // 4. buildSessionTree caps nodes at 400 while preserving full usage totals across all 120 turns
    const tree1 = indexer.buildSessionTree(sessionId);
    expect(tree1.truncated).toBe(true);
    expect(tree1.nodes).toHaveLength(400);
    expect(tree1.totalNodes).toBeGreaterThan(400);
    expect(tree1.usage.turnCount).toBe(120);
    expect(tree1.usage.totalTokens).toBe(120 * 120);

    // Second call hits cache and returns identical reference
    const tree2 = indexer.buildSessionTree(sessionId);
    expect(tree2).toBe(tree1);

    // 5. listSessions caches summary and refreshes after appendSessionName
    const ws = [{ id: 'w1', name: 'ws', path: cwd, createdAt: new Date().toISOString() }];
    const s1 = indexer.listSessions(ws, new Set());
    expect(s1).toHaveLength(1);
    expect(s1[0]!.title).toBe('Turn 1 prompt');

    indexer.appendSessionName(sessionId, 'Renamed Long Session');
    const s2 = indexer.listSessions(ws, new Set());
    expect(s2[0]!.title).toBe('Renamed Long Session');
  });

  it('O(1) circular EventRingBuffer handles wrap-around, edge delta replay, and overflow fallback cleanly', () => {
    const ring = new EventRingBuffer(64, 0, 'stream-a');
    for (let i = 1; i <= 500; i++) {
      ring.push({ i });
    }
    expect(ring.maxSeq).toBe(500);
    expect(ring.minSeq).toBe(437);

    // Exact edge replay (lastSeq = minSeq - 1 = 436) returns all 64 buffered items
    const edge = ring.replaySince(436);
    expect(edge.mode).toBe('delta');
    if (edge.mode === 'delta') {
      expect(edge.events).toHaveLength(64);
      expect(edge.events[0]!.seq).toBe(437);
      expect(edge.events[63]!.seq).toBe(500);
    }

    // Partial tail replay returns only the last 5 events
    const tail = ring.replaySince(495);
    expect(tail.mode).toBe('delta');
    if (tail.mode === 'delta') {
      expect(tail.events.map((e) => e.seq)).toEqual([496, 497, 498, 499, 500]);
    }

    // Overflow before minSeq - 1 falls back to snapshot
    const overflow = ring.replaySince(435);
    expect(overflow.mode).toBe('snapshot');
  });
});
