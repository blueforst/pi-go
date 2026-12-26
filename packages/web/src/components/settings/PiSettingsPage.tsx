import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { desktopSearchPort } from '../../lib/localSearch';
import { InstallationProgress } from './RuntimeDependencies';
import { useEffect } from 'react';
import { useAppStore } from '../../store/useAppStore';
import { PiSettingsSubpage } from '../PiSettingsSubpage';
import { type SettingsSaveListener } from '../settingsSave';

export function PiSettingsPage({ onSaveState }: { onSaveState: SettingsSaveListener }) {
  const {
    piSettings, piSettingsLoading, piSettingsSaving, fetchPiSettings, updateGlobalPiSettings,
    updateHostPiOverride, connectedHostId, setActiveSheet
  } = useAppFields(
    'piSettings', 'piSettingsLoading', 'piSettingsSaving', 'fetchPiSettings',
    'updateGlobalPiSettings', 'updateHostPiOverride', 'connectedHostId', 'setActiveSheet'
  );
  const host = useHostInfo();
  const { desktopEnv, desktopRuntimeTask, desktopInstallProgress, desktopInstallCancel, repairDesktopDependencies } =
    useAppFields('desktopEnv', 'desktopRuntimeTask', 'desktopInstallProgress', 'desktopInstallCancel', 'repairDesktopDependencies');
  const local = connectedHostId && desktopSearchPort(desktopEnv, host?.relayUrl || '');
  const profile = piSettings?.effective;
  const missing = desktopEnv?.searchTools?.filter(tool =>
    !tool.version && profile?.toolsEnabled && profile.enabledTools.includes(tool.name === 'rg' ? 'grep' : 'find'));
  const status = desktopRuntimeTask === 'search'
    ? <InstallationProgress progress={desktopInstallProgress} onCancel={desktopInstallCancel} />
    : missing?.length ? (
      <div className="flex items-center gap-3 justify-between text-xs dsh-text-sec">
        <span role="status">
          本机 {missing.map(t => t.name).join('、')} 不可用。
          {missing.some(t => t.agentOverride) ? '请检查 Pi 用户目录中的 bin 文件。' : '可在「本机 Host 与 Pi 内核」查看详情。'}
        </span>
        {missing.some(t => !t.agentOverride) && (
          <button type="button" disabled={!!desktopRuntimeTask} className="shrink-0 dsh-key-btn px-2 py-1.5"
            onClick={() => void repairDesktopDependencies('search')}>补齐搜索工具</button>
        )}
      </div>
    ) : null;

  useEffect(() => {
    if (connectedHostId) void fetchPiSettings({ silent: Boolean(useAppStore.getState().piSettings) });
  }, [connectedHostId, fetchPiSettings]);

  return (
    <PiSettingsSubpage
      localSearch={local ? { status } : undefined}
      hostName={host?.name || piSettings?.hostName || '宿主机'}
      connected={Boolean(connectedHostId)}
      piSettings={piSettings}
      loading={piSettingsLoading}
      saving={piSettingsSaving || (!!local && !!desktopRuntimeTask)}
      onRefresh={() => void fetchPiSettings()}
      onConnectHost={() => setActiveSheet('pair')}
      onSaveGlobal={updateGlobalPiSettings}
      onSaveHostOverride={updateHostPiOverride}
      onHeaderSaveStateChange={onSaveState}
    />
  );
}
