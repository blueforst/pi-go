import { useAppFields, useHostInfo } from '../../store/useAppFields';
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

  useEffect(() => {
    if (connectedHostId) void fetchPiSettings({ silent: Boolean(useAppStore.getState().piSettings) });
  }, [connectedHostId, fetchPiSettings]);

  return (
    <PiSettingsSubpage
      hostName={host?.name || piSettings?.hostName || '宿主机'}
      connected={Boolean(connectedHostId)}
      piSettings={piSettings}
      loading={piSettingsLoading}
      saving={piSettingsSaving}
      onRefresh={() => void fetchPiSettings()}
      onConnectHost={() => setActiveSheet('pair')}
      onSaveGlobal={updateGlobalPiSettings}
      onSaveHostOverride={updateHostPiOverride}
      onHeaderSaveStateChange={onSaveState}
    />
  );
}
