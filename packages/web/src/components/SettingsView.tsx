import React, { lazy, Suspense } from 'react';
import { useAppStore } from '../store/useAppStore';

const loadSettings = () => lazy(async () => ({
  default: (await import('./SettingsPane')).SettingsPane
}));

// A connection loss or a Relay upgrade may make an old chunk unavailable.
// Keep the active session and its transport alive if settings cannot open.
class SettingsBoundary extends React.Component<{ onClose: () => void }> {
  state = { failed: false, Page: loadSettings() };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { failed, Page } = this.state;
    const close = (
      <button type="button" className="dsh-glass-pill rounded-full px-4 py-2 pressable" onClick={this.props.onClose}>
        返回对话
      </button>
    );
    if (failed) {
      return (
        <div role="alert" className="m-auto p-5 text-center text-sm space-y-4">
          <p>暂时无法打开设置。请检查网络后重试。如果客户端已更新，请刷新页面。</p>
          <div className="flex justify-center gap-3">
            {close}
            <button
              type="button"
              className="dsh-accent-btn rounded-full px-4 py-2 pressable"
              onClick={() => this.setState({ failed: false, Page: loadSettings() })}
            >
              重试
            </button>
          </div>
        </div>
      );
    }
    return (
      <Suspense fallback={
        <div role="status" className="m-auto text-sm text-center space-y-3">
          <p className="dsh-text-sec">正在打开设置…</p>
          {close}
        </div>
      }>
        <Page />
      </Suspense>
    );
  }
}

export function SettingsView() {
  const hostId = useAppStore(s => s.activeHostId);
  const close = useAppStore(s => s.closeSettings);
  // Retain drafts across a reconnect, never carry credentials to another Host.
  return <SettingsBoundary key={hostId} onClose={close} />;
}
