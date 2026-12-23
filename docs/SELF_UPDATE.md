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
| **Mobile (Capacitor / PWA)** | `/updates/mobile/manifest.json` + Web bundle `.zip`（+ 可选 Android `.apk` / iOS 商店链接） | 兼容当前原生壳时自动后台下载 Web OTA 包，点击秒切新版本（10s 内未上报 `notifyAppReady` 自动回滚）；若 `minNativeVersion` 提高则引导下载 APK 或跳转 TestFlight/App Store。 |

---

## 通过 CLI / Agent 远程操作 Relay 中枢（免 SSH / scp）

所有中枢命令默认读取环境变量 `PI_GO_RELAY_URL` 与 `RELAY_SECRET`（也可通过 `--relay` / `--secret` 显式传入）。

### 1. 一键打包并远程推送 Host 更新到 Relay

```bash
pnpm build

# 默认自建 Relay 直信模式（无需 --key），上传后自动按 Relay 策略滚动更新在线 Host
pnpm hub publish-host \
  --relay https://your-relay.example.com/pi-go \
  --secret "$RELAY_SECRET" \
  --version 0.2.0 \
  --notes "性能优化与连接稳定性修复"

# 如需附带离线 Ed25519 签名，只需额外加上 --key ~/.config/pi-go-release/signing-key.json
```

### 2. 查看全量 Host 集群状态、调整策略与调度

```bash
# 查看 Relay 策略、当前发布包、滚动进度与所有在线 Host（Host/Pi 版本、状态、活跃会话数）
pnpm hub hub-status

# 调整全局策略（支持 --mode auto|manual|paused --strategy rolling|parallel --pause-on-rollback on|off）
pnpm hub hub-policy --mode auto --strategy rolling

# 立即触发滚动更新（熔断后可用 --clear-breaker 解除）
pnpm hub hub-rollout

# 批量更新所有在线 Host 的 Pi 内核（可选 --hosts id1,id2 --spec @earendil-works/pi-coding-agent@latest）
pnpm hub hub-pi-update

# 一键将 Relay 清单回滚至上一版本备份（manifest.prev.json）
pnpm hub hub-rollback --target host
```

### 3. Relay 中枢 HTTP 管理接口（均需 `Authorization: Bearer <RELAY_SECRET>`）

- `GET /api/hub/status`：获取策略、发布目录、滚动状态与全部在线 Host 遥测。
- `PATCH /api/hub/policy`：修改全局策略并立即广播给全部在线 Host。
- `POST /api/hub/rollout`：手动触发滚动/强制更新，可选解除熔断。
- `POST /api/hub/hosts/command`：向单台或多台 Host 下发 `host_check_update` / `host_apply_update` / `pi_inspect` / `pi_update` 并等待回执。
- `PUT /api/hub/publish/:target/:filename`：原子上传产物（支持 `X-Sha256` 校验）或 `manifest.json`（自动校验产物完整并触发 Host 调度）。
- `POST /api/hub/publish/:target/rollback`：回滚清单到上一版本。

> 前端「设置 → Relay 中继 → Relay Host 中枢（管理员）」也保留了可选折叠入口，输入 `RELAY_SECRET` 即可临时查看集群与触发操作。

---

## 桌面端一键安装本机 Host / Pi 与更新 Pi 内核

- **桌面端「设置 → 本机 Host 与 Pi 内核」**：
  - 自动探测本机 Node.js、npm、`pi-go-host` 与 `pi` 内核版本及 npm 最新版本。
  - **一键安装本机 Host**：优先从已配置 Relay 的 `/updates/host/manifest.json` 极速下载校验版独立包到 `~/.pi-go/runtime/host/`，若 Relay 未托管则自动回退 `npm install --prefix`，无需 `sudo`；并支持直接启停本机 Host（Supervisor 托管模式）。
  - **一键安装 / 更新本机 Pi 内核**：默认免 `sudo` 安装/更新 `@earendil-works/pi-coding-agent@latest` 到 `~/.pi-go/runtime/pi/`（可选指定版本、切换 `@mariozechner/pi-coding-agent` 或全局 `-g` 安装），桌面端启动本机 Host 时自动注入 `PATH` 与 `PI_BIN`。
- **任意已连接宿主机「设置 → 关于与更新 → 宿主机 Pi 内核更新」**：
  - 通过 E2EE RPC（`host.piInfo` / `host.updatePi`）查询宿主机当前 `pi` 版本与 npm 最新版，一键安装/更新到 `<configDir>/pi-runtime`（Docker 部署下位于持久化卷 `pi_go_host_config`，重启容器不丢失，且新会话立即使用新内核，不打断进行中的任务）。


