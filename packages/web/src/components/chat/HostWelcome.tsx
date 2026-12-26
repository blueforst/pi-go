import { localHostPort } from '../../lib/connectionAddress';
import { platformBridge } from '../../lib/runtime';
import { useAppFields, type useHostInfo } from '../../store/useAppFields';
import { PiGoLogo } from '../PiGoLogo';
import { CopyableCommand } from '../ui/CopyableCommand';

type Host = NonNullable<ReturnType<typeof useHostInfo>>;
const primary = 'h-9 px-5 rounded-full dsh-accent-btn text-xs font-semibold';
const secondary = 'h-9 px-3 dsh-key-btn text-xs font-medium';
const hint = 'text-xs sm:text-[13px] dsh-text-sec leading-relaxed [text-wrap:balance]';

function LocalReconnect({ host, port }: { host: Host; port: number }) {
  const {
    desktopEnv, desktopRuntimeTask, desktopHostStartError, startDesktopLocalHost, connectSavedHost, openSettings
  } = useAppFields(
    'desktopEnv', 'desktopRuntimeTask', 'desktopHostStartError', 'startDesktopLocalHost', 'connectSavedHost', 'openSettings'
  );
  const running = desktopEnv?.hostRunning;
  const differentPort = running && desktopEnv.hostDirectUrl !== `http://127.0.0.1:${port}`;
  const connecting = host.status === 'connecting';
  const starting = desktopRuntimeTask === 'start';
  return (
    <>
      <h1 className="text-lg font-bold tracking-tight break-words">{host.name}</h1>
      <p className={hint} role="status">
        {differentPort
          ? `本机 Host 正在其他端口运行。请在设置中确认是否切换到已绑定的端口 ${port}。`
          : `${host.shortStatus} · 本机直连 ${port}`}
      </p>
      {!running && desktopHostStartError && (
        <p role="alert" className="text-xs break-all select-text text-[var(--dsh-err)]">{desktopHostStartError}</p>
      )}
      <div className="flex flex-wrap justify-center gap-2">
        {!differentPort && (
          <button
            type="button"
            className={primary}
            disabled={Boolean(desktopRuntimeTask) || connecting}
            aria-busy={starting || connecting}
            onClick={() => running ? void connectSavedHost(host.id) : void startDesktopLocalHost({ port })}
          >
            {starting ? '正在启动…' : connecting ? '正在连接…' : running ? '重新连接' : '启动并重连'}
          </button>
        )}
        <button type="button" className={differentPort ? primary : secondary} onClick={() => openSettings('local-env')}>
          管理本机 Host 与 Pi
        </button>
      </div>
    </>
  );
}

function RemotePairing({ host }: { host: Host | null }) {
  return (
    <>
      <div className="space-y-1">
        <h1 className="text-lg font-bold tracking-tight break-words">
          {host ? `正在连接 ${host.name}` : '连接你的 Pi-Go 宿主机'}
        </h1>
        <p className={hint}>
          {host
            ? `${host.shortStatus} · 若宿主机已重置，请重新输入 8 位配对码绑定。`
            : '连接宿主机上的 Pi，首次访问输入一次性 8 位配对码即可完成绑定。'}
        </p>
      </div>
      <div className="dsh-glass-card rounded-[14px] p-3 text-left space-y-2 text-xs dsh-text-sec">
        <div className="font-semibold text-[var(--dsh-text)]">配对步骤</div>
        <div className="leading-relaxed space-y-1.5">
          <div>
            1. 在宿主机运行 <code className="dsh-inline-code whitespace-nowrap">pi-go pair</code>，Docker 环境运行：
          </div>
          <CopyableCommand command="docker exec -it pi-go-host node packages/host/dist/cli.js pair" />
        </div>
        <div className="leading-relaxed">2. 点击下方按钮，填入一次性 8 位配对码（用后失效）</div>
      </div>
    </>
  );
}

export function HostWelcome({ host }: { host: Host | null }) {
  const { openSettings, setActiveSheet } = useAppFields('openSettings', 'setActiveSheet');
  const desktop = platformBridge.kind === 'desktop-tauri';
  const port = desktop && localHostPort(host?.relayUrl || '');
  const setup = desktop && !host;
  return (
    <div className="min-h-full flex flex-col justify-center py-4">
      <div className="max-w-[440px] w-full mx-auto text-center space-y-3.5 dsh-turn-enter">
        <PiGoLogo size={44} className="mx-auto drop-shadow-sm" />
        {port && host ? <LocalReconnect host={host} port={port} /> : (
          <>
            {setup ? (
              <>
                <h1 className="text-lg font-bold tracking-tight">在这台电脑上使用 Pi-Go</h1>
                <p className={hint}>安装 Host 和 Pi 时会自动配置缺少的依赖。本机直连无需输入配对码。</p>
                <div>
                  <button type="button" className={primary} onClick={() => openSettings('local-env')}>
                    配置本机 Host 与 Pi
                  </button>
                </div>
              </>
            ) : <RemotePairing host={host} />}
            <button type="button" onClick={() => setActiveSheet('pair')} className={setup ? secondary : primary}>
              输入 8 位配对码连接宿主机
            </button>
          </>
        )}
      </div>
    </div>
  );
}
