import React, { useEffect, useState } from 'react';
import { ArrowClockwise, ArrowLeft, CaretRight, FileCode, FolderSimple, MagnifyingGlass } from '@phosphor-icons/react';
import type { WorkspaceFileListing, WorkspaceFileReadResult } from '@pi-go/protocol';
import { formatBytes } from '../../lib/format';
import { FilePreview } from './FilePreview';
import { useAppFields } from '../../store/useAppFields';
import { PageNav } from './PreviewPages';
import { useHostRequest } from '../useHostRequest';
import type { WorkspaceViewProps } from './workspace';

const pageSize = 120;

export function WorkspaceFiles({ hostId, workspace }: WorkspaceViewProps) {
  const { data, loading: filesLoading, error: filesError, run: list, reset } = useHostRequest<WorkspaceFileListing>(hostId);
  const { data: previewFile, loading: previewLoading, run: preview, reset: closePreview } = useHostRequest<WorkspaceFileReadResult>(hostId);
  const [location, setLocation] = useState({ subPath: '', query: '', offset: 0, debounce: false });
  const { showToast } = useAppFields('showToast');
  const workspaceId = workspace?.id;
  const isConnected = Boolean(hostId && workspaceId);
  const { subPath: fileDir, query: fileSearch } = location;
  const segments = fileDir ? fileDir.split('/') : [];

  function loadFiles(subPath: string, query = '', offset = 0, debounce = false) {
    closePreview();
    reset();
    setLocation({ subPath, query, offset, debounce });
  }

  useEffect(() => {
    if (!workspaceId) return;
    const { subPath, query, offset, debounce } = location;
    const load = () => { void list({ method: 'workspaces.files', params: { workspaceId, subPath, query, offset, limit: pageSize } }); };
    if (!debounce) return load();
    const timer = window.setTimeout(load, 160);
    return () => window.clearTimeout(timer);
  }, [location, workspaceId, list]);

  function openFilePreview(relativePath: string) {
    if (!workspaceId) return;
    return preview({ method: 'workspaces.readFile', params: { workspaceId, relativePath } },
      undefined, error => showToast(`读取文件失败：${error}`));
  }

  if (previewFile) return <FilePreview previewFile={previewFile} closePreview={closePreview} />;

  // Older Hosts return all files. Keep filtering and pagination functional during upgrades.
  const q = fileSearch.trim().toLowerCase();
  const entries = data?.entries ?? [];
  const filtered = data?.totalEntries === undefined && q ? entries.filter(e => e.name.toLowerCase().includes(q)) : entries;
  const offset = data?.offset ?? location.offset;
  const total = data?.totalEntries ?? filtered.length;
  const visibleEntries = data?.totalEntries === undefined ? filtered.slice(offset, offset + pageSize) : filtered;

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
            onClick={() => loadFiles(fileDir, fileSearch, offset)}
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
              onChange={e => loadFiles(fileDir, e.target.value, 0, true)}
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
      ) : filesError && !data ? null : !data || filesLoading || previewLoading ? (
        <div className="dsh-glass-card rounded-[14px] px-4 py-5 flex items-center justify-center gap-1.5 text-xs dsh-text-ter">
          <span className="quiet-arc" />
          <span>{previewLoading ? '正在加载文件内容…' : '正在加载目录…'}</span>
        </div>
      ) : (
        <div className="dsh-glass-card rounded-[14px] overflow-hidden">
          <PageNav label="目录文件" total={total} offset={offset} limit={pageSize}
            onChange={next => loadFiles(fileDir, fileSearch, next)} />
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
                  disabled={ent.unavailable}
                  title={ent.unavailable ? '链接目标不可用或超出工作区' : ent.name}
                  onClick={() => {
                    if (ent.isDir) {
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
                  {ent.unavailable ? (
                    <span className="text-[11px] dsh-text-ter shrink-0">不可用</span>
                  ) : ent.isDir ? (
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
