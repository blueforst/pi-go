import {
  ArrowsInSimple, ArrowsOutSimple, ChartBar, Check, FolderOpen, Gauge, GitBranch,
  GitDiff, ListBullets, Path, PuzzlePiece, SlidersHorizontal, SquaresFour, X, type Icon
} from '@phosphor-icons/react';
import { Collapse } from '../ui/Collapse';

export const builtinTabs = [
  { id: 'trajectory', label: '轨迹', icon: Path },
  { id: 'context', label: '上下文', icon: Gauge },
  { id: 'changes', label: '改动', icon: GitDiff },
  { id: 'files', label: '文件', icon: FolderOpen },
  { id: 'tree', label: '分支', icon: GitBranch },
  { id: 'usage', label: '用量', icon: ChartBar }
];

type View = 'overview' | 'detail';
interface HeaderProps {
  view: View;
  editing: boolean;
  expanded: boolean;
  phone: boolean;
  tabs: Array<{ id: string; label: string; icon?: Icon }>;
  selected: string;
  onView: (view: View) => void;
  onSelect: (id: string) => void;
  onEdit: (editing: boolean) => void;
  onExpand: (expanded: boolean) => void;
  onClose: () => void;
}

export function InspectorHeader({
  view, editing, expanded, phone, tabs, selected, onView, onSelect, onEdit, onExpand, onClose
}: HeaderProps) {
  return (
    <header className="shrink-0">
      <div className="inspector-toolbar">
        {editing ? (
          <h2 className="flex items-center gap-2 text-[14px] font-semibold min-w-0">
            <SlidersHorizontal size={17} /><span className="truncate">自定义概览</span>
          </h2>
        ) : (
          <nav aria-label="右侧栏视图" className="inspector-switch">
            <button type="button" aria-pressed={view === 'overview'} onClick={() => onView('overview')}>
              <SquaresFour size={17} />概览
            </button>
            <button type="button" aria-pressed={view === 'detail'} onClick={() => onView('detail')}>
              <ListBullets size={17} />对话详情
            </button>
          </nav>
        )}
        <div className="inspector-tools">
          {view === 'overview' && (editing ? (
            <button type="button" className="dsh-key-btn" data-active="true" title="完成自定义" onClick={() => onEdit(false)}>
              <Check size={14} weight="bold" />完成
            </button>
          ) : (
            <button type="button" className="dsh-key-btn" title="自定义概览组件" aria-label="自定义概览组件" onClick={() => onEdit(true)}>
              <SlidersHorizontal size={18} />
            </button>
          ))}
          {!phone && (
            <button type="button" className="dsh-key-btn" onClick={() => onExpand(!expanded)}
              title={expanded ? '还原宽度' : '宽幅展开'} aria-label="宽幅展开" aria-pressed={expanded}>
              {expanded ? <ArrowsInSimple size={17} /> : <ArrowsOutSimple size={17} />}
            </button>
          )}
          <button type="button" className="dsh-key-btn" title="收起右侧栏" aria-label="收起右侧栏" onClick={onClose}>
            <X size={17} />
          </button>
        </div>
      </div>
      <Collapse open={view === 'detail'} className="shrink-0">
        {tabs.length > 0 && (
          <nav aria-label="对话详情分类" className="inspector-tabs">
            {tabs.map(({ id, label, icon: Icon = PuzzlePiece }) => (
              <button type="button" key={id} title={label} aria-pressed={id === selected} onClick={() => onSelect(id)}>
                <Icon size={17} aria-hidden />
                <span className="truncate">{label}</span>
              </button>
            ))}
          </nav>
        )}
      </Collapse>
    </header>
  );
}
