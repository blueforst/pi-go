import type { WorkspaceItem } from '../../store/types';

export interface WorkspaceViewProps {
  hostId: string | null;
  workspace: WorkspaceItem | null;
}

export function splitFilePath(path: string): { name: string; dir: string } {
  const index = path.lastIndexOf('/');
  return index < 0 ? { name: path, dir: '' } : { name: path.slice(index + 1), dir: path.slice(0, index) };
}
