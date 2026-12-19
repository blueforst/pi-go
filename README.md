# Pi-Go

**Pi-Go** 是一个面向 [Pi Coding Agent](https://github.com/badlogic/pi-mono) 的 **DSH Go 风格三端统一客户端（Web / PWA、Desktop Tauri v2、Mobile Capacitor）** + **独立无头宿主机守护进程（`pi-go-host`）** + **零数据库自托管 E2EE 中继服务（`pi-go-relay`）**。

---

## 核心特性

- **三端统一前端 (`packages/web`)**
  - 一套 React 19 + Vite + Tailwind v4 + Zustand + Phosphor Icons 代码同时打包为 Web / PWA、桌面端（Tauri v2）与移动端（Capacitor iOS/Android）。
  - 完整采用 DSH Go 视觉与交互体系（Mist/Fog 语义色板、Light/Dark/System、3 档自适应侧边栏宽度与拖拽记忆、竖屏平板双栏布局、原生风格 `StreamRow` / `MarkdownBody` / `CodeBlock` / `ReplyActionRow` / `ChangeCard` 与 Mermaid 懒加载渲染）。
  - 完整兼容 Pi 原生配置（`~/.pi/agent/{auth,models,settings}.json`）：二级供应商/模型管理（已配置置顶、供应商搜索、模型搜索、自定义供应商、自定义 HTTP 请求头、自定义模型、主页顶栏快速切换）与 `/` 斜杠命令 3 路自动分发。
  - **无内置工具权限审批拦截**，遵循 Pi 原生自动执行哲学；预留 7 槽位 `PluginRegistry` 供后续按需接入 Magic Context 等扩展插件。
- **独立无头宿主机 (`packages/host`)**
  - 与桌面端 GUI 完全解耦，可直接作为 CLI / `systemd` 服务运行在无头 Linux 服务器、NAS、容器或 Mac 上。
  - 懒加载复用 `pi --mode rpc` 进程池，只读扫描历史 `.jsonl` 会话，严格按 `0x0A` 字节切分 JSONL 并透传 `MAGIC_CONTEXT_STORAGE_DIR`，原生兼容 Magic Context。
- **零数据库自托管 E2EE 中继 (`packages/relay`)**
  - 单二进制 / 单容器同时托管 `packages/web` 静态页（同源自动发现 Relay，无需手填地址）与 WebSocket 盲转。
  - 全链路 **X25519 + Ed25519 + HKDF-SHA256 + AES-256-GCM** 端到端加密（中继仅转发密文二进制帧）。
  - **首次绑定**：60 秒滚动 8 位 Crockford Base32 配对码（`SHA-256` 哈希查询 + 5 次/分限流 + 3 次熔断）+ 4 位 SAS 双向核验。
  - **老设备重连**：Ed25519 Challenge-Response 在线感知（零信息泄露），宿主机吊销设备实时踢下线。

---

## 仓库结构

```text
pi-go/
├── packages/
│   ├── protocol/   # @pi-go/protocol — E2EE 握手/加解密、分片协议、RPC 类型、.pigo-hosts 迁移包
│   ├── relay/      # @pi-go/relay    — 零数据库自托管 E2EE 中继 + Web 静态托管 + Dockerfile
│   ├── host/       # @pi-go/host     — 独立无头 pi-go-host 守护进程与 CLI (systemd 支持)
│   └── web/        # @pi-go/web      — DSH Go 风格三端统一 React 前端
├── desktop/        # @pi-go/desktop  — Tauri v2 桌面封装壳（含登录 Shell PATH 与可选本地 Host 管理）
└── mobile/         # @pi-go/mobile   — Capacitor iOS / Android 封装壳与扫码配对解析
```

---

## 快速开始

### 1. 安装与构建

```bash
pnpm install
pnpm build
pnpm test
```

### 2. 部署自托管 E2EE 中继（推荐 Docker）

```bash
# 本地启动中继（自动托管 packages/web/dist）
PORT=8787 \
RELAY_SECRET=replace-with-strong-secret \
WEB_DIST_DIR=./packages/web/dist \
node packages/relay/dist/cli.js
```

或直接构建容器镜像：

```bash
docker build -f packages/relay/Dockerfile -t pi-go-relay .
docker run -d --name pi-go-relay -p 8787:8787 \
  -e RELAY_SECRET=replace-with-strong-secret \
  pi-go-relay
```

### 3. 在宿主机（含无头 Linux）运行 `pi-go-host`

```bash
# 初始化宿主机密钥并绑定自托管中继
node packages/host/dist/cli.js init --name "linux-devbox" --relay https://pi.yourdomain.com --secret replace-with-strong-secret

# 前台运行守护进程
node packages/host/dist/cli.js daemon

# 在宿主机生成 60 秒滚动 8 位配对码（供陌生浏览器 / 手机绑定）
node packages/host/dist/cli.js pair

# 生成 Linux systemd 用户服务单元
node packages/host/dist/cli.js service install
```

### 4. 启动三端客户端

```bash
# Web 开发模式
pnpm dev:web

# 桌面端 (Tauri v2)
pnpm --filter @pi-go/desktop dev

# 移动端同步到 iOS / Android 工程 (Capacitor)
pnpm --filter @pi-go/mobile sync
```

---

## 致谢与协议

- 界面设计体系与交互规范致敬开源项目 [DSH Go (`ccch1mneyyy/dsh-go`)](https://github.com/ccch1mneyyy/dsh-go)。
- 底层 Agent 运行时基于 [Pi Coding Agent (`@mariozechner/pi-coding-agent`)](https://github.com/badlogic/pi-mono)。
- License: **MIT**
