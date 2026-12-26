import React, { lazy, Suspense } from 'react';

// A Relay upgrade or a temporary outage can leave a chunk unavailable.
// Keep retries local to the panel so its parent, draft and transport survive.
export function deferredView<Props extends object>(
  title: string,
  load: () => Promise<React.FC<Props>>,
  back?: React.ReactNode
) {
  // Reopening a tab should not suspend (or flash a loading message) again.
  // Only cache successful imports so Retry can request a failed chunk anew.
  let loaded: React.FC<Props> | undefined;
  const createPage = () => loaded ?? lazy(async () => {
    loaded = await load();
    return { default: loaded };
  });

  return class DeferredView extends React.Component<Props> {
    state = { failed: false, Page: createPage() };

    static getDerivedStateFromError() {
      return { failed: true };
    }

    render() {
      if (this.state.failed) {
        return (
          <div role="alert" className="m-auto p-5 text-center text-sm space-y-4">
            <p>暂时无法打开{title}。请检查网络后重试。如果客户端已更新，请刷新页面。</p>
            <div className="flex justify-center gap-3">
              {back}
              <button
                type="button"
                className="dsh-accent-btn rounded-full px-4 py-2 pressable"
                onClick={() => this.setState({ failed: false, Page: createPage() })}
              >
                重试
              </button>
            </div>
          </div>
        );
      }

      const Page: React.FC<Props> = this.state.Page;
      return (
        <Suspense fallback={
          <div role="status" className="m-auto text-sm text-center space-y-3">
            <p className="dsh-text-sec">正在打开{title}…</p>
            {back}
          </div>
        }>
          <Page {...this.props} />
        </Suspense>
      );
    }
  };
}
