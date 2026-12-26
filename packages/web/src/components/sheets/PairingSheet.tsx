import { isImeKey } from '../../lib/keyboard';
import { useEffect, useState } from 'react';
import { X } from '@phosphor-icons/react';
import { relayAddress } from '../../lib/connectionAddress';
import { platformBridge } from '../../lib/runtime';
import { useAppFields } from '../../store/useAppFields';
import { usePairingAttempt } from '../usePairingAttempt';
import { SheetFrame, type SheetProps } from './SheetFrame';

export function PairingSheet({ closing, close }: SheetProps) {
  const { relayUrl, setRelayUrl, pairingHint, clearPairingHint, pairHostWithShortCode } = useAppFields(
    'relayUrl', 'setRelayUrl', 'pairingHint', 'clearPairingHint', 'pairHostWithShortCode'
  );
  const native = platformBridge.kind !== 'web';
  const [link, setLink] = useState(pairingHint);
  const [overrideRelay, setOverrideRelay] = useState<string | null>(null);
  const pairRelay = overrideRelay ?? link?.relayUrl ?? relayUrl;
  const [pairCode, setPairCode] = useState(pairingHint?.code ?? '');
  const [pairSas, setPairSas] = useState<string | null>(null);
  const { begin, cancel } = usePairingAttempt(!closing);
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);

  useEffect(() => {
    if (closing) {
      setLink(null);
      setOverrideRelay(null);
      setPairCode('');
      setPairSas(null);
      setPairBusy(false);
      setPairError(null);
    } else if (pairingHint) {
      setLink(pairingHint);
      setPairCode(pairingHint.code);
      clearPairingHint();
    }
  }, [closing, pairingHint, clearPairingHint]);

  // Includes identity lookup, before the transport starts its own timer.
  useEffect(() => {
    if (!pairBusy) return;
    const timer = window.setTimeout(() => {
      cancel();
      setPairBusy(false);
      setPairError('连接超时：中继没有响应，请确认配对码未过期、Relay 地址可达');
    }, 20000);
    return () => window.clearTimeout(timer);
  }, [pairBusy, cancel]);

  const startPair = async () => {
    if (pairBusy) return;
    if (!pairCode.trim()) {
      setPairError('请输入宿主机显示的 8 位配对码');
      return;
    }
    const signal = begin();
    setPairError(null);
    setPairBusy(true);
    try {
      const usedRelayUrl = relayAddress(pairRelay);
      if (!usedRelayUrl) throw new Error('请输入有效的 Relay 地址，例如 https://pi.example.com');
      await pairHostWithShortCode({
        signal,
        relayUrl: usedRelayUrl,
        code: pairCode,
        expectedHostSignPub: link?.expectedHostSignPub,
        onSasReady: (sas) => {
          setPairBusy(false);
          setPairSas(sas);
        },
        onPaired: () => {
          if (native || link) setRelayUrl(usedRelayUrl);
          setPairBusy(false);
          close();
        },
        onError: (msg) => {
          setPairBusy(false);
          setPairSas(null);
          setPairError(msg?.includes('Host public key mismatch')
            ? '主机身份不匹配，已停止配对。请从目标宿主机重新获取链接。'
            : msg || '连接中继失败，请检查网络后重试');
        }
      });
    } catch (err) {
      if (signal.aborted) return;
      setPairBusy(false);
      setPairError(err instanceof Error ? err.message : '配对码格式错误');
    }
  };

  return (
    <SheetFrame title="连接新主机" closing={closing} close={close}>
      <div className="flex items-center justify-between">
        <span className="text-[14px] font-semibold">连接新主机</span>
        <button type="button" onClick={close} className="w-7 h-7 rounded-full flex items-center justify-center pressable" style={{ background: 'var(--dsh-pill-bg)' }} aria-label="关闭">
          <X size={14} />
        </button>
      </div>
      {pairSas ? (
        <div key="sas" className="text-center space-y-2 py-2.5 dsh-tab-enter">
          <div className="text-xs dsh-text-sec">请在宿主机终端核对 4 位安全码并输入 y 批准：</div>
          <div className="text-3xl font-mono font-bold tracking-[0.26em]" style={{ color: 'var(--dsh-accent)' }}>
            {pairSas}
          </div>
          <div className="text-xs dsh-text-ter">等待宿主机批准…</div>
        </div>
      ) : (
        <div key="code" className="space-y-2 dsh-tab-enter">
          <div className="text-xs dsh-text-sec">
            在宿主机运行 <code className="dsh-inline-code whitespace-nowrap">pi-go pair</code>，输入一次性 8 位配对码即可绑定：
          </div>
          {link && !native && (
            <div className="text-xs dsh-text-sec break-all">Relay · {pairRelay}</div>
          )}
          {native && (
            <label className="block space-y-1">
              <span className="text-xs font-medium">自托管 Relay 地址</span>
              <input
                aria-label="自托管 Relay 地址"
                type="url"
                value={pairRelay}
                disabled={pairBusy}
                placeholder="https://pi.example.com"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => { setOverrideRelay(e.target.value); setPairError(null); }}
                className="w-full rounded-xl px-3 py-2 text-sm font-mono focus:outline-none"
                style={{ background: 'var(--dsh-pill-bg)' }}
              />
            </label>
          )}
          <input
            aria-label="8 位配对码"
            disabled={pairBusy}
            value={pairCode}
            onChange={(e) => {
              setPairCode(e.target.value.toUpperCase());
              if (pairError) setPairError(null);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.repeat && !isImeKey(e.nativeEvent)) void startPair();
            }}
            placeholder="例如 A7K9-M2QX"
            aria-invalid={pairError ? 'true' : 'false'}
            className="w-full rounded-xl px-3 py-2 text-center text-base font-mono tracking-widest focus:outline-none transition-colors"
            style={{
              background: 'var(--dsh-pill-bg)',
              boxShadow: pairError ? 'inset 0 0 0 1px color-mix(in srgb, var(--dsh-err) 45%, transparent)' : undefined
            }}
          />
          {pairError && (
            <div role="alert" className="text-[11.5px] leading-relaxed dsh-tab-enter" style={{ color: 'var(--dsh-err)' }}>
              {pairError}
            </div>
          )}
          {!native && <div className="text-[11px] dsh-text-ter font-mono truncate" title={relayUrl}>中继：{relayUrl}</div>}
          <button
            type="button"
            onClick={() => void startPair()}
            disabled={pairBusy}
            className="w-full h-9 rounded-full dsh-accent-btn text-xs font-semibold inline-flex items-center justify-center gap-2 disabled:opacity-70"
          >
            {pairBusy && <span className="dsh-spinner" aria-hidden="true" />}
            {pairBusy ? '正在连接中继…' : '连接并绑定宿主机'}
          </button>
        </div>
      )}
    </SheetFrame>
  );
}
