import React, { useEffect, useState } from 'react';
import { ArrowLeft, CaretRight, FileCode, FolderOpen, FolderSimple } from '@phosphor-icons/react';
import type { WorkspaceFileListing, WorkspaceFileReadResult } from '@pi-go/protocol';
import { formatBytes } from '../../lib/format';
import { directoryPage } from '../../lib/directoryPage';
import { WorkspaceToolbar } from './WorkspaceToolbar';
import { FilePreview } from './FilePreview';
import { useAppFields } from '../../store/useAppFields';
import { ListFilter } from '../ui/ListFilter';
import { PageNav } from '../ui/PageNav';
import { useHostRequest } from '../useHostRequest';
import type { WorkspaceViewProps } from './workspace';

const pageSize = 120;
type Location = { subPath: string; query: string; offset: number; debounce: boolean; snapshotId?: string };

export function WorkspaceFiles({ hostId, workspace }: WorkspaceViewProps) {
  const { data, loading: filesLoading, error: filesError, run: list, reset } = useHostRequest<WorkspaceFileListing>(hostId);
  const { data: previewFile, loading: previewLoading, run: preview, reset: closePreview } = useHostRequest<WorkspaceFileReadResult>(hostId);
  const [location, setLocation] = useState<Location>({ subPath: '', query: '', offset: 0, debounce: false });
  const { showToast } = useAppFields('showToast');
  const workspaceId = workspace?.id;
  const isConnected = Boolean(hostId && workspaceId);
  const { subPath: fileDir, query: fileSearch } = location;
  const segments = fileDir ? fileDir.split('/') : [];

  function loadFiles(subPath: string, query = '', offset = 0, mode?: 'filter' | 'page') {
    closePreview();
    reset();
    // Retain the token across consecutive keystrokes while data is reset.
    const snapshotId = mode ? (data ? data.snapshotId : location.snapshotId) : undefined;
    setLocation({ subPath, query, offset, debounce: mode === 'filter', snapshotId });
  }

  useEffect(() => {
    if (!workspaceId) return;
    const { subPath, query, offset, debounce, snapshotId } = location;
    const load = () => {
      void list({ method: 'workspaces.files', params: { workspaceId, subPath, query, offset, limit: pageSize, snapshotId } });
    };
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

  const { items: visibleEntries, offset, total } = directoryPage(
    data?.entries ?? [], data ?? undefined, fileSearch, location.offset, pageSize
  );

  return (
    <div className="space-y-2.5">
      <div className="space-y-2">
        <WorkspaceToolbar icon={FolderOpen} label="刷新目录" loading={filesLoading} disabled={!isConnected}
          onRefresh={() => loadFiles(fileDir, fileSearch, offset)}>
          <div className="flex items-center gap-1.5 min-w-0 overflow-x-auto quiet-scroll">
            <button
              type="button"
              onClick={() => void loadFiles('')}
              className="hover:underline shrink-0" title={workspace?.path}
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
                    className="font-mono font-medium hover:underline truncate shrink-0 max-w-[150px]" title={target}
                  >
                    {seg}
                  </button>
                </React.Fragment>
              );
            })}
          </div>
        </WorkspaceToolbar>
        {isConnected && workspace && (
          <ListFilter label="过滤当前目录文件" maxLength={512} value={fileSearch}
            onChange={query => loadFiles(fileDir, query, 0, 'filter')} />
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
        <div className="inspector-list">
          <PageNav label="目录文件" total={total} offset={offset} limit={pageSize}
            onChange={next => loadFiles(fileDir, fileSearch, next, 'page')} />
          {fileDir && (
            <>
              <button
                type="button"
                onClick={() => {
                  const parent = segments.slice(0, -1).join('/');
                  void loadFiles(parent);
                }}
                className="inspector-file-row" title="返回上级目录"
              >
                <ArrowLeft size={13} />
                <span className="flex-1 dsh-text-sec">上一级</span>
              </button>
              <div className="dsh-hair-t" />
            </>
          )}
          {visibleEntries.length === 0 ? (
            <div className="p-3.5 text-center text-xs dsh-text-ter">
              {fileSearch.trim() ? `未找到匹配「${fileSearch}」的文件` : '当前目录为空'}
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
                  className="inspector-file-row"
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    {ent.isDir ? (
                      <FolderSimple size={17} className="text-[var(--dsh-accent)] shrink-0" weight="duotone" />
                    ) : (
                      <FileCode size={16} className="dsh-text-sec shrink-0" />
                    )}
                    <span className="font-mono truncate">{ent.name}</span>
                  </div>
                  {ent.unavailable ? (
                    <span className="text-[11px] dsh-text-ter shrink-0">不可用</span>
                  ) : ent.isDir ? (
                    <CaretRight size={13} className="dsh-text-ter shrink-0" />
                  ) : (
                    <span className="text-[11.5px] dsh-text-sec tabular shrink-0">{formatBytes(ent.size)}</span>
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
