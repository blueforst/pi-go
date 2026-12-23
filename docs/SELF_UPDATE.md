# 通过 Relay 分发四端自更新（Zero-Trust Self-Update）

Pi-Go 支持直接通过自托管 `@pi-go/relay` 向 **Host 宿主机、Web / PWA、Desktop (Tauri v2)、Mobile (Capacitor)** 分发更新，同时保持原有的 **零信任中继（Zero-Trust Relay）** 安全模型。

## 安全模型

- **离线发布签名密钥（Ed25519）**：发布私钥只保存在本地发布机，**绝不上传到 Relay 服务器**。
- **公钥校验 + SHA-256 完整性校验**：Host / 客户端在下载更新前先用本地信任的公钥验证 `manifest.json` 的 Ed25519 签名，再校验下载产物的 SHA-256 与精确字节数。即使 Relay 被攻破，也无法伪造或篡改更新包。
- **双槽切换 + 启动失败自动回滚**：Host 运行在轻量 `supervisor` 进程下（Docker 镜像和 `pi-go service install` 默认启用）。新版本启动失败连续 2 次会自动回滚至上一稳定版本，并记录 `rollbackFrom` 防止死循环。

---

## 各端更新机制

| 端 | 分发端点（Relay） | 更新行为 |
| --- | --- | --- |
| **Host 宿主机** | `/updates/host/manifest.json` + `.tar.gz` | 长期在线；Relay 变更推送或定时轮询触发 → 验签下载解包 → 等待所有 Pi 会话空闲 → 退出码 `42` 由 Supervisor 原子切换重启（失败自动回滚）。 |
| **Web / PWA** | `/version.json`（由 Vite 构建自动生成） | 打开/切回前台/定时/WS 推送感知新版本 → 顶栏与侧栏亮起更新图标 → 点击刷新页面生效。 |
| **Desktop (Tauri v2)** | `/updates/desktop/manifest.json` + `/updates/desktop/latest.json` | 检测到对应平台（`darwin-aarch64` / `linux-x86_64` / `windows-x86_64` 等）新版后自动后台下载并校验 SHA-256 → 顶栏/侧栏亮起更新图标 → 点击自动安装并重启。 |
| **Mobile (Capacitor / PWA)** | `/updates/mobile/manifest.json` + Web bundle `.zip`（+ 可选 Android `.apk` / iOS 商店链接） | 兼容当前原生壳时自动后台下载 Web OTA 包，点击秒切新版本（10s 内未上报 `notifyAppReady` 自动回滚）；若 `minNativeVersion` 提高则引导下载 APK 或跳转 TestFlight/App Store。 |

---

## 快速上手：发布一次 Host 更新

### 1. 生成离线签名密钥（仅需一次，留在本地）

```bash
pnpm build
node scripts/release-update.mjs keygen
```

记下输出的 `publicKey`（私钥保存在 `~/.config/pi-go-release/signing-key.json`，切勿复制到 Relay）。

### 2. 在 Host 端配置信任公钥

- **Docker Compose**：在 `.env` 中配置 `PI_GO_UPDATE_PUBLIC_KEYS=<你的publicKey>`（可选 `PI_GO_AUTO_UPDATE=true`）。
- **裸机 / macOS / Linux**：
  ```bash
  pi-go update trust-key "<你的publicKey>"
  pi-go supervisor
  ```

### 3. 打包签名并发布到 Relay 的 `./updates` 目录

```bash
# 发布 Host 自更新包（包含自包含运行依赖）
node scripts/release-update.mjs publish-host \
  --key ~/.config/pi-go-release/signing-key.json \
  --out ./updates \
  --version 0.2.0 \
  --notes "性能优化与连接稳定性修复"

# 发布 Desktop 安装包（可针对多平台多次执行，自动合并至同一版本 manifest）
node scripts/release-update.mjs publish-desktop \
  --key ~/.config/pi-go-release/signing-key.json \
  --platform darwin-aarch64 \
  --file ./Pi-Go_0.2.0_aarch64.dmg \
  --out ./updates \
  --version 0.2.0

# 发布 Mobile Web OTA 包（可选附带 Android APK 或 iOS TestFlight/App Store 链接）
node scripts/release-update.mjs publish-mobile \
  --key ~/.config/pi-go-release/signing-key.json \
  --out ./updates \
  --version 0.2.0 \
  --min-native 0.1.0
```

把 `./updates/` 同步到 Relay 服务器挂载目录（[`docker-compose.yml`](../docker-compose.yml) 默认只读挂载 `./updates:/app/updates:ro`），Relay 会在 15 秒内检测到清单更新并通过 WebSocket 主动推送 `update_available` 给在线的 Host 和客户端。

---

## 桌面端一键安装本机 Host / Pi 与更新 Pi 内核

- **桌面端「设置 → 本机 Host 与 Pi 内核」**：
  - 自动探测本机 Node.js、npm、`pi-go-host` 与 `pi` 内核版本及 npm 最新版本。
  - **一键安装本机 Host**：优先从已配置 Relay 的 `/updates/host/manifest.json` 极速下载校验版独立包到 `~/.pi-go/runtime/host/`，若 Relay 未托管则自动回退 `npm install --prefix`，无需 `sudo`；并支持直接启停本机 Host（Supervisor 托管模式）。
  - **一键安装 / 更新本机 Pi 内核**：默认免 `sudo` 安装/更新 `@earendil-works/pi-coding-agent@latest` 到 `~/.pi-go/runtime/pi/`（可选指定版本、切换 `@mariozechner/pi-coding-agent` 或全局 `-g` 安装），桌面端启动本机 Host 时自动注入 `PATH` 与 `PI_BIN`。
- **任意已连接宿主机「设置 → 关于与更新 → 宿主机 Pi 内核更新」**：
  - 通过 E2EE RPC（`host.piInfo` / `host.updatePi`）查询宿主机当前 `pi` 版本与 npm 最新版，一键安装/更新到 `<configDir>/pi-runtime`（Docker 部署下位于持久化卷 `pi_go_host_config`，重启容器不丢失，且新会话立即使用新内核，不打断进行中的任务）。

