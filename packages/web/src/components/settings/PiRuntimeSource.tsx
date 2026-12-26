import { useEffect } from 'react';
import { PI_INSPECT_TIMEOUT_MS, type DesktopEnvStatus, type PiRuntimeInfo } from '@pi-go/protocol';
import { localHostPort } from '../../lib/connectionAddress';
import { useAppFields, useHostInfo } from '../../store/useAppFields';
import { useHostRequest } from '../useHostRequest';

const labels = {
  host: 'Host 托管', desktop: '桌面端托管', env: 'PI_BIN', path: '系统 PATH', custom: '自定义命令'
};

export function piLocation(info: PiRuntimeInfo) {
  const source = info.source && labels[info.source];
  return (source || (info.managed ? '托管安装' : '系统路径')) + ' · ' + info.binaryPath;
}

function HostSelection({ hostId, env }: { hostId: string; env: DesktopEnvStatus }) {
  const { setSettingsPage } = useAppFields('setSettingsPage');
  const { data: pi, run } = useHostRequest<PiRuntimeInfo>(hostId, PI_INSPECT_TIMEOUT_MS);
  useEffect(() => {
    void run({ method: 'host.piInfo', params: { checkLatest: false } });
  }, [run, env.checkedAt]);
  if (!pi?.binaryPath) return null;
  const separate = pi.source === 'host' || pi.source === 'custom';
  if (!separate && pi.binaryPath === env.piPath && pi.currentVersion === env.piVersion) return null;
  return (
    <div className="rounded-xl px-3 py-2 text-xs space-y-1.5" style={{ background: 'var(--dsh-pill-bg)' }}>
      <div className="font-medium">
        {pi.currentVersion ? `本机 Host 的新会话使用 Pi v${pi.currentVersion}` : '本机 Host 无法读取当前 Pi 版本'}
      </div>
      <div className="text-[11px] font-mono break-all dsh-text-sec">{piLocation(pi)}</div>
      {separate && <p className="dsh-text-sec">安装桌面托管版不会替换此内核。</p>}
      <button type="button" className="text-[var(--dsh-accent)] hover:underline" onClick={() => setSettingsPage('about')}>
        管理宿主机 Pi 内核
      </button>
    </div>
  );
}

// Never display a remote Host's Pi as the selection of the local supervisor.
export function LocalPiSource({ env }: { env: DesktopEnvStatus }) {
  const { connectedHostId } = useAppFields('connectedHostId');
  const host = useHostInfo();
  const port = localHostPort(host?.relayUrl || '');
  if (!env.hostRunning || !connectedHostId || host?.id !== connectedHostId || !port ||
    env.hostDirectUrl !== `http://127.0.0.1:${port}`) return null;
  return <HostSelection key={connectedHostId} hostId={connectedHostId} env={env} />;
}
