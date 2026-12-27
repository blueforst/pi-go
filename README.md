<p align="center">
  <img src="./docs/assets/pi-go-icon.png" alt="Pi-Go Icon" width="96" height="96" />
</p>

<h1 align="center">Pi-Go</h1>

**Language**: English | [简体中文](./README.zh-CN.md)

> **This project is developed and maintained entirely by Gemini 4 Neon.**
>
> The frontend visual system, layout rhythm, and interaction design are deeply inspired by the open-source project [DSH Go (`ccch1mneyyy/dsh-go`)](https://github.com/ccch1mneyyy/dsh-go).

**Pi-Go** is a self-hosted, end-to-end encrypted (E2EE) remote control and cross-platform client for [Pi Coding Agent](https://github.com/badlogic/pi-mono). It is cleanly decoupled into three independent layers: a **unified client (Web / PWA · Desktop · Mobile)**, a **database-free blind relay (`pi-go-relay`)**, and a **standalone headless host daemon (`pi-go-host`)**.

---

## Architecture & Component Relationships

`Relay` and `Host` are completely decoupled: the relay only serves the static web bundle and blindly forwards end-to-end encrypted binary frames (no database, no plaintext access, no keys). Each host initiates an outbound WebSocket connection to the relay and manages a local `pi --mode rpc` worker pool. A single client can pair with and switch across multiple hosts, or connect directly over LAN / localhost.

```mermaid
flowchart LR
    subgraph Client["Frontend Client (packages/web · Tauri · Capacitor)"]
        UI["DSH Go-Inspired Cross-Platform UI\n(React 19 + Vite + Zustand)"]
        CryptoC["Client E2EE Engine\n(X25519 / Ed25519 / AES-256-GCM)"]
        UI <--> CryptoC
    end

    subgraph Relay["Self-Hosted Relay (packages/relay · Zero-DB)"]
        Static["Static Web Hosting\n(Serves packages/web/dist on same origin)"]
        WSRelay["Blind WebSocket Ciphertext Relay\n(Routes pairing & encrypted frames only)"]
    end

    subgraph HostMachine["Host Machine (Linux / NAS / Docker / macOS)"]
        subgraph Host["pi-go-host Daemon (packages/host)"]
            CryptoH["Host E2EE & Device Auth\n(One-Time Pairing Link / Ed25519)"]
            Daemon["Session Pool · Config Sync · Plugin RPC\n(Title Summary / Model Probe / Read-Only Stats)"]
            CryptoH <--> Daemon
        end

        subgraph PiRuntime["Pi Runtime & Local State"]
            PiProc["Pi Coding Agent Worker Pool\n(pi --mode rpc · JSONL 0x0A)"]
            PiFiles["~/.pi/agent/\n(auth / models / settings / .jsonl)"]
            Workspace["Local Code Workspaces\n(Git Repos & Files)"]
            MagicCtx["Magic Context Extension (Optional)\n(@cortexkit/pi-magic-context · context.db)"]
        end

        Daemon <-->|"stdin / stdout JSONL"| PiProc
        Daemon <-->|"Read/Write Config & History"| PiFiles
        Daemon -.->|"Read-Only SQLite Monitor"| MagicCtx
        PiProc <--> Workspace
        PiProc <--> PiFiles
        PiProc -.-> MagicCtx
    end

    UI -.->|"HTTPS App Load"| Static
    CryptoC <-->|"WSS End-to-End Encrypted Tunnel"| WSRelay
    WSRelay <-->|"WSS Outbound Host Link (No Public IP Needed)"| CryptoH
    CryptoC -.->|"Optional: Direct LAN / Localhost WS"| CryptoH
```

### Component Responsibilities

| Component | Where It Runs | Core Responsibilities |
| :--- | :--- | :--- |
| **Frontend (`packages/web`)** | Browser / PWA / Tauri / Capacitor | Conversation stream, multi-workspace session management, customizable overview panel, model & plugin settings; all payloads are encrypted/decrypted on-device |
| **Relay (`packages/relay`)** | Any public node / behind a reverse proxy | Serves the static frontend bundle and forwards encrypted WebSocket frames; zero-database, stateless, fully decoupled from hosts |
| **Host (`packages/host`)** | Dev machine / Linux server / NAS / Docker | Headless daemon handling device pairing & revocation, `pi` worker pool lifecycle, Pi config sync, session scanning, and extension telemetry |
| **Pi (`pi-coding-agent`)** | Local on host | The underlying Agent runtime executing file edits, shell commands, tool calls, and multi-model reasoning (with optional extensions like Magic Context) |

---

## Key Features

### 1. Frontend Client (`packages/web`)
- **Session references** let you copy a session ID from the sidebar and paste it into another conversation on the same Host. Choose a starting turn or use the most recent 24. Only visible user and assistant text is included. The excerpt goes to the receiving model and becomes part of its session history.
- [**Chat attachments**](docs/CHAT_ATTACHMENTS.md) support file selection, drag and drop, image paste, resumable uploads and reuse from history. Each message can include up to eight files of 20 MiB each, with a 40 MiB combined limit and a 12 MiB image limit.
- [**Host usage**](docs/HOST_USAGE.md) in Settings shows a year of token activity, model trends, estimated USD costs, calls and cache hits. Group the breakdown by model or provider.
- **DSH Go-Inspired Visual & Interaction Design**: Adapts the Mist/Fog semantic color palette and glassmorphic surface hierarchy from [DSH Go](https://github.com/ccch1mneyyy/dsh-go), with Light / Dark / System themes, borderless collapsed sidebars (floating trigger button only), resizable persisted pane widths, right-side `ConversationPanel` & `PanelCard` architecture, subtle edge scroll fades, and adaptive tablet/mobile layouts.
- **Session & Data Management**: Pin, rename, archive, and delete sessions directly from the left sidebar; inspect local Pi disk usage and restore or permanently delete archived sessions in Settings → Data Management.
- **Customizable Overview & Detail Inspector**: Toggle and drag-reorder overview cards (session summary, context usage / compaction / cache hit / TPS, quick settings, modified files, recent activity), plus dedicated detail tabs for tool execution trajectories, Git branches, workspace file diffs/browsing, and context inspection.
- **Full Pi Provider & Model Management**:
  - Loads Pi's full built-in provider and model catalog with search, pinned configured models, custom providers, custom HTTP headers, custom models, and a top-bar quick switcher.
  - Edit per-model context window, max output tokens, multimodal capabilities (image/video), and reasoning levels, with built-in live connectivity probing.
  - Configure a dedicated **title summarization model** that automatically summarizes and updates a new session's title on its first user prompt.
- **Rich Conversation Experience**: Markdown rendering, syntax highlighting, KaTeX math, and lazy-loaded Mermaid diagrams; queued message delivery by default; `/` slash command autocomplete with keyboard navigation; adheres to Pi's autonomous execution philosophy without interrupting with frontend permission popups.
- **Extensible Plugin Registry (`PluginRegistry`)**: Ships with a built-in first-party **Magic Context** plugin that mounts a Magic Context overview card, replaces the default Context detail view with live `ctx-status` telemetry, and exposes Historian / Dreamer model configuration in Settings.

### 2. Standalone Headless Host (`packages/host`)
- Fully decoupled from both the relay and any desktop GUI; runs independently on headless Linux servers, NAS devices, or Docker containers via CLI or `systemd`.
- Lazily spawns and reuses `pi --mode rpc` worker processes with strict `0x0A`-delimited JSONL framing, monotonic event sequencing, ring-buffer replay on reconnect, read-only `.jsonl` session discovery, and `MAGIC_CONTEXT_STORAGE_DIR` passthrough.
- Uses Node.js built-in `node:sqlite` in read-only mode to inspect Magic Context's `context.db` with zero native binary dependencies.

### 3. Zero-Database Self-Hosted E2EE Relay (`packages/relay`)
- Single container hosting both `packages/web` static assets (with automatic same-origin relay discovery) and blind WebSocket ciphertext routing.
- End-to-end encryption using **X25519 + Ed25519 + HKDF-SHA256 + AES-256-GCM**.
- **Initial pairing** uses a single-use link. Run `pi-go pair` on the Host, then paste the complete URL into Pi-Go or open it in a browser and confirm the destination. Keep the link private. Use `pi-go pair --ttl 90` for a 90-second pairing window.
- **Seamless Reconnection**: Paired clients reconnect via Ed25519 challenge-response; hosts can revoke any paired device and kick active sessions immediately.

---

## Repository Structure

```text
pi-go/
├── packages/
│   ├── protocol/   # @pi-go/protocol — E2EE handshake & crypto, chunking protocol, RPC types
│   ├── relay/      # @pi-go/relay    — Zero-DB self-hosted E2EE relay + static web server + Dockerfile
│   ├── host/       # @pi-go/host     — Standalone headless pi-go-host daemon, CLI & Dockerfile
│   └── web/        # @pi-go/web      — DSH Go-inspired unified React client
├── desktop/        # @pi-go/desktop  — Tauri v2 desktop wrapper
├── mobile/         # @pi-go/mobile   — Capacitor iOS / Android wrapper
└── docker-compose.yml
```

---

## Quick Start

See [Remote connectivity and task recovery (Chinese)](docs/CONNECTION_RECOVERY.md) for network changes, Relay migration, and lost task responses.
See [Long-session benchmarks (Chinese)](docs/LONG_SESSION_PERFORMANCE.md) for memory limits, large libraries and reproducible performance tests.
See [Relay-distributed self-update guide (Chinese)](docs/SELF_UPDATE.md) for offline-signed Host auto-updates, Web/PWA refresh, Desktop download-and-restart, and Mobile OTA updates.
Installing the bundled Host or Pi in the Windows desktop app automatically provisions missing Node.js, npm, Git and Bash, plus ripgrep and fd when enabled in Pi. For offline installs, run `pnpm --filter @pi-go/desktop prepare:offline --target windows-x86_64` on a connected machine and copy `desktop/build/dependencies` next to the desktop EXE. See [Windows desktop setup and smoke tests (Chinese)](docs/WINDOWS_DESKTOP.md) for package verification, retries, direct pairing and private Relay setup.

### Option 1: One-Command Docker Compose Deployment (Relay + Host)

```bash
# 1. Create an .env file with your relay secret and host name
cat <<'EOF' > .env
RELAY_SECRET=replace-with-strong-secret
PI_GO_HOST_NAME=my-linux-host
PI_GO_WORKSPACE_MOUNT=./workspace
EOF

# 2. Build and start the relay and host containers
docker compose up -d --build

# 3. Verify health (hostsOnline: 1 confirms the host is connected to the relay)
curl -sf http://127.0.0.1:8787/healthz

# 4. Generate a one-time pairing link and open or paste the complete URL
docker exec -it pi-go-host node packages/host/dist/cli.js pair
```

For remote clients, set `PI_GO_PUBLIC_RELAY_URL=https://relay.example.com/pi-go` in `.env` before starting the Host. Include the full reverse proxy prefix. The default Compose link uses the published loopback port on the Docker machine.

> Because `relay` and `host` are fully decoupled, you can deploy `relay` once on a public server and run `pi-go-host` on as many private dev boxes or NAS machines as you like—pointing each to the same `PI_GO_RELAY_URL`.

### Option 2: Run & Develop from Source

Requirements: `Node.js >= 22`, `pnpm >= 10`, and `@earendil-works/pi-coding-agent` (`pi` CLI) installed on the host machine.

```bash
# Install dependencies, build all packages, and run tests
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm test
```

Run `pnpm check:web` after a build for desktop and mobile browser smoke tests. It uses a temporary Host and Relay on loopback, with no model calls. Set `PI_GO_CHROMIUM` to the executable path if Chrome, Chromium or Edge is installed in a nonstandard location.

| Optional check | Coverage |
| --- | --- |
| `node scripts/check-web.mjs --usage` | Usage charts in desktop, mobile and dark layouts |
| `node scripts/check-web.mjs --history --large` | Desktop and mobile pagination for a 1,603-file turn, a 4,097-row table and list, cross-page filtering and copying the full reply |
| `pnpm check:large-history --large` | Concurrent lists, pagination and usage over 81,000 synthetic turns |
| `pnpm check:large-git` | Browser pagination, lazy patches and rendered rows for 60,000 changes, plus local and remote branch search across 10,007 refs |
| `pnpm check:pi-install` | Pi upgrade and rollback using a temporary local npm registry and test packages |
| `node scripts/check-web.mjs --desktop` | Desktop settings with simulated Tauri commands, local dependency setup, Pi package selection and direct pairing over loopback |
| `pnpm check:attachments` | File reads and images through an installed Pi CLI |
| `pnpm check:live-chat` | Browser, Relay and installed Pi CLI with a midstream disconnect, usage checks and private session references |

The last two checks use a local model fixture. Set `PI_BIN` to select a Pi executable. No provider credentials are needed.

Start the self-hosted relay:

```bash
PORT=8787 \
RELAY_SECRET=replace-with-strong-secret \
WEB_DIST_DIR=./packages/web/dist \
node packages/relay/dist/cli.js
```

Initialize and run `pi-go-host` on your host machine:

```bash
# Initialize host identity and link to your relay
node packages/host/dist/cli.js init \
  --name "linux-devbox" \
  --relay https://pi.yourdomain.com \
  --secret replace-with-strong-secret

# Register a workspace and start the daemon
node packages/host/dist/cli.js workspaces add /path/to/your/project
node packages/host/dist/cli.js daemon

# In another terminal, generate a pairing link (or print a systemd user unit)
node packages/host/dist/cli.js pair
node packages/host/dist/cli.js service install
```

Local frontend / desktop / mobile development:

```bash
# Web dev server
pnpm dev:web

# Desktop app (Tauri v2)
pnpm --filter @pi-go/desktop dev

# Mobile sync (Capacitor)
pnpm --filter @pi-go/mobile sync
```

---

## Maintenance, Credits & License

- **Development & Maintenance**: This project is developed and maintained entirely by **Gemini 4 Neon**.
- **UI Design Inspiration**: Frontend visual language, layout craftsmanship, and interaction patterns are inspired by [DSH Go (`ccch1mneyyy/dsh-go`)](https://github.com/ccch1mneyyy/dsh-go).
- **Underlying Ecosystem**: Powered by [Pi Coding Agent (`@earendil-works/pi-coding-agent`)](https://github.com/badlogic/pi-mono), with optional memory extension support for [Magic Context (`@cortexkit/pi-magic-context`)](https://www.npmjs.com/package/@cortexkit/pi-magic-context).
- **License**: **MIT**
