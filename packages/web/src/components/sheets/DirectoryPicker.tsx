import { isImeKey } from '../../lib/keyboard';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ArrowClockwise, ArrowUp, Check, FolderPlus, FolderSimple, X } from '@phosphor-icons/react';
import { workspaceName, workspacePathKey } from '../../lib/workspacePath';
import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { ListFilter } from '../ui/ListFilter';
import { PageNav } from '../ui/PageNav';
import { usePickerDirectories } from './usePickerDirectories';
import { SheetFrame, type SheetProps } from './SheetFrame';

export function DirectoryPicker({ closing, close }: SheetProps) {
  const {
    blankWsId, setBlankWsId, addWorkspaceToActiveHost, createHostDirectory, showToast, connectedHostId
  } = useAppFields(
    'blankWsId', 'setBlankWsId', 'addWorkspaceToActiveHost', 'createHostDirectory', 'showToast', 'connectedHostId'
  );
  const activeHost = useHostInfo();
  const hostWorkspaces = activeHost?.workspaces ?? [];
  const connected = !closing && Boolean(activeHost && connectedHostId === activeHost.id);
  const directory = usePickerDirectories(connected,
    (hostWorkspaces.find(w => w.id === blankWsId) ?? hostWorkspaces[0])?.path || '~');
  const { query, path: pickerPath, parent: pickerParent, loading: pickerLoading, error: pickerError,
    ready: canCreate, items: remoteDirs, open: setPickerPath } = directory;
  const [pickerName, setPickerName] = useState('');
  const [pickerBusy, setPickerBusy] = useState(false);
  const [creatingDir, setCreatingDir] = useState(false);
  const [newDirName, setNewDirName] = useState('');
  const operation = useRef(0);
  const existing = useMemo(() => new Map(hostWorkspaces.map(w => [workspacePathKey(w.path), w])), [hostWorkspaces]);
  const selectedPath = pickerPath.trim() ? workspacePathKey(pickerPath) : '';
  const matchedExistingWs = existing.get(selectedPath);

  useLayoutEffect(() => {
    setPickerBusy(false);
    return () => { operation.current++; };
  }, [connected, query]);

  const createRemoteSubdir = async () => {
    const clean = newDirName.trim();
    if (!clean || !canCreate || pickerBusy) return;
    const request = ++operation.current;
    setPickerBusy(true);
    try {
      const res = await createHostDirectory(pickerPath, clean);
      if (request !== operation.current || !res) return;
      setCreatingDir(false);
      setNewDirName('');
      if (res.path) setPickerPath(res.path);
      showToast(`已新建目录「${res.name || clean}」`);
    } finally {
      if (request === operation.current) setPickerBusy(false);
    }
  };

  return (
    <SheetFrame title="浏览宿主机目录" closing={closing} close={close}>
      <div className="flex items-center justify-between gap-2">
        <div className="min-w-0">
          <div className="text-[14px] font-semibold truncate">浏览宿主机目录</div>
          <div className="text-[11px] dsh-text-ter truncate">
            {activeHost ? `主机：${activeHost.name}` : '选择一个目录注册为工作区'}
          </div>
        </div>
        <button
          type="button"
          onClick={close}
          aria-label="关闭目录选择器"
          className="w-7 h-7 rounded-full flex items-center justify-center pressable shrink-0"
          style={{ background: 'var(--dsh-pill-bg)' }}
        >
          <X size={14} />
        </button>
      </div>

      {/* Existing workspaces quick-select strip */}
      {hostWorkspaces.length > 0 && (
        <div className="space-y-1">
          <div className="text-[10.5px] dsh-text-ter">已添加的工作区（点击直接选用）</div>
          <div className="flex flex-wrap gap-1">
            {hostWorkspaces.map((w) => {
              const isSelected = workspacePathKey(w.path) === selectedPath;
              return (
                <button
                  key={w.id}
                  type="button"
                  onClick={() => {
                    setBlankWsId(w.id);
                    close();
                    showToast(`已选中工作区「${w.name}」`);
                  }}
                  className="px-2.5 py-1 rounded-full text-[11.5px] font-medium pressable inline-flex items-center gap-1 max-w-full"
                  style={{
                    background: isSelected ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
                    color: isSelected ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
                  }}
                  title={w.path}
                >
                  <FolderSimple size={12} className="shrink-0" />
                  <span className="truncate max-w-[140px]">{w.name}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Path input + parent / mkdir controls */}
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          disabled={!pickerParent || pickerBusy || pickerLoading}
          onClick={() => pickerParent && setPickerPath(pickerParent)}
          className="w-8 h-8 rounded-xl flex items-center justify-center pressable shrink-0 disabled:opacity-40"
          style={{ background: 'var(--dsh-pill-bg)' }}
          title={pickerParent ? `返回上级：${pickerParent}` : '已在根目录'}
          aria-label="返回上级目录"
        >
          <ArrowUp size={14} />
        </button>
        <input
          value={pickerPath}
          aria-label="宿主机目录路径"
          title={pickerPath}
          disabled={pickerBusy}
          onChange={(e) => setPickerPath(e.target.value)}
          placeholder="/path/to/project"
          className="flex-1 min-w-0 rounded-xl px-3 py-2 text-xs font-mono focus:outline-none"
          style={{ background: 'var(--dsh-pill-bg)' }}
        />
        <button
          type="button"
          disabled={pickerBusy || pickerLoading || !connected || !query.trim()}
          onClick={directory.refresh}
          className="w-8 h-8 rounded-xl flex items-center justify-center pressable shrink-0 disabled:opacity-40"
          style={{ background: 'var(--dsh-pill-bg)' }}
          title="刷新文件夹"
          aria-label="刷新文件夹"
        >
          <ArrowClockwise size={14} />
        </button>
        <button
          type="button"
          disabled={!canCreate || pickerBusy}
          onClick={() => setCreatingDir((v) => !v)}
          className="w-8 h-8 rounded-xl flex items-center justify-center pressable shrink-0"
          style={{
            background: creatingDir ? 'var(--dsh-active-row)' : 'var(--dsh-pill-bg)',
            color: creatingDir ? 'var(--dsh-accent)' : 'var(--dsh-text-secondary)'
          }}
          title="在当前目录新建子文件夹"
          aria-label="新建子文件夹"
        >
          <FolderPlus size={15} />
        </button>
      </div>

      {/* Inline mkdir row */}
      {creatingDir && (
        <div className="flex items-center gap-1.5">
          <input
            value={newDirName}
            onChange={(e) => setNewDirName(e.target.value)}
            onKeyDown={(e) => {
              if (isImeKey(e.nativeEvent)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void createRemoteSubdir();
              } else if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                setCreatingDir(false);
              }
            }}
            placeholder="输入新文件夹名称…"
            className="flex-1 min-w-0 rounded-xl px-3 py-1.5 text-xs focus:outline-none"
            style={{ background: 'var(--dsh-pill-bg)' }}
          />
          <button
            type="button"
            disabled={!newDirName.trim() || !canCreate || pickerBusy}
            onClick={() => void createRemoteSubdir()}
            className="px-3 py-1.5 rounded-full dsh-accent-btn text-xs font-medium disabled:opacity-50"
          >
            创建
          </button>
        </div>
      )}

      {directory.searchable && (
        <ListFilter label="筛选当前目录的文件夹" value={directory.filter} maxLength={512}
          disabled={pickerBusy || !connected} onChange={directory.search} />
      )}
      <PageNav label="子文件夹" total={directory.total} offset={directory.offset} limit={directory.limit}
        onChange={directory.goToPage} disabled={pickerBusy} />
      <div
        key={JSON.stringify([query, directory.filter, directory.offset])}
        className="rounded-xl p-1 max-h-48 overflow-y-auto quiet-scroll space-y-0.5"
        style={{ background: 'color-mix(in srgb, var(--dsh-pill-bg) 55%, transparent)' }}
      >
        {pickerLoading ? (
          <div className="py-5 text-center text-xs dsh-text-ter">正在读取宿主机目录…</div>
        ) : pickerError ? (
          <div className="py-4 px-2 text-center text-xs" style={{ color: 'var(--dsh-err)' }}>
            {pickerError}
          </div>
        ) : remoteDirs.length === 0 ? (
          <div className="py-5 text-center text-xs dsh-text-ter">
            {directory.filter.trim() ? '没有匹配的文件夹' : '该目录下没有子文件夹'}
          </div>
        ) : (
          remoteDirs.map((d) => {
            const alreadyAdded = existing.has(workspacePathKey(d.path));
            return (
              <button
                key={d.path}
                type="button"
                disabled={pickerBusy}
                onClick={() => setPickerPath(d.path)}
                className="w-full text-left px-2.5 py-1.5 rounded-lg text-xs font-mono hover:bg-[var(--dsh-pill-bg)] flex items-center justify-between gap-2 pressable"
              >
                <span className="truncate flex items-center gap-1.5 min-w-0">
                  <FolderSimple size={13} className="shrink-0 dsh-text-ter" />
                  <span className="truncate">{d.name}</span>
                </span>
                {alreadyAdded && (
                  <span
                    className="px-1.5 py-0.5 rounded-full text-[10px] font-sans shrink-0"
                    style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
                  >
                    已添加
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>

      {/* Optional custom display name when adding a brand new workspace */}
      {matchedExistingWs ? (
        <div
          className="px-2.5 py-1.5 rounded-xl text-[11.5px] flex items-center gap-1.5"
          style={{ background: 'var(--dsh-active-row)', color: 'var(--dsh-accent)' }}
        >
          <Check size={13} weight="bold" className="shrink-0" />
          <span className="truncate">该目录已注册为工作区「{matchedExistingWs.name}」，不会重复添加</span>
        </div>
      ) : (
        <input
          value={pickerName}
          onChange={(e) => setPickerName(e.target.value)}
          placeholder={`显示名称（选填，默认：${workspaceName(pickerPath)}）`}
          className="w-full rounded-xl px-3 py-1.5 text-xs focus:outline-none"
          style={{ background: 'var(--dsh-pill-bg)' }}
        />
      )}

      <div className="flex justify-end gap-1.5">
        <button
          type="button"
          onClick={close}
          className="px-3 py-1.5 rounded-full text-xs dsh-text-sec pressable"
          style={{ background: 'var(--dsh-pill-bg)' }}
        >
          取消
        </button>
        <button
          type="button"
          disabled={!pickerPath.trim() || pickerBusy || (!matchedExistingWs && !canCreate)}
          onClick={async () => {
            if (matchedExistingWs) {
              setBlankWsId(matchedExistingWs.id);
              close();
              showToast(`已选中工作区「${matchedExistingWs.name}」`);
              return;
            }
            setPickerBusy(true);
            try {
              const fallbackName = workspaceName(pickerPath);
              await addWorkspaceToActiveHost(pickerName.trim() || fallbackName, pickerPath.trim());
            } finally {
              setPickerBusy(false);
            }
          }}
          className="px-3.5 py-1.5 rounded-full dsh-accent-btn text-xs font-semibold disabled:opacity-50"
        >
          {matchedExistingWs ? '选中此工作区' : '添加工作区'}
        </button>
      </div>
    </SheetFrame>
  );
}
