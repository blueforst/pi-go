import { ArrowLeft, Check, Copy } from '@phosphor-icons/react';
import type { WorkspaceFileReadResult } from '@pi-go/protocol';
import { formatBytes } from '../../lib/format';
import { tokenizeCode } from '../../lib/markdown';
import { useCopyFeedback } from '../useCopyFeedback';
import { PagedLines } from './PreviewPages';

function inferLang(filePath: string): string {
  const ext = filePath.split('.').pop()?.toLowerCase() || '';
  const map: Record<string, string> = {
    ts: 'ts',
    tsx: 'tsx',
    js: 'js',
    jsx: 'jsx',
    mjs: 'js',
    cjs: 'js',
    json: 'json',
    py: 'python',
    rs: 'rust',
    go: 'go',
    sh: 'bash',
    bash: 'bash',
    yml: 'yaml',
    yaml: 'yaml',
    css: 'css',
    html: 'html',
    md: 'markdown'
  };
  return map[ext] || '';
}

function CodePreview({ content, filePath }: { content: string; filePath: string }) {
  const lang = inferLang(filePath);
  // Bound highlighting work for minified sources and dense numeric data.
  const highlight = content.length < 48 * 1024;
  return (
    <PagedLines content={content}>
      {(line, idx) => {
        const tokens = highlight && line.length <= 2000 ? tokenizeCode(line, lang) : [];
        return (
          <div key={idx} className="px-2.5 flex gap-2 whitespace-pre">
            <span className="min-w-[6ch] text-right shrink-0 select-none dsh-text-ter opacity-55 tabular">{idx + 1}</span>
            <span className="flex-1 min-w-0">
              {tokens.length === 0 || tokens.length > 160 ? line || ' ' : tokens.map((tok, ti) => (
                <span key={ti} className={tok.kind === 'plain' ? undefined : `tok-${tok.kind}`}>{tok.text}</span>
              ))}
            </span>
          </div>
        );
      }}
    </PagedLines>
  );
}

export function FilePreview({ previewFile, closePreview }: {
  previewFile: WorkspaceFileReadResult; closePreview: () => void;
}) {
  const { copiedKey, copyText } = useCopyFeedback();
  return (
    <div className="space-y-2">
      <div className="dsh-glass-card rounded-[14px] p-2.5 flex items-center justify-between gap-1.5 text-xs">
        <button
          type="button"
          onClick={closePreview}
          className="inline-flex items-center gap-1.5 font-medium pressable shrink-0"
        >
          <ArrowLeft size={14} />
          <span>返回</span>
        </button>
        <div className="min-w-0 flex-1 text-center">
          <div className="font-mono font-medium truncate">{previewFile.relativePath.split('/').at(-1)}</div>
          <div className="text-[10.5px] dsh-text-ter tabular">
            {previewFile.binary ? '二进制文件' : `${previewFile.lineCount} 行 · ${formatBytes(previewFile.size)}`}
            {previewFile.truncated ? ' · 仅预览前 128 KiB' : ''}
          </div>
        </div>
        {!previewFile.binary && (
          <button
            type="button"
            onClick={() => copyText(previewFile.relativePath, previewFile.content)}
            className="w-8 h-8 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)] shrink-0"
            title={previewFile.truncated ? '复制预览内容' : '复制文件内容'}
          >
            {copiedKey === previewFile.relativePath ? <Check size={14} style={{ color: 'var(--dsh-ok)' }} /> : <Copy size={14} />}
          </button>
        )}
      </div>

      <div className="dsh-glass-card rounded-[14px] overflow-hidden">
        {previewFile.binary ? (
          <div className="p-3.5 text-center text-xs dsh-text-ter">
            不支持预览二进制文件（{formatBytes(previewFile.size)}）
          </div>
        ) : (
          <CodePreview content={previewFile.content} filePath={previewFile.relativePath} />
        )}
      </div>
    </div>
  );
}
