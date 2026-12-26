import { useAppStore } from '../store/useAppStore';
import { deferredView } from './deferredView';

const Settings = deferredView(
  '设置',
  async () => (await import('./SettingsPane')).SettingsPane,
  <button type="button" className="dsh-glass-pill rounded-full px-4 py-2 pressable" onClick={() => useAppStore.getState().closeSettings()}>
    返回对话
  </button>
);

export function SettingsView() {
  const hostId = useAppStore(s => s.activeHostId);
  // Retain drafts across a reconnect, never carry credentials to another Host.
  return <Settings key={hostId} />;
}
