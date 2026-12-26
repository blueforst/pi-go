# Pi-Go Windows 桌面端安装与测试

适用于 Windows 10 / 11 x64。桌面端可以连接已有的远程 Host，也可以在本机运行 Host 和 Pi。

## 开始前

- 桌面界面需要 [Microsoft Edge WebView2 Evergreen Runtime](https://developer.microsoft.com/microsoft-edge/webview2/)。如需离线使用，先在 Windows 上安装该运行时。
- **仅连接远程 Host** 时，Windows 客户端无需 Node.js、npm 或 Pi。
- **在本机运行 Host** 时，建议安装 [Node.js 24 LTS](https://nodejs.org/) x64，安装后重新打开桌面端。Host 需要 Node.js 22 以上版本，Pi 1.11 和 1.12 要求至少 22.19.0。使用 Bash 工具时建议安装 Git for Windows。
- 对已有配置做首次生产测试时，先备份用户目录下的 `.config\pi-go`、`.pi\agent` 和 `.pi-go\runtime`。它们可能包含密钥，勿放入共享工作区。使用单独的 Windows 测试账户可以隔离配置、已配对设备和运行时。
- 测试包未做 Windows 代码签名。请核对来源和 SHA-256，遵守本机的应用执行策略。

**免安装版** 请将 ZIP 完整解压到同一目录，保留 `pi-go-desktop.exe` 旁的 `WebView2Loader.dll`，再启动 EXE。直接在压缩包内双击可能导致加载失败。

**安装版** 可直接运行 `*-setup.exe`。安装程序会检查 WebView2，缺失时可能需要联网。安装版和免安装版共用同一用户的运行环境，请勿同时启动。

## 在本机运行

1. 打开「设置 → 本机 Host 与 Pi 内核」。检查 Node.js 和 npm 版本。
2. 点击「安装内置 Host」。内置包随应用打包，无需发布或从公共 npm 下载 `@pi-go/host`。
3. 已检测到可用的 Pi 时可以继续。否则点击「一键安装 Pi 内核」，它使用当前 npm 源获取上游 Pi。要固定已验证的版本，可在高级选项填写 `@earendil-works/pi-coding-agent@1.12.0` 并点击「安装指定版本」。默认安装在当前用户的托管目录。
4. 点击「启动本机 Host」，待状态变成运行中，再点击「直连本机」。全新配置下可将 Relay 地址和密钥都留空。直连使用 `127.0.0.1`，本机配对码有效期为 60 秒，使用一次后失效。
5. 点击「浏览主机目录」，选择一个独立测试项目，添加为工作区。可使用包含中文、空格、`&`、`%` 的目录。配置模型并发送一条无副作用的测试消息，例如「只回复连接成功，不要调用工具或修改文件」。使用真实模型可能产生费用。
6. 收到回复后再发送一条消息，确认连续对话正常。等待任务结束，再停止并重新启动 Host，检查是否恢复已配对设备、工作区和会话历史。退出桌面端会停止它启动的 Host 及其子进程。下次打开应用需要再次启动本机 Host。已绑定的本机端口会作为默认值，启动后会自动恢复当前选中的本机连接。

**已有环境** 中，两项留空会沿用 Host 已保存的 Relay 配置和启动环境变量。直连本机仅决定当前客户端的连接路径。若要禁用同一 Relay 内的设备信任同步，可在启动前设置 `PI_GO_FLEET_DEVICE_SYNC=0`。若只想隔离本次实验，推荐使用单独账户。

## 通过自托管 Relay 连接

1. 在目标 Host 所在机器上确认它已注册到预期的 Relay。若要注册当前 Windows 机器，先停止本机 Host，在高级选项同时填入完整的 Relay 地址和对应的 `RELAY_SECRET`，再启动。更换地址需要重新提供密钥。启动成功只代表本地服务就绪，请另行核对 `relayConnected`。
2. 在目标 Host 上运行 `pi-go pair` 获取一次性的 8 位配对码。若使用桌面端内置 Host，可以在该 Windows 账户的 PowerShell 中执行下方命令。
3. 在客户端选择「输入 8 位配对码连接宿主机」，填入自托管 Relay 地址和配对码。保留反向代理路径，例如 `https://relay.example.com/pi-go`。客户端配对无需注册密钥。
4. 关闭再打开客户端，确认能恢复绑定。用另一台客户端测试消息同步和撤销授权时，请确认允许配对的设备范围。

```powershell
node "$env:USERPROFILE\.pi-go\runtime\host\packages\host\dist\cli.js" pair
```

Host 安装源与运行时注册地址单独设置。只有打开「从自托管 Relay 安装 Host」才会请求指定源。未发布清单（HTTP 404）时使用内置包，下载或校验失败时保留原安装。仅信任自己管理的更新源。曾经通过 Relay 更新过的 Host 可能优先运行已激活的版本，可用上述 CLI 的 `update status` 查看。

## 快速排查

默认端口是 7788。若高级选项指定了其他端口，请相应替换下方端口号。

```powershell
node --version
npm.cmd --version
Get-NetTCPConnection -LocalPort 7788 -State Listen -ErrorAction SilentlyContinue
Invoke-RestMethod 'http://127.0.0.1:7788/healthz' | Select-Object ok, relayConnected, trustedDevices, workspaces
```

| 现象 | 检查项 |
| --- | --- |
| 窗口无法启动或空白 | 确认 WebView2 正常，免安装包中的 DLL 与 EXE 保持同目录且来自同一版本。 |
| 启动提示端口占用 | 确认已有服务的归属，或在高级选项更换监听端口。 |
| 本地已启动但无法远程配对 | 直连时 `relayConnected` 可为 `false`。走 Relay 时应为 `true`，检查目标地址、证书、注册密钥和代理的 WebSocket 转发。 |
| 能配对但不能发消息 | 核对 Pi 版本、工作区权限和模型配置。托管 Pi 无需在全局 PATH 中出现。 |
| 升级后本机直连不可用 | 先核对 Host 正在使用的版本和更新记录。旧 Host 可能还不支持桌面直连。 |

## 从源码构建

Windows 本机构建需要当前稳定版 Rust 的 MSVC 工具链、Visual Studio 的 C++ 桌面开发组件、Windows SDK、WebView2、Node.js 和 pnpm 10。以下命令在仓库根目录运行。

```powershell
pnpm install --frozen-lockfile
pnpm --filter @pi-go/desktop tauri:build --bundles nsis
```

Windows 原生安装包输出在 `desktop/src-tauri/target/release/bundle/nsis/`。在配置了 Rust `x86_64-pc-windows-gnullvm` 目标、LLVM-MinGW、Cargo 链接器和 NSIS 3 的 Linux 主机上，可运行 `pnpm --filter @pi-go/desktop tauri:build:windows-gnu`，该命令额外打包交叉编译所需的 WebView2 加载器。

```sh
pnpm build
pnpm typecheck
pnpm test
node --import tsx scripts/check-desktop.mjs
```

上述联调脚本使用本机临时 Relay 和 Host，无需生产凭据。如果已安装 Pi，可在 PowerShell 中额外验证真实会话启动。检查只读取新会话状态，不会请求模型生成。

```powershell
$env:REQUIRE_REAL_PI = "1"
node --import tsx scripts/check-desktop.mjs
```

运行 Rust 集成测试前，先运行 `pnpm --filter @pi-go/desktop run prepare:build`，再在 `desktop/src-tauri` 下运行 `cargo test --locked --features bundled-host`。测试需要可用的 Node.js、npm 和 curl。
