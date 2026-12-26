import { useAppFields } from '../../store/useAppFields';
import { useEffect } from 'react';
import { MagicContextSettingsSubpage } from '../MagicContextSettingsSubpage';
import { type SettingsSaveListener } from '../settingsSave';
import { usePinnedModels } from './selectors';

export function MagicContextPage({ onSaveState }: { onSaveState: SettingsSaveListener }) {
  const {
    enabledPlugins, magicContextConfig, togglePlugin, fetchMagicContextConfig,
    updateMagicContextConfig, connectedHostId, showToast
  } = useAppFields(
    'enabledPlugins', 'magicContextConfig', 'togglePlugin', 'fetchMagicContextConfig',
    'updateMagicContextConfig', 'connectedHostId', 'showToast'
  );
  const pinnedModels = usePinnedModels();

  useEffect(() => {
    if (connectedHostId) void fetchMagicContextConfig();
  }, [connectedHostId, fetchMagicContextConfig]);

  return (
    <MagicContextSettingsSubpage
      pluginUiEnabled={Boolean(enabledPlugins.magicContext)}
      onTogglePluginUi={() => togglePlugin('magicContext')}
      config={magicContextConfig}
      connected={Boolean(connectedHostId)}
      selectableModels={pinnedModels}
      onRefresh={fetchMagicContextConfig}
      onSave={updateMagicContextConfig}
      onShowToast={showToast}
      onHeaderSaveStateChange={onSaveState}
    />
  );
}
