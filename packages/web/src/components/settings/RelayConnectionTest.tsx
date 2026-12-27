import { useEffect, useState } from 'react';
import { CheckCircle, Pulse, WarningCircle } from '@phosphor-icons/react';
import { testRelayConnection } from '../../lib/testRelayConnection';

type Result = { ms: number } | { error: string };

export function RelayConnectionTest({ address, dirty }: { address: string; dirty: boolean }) {
  const [result, setResult] = useState<Result | 'testing' | null>(null);
  const testing = result === 'testing';

  useEffect(() => {
    if (!testing) return;
    const controller = new AbortController();
    const { signal } = controller;
    void testRelayConnection(address, signal).then(
      ms => { if (!signal.aborted) setResult({ ms }); },
      error => { if (!signal.aborted) setResult({ error: error instanceof Error ? error.message : '连接测试失败' }); }
    );
    return () => controller.abort();
  }, [address, testing]);

  return (
    <div className="flex items-center justify-between gap-3 text-xs">
      <div role="status" className="min-w-0 leading-relaxed dsh-text-sec">
        {result && result !== 'testing' ? (
          'error' in result ? (
            <span className="flex items-start gap-1.5 text-[var(--dsh-err)]">
              <WarningCircle size={15} className="shrink-0 mt-0.5" aria-hidden />
              {result.error}
            </span>
          ) : (
            <span className="inline-flex flex-wrap items-center gap-x-2">
              <span className="inline-flex items-center gap-1.5 text-[var(--dsh-ok)] tabular">
                <CheckCircle size={15} weight="fill" aria-hidden />
                连接成功 · {result.ms} ms
              </span>
              {dirty && <span>点击右上角保存新地址</span>}
            </span>
          )
        ) : (
          testing ? '正在验证 Relay 连接…' : '只用于新配对，已绑定主机保留各自的地址'
        )}
      </div>
      <button type="button" disabled={testing || !address.trim()} aria-busy={testing}
        onClick={() => setResult('testing')}
        className="dsh-soft-btn inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-full px-3 font-semibold disabled:opacity-50">
        {testing ? <span className="dsh-spinner" aria-hidden /> : <Pulse size={15} aria-hidden />}
        {testing ? '测试中…' : '测试连接'}
      </button>
    </div>
  );
}
