import { useContext, useEffect, useRef, useState } from 'react';
import { LinkSimple, X } from '@phosphor-icons/react';
import { parsePairingLink, type PairingTarget } from '@pi-go/protocol';
import { isLocalHostRoute } from '../lib/connectionAddress';
import { isImeKey } from '../lib/keyboard';
import { useAppFields } from '../store/useAppFields';
import { SettingsNavigation } from './settingsSave';
import { usePairingAttempt } from './usePairingAttempt';

function pairingError(message: string) {
  if (message.includes('Host public key mismatch')) {
    return '主机身份不匹配，已停止配对。请从目标宿主机重新获取链接。';
  }
  if (/配对码|配对链接.*过期|INVALID_OR_EXPIRED/.test(message)) {
    return '链接无效、已使用或已过期，请在宿主机重新运行 pi-go pair。';
  }
  return message || '连接失败，请检查宿主机和网络后重试。';
}

interface Props {
  initial?: PairingTarget | null;
  onConnected?: () => void;
}

export function PairingLinkForm({ initial, onConnected }: Props) {
  const { pairHost, relayUrl, setRelayUrl } = useAppFields('pairHost', 'relayUrl', 'setRelayUrl');
  const navigate = useContext(SettingsNavigation);
  const { begin, cancel } = usePairingAttempt();
  const [target, setTarget] = useState(initial ?? null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [sas, setSas] = useState('');
  const [error, setError] = useState('');
  const [connected, setConnected] = useState('');
  const field = useRef<HTMLInputElement>(null);

  // A second link can arrive via hashchange while this sheet is already open.
  useEffect(() => {
    if (!initial) return;
    cancel();
    setBusy(false);
    setSas('');
    setDraft('');
    setError('');
    setTarget(initial);
  }, [initial, cancel]);

  // Cover identity lookup as well as opening the socket. The transport handles
  // a separate deadline for Hosts requiring manual approval.
  useEffect(() => {
    if (!busy || sas) return;
    const timer = window.setTimeout(() => {
      cancel();
      setBusy(false);
      setError('连接超时，请确认链接仍有效且宿主机在线。');
    }, 20_000);
    return () => window.clearTimeout(timer);
  }, [busy, sas, cancel]);

  function edit(value: string) {
    const next = parsePairingLink(value);
    setTarget(next);
    // After parsing, retain only the handshake inputs and show the destination.
    setDraft(next ? '' : value);
    setError('');
    setConnected('');
  }

  function connect() {
    if (!target || busy) return;
    navigate(() => {
      const signal = begin();
      setBusy(true);
      setError('');
      const fail = (message: string) => {
        if (signal.aborted) return;
        setBusy(false);
        setSas('');
        setError(pairingError(message));
      };
      void pairHost({
        signal, relayUrl: target.relayUrl, credentialHash: target.credentialHash,
        expectedHostSignPub: target.expectedHostSignPub,
        onSasReady: value => { if (!signal.aborted) setSas(value); },
        onPaired: () => {
          if (signal.aborted) return;
          // Keep explicit defaults independent of this Host's saved route.
          if (onConnected && !relayUrl && !isLocalHostRoute(target.relayUrl)) setRelayUrl(target.relayUrl);
          setBusy(false);
          setSas('');
          setTarget(null);
          setConnected(target.hostName);
          onConnected?.();
        },
        onError: fail
      }).catch(err => fail(err instanceof Error ? err.message : ''));
    });
  }

  const invalid = Boolean(draft.trim()) && !target;
  const destination = target && (isLocalHostRoute(target.relayUrl) ? '本机直连' : target.relayUrl);
  return (
    <div className="space-y-2.5">
      <p className="text-xs leading-relaxed dsh-text-sec">
        在宿主机运行 <code className="dsh-inline-code whitespace-nowrap">pi-go pair</code>，复制一次性链接。
      </p>
      <div className={onConnected ? 'space-y-2.5' : 'flex items-center gap-2'}>
        <div className="min-w-0 flex-1 rounded-xl h-9 flex items-center px-2.5 gap-2 focus-within:ring-1 focus-within:ring-[var(--dsh-accent)]"
          style={{ background: 'var(--dsh-pill-bg)' }}>
          <LinkSimple size={16} className="shrink-0 dsh-text-sec" aria-hidden />
          <input
            ref={field}
            type="text" inputMode="url" autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false}
            className="min-w-0 flex-1 bg-transparent text-[13px] outline-none"
            placeholder="粘贴完整配对链接" aria-label="配对链接" aria-invalid={invalid}
            disabled={busy} value={destination || draft}
            onChange={e => edit(e.target.value)}
            onPaste={e => {
              const text = e.clipboardData.getData('text/plain');
              if (!text) return;
              e.preventDefault();
              edit(text.trim());
            }}
            onKeyDown={e => {
              if (isImeKey(e.nativeEvent)) return;
              if (e.key === 'Enter' && !e.repeat) {
                e.preventDefault();
                connect();
              } else if (target && (e.key === 'Backspace' || e.key === 'Delete')) {
                e.preventDefault();
                edit('');
              }
            }}
          />
          {!busy && (target || draft) && (
            <button type="button" aria-label="清除链接" className="dsh-text-sec p-1 shrink-0"
              onClick={() => { edit(''); field.current?.focus(); }}>
              <X size={14} />
            </button>
          )}
        </div>
        {busy ? (
          <button type="button" className="h-9 dsh-soft-btn px-3 rounded-[10px] text-xs font-medium"
            onClick={() => { cancel(); setBusy(false); setSas(''); }}>取消连接</button>
        ) : (
          <button type="button" onClick={connect} disabled={!target}
            className={`h-9 dsh-accent-btn px-4 text-[13px] font-medium shrink-0 disabled:opacity-50 ${onConnected ? 'w-full rounded-full' : 'rounded-[10px]'}`}>
            {onConnected ? '连接并绑定宿主机' : '连接'}
          </button>
        )}
      </div>
      {(invalid || error) ? (
        <p role="alert" className="text-xs leading-relaxed break-words text-[var(--dsh-err)]">
          {error || '请粘贴 Host 生成的完整链接，包含 #pair= 后的内容。'}
        </p>
      ) : sas ? (
        <div role="status" className="text-center space-y-1 py-1">
          <div className="text-xs dsh-text-sec">请在宿主机终端核对安全码，输入 y 批准连接</div>
          <div className="text-2xl font-mono font-bold tracking-[0.26em] text-[var(--dsh-accent)]">{sas}</div>
        </div>
      ) : target ? (
        <p role="status" className="text-xs dsh-text-sec break-all">
          {busy ? '正在连接 ' : '目标宿主机 · '}<bdi className="font-medium">{target.hostName}</bdi>
        </p>
      ) : connected && (
        <p role="status" className="text-xs text-[var(--dsh-ok)] break-all">已连接 {connected}</p>
      )}
    </div>
  );
}
