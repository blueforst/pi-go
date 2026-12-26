import React, { useCallback, useEffect, useState } from 'react';
import { ArrowClockwise, ArrowLeft, CaretRight, Check, Copy, FileCode, FolderSimple, MagnifyingGlass } from '@phosphor-icons/react';
import type { WorkspaceFileEntry, WorkspaceFileReadResult } from '@pi-go/protocol';
import { formatBytes } from '../../lib/format';
import { tokenizeCode } from '../../lib/markdown';
import { useAppFields } from '../../store/useAppFields';
import { useCopyFeedback } from '../useCopyFeedback';
import { useInspectorRequest } from './useInspectorRequest';
import { splitFilePath, type WorkspaceViewProps } from './workspace';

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
  const lines = content.split('\n');
  return (
    <div
      className="overflow-x-auto quiet-scroll font-mono text-[11.5px] leading-[1.6] py-1.5 select-text"
      style={{ background: 'var(--dsh-code-bg)' }}
    >
      {lines.map((line, idx) => {
        const tokens = tokenizeCode(line, lang);
        return (
          <div key={idx} className="px-2.5 flex gap-2 whitespace-pre">
            <span className="w-7 text-right shrink-0 select-none dsh-text-ter opacity-55 tabular">{idx + 1}</span>
            <span className="flex-1 min-w-0">
              {tokens.length === 0
                ? ' '
                : tokens.map((tok, ti) => (
                    <span key={ti} className={tok.kind === 'plain' ? undefined : `tok-${tok.kind}`}>
                      {tok.text}
                    </span>
                  ))}
            </span>
          </div>
        );
      })}
    </div>
  );
}

interface Directory {
  relativePath: string;
  entries: WorkspaceFileEntry[];
}

export function WorkspaceFiles({ hostId, workspace }: WorkspaceViewProps) {
  const { data, loading: filesLoading, error: filesError, run: list } = useInspectorRequest<Directory>(hostId);
  const { data: previewFile, loading: previewLoading, run: preview, reset: closePreview } = useInspectorRequest<WorkspaceFileReadResult>(hostId);
  const [fileSearch, setFileSearch] = useState('');
  const { copiedKey, copyText } = useCopyFeedback();
  const { showToast } = useAppFields('showToast');
  const workspaceId = workspace?.id;
  const isConnected = Boolean(hostId && workspaceId);
  const fileEntries = data?.entries ?? [];
  const fileDir = data?.relativePath || '';

  const loadFiles = useCallback((subPath: string) => {
    if (!workspaceId) return;
    closePreview();
    return list({ method: 'workspaces.files', params: { workspaceId, subPath } });
  }, [workspaceId, list, closePreview]);

  function openFilePreview(relativePath: string) {
    if (!workspaceId) return;
    return preview({ method: 'workspaces.readFile', params: { workspaceId, relativePath } },
      undefined, error => showToast(`读取文件失败：${error}`));
  }

  useEffect(() => { void loadFiles(''); }, [loadFiles]);

  const q = fileSearch.trim().toLowerCase();
  const visibleEntries = q
    ? fileEntries.filter((e) => e.name.toLowerCase().includes(q))
    : fileEntries;
  const segments = fileDir ? fileDir.split('/') : [];

  if (previewFile) {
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
            <div className="font-mono font-medium truncate">{splitFilePath(previewFile.relativePath).name}</div>
            <div className="text-[10.5px] dsh-text-ter tabular">
              {previewFile.binary ? '二进制文件' : `${previewFile.lineCount} 行 · ${formatBytes(previewFile.size)}`}
              {previewFile.truncated ? ' · 已截断前 128KB' : ''}
            </div>
          </div>
          {!previewFile.binary && (
            <button
              type="button"
              onClick={() => copyText('file-preview', previewFile.content)}
              className="w-8 h-8 rounded-full flex items-center justify-center pressable hover:bg-[var(--dsh-pill-bg)] shrink-0"
              title="复制文件内容"
            >
              {copiedKey === 'file-preview' ? <Check size={14} style={{ color: 'var(--dsh-ok)' }} /> : <Copy size={14} />}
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

  return (
    <div className="space-y-2.5">
      <div className="space-y-2">
        <div className="px-1.5 flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1 min-w-0 overflow-x-auto quiet-scroll text-[11.5px]">
            <button
              type="button"
              onClick={() => void loadFiles('')}
              className="font-medium dsh-text-sec hover:text-[var(--dsh-text)] shrink-0 transition-colors"
            >
              {workspace?.name || '工作区'}
            </button>
            {segments.map((seg, i) => {
              const target = segments.slice(0, i + 1).join('/');
              return (
                <React.Fragment key={target}>
                  <span className="dsh-text-ter">/</span>
                  <button
                    type="button"
                    onClick={() => void loadFiles(target)}
                    className="font-mono hover:underline truncate max-w-[110px]"
                  >
                    {seg}
                  </button>
                </React.Fragment>
              );
            })}
          </div>
          <button
            type="button"
            disabled={!isConnected || filesLoading}
            onClick={() => void loadFiles(fileDir)}
            className="dsh-key-btn w-7 h-7 flex items-center justify-center shrink-0 disabled:opacity-50"
            title="刷新目录"
          >
            <ArrowClockwise size={13} className={filesLoading ? 'animate-spin' : ''} />
          </button>
        </div>
        {isConnected && workspace && (
          <div className="flex items-center gap-1.5 px-3 h-[34px] rounded-full" style={{ background: 'var(--dsh-pill-bg)' }}>
            <MagnifyingGlass size={13} className="dsh-text-ter shrink-0" />
            <input
              type="text"
              value={fileSearch}
              onChange={(e) => setFileSearch(e.target.value)}
              placeholder="过滤当前目录文件…"
              className="w-full bg-transparent text-xs focus:outline-none placeholder:text-[var(--dsh-text-tertiary)]"
            />
          </div>
        )}
      </div>

      {filesError && (
        <div
          className="rounded-[14px] px-3 py-2 text-xs"
          style={{ background: 'color-mix(in srgb, var(--dsh-err) 11%, transparent)', color: 'var(--dsh-err)' }}
        >
          读取目录失败：{filesError}
        </div>
      )}

      {!isConnected || !workspace ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 text-center text-xs dsh-text-ter">
          连接宿主机并绑定工作区后可浏览文件并预览代码
        </div>
      ) : filesLoading || previewLoading ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 flex items-center justify-center gap-1.5 text-xs dsh-text-ter">
          <span className="quiet-arc" />
          <span>{previewLoading ? '正在加载文件内容…' : '正在加载目录…'}</span>
        </div>
      ) : (
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          {fileDir && (
            <>
              <button
                type="button"
                onClick={() => {
                  const parent = segments.slice(0, -1).join('/');
                  void loadFiles(parent);
                }}
                className="w-full px-2.5 h-8 flex items-center gap-1.5 text-xs dsh-text-sec hover:bg-[var(--dsh-pill-bg)] transition-colors"
              >
                <ArrowLeft size={13} />
                <span className="font-mono">..</span>
              </button>
              <div className="dsh-hair-t" />
            </>
          )}
          {visibleEntries.length === 0 ? (
            <div className="p-3.5 text-center text-xs dsh-text-ter">
              {q ? `未找到匹配「${fileSearch}」的文件` : '当前目录为空'}
            </div>
          ) : (
            visibleEntries.map((ent, idx) => (
              <React.Fragment key={ent.relativePath}>
                {idx > 0 && <div className="dsh-hair-t mx-3.5" />}
                <button
                  type="button"
                  onClick={() => {
                    if (ent.isDir) {
                      setFileSearch('');
                      void loadFiles(ent.relativePath);
                    } else {
                      void openFilePreview(ent.relativePath);
                    }
                  }}
                  className="w-full px-2.5 h-8 flex items-center justify-between gap-1.5 text-left hover:bg-[var(--dsh-pill-bg)] transition-colors"
                >
                  <div className="flex items-center gap-1.5 min-w-0 flex-1">
                    {ent.isDir ? (
                      <FolderSimple size={15} className="dsh-text-sec shrink-0" weight="fill" />
                    ) : (
                      <FileCode size={15} className="dsh-text-ter shrink-0" />
                    )}
                    <span className="text-xs font-mono truncate">{ent.name}</span>
                  </div>
                  {ent.isDir ? (
                    <CaretRight size={13} className="dsh-text-ter shrink-0" />
                  ) : (
                    <span className="text-[10.5px] dsh-text-ter tabular shrink-0">{formatBytes(ent.size)}</span>
                  )}
                </button>
              </React.Fragment>
            ))
          )}
        </div>
      )}
    </div>
  );
}
