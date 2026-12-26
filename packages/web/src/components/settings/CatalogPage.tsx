import { useAppFields } from '../../store/useAppFields';
import { useState } from 'react';
import { type SettingsSaveListener } from '../settingsSave';
import { ProviderListPage } from './ProviderListPage';
import { ProviderPage } from './ProviderPage';

export function CatalogPage({ onSaveState }: { onSaveState: SettingsSaveListener }) {
  const { settingsPage, selectedProviderId, selectedModelId, providers, setSettingsPage } = useAppFields(
    'settingsPage', 'selectedProviderId', 'selectedModelId', 'providers', 'setSettingsPage'
  );
  const [providerQuery, setProviderQuery] = useState('');
  const [addModel, setAddModel] = useState(false);

  if (settingsPage === 'models') {
    return (
      <ProviderListPage
        providerQuery={providerQuery}
        setProviderQuery={setProviderQuery}
        openProvider={(id, add = false) => {
          setAddModel(add);
          setSettingsPage('provider-detail', id, null);
        }}
      />
    );
  }
  const provider = providers.find(p => p.id === selectedProviderId);
  const model = settingsPage === 'model-detail' ? provider?.models.find(m => m.id === selectedModelId) : undefined;
  if (!provider || (settingsPage === 'model-detail' && !model)) {
    return (
      <div className="dsh-glass-card rounded-[16px] p-4 text-sm">
        当前宿主机的模型列表中没有此条目。
        <button type="button" className="ml-2 dsh-key-btn px-2" onClick={() => setSettingsPage('models')}>
          返回供应商列表
        </button>
      </div>
    );
  }
  return (
    <ProviderPage
      key={provider.id}
      activeProv={provider}
      activeModel={model}
      addModel={addModel}
      onSaveState={onSaveState}
    />
  );
}
