import React, { memo, useMemo } from 'react';
import { Code, FileText, PencilSimple, TerminalWindow, WarningCircle } from '@phosphor-icons/react';
import type { ChatStep } from '../store/useAppStore';
import { tokenizeCode } from '../lib/markdown';
import { extractJsonStringField, langFromPath, parseStepDetail } from '../lib/toolSteps';

const MAX_PREVIEW_LINES = 160;

function clipLines(text: string): { text: string; clipped: number } {
  const lines = text.split('\n');
  if (lines.length <= MAX_PREVIEW_LINES) return { text, clipped: 0 };
  return { text: lines.slice(0, MAX_PREVIEW_LINES).join('\n'), clipped: lines.length - MAX_PREVIEW_LINES };
}

function Box({ icon, title, trailing, children }: { icon?: React.ReactNode; title: React.ReactNode; trailing?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="dsh-tool-box">
      <div className="dsh-tool-box-head">
        {icon}
        <span className="truncate min-w-0 flex-1">{title}</span>
        {trailing}
      </div>
      {children}
    </div>
  );
}

function Highlighted({ code, lang }: { code: string; lang: string }) {
  const tokens = useMemo(() => (code.length > 24_000 ? null : tokenizeCode(code, lang)), [code, lang]);
  if (!tokens) return <>{code}</>;
  return (
    <>
      {tokens.map((t, i) =>
        t.kind === 'plain' ? <React.Fragment key={i}>{t.text}</React.Fragment> : <span key={i} className={`tok-${t.kind}`}>{t.text}</span>
      )}
    </>
  );
}

function DiffView({ pairs }: { pairs: Array<{ oldText: string; newText: string }> }) {
  return (
    <pre className="dsh-tool-pre">
      {pairs.map((p, pi) => {
        const a = p.oldText ? p.oldText.split('\n') : [];
        const b = p.newText ? p.newText.split('\n') : [];
        // Trim shared leading / trailing lines so only the real change is highlighted.
        let s = 0;
        while (s < a.length && s < b.length && a[s] === b[s]) s++;
        let ea = a.length - 1;
        let eb = b.length - 1;
        while (ea >= s && eb >= s && a[ea] === b[eb]) {
          ea--;
          eb--;
        }
        const ctxBefore = a.slice(Math.max(0, s - 2), s);
        const ctxAfter = a.slice(ea + 1, ea + 3);
        return (
          <React.Fragment key={pi}>
            {pi > 0 && <span className="dsh-diff-line dsh-text-ter">⋯</span>}
            {ctxBefore.map((l, i) => (
              <span key={`b${i}`} className="dsh-diff-line dsh-text-ter">{`  ${l}`}</span>
            ))}
            {a.slice(s, ea + 1).map((l, i) => (
              <span key={`d${i}`} className="dsh-diff-line is-del">{l || ' '}</span>
            ))}
            {b.slice(s, eb + 1).map((l, i) => (
              <span key={`a${i}`} className="dsh-diff-line is-add">{l || ' '}</span>
            ))}
            {ctxAfter.map((l, i) => (
              <span key={`c${i}`} className="dsh-diff-line dsh-text-ter">{`  ${l}`}</span>
            ))}
          </React.Fragment>
        );
      })}
    </pre>
  );
}

/**
 * Structured rendering of a tool call: shell commands, file writes, edit diffs
 * and the tool output, instead of a raw (possibly truncated) JSON dump.
 */
export const ToolStepDetail = memo(function ToolStepDetail({ step }: { step: ChatStep }) {
  const parsed = useMemo(() => parseStepDetail(step.detail), [step.detail]);
  const { args, argsText, output } = parsed;
  const name = (step.toolName ?? '').toLowerCase();

  const str = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = args?.[k];
      if (typeof v === 'string') return v;
      if (!args && argsText) {
        const ex = extractJsonStringField(argsText, k);
        if (ex !== undefined) return ex;
      }
    }
    return undefined;
  };

  const path = str('path', 'file_path', 'filePath', 'file');
  const command = str('command', 'cmd');
  let body: React.ReactNode = null;

  if (command !== undefined && (step.kind === 'run' || name.includes('bash') || name.includes('shell'))) {
    body = (
      <Box icon={<TerminalWindow size={12} />} title="命令">
        <pre className="dsh-tool-pre">
          <span className="dsh-cmd-prompt">$</span>
          {command}
        </pre>
      </Box>
    );
  } else if (step.kind === 'edit' && name.includes('write')) {
    const content = str('content', 'text', 'contents') ?? '';
    const clip = clipLines(content);
    const lang = langFromPath(path);
    body = (
      <Box
        icon={<PencilSimple size={12} />}
        title={<span className="font-mono">{path ?? '写入文件'}</span>}
        trailing={<span className="font-mono">{lang}</span>}
      >
        <pre className="dsh-tool-pre">
          <Highlighted code={clip.text} lang={lang} />
          {clip.clipped > 0 && <span className="block dsh-text-ter mt-1">… 另有 {clip.clipped} 行</span>}
        </pre>
      </Box>
    );
  } else if (step.kind === 'edit') {
    const pairs: Array<{ oldText: string; newText: string }> = [];
    const edits = args?.edits;
    if (Array.isArray(edits)) {
      for (const e of edits) {
        if (!e || typeof e !== 'object') continue;
        const eo = e as Record<string, unknown>;
        const o = eo.oldText ?? eo.old_text ?? eo.old_string ?? eo.oldString;
        const n = eo.newText ?? eo.new_text ?? eo.new_string ?? eo.newString;
        pairs.push({ oldText: typeof o === 'string' ? o : '', newText: typeof n === 'string' ? n : '' });
      }
    }
    const oldText = str('oldText', 'old_text', 'old_string', 'oldString');
    const newText = str('newText', 'new_text', 'new_string', 'newString');
    if (oldText !== undefined || newText !== undefined) pairs.unshift({ oldText: oldText ?? '', newText: newText ?? '' });
    body = pairs.length > 0 ? (
      <Box icon={<PencilSimple size={12} />} title={<span className="font-mono">{path ?? '编辑文件'}</span>}>
        <DiffView pairs={pairs} />
      </Box>
    ) : null;
  } else if (step.kind === 'read' && path) {
    body = null; // the row label already shows the path; output below carries the content
  }

  if (!body && argsText.trim() && !(step.kind === 'read' && path)) {
    body = (
      <Box icon={<Code size={12} />} title="参数">
        <pre className="dsh-tool-pre is-output">{args ? JSON.stringify(args, null, 2) : argsText}</pre>
      </Box>
    );
  }

  const outClip = output ? clipLines(output) : null;
  return (
    <div className="dsh-tool-detail">
      {body}
      {outClip && (
        <Box
          icon={step.isError ? <WarningCircle size={12} style={{ color: 'var(--dsh-err)' }} /> : <FileText size={12} />}
          title={step.isError ? '错误输出' : '输出'}
        >
          <pre className={`dsh-tool-pre ${step.isError ? 'is-error' : 'is-output'}`}>
            {outClip.text}
            {outClip.clipped > 0 && <span className="block dsh-text-ter mt-1">… 另有 {outClip.clipped} 行</span>}
          </pre>
        </Box>
      )}
    </div>
  );
});
