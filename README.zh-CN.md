<p align="center">
  <img src="./docs/assets/pi-go-icon.png" alt="Pi-Go Icon" width="96" height="96" />
</p>

<h1 align="center">Pi-Go</h1>

**Language**: [English](./README.md) | 简体中文

> **本项目完全由 Gemini 4 Neon 开发与维护。**
>
> 前端视觉体系、布局节奏与交互体验深度借鉴自开源项目 [DSH Go (`ccch1mneyyy/dsh-go`)](https://github.com/ccch1mneyyy/dsh-go)。

**Pi-Go** 是面向 [Pi Coding Agent](https://github.com/badlogic/pi-mono) 的自托管端到端加密（E2EE）远控与三端统一客户端方案，由 **前端客户端（Web / PWA · Desktop · Mobile）**、**零数据库盲转中继（`pi-go-relay`）** 与 **独立无头宿主机守护进程（`pi-go-host`）** 三部分解耦组成。

---

## 系统架构与组件关系

`Relay` 与 `Host` 完全解耦：中继仅负责静态托管与端到端加密二进制帧的盲转发（不存数据库、不持有明文与密钥），宿主机主动外连中继并在本地拉起 `pi --mode rpc` 进程池执行实际任务；同一前端可绑定并切换多台宿主机，也可在局域网/本机直连宿主机。

```mermaid
flowchart LR
    subgraph Client["前端客户端 (packages/web · Tauri · Capacitor)"]
        UI["DSH Go 风格三端 UI\n(React 19 + Vite + Zustand)"]
        CryptoC["客户端 E2EE 引擎\n(X25519 / Ed25519 / AES-256-GCM)"]
        UI <--> CryptoC
    end

    subgraph Relay["自托管中继 (packages/relay · 零数据库)"]
        Static["静态站点托管\n(同源下发 packages/web/dist)"]
        WSRelay["WebSocket 密文盲转\n(仅路由配对与加密帧，不可见明文)"]
    end

    subgraph HostMachine["宿主机环境 (Linux / NAS / Docker / macOS)"]
        subgraph Host["pi-go-host 守护进程 (packages/host)"]
            CryptoH["宿主机 E2EE 与设备认证\n(一次性配对链接 / Ed25519 鉴权)"]
            Daemon["会话调度 · 配置同步 · 插件 RPC\n(标题总结 / 模型探测 / 只读统计)"]
            CryptoH <--> Daemon
        end

        subgraph PiRuntime["Pi 运行时与本地状态"]
            PiProc["Pi Coding Agent 进程池\n(pi --mode rpc · JSONL 0x0A)"]
            PiFiles["~/.pi/agent/\n(auth / models / settings / .jsonl)"]
            Workspace["本地代码工作区\n(Git 仓库与文件)"]
            MagicCtx["Magic Context 插件 (可选)\n(@cortexkit/pi-magic-context · context.db)"]
        end

        Daemon <-->|"stdin / stdout JSONL"| PiProc
        Daemon <-->|"读写配置 / 只读历史"| PiFiles
        Daemon -.->|"只读 SQLite 监控"| MagicCtx
        PiProc <--> Workspace
        PiProc <--> PiFiles
        PiProc -.-> MagicCtx
    end

    UI -.->|"HTTPS 加载页面"| Static
    CryptoC <-->|"WSS 端到端加密信道"| WSRelay
    WSRelay <-->|"WSS 宿主机主动外连 (无需公网 IP)"| CryptoH
    CryptoC -.->|"可选：WS 局域网 / 本机直连"| CryptoH
```

### 四者职责速览

| 组件 | 位置 | 核心职责 |
| :--- | :--- | :--- |
| **前端 (`packages/web`)** | 浏览器 / PWA / Tauri / Capacitor | 提供对话流、多工作区会话管理、自定义概览面板、模型与插件配置；所有业务载荷在端侧完成加解密 |
| **Relay (`packages/relay`)** | 任意公网节点 / 反向代理后 | 托管前端静态构建产物并转发 WebSocket 密文帧；零数据库、无状态、与宿主机完全解耦 |
| **Host (`packages/host`)** | 开发机 / Linux 服务器 / NAS / 容器 | 无头守护进程，负责设备配对与吊销、管理 `pi` 进程池、读写 Pi 配置、扫描会话与扩展数据 |
| **Pi (`pi-coding-agent`)** | 宿主机本地 | 实际执行代码编辑、终端命令、工具调用与多模型推理的 Agent 运行时（支持 Magic Context 等扩展） |

---

## 核心特性

### 1. 前端客户端（`packages/web`）
- **会话引用** 在左侧会话的「更多操作」中复制会话 ID，粘贴到同一宿主机上的另一会话。可以指定起始轮次，默认读取最近 24 轮。发送后，引用的用户和助手正文会进入接收会话的模型请求及历史记录。
- [**聊天附件**](docs/CHAT_ATTACHMENTS.md) 支持选择和拖放文件、粘贴图片、断点续传及从历史恢复附件。单文件最多 20 MiB，每条消息最多 8 个、合计 40 MiB，其中图片合计最多 12 MiB。
- [**使用统计**](docs/HOST_USAGE.md) 在设置里查看当前宿主机的 Token 活动、模型趋势、预估费用、调用次数和缓存命中率，可按模型和供应商查看明细。
- **借鉴 DSH Go 的界面与交互设计**：参考 [DSH Go](https://github.com/ccch1mneyyy/dsh-go) 的 Mist/Fog 语义色板与玻璃拟态规范，支持 Light / Dark / System 主题、无边框折叠侧边栏（仅保留悬浮触发键）、可拖拽宽度记忆、右侧 `ConversationPanel` 与 `PanelCard` 卡片体系、边缘滚动淡出以及平板双栏自适应布局。
- **会话与数据管理**：左侧边栏支持会话置顶、重命名、归档与删除；设置内提供「数据管理」视图，可查看 Pi 本地磁盘占用，并管理、复原或彻底删除已归档会话。
- **可自定义概览与对话详情**：右侧概览面板支持编辑模式增删与拖拽排序卡片（会话概览、上下文用量与压缩/缓存命中/TPS、快捷设置、变更文件、最近动态等），详情页提供工具执行轨迹、Git 分支、文件改动与上下文视图。
- **完整的 Pi 模型与供应商管理**：
  - 自动加载 Pi 内置全量供应商与模型目录，支持搜索、已配置置顶、自定义供应商、自定义 HTTP 请求头、自定义模型与主页顶栏快速切换。
  - 支持进入模型详情调整上下文窗口、最大输出 Token、多模态能力（图片/视频）、推理等级，并内置模型在线可用性测试。
  - 支持配置**标题总结模型**，在新会话发送首句提示词时自动异步总结并更新会话标题。
- **富文本对话与无缝操控**：支持 Markdown、代码高亮、KaTeX 公式与 Mermaid 懒加载图表渲染；默认消息排队发送；支持 `/` 斜杠命令自动补全与键盘导航；遵循 Pi 自动执行理念，不做前端权限弹窗拦截。
- **插件化扩展体系（`PluginRegistry`）**：内置第一方 **Magic Context** 插件，启用后自动挂载 Magic Context 概览卡片、替换原生「上下文」详情页展示 `ctx-status` 数据，并在设置页提供 Historian / Dreamer 模型配置。

### 2. 独立无头宿主机（`packages/host`）
- 与 Relay 和桌面 GUI 彻底解耦，可通过 CLI、Docker 或 `systemd` 在无头 Linux 服务器、NAS、容器中独立运行。
- 懒加载复用 `pi --mode rpc` 进程池，严格按 `0x0A` 切分 JSONL 协议帧，只读扫描历史 `.jsonl` 会话并透传 `MAGIC_CONTEXT_STORAGE_DIR`。
- 内置 `node:sqlite` 只读访问能力，安全读取 Magic Context `context.db` 状态而无原生二进制编译依赖。

### 3. 零数据库自托管 E2EE 中继（`packages/relay`）
- 单容器同时提供 `packages/web` 静态资源托管（同源自动发现 Relay 地址）与 WebSocket 密文路由。
- 全链路采用 **X25519 + Ed25519 + HKDF-SHA256 + AES-256-GCM** 端到端加密。
- **首次绑定** 在 Host 上执行 `pi-go pair`，将完整链接粘贴到客户端的「设置 → 自托管 Relay → 链接直连」，或在浏览器打开链接后确认目标。链接一次有效，请勿公开。连接已有 Host 时可用 `pi-go pair --ttl 90` 指定 90 秒有效期。
- **已绑定重连**：Ed25519 Challenge-Response 无感重连；宿主机可随时吊销设备并实时踢下线。

---

## 仓库结构

```text
pi-go/
├── packages/
│   ├── protocol/   # @pi-go/protocol — E2EE 握手与加解密、分片协议、RPC 类型定义
│   ├── relay/      # @pi-go/relay    — 零数据库自托管 E2EE 中继 + Web 静态托管 + Dockerfile
│   ├── host/       # @pi-go/host     — 独立无头 pi-go-host 守护进程、CLI 与 Dockerfile
│   └── web/        # @pi-go/web      — 借鉴 DSH Go 设计的三端统一 React 前端
├── desktop/        # @pi-go/desktop  — Tauri v2 桌面端封装壳
├── mobile/         # @pi-go/mobile   — Capacitor iOS / Android 移动端封装壳
└── docker-compose.yml
```

---

## 快速开始

外网部署、切网重连和任务超时处理请参阅[外网连接和任务恢复](docs/CONNECTION_RECOVERY.md)。
长会话内存管理、历史分页和压力测试请参阅[长会话性能复测](docs/LONG_SESSION_PERFORMANCE.md)。
通过 Relay 分发四端离线签名自更新请参阅[四端自更新指南](docs/SELF_UPDATE.md)。
Windows 桌面端安装内置 Host 或 Pi 时会自动补齐 Node.js、npm、Git 和 Bash。离线包、取消与重试方法见 [Windows 安装与测试指南](docs/WINDOWS_DESKTOP.md)。

### 方式一：Docker Compose 一键部署（Relay + Host）

```bash
# 1. 准备环境变量（设置中继密钥与宿主机名称）
cat <<'EOF' > .env
RELAY_SECRET=replace-with-strong-secret
PI_GO_HOST_NAME=my-linux-host
PI_GO_WORKSPACE_MOUNT=./workspace
EOF

# 2. 构建并启动 relay 与 host 容器
docker compose up -d --build

# 3. 检查服务健康状态（hostsOnline: 1 表示宿主机已连上中继）
curl -sf http://127.0.0.1:8787/healthz

# 4. 在宿主机容器生成一次性配对链接，复制完整网址到客户端或在浏览器打开
docker exec -it pi-go-host node packages/host/dist/cli.js pair
```

跨设备连接时，在启动容器前将 `PI_GO_PUBLIC_RELAY_URL=https://relay.example.com/pi-go` 写入 `.env`，保留完整的反向代理路径。Compose 默认链接使用 Docker 所在机器的回环地址和映射端口。

> `relay` 与 `host` 完全解耦，你可以只在公网服务器运行 `relay`，在多台内网开发机或 NAS 上分别运行 `pi-go-host` 指向同一个 `PI_GO_RELAY_URL`。

### 方式二：从源码本地运行与开发

要求：`Node.js >= 22`、`pnpm >= 10`、宿主机已安装 `@earendil-works/pi-coding-agent`（`pi` 命令可用）。

```bash
# 安装依赖、全量构建并运行测试
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
```

构建后可运行 `pnpm check:web` 检查桌面和手机宽度下的浏览器交互。测试使用本地临时 Host 和 Relay，不调用模型。如果 Chrome、Chromium 或 Edge 安装在非默认位置，可将 `PI_GO_CHROMIUM` 指向浏览器可执行文件。

| 可选复测命令 | 用途 |
| --- | --- |
| `node scripts/check-web.mjs --usage` | 单独检查使用统计的桌面、窄屏及深色主题 |
| `node scripts/check-web.mjs --history --large` | 在桌面和手机宽度下检查单轮 1,603 个改动文件、4,097 行表格及列表的分页、跨页筛选和完整回复复制 |
| `pnpm check:large-history --large` | 用 81,000 轮临时数据验证长会话列表、分页和用量 |
| `pnpm check:large-git` | 在临时仓库生成 48,000 个已修改文件和 12,000 个未跟踪文件，验证浏览器跳页、按需加载和渲染行数 |
| `pnpm check:pi-install` | 用本机临时 npm 源和模拟包检查 Pi 升级及失败回滚 |
| `pnpm check:attachments` | 让已安装的 Pi 读取附件并处理图片 |
| `pnpm check:live-chat` | 通过浏览器和已安装的 Pi 检查流式断线恢复和统计 |

最后两项使用本机模拟模型服务，可通过 `PI_BIN` 指定 Pi 的可执行文件。无需供应商凭据。

启动自托管中继：

```bash
PORT=8787 \
RELAY_SECRET=replace-with-strong-secret \
WEB_DIST_DIR=./packages/web/dist \
node packages/relay/dist/cli.js
```

在宿主机初始化并启动 `pi-go-host`：

```bash
# 初始化宿主机身份并关联中继
node packages/host/dist/cli.js init \
  --name "linux-devbox" \
  --relay https://pi.yourdomain.com \
  --secret replace-with-strong-secret

# 添加工作区并启动守护进程
node packages/host/dist/cli.js workspaces add /path/to/your/project
node packages/host/dist/cli.js daemon

# 另开终端生成配对链接（或输出 systemd 用户服务配置）
node packages/host/dist/cli.js pair
node packages/host/dist/cli.js service install
```

本地前端 / 桌面端 / 移动端开发：

```bash
# Web 开发模式
pnpm dev:web

# 桌面端 (Tauri v2)
pnpm --filter @pi-go/desktop dev

# 移动端同步 (Capacitor)
pnpm --filter @pi-go/mobile sync
```

---

## 开发维护、致谢与协议

- **开发与维护**：本项目完全由 **Gemini 4 Neon** 开发与维护。
- **界面设计致谢**：前端视觉语言、布局细节与交互范式借鉴自开源项目 [DSH Go (`ccch1mneyyy/dsh-go`)](https://github.com/ccch1mneyyy/dsh-go)。
- **底层生态**：Agent 运行时基于 [Pi Coding Agent (`@earendil-works/pi-coding-agent`)](https://github.com/badlogic/pi-mono)，上下文记忆增强兼容 [Magic Context (`@cortexkit/pi-magic-context`)](https://www.npmjs.com/package/@cortexkit/pi-magic-context)。
- **开源协议**：**MIT**
