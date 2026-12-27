import { ArrowCircleDown, ArrowCircleUp, ArrowClockwise, WarningCircle } from '@phosphor-icons/react';
import { formatBytes } from '../../lib/format';
import { clientUpdateError, type ClientUpdateStatus } from '../../lib/updater';
import { useAppFields } from '../../store/useAppFields';

function title(status: ClientUpdateStatus): string {
  const version = 'v' + status.availableVersion;
  switch (status.phase) {
    case 'ready': return '新版本 ' + version + ' 已就绪';
    case 'downloading': return '正在下载 ' + version + ' · ' + (status.progressPct ?? 0) + '%';
    case 'native_required': return '发现新版本 ' + version;
    case 'checking': return '正在检查更新…';
    case 'installing': return '正在应用更新…';
    case 'error': return clientUpdateError(status.failureStage);
    default: return '当前版本 v' + status.currentVersion;
  }
}

function updateSource(url?: string) {
  if (!url) return '';
  try { return new URL(url).host; } catch { return ''; }
}

function details(status: ClientUpdateStatus): string {
  if (status.platform === 'desktop-tauri') {
    const artifact = status.nativeInfo;
    if (artifact) {
      return [
        status.phase === 'error' && 'v' + artifact.version, artifact.buildId, formatBytes(artifact.size),
        updateSource(artifact.downloadUrl), status.phase === 'ready' && 'SHA-256 校验通过'
      ].filter(Boolean).join(' · ');
    }
    return '发现更新后自动下载并校验，确认后安装。';
  }
  if (status.platform === 'mobile-capacitor') {
    if (status.phase !== 'native_required') return '启动失败时会自动回退到上一版本。';
    const version = status.minNativeVersion ? '至 v' + status.minNativeVersion + ' 或更高版本' : '';
    return '请升级原生客户端' + version + '。' + (status.downloadUrl ? '' : '此 Relay 未提供安装链接。');
  }
  return '发现更新后可刷新页面加载新版本。';
}

export function ClientUpdateCard() {
  const { clientUpdate: status, checkClientUpdate, applyClientUpdate } = useAppFields(
    'clientUpdate', 'checkClientUpdate', 'applyClientUpdate'
  );
  const { phase } = status;
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing';
  const action = {
    'desktop-tauri': '安装并重启', 'mobile-capacitor': '立即应用热更新', web: '刷新加载新版本'
  }[status.platform];

  return (
    <section className="space-y-1.5" aria-label="客户端更新">
      <h3 className="px-3 text-[12.5px] font-medium dsh-text-sec">客户端更新</h3>
      <div className="dsh-glass-card rounded-[16px] p-3.5 space-y-3">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[13.5px] font-semibold tabular">{title(status)}</div>
            <div className="text-xs dsh-text-sec mt-1 break-words">{details(status)}</div>
          </div>
          <button
            type="button"
            onClick={() => void checkClientUpdate({ silent: false })}
            disabled={busy}
            className="dsh-key-btn h-8 px-2.5 text-xs font-medium inline-flex items-center gap-1 shrink-0 disabled:opacity-50"
          >
            <ArrowClockwise size={13} className={phase === 'checking' ? 'animate-spin' : ''} />
            {phase === 'error' && status.failureStage === 'download' ? '重试下载' : '检查更新'}
          </button>
        </div>

        {phase === 'downloading' && (
          <div role="progressbar" aria-label="更新包下载进度" aria-valuenow={status.progressPct ?? 0}
            className="w-full h-1.5 rounded-full overflow-hidden bg-[var(--dsh-pill-bg)]">
            <div className="h-full rounded-full transition-[width] bg-[var(--dsh-accent)]"
              style={{ width: (status.progressPct ?? 0) + '%' }} />
          </div>
        )}

        {status.lastError && (
          <div role="alert" className="text-xs rounded-xl px-3 py-2 flex items-start gap-1.5 text-[var(--dsh-err)]"
            style={{ background: 'color-mix(in srgb, var(--dsh-err) 10%, transparent)' }}>
            <WarningCircle size={14} className="shrink-0 mt-0.5" />
            <span className="break-all">{status.lastError}</span>
          </div>
        )}
        {status.notes && (
          <div className="text-xs rounded-xl px-3 py-2 dsh-text-sec whitespace-pre-wrap break-words bg-[var(--dsh-pill-bg)]">
            {status.notes}
          </div>
        )}
        {(phase === 'ready' || (phase === 'native_required' && status.downloadUrl)) && (
          <button type="button" onClick={() => void applyClientUpdate()}
            className="w-full h-9 rounded-xl text-xs font-semibold text-white inline-flex items-center justify-center gap-1.5 pressable bg-[var(--dsh-accent)]">
            {phase === 'native_required' ? <ArrowCircleDown size={15} /> : <ArrowCircleUp size={15} weight="fill" />}
            {phase === 'native_required' ? (status.nativeInfo?.mode === 'external' ? '前往应用商店' : '下载新版本安装包') : action}
          </button>
        )}
      </div>
    </section>
  );
}
