# Relay 中枢托管与四端自更新（Relay Host Hub + Self-Update）

Pi-Go 将自托管 `@pi-go/relay` 作为 **Host 控制中枢（Control Hub）** 与四端更新分发中心（**Host 宿主机、Web / PWA、Desktop (Tauri v2)、Mobile (Capacitor)**），同时保持数据面 **E2EE 端到端加密盲转发** 不变（Relay 无法解密任何对话、模型密钥或工作区文件内容）。

## 信任与安全模型

- **默认自建直信模式（Relay-Trusted，零密钥配置）**：Host 通过 `RELAY_SECRET` 注册到自建 Relay 后，自动信任该 Relay 分发的更新清单，下载前仍严格校验 **manifest schema、精确字节数、SHA-256 哈希、安全 tar.gz 路径防穿越**。
- **可选离线 Ed25519 强验签模式**：在任意 Host 上配置 `PI_GO_UPDATE_PUBLIC_KEYS`（或 `pi-go update trust-key`）后自动切为严格离线签名校验；也可设 `PI_GO_UPDATE_REQUIRE_SIGNED=1` 强制拒绝未签名包。
- **双槽切换 + 启动失败自动回滚 + 集群熔断**：Host 默认在轻量 `supervisor` 下运行；新版本启动失败 2 次自动回滚，并在上报遥测给 Relay 后自动触发 **集群熔断**，暂停其余 Host 的滚动推送。

---

## 各端更新机制

| 端 | 分发端点（Relay） | 更新行为 |
| --- | --- | --- |
| **Host 宿主机集群** | `/updates/host/manifest.json` + `/api/hub/*` | 所有在线 Host 实时上报版本、Pi 内核、活跃会话数与更新状态；由 Relay 统一管理策略（`auto`/`manual`/`paused`）与 **逐台滚动 / 并行** 调度，会话空闲时退出码 `42` 原子切换，失败回滚并熔断。 |
| **Web / PWA** | `/version.json`（由 Vite 构建自动生成） | 打开/切回前台/定时/WS 推送感知新版本 → 顶栏与侧栏亮起更新图标 → 点击刷新页面生效。 |
| **Desktop (Tauri v2)** | `/updates/desktop/manifest.json` + `/updates/desktop/latest.json` | 检测到对应平台（`darwin-aarch64` / `linux-x86_64` / `windows-x86_64` 等）新版后自动后台下载并校验 SHA-256 → 顶栏/侧栏亮起更新图标 → 点击自动安装并重启。 |
| **Mobile (Capacitor)** | `/updates/mobile/manifest.json`、Web 热更新包 `.zip`，可选 Android `.apk` 和 iOS 商店链接 | 原生壳版本足够时，后台下载并校验，点击后应用。启动 10 秒内未上报 `notifyAppReady` 会回滚。原生壳版本过低时引导升级。 |

## 切换宿主机时的更新来源

Web 和 PWA 从当前网页所在的部署目录检查版本。桌面端和移动原生壳优先使用当前宿主机的 Relay，直连本机或尚未选择宿主机时使用设置里保存的默认地址。启动时先恢复绑定，再检查更新。

切换到另一个 Relay 会清除旧的更新提示。新连接建立后，客户端会检查新来源。仍在返回的旧清单、下载进度和完成通知都会被忽略。Windows 的 WebView2 会取消原来的流式下载。桌面端安装前会核对所选更新包的 SHA-256，并重新校验本地文件。

## 发布移动端更新

首次在 `mobile/` 下用 `pnpm exec cap add android` 或 `pnpm exec cap add ios` 生成对应的原生工程。iOS 需要 macOS、Xcode 和 CocoaPods。回到仓库根目录后运行 `pnpm --filter @pi-go/mobile sync` 同步 Web 构建、插件和配置。已有设备若缺少 CapacitorUpdater 插件，需先安装一次带插件的新原生客户端。插件使用手动模式，关闭了自带的自动更新和统计上报。

```bash
# 从同一次 Web 构建打包，生成本地 updates/mobile/ 目录
pnpm --filter @pi-go/web build
pnpm hub publish-mobile --out ./updates --min-native 0.1.0
```

发布脚本默认读取打包后的 `version.json`，也可用 `--bundle` 指定已有 ZIP。声明的版本或构建 ID 与包内不一致时停止发布。旧包缺少该文件时，请用 `--version` 和 `--build-id` 传入「关于与更新」显示的实际值。不同内容使用不同下载地址，避免缓存串包。若提供了远程发布环境变量，发布命令还会向对应 Relay 上传。

`--min-native` 指原生应用的最低版本。版本不足时，Android 使用 `--apk` 指定的安装包，iOS 使用 `--ios-url` 指定的 HTTPS 链接。两者均可选。热更新包应由 HTTPS Relay 分发。启动后只复用版本、构建 ID 和 SHA-256 一致且下载完成的包。切换 Relay 后，即使旧请求在原生后台完成，也不会替换当前选中的包。

## 自动切换前的确认

新版 Relay 通过现有的 Host 连接下发滚动更新。自动切换前，Host 会再向 Relay 确认本机仍在调度列表中、策略允许自动更新且目标版本和包校验值仍然一致。确认期间有新任务时，会等空闲后重新确认。若连接中断或 10 秒内未收到确认，当前进程继续运行，已校验的包会保留。恢复连接后可在中枢重新发起更新。

这项检查需要同时升级 Relay 和 Host。旧版中枢下发的指令不含调度信息，Host 按原来的显式安装请求处理。已完成切换的主机不会因之后的暂停而回滚。

## 远程升级前的检查

Relay 的管理接口会分块接收更新包，单个文件上限为 256 MiB。退出上传或校验失败会清理临时文件，进程异常退出遗留的临时文件在启动时清理，保留最近 24 小时的文件。清单引用的本地包在发布和回滚前都要通过大小和 SHA-256 校验。远程 URL 的文件仍由客户端校验。

当前版本和上一版本引用的文件名不能用于其他内容。可以用原包重试或修复损坏的文件。重新构建时请使用新构建 ID，发布脚本会按文件内容生成下载地址。并发发布导致清单变化时，请先查看最新清单，再重试。回滚时若本地缺包，先补回校验值与旧清单一致的文件。

切换清单失败时，Relay 会尝试恢复上一份回滚清单。如果恢复也失败，错误消息会列出留在对应更新目录下的 `.manifest-prev-*.bak` 文件名。检查可用空间和文件权限，核对备份中引用的安装包，再恢复 `manifest.prev.json`。启动清理会保留这类备份。

Relay 对更新包支持单段 HTTP 断点续传。使用反向代理时，请转发 `Range`，并保留上游的 `206`、`Content-Range` 和跨域响应头。测试时对已发布的安装包请求 `Range: bytes=0-9`，应返回 10 字节和以 `bytes 0-9/` 开头的范围。清单始终整份返回。

1. 先更新 Relay，再更新 Host 安装目录或容器镜像并重启 Supervisor。远程更新只会替换它启动的 Host 子进程。要使用新版启动超时和回滚逻辑，需要更新并重启父进程。重启前先确认任务已结束。
2. 用 `pnpm hub hub-status` 查看目标机器。单进程 `daemon` 可以检查和下载更新，但不会为了应用更新而退出，即使指定了 `--force`。需要自动切换时使用 `pi-go supervisor`。
3. 默认调度会等到 Pi 任务、待回复的 RPC、扩展弹窗、附件上传和 Pi 安装都结束，切换前还会再检查一次。等待超过 5 分钟的在线机器仍保留滚动升级顺序。新版 Relay 和 Host 会核对调度时的版本、构建 ID 和包的 SHA-256。等待空闲后会重新读取清单。已撤回或更换的版本需要重新调度，强制更新也会核对指定的包。切到手动模式会取消排队的自动重启，已明确发起的手动安装仍然有效。
4. 候选版本必须在默认 15 秒内报告启动就绪，随后再稳定运行 2.5 秒，才会成为当前版本并向 Relay 注册。提前退出或未报告就绪会计为一次失败。连续两次失败后退回上一可用版本或内置版本。就绪只表示本机服务启动成功，远程可达性还需在客户端验证。
5. 熔断发生后先检查 Host 日志及 `pnpm hub hub-status`。优先发布修复后的新构建。确认要让其余机器继续时使用 `pnpm hub hub-rollout --clear-breaker`。已回滚的机器默认跳过同一构建。强制更新可能中断任务。

如果 Relay 日志中出现 `HUB_POLICY_UNAVAILABLE`，自动更新会暂停，已有连接仍可继续使用。请先备份并修复 `RELAY_DATA_DIR/policy.json`，未指定数据目录时检查 `UPDATES_DIR/.hub/policy.json`，再重启 Relay。管理接口保存策略失败时会返回错误。若自动熔断触发时磁盘不可写，暂停仍在当前进程内生效，重启前需检查磁盘及策略文件。

如果 Host 提示无法读取 `releases/state.json`，请先备份宿主机配置目录中的 `releases/`，检查权限和磁盘，再从备份恢复状态文件。损坏期间 Host 会暂停更新并保留原文件，Supervisor 重新启动时可以使用内置 Host。恢复后可用 `pi-go update status` 确认当前版本和回滚版本，再重新检查更新。

如果 Supervisor 在记录启动次数、确认新版或回滚时无法写入状态文件，会保留待确认的版本，先启动可用的旧版或内置 Host。恢复写入权限和可用磁盘空间后，重启 Supervisor 即可按原启动次数继续验证或回滚。

批量命令省略 `--hosts` 会面向所有在线机器。指定目标时请填写非空 ID 列表，空列表或格式错误的请求会被拒绝。

---

## 通过 CLI / Agent 远程操作 Relay 中枢（推荐 `--ssh` 零本地密钥模式）

推荐直接通过 `--ssh <user@host>`（或环境变量 `PI_GO_RELAY_SSH`）走 SSH 管道访问服务器本机 `127.0.0.1:8787`，自动从远端 `~/pi-go/.env` 读取 `RELAY_SECRET`，**本地无需保存任何密钥，也无需向公网暴露 `/api/hub/*`**。

（若无 SSH 权限且在反向代理层放行了 `/api/hub/*`，也可改用 `--relay <url> --secret <RELAY_SECRET>`。）

### 1. 一键打包并通过 SSH 管道推送 Host 更新到 Relay

```bash
pnpm build

# 零本地密钥：打包后直接通过 SSH stdin 流式上传至远端 127.0.0.1:8787，按策略自动滚动更新在线 Host
pnpm hub publish-host \
  --ssh ubuntu@your-relay-server \
  --version 0.2.0 \
  --notes "性能优化与连接稳定性修复"

# 如需附带离线 Ed25519 签名，额外加上 --key ~/.config/pi-go-release/signing-key.json
```

### 2. 查看全量 Host 集群状态、调整策略与调度

```bash
# 查看 Relay 策略、当前发布包、滚动进度与所有在线 Host（Host/Pi 版本、状态、活跃会话数）
pnpm hub hub-status --ssh ubuntu@your-relay-server

# 调整全局策略（支持 --mode auto|manual|paused --strategy rolling|parallel --pause-on-rollback on|off）
pnpm hub hub-policy --ssh ubuntu@your-relay-server --mode auto --strategy rolling

# 立即触发滚动更新（熔断后可用 --clear-breaker 解除）
pnpm hub hub-rollout --ssh ubuntu@your-relay-server

# 批量更新所有在线 Host 的 Pi 内核（可选 --hosts id1,id2 --spec @earendil-works/pi-coding-agent@latest）
pnpm hub hub-pi-update --ssh ubuntu@your-relay-server

# 一键将 Relay 清单回滚至上一版本备份（manifest.prev.json）
pnpm hub hub-rollback --ssh ubuntu@your-relay-server --target host
```

### 3. Relay 中枢 HTTP 管理接口（默认建议仅绑定本机 `127.0.0.1:8787`，鉴权支持 `X-Relay-Secret` / `Authorization: Bearer`）

- `GET /api/hub/status`：获取策略、发布目录、滚动状态与全部在线 Host 遥测。
- `PATCH /api/hub/policy`：修改全局策略并立即广播给全部在线 Host。
- `POST /api/hub/rollout`：手动触发滚动/强制更新，可选解除熔断。
- `POST /api/hub/hosts/command`：向单台或多台 Host 下发 `host_check_update` / `host_apply_update` / `pi_inspect` / `pi_update` 并等待回执。
- `PUT /api/hub/publish/:target/:filename`：原子上传产物（支持 `X-Sha256` 校验）或 `manifest.json`（自动校验产物完整并触发 Host 调度）。
- `POST /api/hub/publish/:target/rollback`：回滚清单到上一版本。

> 前端「设置 → Relay 中继 → Relay Host 中枢（管理员）」也保留了可选折叠入口，输入 `RELAY_SECRET` 即可临时查看集群与触发操作。

---

## 桌面端安装本机 Host 和 Pi 内核

详细流程见 [Windows 安装与测试指南](WINDOWS_DESKTOP.md)。

- 在桌面端的「设置 → 本机 Host 与 Pi 内核」查看 Node.js、npm、Git、Bash、Host 和 Pi 版本。
  - 点击安装 Host 或 Pi 时，桌面端会复用本机工具，按需从 Node.js 和 Git for Windows（Windows）或 GitHub Desktop 的 dugite-native（macOS、Linux）下载缺少的运行依赖。下载内容经过 SHA-256 和启动验证后放在 `~/.pi-go/runtime/deps/`，不会修改系统 PATH。Windows 还会配置 Bash。支持 x64 和 ARM64 的[依赖清单](../desktop/src-tauri/src/dependencies/packages.json)，可按原文件名放入 `~/.pi-go/runtime/downloads/`。
  - **安装内置 Host** 直接使用随桌面应用构建的独立包，安装到 `~/.pi-go/runtime/host/`。构建命令 `pnpm --filter @pi-go/desktop run prepare:host` 只生成本地文件 `desktop/build/host.tar.gz`，无需向公共 npm 或 Relay 发布。
  - 在高级选项中可选择从自托管 Relay 安装。只有 `/updates/host/manifest.json` 返回 HTTP 404 时才回退到内置包。其他 HTTP 错误、包大小、SHA-256 或版本校验失败都会中止更新，保留原安装。下载源和 Host 启动时注册的 Relay 独立配置，请仅使用可信的 HTTPS 地址。
  - 仅在显式输入自定义 Host 包名时使用当前 npm 源。默认的 Pi 内核安装使用 npm 获取 `@earendil-works/pi-coding-agent@latest`，也可以指定版本或使用 `@mariozechner/pi-coding-agent`。桌面端先验证托管 Pi 的版本，再切换 `~/.pi-go/runtime/pi/`。可选的全局安装使用 `npm -g`，不提供此回退。
  - 点击「启动本机 Host」运行 Supervisor，再点「直连本机」完成回环配对。已配置的 Host 仍会按原配置连接 Relay，下载新版和切换运行版本由 Supervisor 的更新策略管理。
- **任意已连接宿主机「设置 → 关于与更新 → 宿主机 Pi 内核更新」**：
  - 通过 E2EE RPC（`host.piInfo` / `host.updatePi`）查询宿主机当前 `pi` 版本与 npm 最新版，一键安装/更新到 `<configDir>/pi-runtime`（Docker 部署下位于持久化卷 `pi_go_host_config`，重启容器不丢失，且新会话立即使用新内核，不打断进行中的任务）。
  - Host 会先在临时目录验证新命令能否启动，并核对实际运行版本、已下载的包名和包版本。使用 `latest` 等标签时同样检查，指定具体版本时还会核对版本号。校验失败会保留现有安装。
  - 共用同一本地配置目录的 Host 会检查是否已有进程在安装 Pi。安装意外中断后，下次启动会恢复已移走的旧版本，或保留已经就位的新版。Host 只处理带有自身安装标记的临时目录。若旧版备份、待安装文件和当前版本同时存在，会保留三者供人工核对。



## 发布桌面安装包

桌面端把新下载的安装包放在当前用户的应用缓存目录下。应用启动和新下载开始时会回收超过 24 小时、带有 Pi-Go 标记且未被其他窗口占用的更新文件。点击安装会重新校验文件并重置保留期，以便外部安装程序读取。应用缓存不可用时仍可通过系统临时目录更新。回收程序不会扫描系统临时目录或清理旧版遗留的无标记文件。

Linux AppImage 会在原目录复制并校验新文件，再原子交换两个文件。无法执行新版时会尝试还原，已有的 `.bak` 备份会保留。目标文件系统不支持原子交换时，应用会保留原版并提示手动更新。

使用 `pnpm --filter @pi-go/desktop tauri:build` 或 `tauri:build:windows-gnu` 后，安装包旁会生成同名的 `.pigo.json`，记录当前构建号和文件哈希。把两个文件保存在一起。Windows 请发布 NSIS 的 `*-setup.exe` 或 MSI。不同平台可以使用各自的构建号。

下面的命令把清单和安装包写入本地目录。执行前确认没有设置 `PI_GO_RELAY_SSH` 或 `PI_GO_RELAY_URL`，这两个变量会启用远程上传。

```sh
pnpm release:update publish-desktop --platform windows-x86_64 --file ./Pi-Go_0.1.0_x64-setup.exe --out ./updates
```

发布脚本会检查安装包和元数据是否一致，再使用带内容哈希的文件名。这样相同版本号的两次构建可以分别缓存。旧包缺少元数据时，请传入 `--build-id`，值取自该客户端的「关于与更新」页。清单与客户端构建号不同会导致重复提示更新。
