#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod command_capture;
mod host_bundle;
mod runtime_install;

use command_group::GroupChild;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, State};

const DEFAULT_HOST_PORT: u16 = 7788;
const DEFAULT_PI_PACKAGE: &str = "@earendil-works/pi-coding-agent";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

fn background_command(program: impl AsRef<std::ffi::OsStr>) -> Command {
    let command = Command::new(program);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let mut command = command;
        command.creation_flags(CREATE_NO_WINDOW);
        command
    }
    #[cfg(not(windows))]
    command
}

struct LocalHostState {
    child: Mutex<Option<ManagedHost>>,
    installing: Mutex<()>,
}

struct ManagedHost {
    process: GroupChild,
    port: u16,
}

impl ManagedHost {
    fn status(&self) -> LocalHostStatus {
        LocalHostStatus {
            running: true,
            managed_by_desktop: true,
            pid: Some(self.process.id()),
            direct_url: Some(format!("http://127.0.0.1:{}", self.port)),
        }
    }
}

impl Drop for ManagedHost {
    fn drop(&mut self) {
        // The supervisor spawns a daemon which in turn launches Pi workers.
        // Killing only the supervisor leaves a listener behind on the next start.
        if self.process.kill().is_ok() {
            let _ = self.process.wait();
        }
    }
}

struct StagedDesktopUpdate {
    file_path: PathBuf,
    sha256: String,
    _dir: tempfile::TempDir,
}

struct DesktopUpdateState {
    staged: Mutex<Option<StagedDesktopUpdate>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalHostStatus {
    running: bool,
    managed_by_desktop: bool,
    pid: Option<u32>,
    direct_url: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopEnvStatus {
    runtime_dir: String,
    node_installed: bool,
    node_version: Option<String>,
    node_path: Option<String>,
    npm_installed: bool,
    npm_version: Option<String>,
    host_installed: bool,
    host_managed: bool,
    host_version: Option<String>,
    host_path: Option<String>,
    host_running: bool,
    host_pid: Option<u32>,
    host_direct_url: Option<String>,
    pi_installed: bool,
    pi_managed: bool,
    pi_package: String,
    pi_version: Option<String>,
    pi_latest_version: Option<String>,
    pi_update_available: bool,
    pi_path: Option<String>,
    checked_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopInstallResult {
    ok: bool,
    source: String,
    version: Option<String>,
    path: Option<String>,
    output: String,
    error: Option<String>,
}

impl DesktopInstallResult {
    fn failure(source: &str, error: impl Into<String>) -> Self {
        Self {
            ok: false,
            source: source.into(),
            version: None,
            path: None,
            output: String::new(),
            error: Some(error.into()),
        }
    }
}

fn user_home_dir() -> PathBuf {
    #[cfg(unix)]
    {
        std::env::var("HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir())
    }
    #[cfg(windows)]
    {
        std::env::var("USERPROFILE")
            .map(PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir())
    }
}

fn desktop_runtime_root() -> PathBuf {
    user_home_dir().join(".pi-go").join("runtime")
}

fn managed_host_dir() -> PathBuf {
    desktop_runtime_root().join("host")
}

fn managed_pi_dir() -> PathBuf {
    desktop_runtime_root().join("pi")
}

/// Resolves the user's login-shell PATH on macOS/Linux so GUI-launched
/// Desktop instances can locate `node`, `npm`, `pi`, and `pi-go-host`
/// installed via nvm, fnm, mise, volta, or Homebrew.
fn resolve_login_shell_path() -> Option<String> {
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        let output = command_capture::output(
            Command::new(shell).args(["-lc", "printf %s \"$PATH\""]),
            Duration::from_secs(5),
        )
        .ok()?;
        if output.status.success() {
            let s = String::from_utf8(output.stdout).ok()?;
            if !s.trim().is_empty() {
                return Some(s.trim().to_string());
            }
        }
        std::env::var("PATH").ok()
    }
    #[cfg(not(unix))]
    {
        std::env::var("PATH").ok()
    }
}

fn build_effective_path() -> String {
    let sep = if cfg!(windows) { ";" } else { ":" };
    let mut dirs: Vec<String> = Vec::new();
    let pi_bin = managed_pi_dir().join("node_modules").join(".bin");
    let host_bin = managed_host_dir().join("node_modules").join(".bin");
    dirs.push(pi_bin.to_string_lossy().to_string());
    dirs.push(host_bin.to_string_lossy().to_string());

    if let Some(shell_path) = resolve_login_shell_path() {
        for seg in shell_path.split(sep) {
            if !seg.is_empty() && !dirs.iter().any(|d| d == seg) {
                dirs.push(seg.to_string());
            }
        }
    }
    if let Ok(cur) = std::env::var("PATH") {
        for seg in cur.split(sep) {
            if !seg.is_empty() && !dirs.iter().any(|d| d == seg) {
                dirs.push(seg.to_string());
            }
        }
    }
    dirs.join(sep)
}

fn find_bin_in_dir(dir: &Path, name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let exts = [".cmd", ".exe", ".bat", ""];
    #[cfg(not(windows))]
    let exts = [""];
    for ext in exts {
        let candidate = dir.join(format!("{name}{ext}"));
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

fn find_command_in_path(name: &str, path_env: &str) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        if let Some(found) = find_bin_in_dir(&dir, name) {
            return Some(found);
        }
    }
    None
}

// npm's .cmd shim expands %~dp0 through cmd.exe, which may reinterpret
// special characters in a Windows profile path. Resolve the JS entry using
// the package metadata, just as the Host does for RPC processes.
#[cfg(windows)]
fn npm_entry(bin: &Path) -> Option<PathBuf> {
    use std::path::Component;
    let ext = bin.extension()?.to_str()?.to_ascii_lowercase();
    if !matches!(ext.as_str(), "cmd" | "bat") {
        return None;
    }
    let command = bin.file_stem()?.to_str()?.to_ascii_lowercase();
    let packages: &[&str] = match command.as_str() {
        "npm" => &["npm"],
        "pi" => &[DEFAULT_PI_PACKAGE, "@mariozechner/pi-coding-agent"],
        "pi-go-host" => &["@pi-go/host"],
        _ => return None,
    };
    let dir = bin.parent()?;
    let modules = if dir.file_name()?.eq_ignore_ascii_case(".bin") {
        dir.parent()?.to_owned()
    } else {
        dir.join("node_modules")
    };
    packages.iter().find_map(|pkg| {
        let root = modules.join(pkg);
        let data = std::fs::read(root.join("package.json")).ok()?;
        let manifest: Value = serde_json::from_slice(&data).ok()?;
        let field = &manifest["bin"];
        let file = Path::new(field.as_str().or_else(|| field[&command].as_str())?);
        if file
            .components()
            .any(|c| !matches!(c, Component::Normal(_) | Component::CurDir))
            || !matches!(file.extension()?.to_str()?, "js" | "mjs" | "cjs")
        {
            return None;
        }
        let script = root.join(file);
        script.is_file().then_some(script)
    })
}

fn cli_command(bin: &Path, path_env: &str) -> Command {
    #[cfg(windows)]
    if let (Some(entry), Some(node)) = (npm_entry(bin), find_command_in_path("node", path_env)) {
        let mut cmd = background_command(node);
        cmd.arg(entry).env("PATH", path_env);
        return cmd;
    }
    let mut cmd = background_command(bin);
    cmd.env("PATH", path_env);
    cmd
}

fn run_command_capture(bin: &Path, args: &[&str], path_env: &str) -> Result<String, String> {
    let timeout = match args.first().copied() {
        Some("install") => Duration::from_secs(15 * 60),
        Some("view") => Duration::from_secs(20),
        _ => Duration::from_secs(15),
    };
    let out = command_capture::output(cli_command(bin, path_env).args(args), timeout)
        .map_err(|e| format!("无法运行 {} ({e})", bin.display()))?;
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let combined = if stdout.is_empty() {
        stderr.clone()
    } else if stderr.is_empty() {
        stdout.clone()
    } else {
        format!("{stdout}\n{stderr}")
    };
    if out.status.success() {
        Ok(combined)
    } else {
        Err(if combined.is_empty() {
            format!("Command exited with status {}", out.status)
        } else {
            combined
        })
    }
}

fn extract_semver(raw: &str) -> Option<String> {
    for token in
        raw.split(|c: char| c.is_whitespace() || c == ',' || c == ';' || c == '(' || c == ')')
    {
        let trimmed = token.trim().trim_start_matches('v').trim_start_matches('V');
        let core = trimmed.split('-').next().unwrap_or("");
        let parts: Vec<&str> = core.split('.').collect();
        if parts.len() == 3
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit()))
        {
            return Some(trimmed.to_string());
        }
    }
    None
}

fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let core = raw.trim().trim_start_matches('v').split('-').next()?;
    let parts: Vec<&str> = core.split('.').collect();
    if parts.len() != 3 {
        return None;
    }
    Some((
        parts[0].parse().ok()?,
        parts[1].parse().ok()?,
        parts[2].parse().ok()?,
    ))
}

fn is_valid_pi_package_spec(spec: &str) -> bool {
    let trimmed = spec.trim();
    let prefix = if let Some(rest) = trimmed.strip_prefix("@earendil-works/pi-coding-agent") {
        rest
    } else if let Some(rest) = trimmed.strip_prefix("@mariozechner/pi-coding-agent") {
        rest
    } else {
        return false;
    };
    if prefix.is_empty() {
        return true;
    }
    let Some(tag) = prefix.strip_prefix('@') else {
        return false;
    };
    !tag.is_empty()
        && tag.len() <= 64
        && tag
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_')
}

fn is_valid_npm_host_spec(spec: &str) -> bool {
    // Only a package name and optional version/tag, never a path, URL or npm option.
    fn valid(s: &str) -> bool {
        s.starts_with(|c: char| c.is_ascii_alphanumeric())
            && s.chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    }
    if spec.len() > 160 {
        return false;
    }
    let name = if let Some(scoped) = spec.strip_prefix('@') {
        let Some((scope, name)) = scoped.split_once('/') else {
            return false;
        };
        if !valid(scope) {
            return false;
        }
        name
    } else {
        spec
    };
    match name.split_once('@') {
        Some((name, version)) => valid(name) && valid(version),
        None => valid(name),
    }
}

fn extract_pi_package_name(spec: Option<&str>) -> String {
    if let Some(raw) = spec {
        let t = raw.trim();
        if t.starts_with("@mariozechner/pi-coding-agent") {
            return "@mariozechner/pi-coding-agent".to_string();
        }
        if t.starts_with("@earendil-works/pi-coding-agent") {
            return "@earendil-works/pi-coding-agent".to_string();
        }
    }
    let pkg_json = managed_pi_dir().join("package.json");
    if let Ok(text) = std::fs::read_to_string(&pkg_json) {
        if text.contains("@mariozechner/pi-coding-agent") {
            return "@mariozechner/pi-coding-agent".to_string();
        }
    }
    DEFAULT_PI_PACKAGE.to_string()
}

fn normalize_relay_http_base(relay_url: &str) -> String {
    let mut s = relay_url.trim().to_string();
    if let Some(rest) = s.strip_prefix("wss://") {
        s = format!("https://{rest}");
    } else if let Some(rest) = s.strip_prefix("ws://") {
        s = format!("http://{rest}");
    }
    while s.ends_with('/') {
        s.pop();
    }
    for suffix in ["/ws/host", "/ws/client"] {
        if let Some(stripped) = s.strip_suffix(suffix) {
            s = stripped.to_string();
        }
    }
    s
}

fn resolve_relay_url(relay_url: &str, artifact_path: &str) -> String {
    let raw = artifact_path.trim();
    if raw.starts_with("https://") || raw.starts_with("http://") {
        return raw.to_string();
    }
    let base = normalize_relay_http_base(relay_url);
    let rel = raw.trim_start_matches('/');
    format!("{base}/{rel}")
}

/// Resolves how to invoke local `pi-go-host`:
/// 1. Embedded or Relay bundle: `~/.pi-go/runtime/host/packages/host/dist/cli.js` (via `node`)
/// 2. Managed npm prefix:   `~/.pi-go/runtime/host/node_modules/.bin/pi-go-host`
/// 3. Global PATH binary:   `pi-go-host`
fn resolve_local_host_binary(
    path_env: &str,
) -> Option<(PathBuf, Vec<String>, bool, Option<String>)> {
    let managed = managed_host_dir();
    let bundled_cli = managed
        .join("packages")
        .join("host")
        .join("dist")
        .join("cli.js");
    if bundled_cli.is_file() {
        let node = find_command_in_path("node", path_env)?;
        let version = std::fs::read_to_string(managed.join("release.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| {
                v.get("version")
                    .and_then(|x| x.as_str())
                    .map(|s| s.to_string())
            })
            .or_else(|| {
                std::fs::read_to_string(managed.join("packages").join("host").join("package.json"))
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|v| {
                        v.get("version")
                            .and_then(|x| x.as_str())
                            .map(|s| s.to_string())
                    })
            });
        return Some((
            node,
            vec![bundled_cli.to_string_lossy().to_string()],
            true,
            version,
        ));
    }

    if let Some(bin) = find_bin_in_dir(&managed.join("node_modules").join(".bin"), "pi-go-host") {
        let version = std::fs::read_to_string(
            managed
                .join("node_modules")
                .join("@pi-go")
                .join("host")
                .join("package.json"),
        )
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            v.get("version")
                .and_then(|x| x.as_str())
                .map(|s| s.to_string())
        });
        return Some((bin, vec![], true, version));
    }

    if let Some(global_bin) = find_command_in_path("pi-go-host", path_env) {
        return Some((global_bin, vec![], false, None));
    }

    None
}

fn resolve_local_pi_binary(path_env: &str) -> Option<(PathBuf, bool)> {
    let managed_bin = managed_pi_dir().join("node_modules").join(".bin");
    if let Some(bin) = find_bin_in_dir(&managed_bin, "pi") {
        return Some((bin, true));
    }
    if let Some(bin) = find_command_in_path("pi", path_env) {
        return Some((bin, false));
    }
    None
}

fn resolve_target_port(explicit_port: Option<u16>) -> u16 {
    if let Some(p) = explicit_port {
        if p > 0 {
            return p;
        }
    }
    if let Ok(raw) = std::env::var("PI_GO_LISTEN_PORT") {
        if let Ok(parsed) = raw.trim().parse::<u16>() {
            if parsed > 0 {
                return parsed;
            }
        }
    }
    DEFAULT_HOST_PORT
}

// HTTP/1.0 with Connection: close keeps these small loopback responses unchunked.
fn local_request(port: u16, pairing: bool) -> Option<Value> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(350)).ok()?;
    stream.set_read_timeout(Some(Duration::from_secs(1))).ok()?;
    stream
        .set_write_timeout(Some(Duration::from_secs(1)))
        .ok()?;
    let request = if pairing {
        "POST /__local/pair/desktop"
    } else {
        "GET /healthz"
    };
    write!(stream,
        "{request} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    ).ok()?;
    let mut buf = String::new();
    stream.take(16 * 1024).read_to_string(&mut buf).ok()?;
    let (headers, body) = buf.split_once("\r\n\r\n")?;
    if !(headers.starts_with("HTTP/1.1 200 ") || headers.starts_with("HTTP/1.0 200 ")) {
        return None;
    }
    serde_json::from_str(body).ok()
}

fn probe_healthz(port: u16) -> bool {
    local_request(port, false).is_some_and(|json| {
        json["ok"] == true && json["hostId"].as_str().is_some_and(|id| !id.is_empty())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LocalPairing {
    direct_url: String,
    code: String,
    host_sign_pub: String,
}

fn request_local_pairing(port: u16) -> Result<LocalPairing, String> {
    let data = local_request(port, true)
        .ok_or("无法向本机 Host 请求配对，请确认已启动并更新至支持桌面直连的版本")?;
    let code = data["code"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("本机配对码无效")?;
    let key = data["hostSignPub"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("本机 Host 不支持桌面直连，请先更新 Host")?;
    Ok(LocalPairing {
        direct_url: format!("ws://127.0.0.1:{port}/ws/direct"),
        code: code.into(),
        host_sign_pub: key.into(),
    })
}

#[tauri::command(async)]
fn pair_local_host(state: State<'_, LocalHostState>) -> Result<LocalPairing, String> {
    let mut guard = state.child.lock().unwrap();
    let host = guard.as_mut().ok_or("请先启动本机 Host")?;
    if !matches!(host.process.try_wait(), Ok(None)) {
        return Err("本机 Host 已停止".into());
    }
    request_local_pairing(host.port)
}

#[tauri::command]
fn desktop_update_target() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "windows",
        other => other,
    };
    let arch = std::env::consts::ARCH;
    format!("{os}-{arch}")
}

fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = std::fs::File::open(path).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let size = file.read(&mut buf).map_err(|e| e.to_string())?;
        if size == 0 {
            break;
        }
        hash.update(&buf[..size]);
    }
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for byte in hash.finalize() {
        write!(&mut hex, "{byte:02x}").unwrap();
    }
    Ok(hex)
}

#[tauri::command(async)]
fn desktop_env_status(
    state: State<'_, LocalHostState>,
    check_latest: Option<bool>,
    pi_package: Option<String>,
) -> DesktopEnvStatus {
    let path_env = build_effective_path();
    let node_bin = find_command_in_path("node", &path_env);
    let npm_bin = find_command_in_path("npm", &path_env);
    let node_version = node_bin
        .as_ref()
        .and_then(|b| run_command_capture(b, &["--version"], &path_env).ok())
        .and_then(|s| extract_semver(&s));
    let npm_version = npm_bin
        .as_ref()
        .and_then(|b| run_command_capture(b, &["--version"], &path_env).ok())
        .and_then(|s| extract_semver(&s));

    let host_found = resolve_local_host_binary(&path_env);
    let (host_installed, host_managed, host_version, host_path) = match host_found {
        Some((bin, pre_args, managed, known_ver)) => {
            let display_path = pre_args
                .first()
                .cloned()
                .unwrap_or_else(|| bin.to_string_lossy().to_string());
            let ver = known_ver.or_else(|| {
                let mut args: Vec<&str> = pre_args.iter().map(|s| s.as_str()).collect();
                args.push("status");
                run_command_capture(&bin, &args, &path_env)
                    .ok()
                    .and_then(|s| extract_semver(&s))
            });
            (true, managed, ver, Some(display_path))
        }
        None => (false, false, None, None),
    };

    let pi_pkg = extract_pi_package_name(pi_package.as_deref());
    let pi_found = resolve_local_pi_binary(&path_env);
    let (pi_installed, pi_managed, pi_version, pi_path) = match pi_found {
        Some((bin, managed)) => {
            let ver = run_command_capture(&bin, &["--version"], &path_env)
                .ok()
                .and_then(|s| extract_semver(&s));
            (
                ver.is_some(),
                managed,
                ver,
                Some(bin.to_string_lossy().to_string()),
            )
        }
        None => (false, false, None, None),
    };

    let pi_latest_version = if check_latest.unwrap_or(false) {
        npm_bin
            .as_ref()
            .and_then(|npm| {
                run_command_capture(
                    npm,
                    &[
                        "view",
                        &pi_pkg,
                        "version",
                        "--fetch-retries=0",
                        "--fetch-timeout=10000",
                    ],
                    &path_env,
                )
                .ok()
            })
            .and_then(|s| extract_semver(&s))
    } else {
        None
    };

    let pi_update_available = match (&pi_version, &pi_latest_version) {
        (Some(cur), Some(lat)) => match (parse_semver_tuple(lat), parse_semver_tuple(cur)) {
            (Some(l), Some(c)) => l > c,
            _ => lat != cur,
        },
        (None, Some(_)) => true,
        _ => false,
    };

    let host_live = state.status();
    DesktopEnvStatus {
        runtime_dir: desktop_runtime_root().to_string_lossy().to_string(),
        node_installed: node_version.is_some(),
        node_version,
        node_path: node_bin.map(|p| p.to_string_lossy().to_string()),
        npm_installed: npm_version.is_some(),
        npm_version,
        host_installed,
        host_managed,
        host_version,
        host_path,
        host_running: host_live.running,
        host_pid: host_live.pid,
        host_direct_url: host_live.direct_url,
        pi_installed,
        pi_managed,
        pi_package: pi_pkg,
        pi_version,
        pi_latest_version,
        pi_update_available,
        pi_path,
        checked_at: format!(
            "{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        ),
    }
}

#[tauri::command(async)]
fn install_local_host(
    state: State<'_, LocalHostState>,
    relay_url: Option<String>,
    package_spec: Option<String>,
) -> DesktopInstallResult {
    let Ok(_installing) = state.installing.try_lock() else {
        return DesktopInstallResult::failure("host", "正在安装或启动 Host");
    };
    if state.status().running {
        return DesktopInstallResult::failure("host", "请先停止本机 Host 再安装");
    }
    let custom_spec = package_spec
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let Some(spec) = custom_spec else {
        let relay = relay_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        return host_bundle::install(&desktop_runtime_root(), relay)
            .unwrap_or_else(|e| DesktopInstallResult::failure("host", e));
    };
    if !is_valid_npm_host_spec(spec) {
        return DesktopInstallResult::failure("npm", "请填写有效的 Host npm 包名或版本");
    }
    let path_env = build_effective_path();
    let Some(npm) = find_command_in_path("npm", &path_env) else {
        return DesktopInstallResult::failure(
            "npm",
            "未检测到 npm，请安装 Node.js 或选择内置 Host",
        );
    };
    runtime_install::install_npm(
        runtime_install::Runtime::Host,
        &desktop_runtime_root(),
        &npm,
        &path_env,
        spec,
    )
    .unwrap_or_else(|e| DesktopInstallResult::failure("npm", e))
}

#[tauri::command(async)]
fn install_or_update_local_pi(
    state: State<'_, LocalHostState>,
    package_spec: Option<String>,
    global_install: Option<bool>,
) -> DesktopInstallResult {
    let Ok(_installing) = state.installing.try_lock() else {
        return DesktopInstallResult::failure("npm", "正在安装运行环境或启动 Host");
    };
    let default_spec = format!("{DEFAULT_PI_PACKAGE}@latest");
    let spec = package_spec
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_spec);

    if !is_valid_pi_package_spec(spec) {
        return DesktopInstallResult {
            ok: false,
            source: "npm".to_string(),
            version: None,
            path: None,
            output: String::new(),
            error: Some(format!(
                "不允许的 Pi 内核包名：{spec}（仅允许 @earendil-works/pi-coding-agent 或 @mariozechner/pi-coding-agent）"
            )),
        };
    }

    let path_env = build_effective_path();
    let Some(npm_bin) = find_command_in_path("npm", &path_env) else {
        return DesktopInstallResult {
            ok: false,
            source: "npm".to_string(),
            version: None,
            path: None,
            output: String::new(),
            error: Some("未检测到 npm，请先安装 Node.js 22+".to_string()),
        };
    };

    if !global_install.unwrap_or(false) {
        return runtime_install::install_npm(
            runtime_install::Runtime::Pi,
            &desktop_runtime_root(),
            &npm_bin,
            &path_env,
            spec,
        )
        .unwrap_or_else(|e| DesktopInstallResult::failure("npm-managed", e));
    }
    let run_res = run_command_capture(
        &npm_bin,
        &["install", "-g", "--no-audit", "--no-fund", spec],
        &path_env,
    );
    match run_res {
        Ok(out) => {
            let next_path = build_effective_path();
            let resolved = resolve_local_pi_binary(&next_path);
            let (ver, bin_path) = match resolved {
                Some((b, _)) => (
                    run_command_capture(&b, &["--version"], &next_path)
                        .ok()
                        .and_then(|s| extract_semver(&s)),
                    Some(b.to_string_lossy().to_string()),
                ),
                None => (None, None),
            };
            DesktopInstallResult {
                ok: true,
                source: "npm-global".to_string(),
                version: ver,
                path: bin_path,
                output: out,
                error: None,
            }
        }
        Err(err) => DesktopInstallResult {
            ok: false,
            source: "npm".to_string(),
            version: None,
            path: None,
            output: err.clone(),
            error: Some(format!("安装/更新 Pi 内核失败: {err}")),
        },
    }
}

#[tauri::command(async)]
fn download_app_update(
    state: State<'_, DesktopUpdateState>,
    version: String,
    url: String,
    expected_sha256: String,
    expected_size: u64,
) -> Result<String, String> {
    if expected_sha256.len() != 64
        || !expected_sha256.bytes().all(|c| c.is_ascii_hexdigit())
        || expected_size == 0
    {
        return Err("无效的更新包大小或 SHA-256".into());
    }
    let clean_url = url.trim();
    if !(clean_url.starts_with("https://") || clean_url.starts_with("http://")) {
        return Err("Update URL must be http(s)".to_string());
    }
    let safe_ver: String = version
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let filename = clean_url
        .split('?')
        .next()
        .and_then(|u| u.rsplit('/').next())
        .filter(|s| !s.is_empty() && !s.contains(".."))
        .unwrap_or("pi-go-update.bin");

    if filename.contains(['\\', ':']) {
        return Err("Invalid installer filename".into());
    }
    #[cfg(windows)]
    if !matches!(
        filename.to_ascii_lowercase().rsplit('.').next(),
        Some("exe" | "msi")
    ) {
        return Err("Windows 更新包必须为 .exe 或 .msi".into());
    }
    let updates_dir = tempfile::Builder::new()
        .prefix("pi-go-update-")
        .tempdir()
        .map_err(|e| format!("Failed to prepare update directory: {e}"))?;
    let dest = updates_dir
        .path()
        .join(format!("pi-go-{safe_ver}-{filename}"));
    let tmp = updates_dir.path().join("download.part");

    let status = background_command("curl")
        .args([
            "--disable",
            "-fsSL",
            "--proto",
            "=http,https",
            "--max-time",
            "300",
            "--max-filesize",
        ])
        .arg(expected_size.to_string())
        .arg("-o")
        .arg(&tmp)
        .arg(clean_url)
        .status()
        .map_err(|e| format!("Failed to launch curl for update download: {e}"))?;
    if !status.success() {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Update download failed with status: {status}"));
    }

    if std::fs::metadata(&tmp).map_err(|e| e.to_string())?.len() != expected_size {
        return Err("更新包大小与清单不符".into());
    }
    let actual_sha = compute_file_sha256(&tmp)?;
    if actual_sha != expected_sha256.trim().to_ascii_lowercase() {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!(
            "Update SHA-256 mismatch: expected {}, got {}",
            expected_sha256, actual_sha
        ));
    }

    let _ = std::fs::remove_file(&dest);
    std::fs::rename(&tmp, &dest)
        .map_err(|e| format!("Failed to finalize downloaded update: {e}"))?;

    let mut guard = state.staged.lock().unwrap();
    *guard = Some(StagedDesktopUpdate {
        file_path: dest.clone(),
        sha256: actual_sha,
        _dir: updates_dir,
    });
    Ok(dest.to_string_lossy().to_string())
}

#[tauri::command(async)]
fn install_app_update_and_restart(
    app: tauri::AppHandle,
    state: State<'_, DesktopUpdateState>,
) -> Result<(), String> {
    let mut guard = state.staged.lock().unwrap();
    let staged = guard
        .as_ref()
        .ok_or("No downloaded desktop update is staged")?;
    let file_path = &staged.file_path;
    if compute_file_sha256(file_path)? != staged.sha256 {
        return Err("下载的更新包已更改，请重新检查更新".into());
    }

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&file_path)
            .spawn()
            .map_err(|e| format!("Failed to open macOS update package: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    {
        if let Ok(appimage) = std::env::var("APPIMAGE") {
            let current = PathBuf::from(&appimage);
            let backup = PathBuf::from(format!("{appimage}.bak"));
            let _ = std::fs::remove_file(&backup);
            let _ = std::fs::rename(&current, &backup);
            std::fs::copy(&file_path, &current)
                .map_err(|e| format!("Failed to replace AppImage: {e}"))?;
            let _ = Command::new("chmod").args(["+x"]).arg(&current).status();
            Command::new(&current)
                .spawn()
                .map_err(|e| format!("Failed to relaunch updated AppImage: {e}"))?;
        } else {
            Command::new("xdg-open")
                .arg(&file_path)
                .spawn()
                .map_err(|e| format!("Failed to open Linux update package: {e}"))?;
        }
    }

    #[cfg(target_os = "windows")]
    {
        let mut installer = if file_path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("msi"))
        {
            let mut command = Command::new("msiexec.exe");
            command.arg("/i").arg(file_path);
            command
        } else {
            Command::new(file_path)
        };
        installer
            .spawn()
            .map_err(|e| format!("Failed to launch Windows installer: {e}"))?;
    }

    // The external installer may still be opening its input after the app exits.
    let _ = guard.take().unwrap()._dir.keep();
    drop(guard);
    app.exit(0);
    Ok(())
}

impl LocalHostState {
    fn status(&self) -> LocalHostStatus {
        let mut guard = self.child.lock().unwrap();
        if let Some(host) = guard.as_mut() {
            if matches!(host.process.try_wait(), Ok(None)) {
                return host.status();
            }
            *guard = None;
        }
        LocalHostStatus {
            running: false,
            managed_by_desktop: false,
            pid: None,
            direct_url: None,
        }
    }

    fn stop(&self) {
        *self.child.lock().unwrap() = None;
    }
}

#[tauri::command(async)]
fn local_host_status(state: State<'_, LocalHostState>) -> LocalHostStatus {
    state.status()
}

#[tauri::command(async)]
fn start_local_host(
    state: State<'_, LocalHostState>,
    relay_url: Option<String>,
    port: Option<u16>,
    relay_secret: Option<String>,
    host_name: Option<String>,
) -> Result<LocalHostStatus, String> {
    let _installing = state
        .installing
        .try_lock()
        .map_err(|_| "正在安装或启动 Host")?;
    let current = state.status();
    if current.running {
        return Ok(current);
    }
    let mut guard = state.child.lock().unwrap();
    let target_port = resolve_target_port(port);
    check_host_port(target_port)?;
    let path_env = build_effective_path();

    let (bin, pre_args, _managed, _ver) =
        resolve_local_host_binary(&path_env).ok_or_else(|| {
            "未检测到本机 pi-go-host，请先在「设置 → 本机 Host 与 Pi 内核」中点击一键安装 Host"
                .to_string()
        })?;

    let mut cmd = cli_command(&bin, &path_env);
    for arg in &pre_args {
        cmd.arg(arg);
    }
    cmd.arg("supervisor");
    cmd.env("PI_GO_LISTEN_PORT", target_port.to_string());
    if let Some((pi_bin, true)) = resolve_local_pi_binary(&path_env) {
        cmd.env("PI_BIN", pi_bin);
    }
    if let Some(url) = relay_url {
        if !url.trim().is_empty() {
            cmd.env("PI_GO_RELAY_URL", url.trim());
        }
    }
    if let Some(secret) = relay_secret {
        if !secret.trim().is_empty() {
            cmd.env("RELAY_SECRET", secret.trim());
        }
    }
    if let Some(name) = host_name {
        if !name.trim().is_empty() {
            cmd.env("PI_GO_HOST_NAME", name.trim());
        }
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let host = launch_host(&mut cmd, target_port)?;
    let status = host.status();
    *guard = Some(host);
    Ok(status)
}

fn check_host_port(port: u16) -> Result<(), String> {
    TcpListener::bind(("127.0.0.1", port))
        .map(|_| ())
        .map_err(|e| format!("本机端口 {port} 已被占用或无法监听，请更换端口 ({e})"))
}

fn launch_host(cmd: &mut Command, port: u16) -> Result<ManagedHost, String> {
    let process =
        command_capture::spawn_group(cmd).map_err(|e| format!("启动本机 pi-go-host 失败 ({e})"))?;
    let mut host = ManagedHost { process, port };
    let deadline = Instant::now() + Duration::from_secs(15);
    while Instant::now() < deadline {
        if let Some(exit) = host.process.try_wait().map_err(|e| e.to_string())? {
            return Err(format!("本机 pi-go-host 在端口 {port} 提前退出 ({exit})"));
        }
        if probe_healthz(port) {
            return Ok(host);
        }
        std::thread::sleep(Duration::from_millis(120));
    }
    Err(format!(
        "本机 Host 未能在 15 秒内就绪，请检查 Node.js 版本、Host 配置和端口 {port}"
    ))
}

#[tauri::command(async)]
fn stop_local_host(state: State<'_, LocalHostState>) -> LocalHostStatus {
    state.stop();
    state.status()
}

#[tauri::command]
fn pick_local_directory() -> Option<String> {
    // Wire tauri-plugin-dialog in native builds; returning None cleanly falls back to Host RPC directory picker.
    None
}

fn main() {
    tauri::Builder::default()
        .manage(LocalHostState {
            child: Mutex::new(None),
            installing: Mutex::new(()),
        })
        .manage(DesktopUpdateState {
            staged: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            local_host_status,
            pair_local_host,
            start_local_host,
            stop_local_host,
            pick_local_directory,
            desktop_update_target,
            download_app_update,
            install_app_update_and_restart,
            desktop_env_status,
            install_local_host,
            install_or_update_local_pi
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                window.state::<LocalHostState>().stop();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Pi-Go desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_files_without_external_programs() {
        let temp = tempfile::tempdir().unwrap();
        let file = temp.path().join("测试 path & 100%.exe");
        std::fs::write(&file, b"abc").unwrap();
        assert_eq!(
            compute_file_sha256(&file).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn refuses_an_occupied_port_and_unrelated_http_response() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(check_host_port(port).is_err());
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0; 256];
            let _ = stream.read(&mut buf).unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"ok\":true}")
                .unwrap();
        });
        assert!(!probe_healthz(port));
        server.join().unwrap();
    }

    #[cfg(all(feature = "bundled-host", windows))]
    #[test]
    fn windows_npm_reads_a_prefix_with_special_characters() {
        let path_env = std::env::var("PATH").unwrap();
        let npm = find_command_in_path("npm", &path_env).unwrap();
        let version = run_command_capture(&npm, &["--version"], &path_env).unwrap();
        assert!(extract_semver(&version).is_some(), "{version}");
        let temp = tempfile::Builder::new()
            .prefix("测试 & path 100% ")
            .tempdir()
            .unwrap();
        std::fs::write(
            temp.path().join("package.json"),
            r#"{"name":"pi-go-test","private":true}"#,
        )
        .unwrap();
        let out = run_command_capture(
            &npm,
            &[
                "pkg",
                "get",
                "name",
                "--offline",
                "--prefix",
                temp.path().to_str().unwrap(),
            ],
            &path_env,
        )
        .unwrap();
        assert!(out.contains("pi-go-test"), "{out}");
    }

    #[cfg(windows)]
    #[test]
    fn pi_version_uses_the_installed_entry_even_with_cmd_metacharacters() {
        let root = tempfile::Builder::new()
            .prefix("中文 & %TEMP% 100% ")
            .tempdir()
            .unwrap();
        let modules = root.path().join("node_modules");
        let package = modules.join(DEFAULT_PI_PACKAGE);
        let shim = modules.join(".bin/pi.cmd");
        std::fs::create_dir_all(shim.parent().unwrap()).unwrap();
        std::fs::create_dir_all(package.join("dist")).unwrap();
        std::fs::write(&shim, b"@exit /B 1").unwrap();
        std::fs::write(
            package.join("package.json"),
            r#"{"bin":{"pi":"./dist/cli.js"}}"#,
        )
        .unwrap();
        std::fs::write(package.join("dist/cli.js"), b"console.log(process.argv[2])").unwrap();
        let path_env = std::env::var("PATH").unwrap();
        let arg = "路径 & %TEMP% !";
        assert_eq!(run_command_capture(&shim, &[arg], &path_env).unwrap(), arg);
        std::fs::write(
            package.join("package.json"),
            r#"{"bin":{"pi":"../other.js"}}"#,
        )
        .unwrap();
        std::fs::write(package.parent().unwrap().join("other.js"), b"").unwrap();
        assert!(npm_entry(&shim).is_none());
    }

    #[cfg(feature = "bundled-host")]
    #[test]
    fn bundled_supervisor_stops_its_daemon_and_reuses_the_port() {
        let temp = tempfile::Builder::new()
            .prefix("Pi 测试 & 本机 ")
            .tempdir()
            .unwrap();
        let root = temp.path();
        let port = TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        for _ in 0..2 {
            let install = host_bundle::install(root, None).unwrap();
            assert_eq!(install.source, "bundled");
            let mut cmd = background_command("node");
            cmd.arg(install.path.unwrap())
                .arg("supervisor")
                .env("PIGO_CONFIG_DIR", root.join("config"))
                .env("PI_CODING_AGENT_DIR", root.join("agent"))
                .env("PI_GO_LISTEN_PORT", port.to_string())
                .env("PI_GO_AUTO_UPDATE", "0")
                .env("PI_OFFLINE", "1")
                .env_remove("PI_GO_RELAY_URL")
                .env_remove("RELAY_SECRET")
                .env_remove("PI_GO_WORKSPACES")
                .stdin(Stdio::null());
            check_host_port(port).unwrap();
            let host = launch_host(&mut cmd, port).unwrap();
            assert!(host.status().running);
            assert!(probe_healthz(port));
            let pairing = request_local_pairing(port).unwrap();
            assert_eq!(
                pairing.direct_url,
                format!("ws://127.0.0.1:{port}/ws/direct")
            );
            assert_eq!(pairing.code.replace('-', "").len(), 8);
            assert!(!pairing.host_sign_pub.is_empty());
            drop(host);
            let deadline = Instant::now() + Duration::from_secs(3);
            while check_host_port(port).is_err() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(50));
            }
            check_host_port(port).unwrap();
        }
    }
}
