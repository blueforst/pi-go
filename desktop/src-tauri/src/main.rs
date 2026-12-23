#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use serde_json::Value;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, State};

const DEFAULT_HOST_PORT: u16 = 7788;
const DEFAULT_PI_PACKAGE: &str = "@earendil-works/pi-coding-agent";
const DEFAULT_HOST_PACKAGE: &str = "@pi-go/host@latest";

struct LocalHostState {
    child: Mutex<Option<Child>>,
    active_port: Mutex<Option<u16>>,
}

struct StagedDesktopUpdate {
    version: String,
    file_path: PathBuf,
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
        let output = Command::new(shell)
            .args(["-lc", "printf %s \"$PATH\""])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .output()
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
    let sep = if cfg!(windows) { ';' } else { ':' };
    for dir in path_env.split(sep) {
        if dir.is_empty() {
            continue;
        }
        if let Some(found) = find_bin_in_dir(Path::new(dir), name) {
            return Some(found);
        }
    }
    None
}

fn run_command_capture(bin: &Path, args: &[&str], path_env: &str) -> Result<String, String> {
    let out = Command::new(bin)
        .args(args)
        .env("PATH", path_env)
        .output()
        .map_err(|e| format!("Failed to invoke {}: {e}", bin.display()))?;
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
    for token in raw.split(|c: char| c.is_whitespace() || c == ',' || c == ';' || c == '(' || c == ')') {
        let trimmed = token.trim().trim_start_matches('v').trim_start_matches('V');
        let core = trimmed.split('-').next().unwrap_or("");
        let parts: Vec<&str> = core.split('.').collect();
        if parts.len() == 3 && parts.iter().all(|p| !p.is_empty() && p.chars().all(|c| c.is_ascii_digit())) {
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
    let trimmed = spec.trim();
    !trimmed.is_empty()
        && trimmed.len() <= 160
        && !trimmed.starts_with('-')
        && trimmed.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '@' | '/' | '.' | '-' | '_')
        })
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
/// 1. Managed Relay bundle: `~/.pi-go/runtime/host/packages/host/dist/cli.js` (via `node`)
/// 2. Managed npm prefix:   `~/.pi-go/runtime/host/node_modules/.bin/pi-go-host`
/// 3. Global PATH binary:   `pi-go-host`
fn resolve_local_host_binary(path_env: &str) -> Option<(PathBuf, Vec<String>, bool, Option<String>)> {
    let managed = managed_host_dir();
    let bundled_cli = managed.join("packages").join("host").join("dist").join("cli.js");
    if bundled_cli.is_file() {
        let node = find_command_in_path("node", path_env)?;
        let version = std::fs::read_to_string(managed.join("release.json"))
            .ok()
            .and_then(|s| serde_json::from_str::<Value>(&s).ok())
            .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(|s| s.to_string()))
            .or_else(|| {
                std::fs::read_to_string(managed.join("packages").join("host").join("package.json"))
                    .ok()
                    .and_then(|s| serde_json::from_str::<Value>(&s).ok())
                    .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(|s| s.to_string()))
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
            managed.join("node_modules").join("@pi-go").join("host").join("package.json"),
        )
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("version").and_then(|x| x.as_str()).map(|s| s.to_string()));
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

fn probe_healthz(port: u16) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(250)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(300)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(300)));
    let req = format!(
        "GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut buf = String::new();
    if stream.read_to_string(&mut buf).is_err() {
        return false;
    }
    buf.starts_with("HTTP/1.1 200") || buf.starts_with("HTTP/1.0 200")
}

#[tauri::command]
fn desktop_update_target() -> String {
    let os = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "windows",
        other => other,
    };
    let arch = match std::env::consts::ARCH {
        "aarch64" => "aarch64",
        "x86_64" => "x86_64",
        other => other,
    };
    format!("{os}-{arch}")
}

fn compute_file_sha256(path: &Path) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    let out = Command::new("shasum")
        .args(["-a", "256"])
        .arg(path)
        .output()
        .map_err(|e| format!("Failed to invoke shasum: {e}"))?;

    #[cfg(target_os = "linux")]
    let out = Command::new("sha256sum")
        .arg(path)
        .output()
        .map_err(|e| format!("Failed to invoke sha256sum: {e}"))?;

    #[cfg(target_os = "windows")]
    let out = Command::new("certutil")
        .args(["-hashfile"])
        .arg(path)
        .arg("SHA256")
        .output()
        .map_err(|e| format!("Failed to invoke certutil: {e}"))?;

    if !out.status.success() {
        return Err("Failed to calculate SHA-256 digest of downloaded update".to_string());
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for token in text.split_whitespace() {
        let trimmed = token.trim();
        if trimmed.len() == 64 && trimmed.chars().all(|c| c.is_ascii_hexdigit()) {
            return Ok(trimmed.to_ascii_lowercase());
        }
    }
    Err("Could not parse SHA-256 output".to_string())
}

#[tauri::command]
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

    let host_live = local_host_status(state);

    let pi_pkg = extract_pi_package_name(pi_package.as_deref());
    let pi_found = resolve_local_pi_binary(&path_env);
    let (pi_installed, pi_managed, pi_version, pi_path) = match pi_found {
        Some((bin, managed)) => {
            let ver = run_command_capture(&bin, &["--version"], &path_env)
                .ok()
                .and_then(|s| extract_semver(&s));
            (true, managed, ver, Some(bin.to_string_lossy().to_string()))
        }
        None => (false, false, None, None),
    };

    let pi_latest_version = if check_latest.unwrap_or(false) {
        npm_bin
            .as_ref()
            .and_then(|npm| run_command_capture(npm, &["view", &pi_pkg, "version"], &path_env).ok())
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

    DesktopEnvStatus {
        runtime_dir: desktop_runtime_root().to_string_lossy().to_string(),
        node_installed: node_bin.is_some(),
        node_version,
        node_path: node_bin.map(|p| p.to_string_lossy().to_string()),
        npm_installed: npm_bin.is_some(),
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

fn try_install_host_from_relay(relay_url: &str) -> Result<DesktopInstallResult, String> {
    let manifest_url = resolve_relay_url(relay_url, "/updates/host/manifest.json");
    let manifest_out = Command::new("curl")
        .args(["-fsSL", "--max-time", "20", &manifest_url])
        .output()
        .map_err(|e| format!("curl 不可用: {e}"))?;
    if !manifest_out.status.success() {
        return Err(format!("Relay 未托管 Host 更新包 ({manifest_url})"));
    }
    let manifest_json: Value = serde_json::from_slice(&manifest_out.stdout)
        .map_err(|e| format!("解析 Host 更新清单失败: {e}"))?;
    let payload = manifest_json
        .get("payload")
        .ok_or_else(|| "更新清单缺少 payload".to_string())?;
    let version = payload
        .get("version")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "更新清单缺少 version".to_string())?
        .to_string();
    let build_id = payload
        .get("buildId")
        .and_then(|v| v.as_str())
        .unwrap_or("relay")
        .to_string();
    let artifact = payload
        .get("artifact")
        .ok_or_else(|| "更新清单缺少 artifact".to_string())?;
    let art_url = artifact
        .get("url")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "更新清单缺少 artifact.url".to_string())?;
    let expected_sha = artifact
        .get("sha256")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "更新清单缺少 artifact.sha256".to_string())?;

    let download_url = resolve_relay_url(relay_url, art_url);
    let tmp_dir = std::env::temp_dir().join(format!("pi-go-host-install-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时目录失败: {e}"))?;
    let tar_path = tmp_dir.join("host.tar.gz");
    let stage_dir = tmp_dir.join("extracted");
    std::fs::create_dir_all(&stage_dir).map_err(|e| format!("创建解包目录失败: {e}"))?;

    let dl_status = Command::new("curl")
        .args(["-fsSL", "--max-time", "180", "-o"])
        .arg(&tar_path)
        .arg(&download_url)
        .status()
        .map_err(|e| format!("下载 Host 更新包失败: {e}"))?;
    if !dl_status.success() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(format!("下载 Host 更新包失败 ({download_url})"));
    }

    let actual_sha = compute_file_sha256(&tar_path)?;
    if actual_sha != expected_sha.trim().to_ascii_lowercase() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(format!("Host 更新包 SHA-256 校验失败: 预期 {expected_sha}，实际 {actual_sha}"));
    }

    let tar_out = Command::new("tar")
        .args(["-xzf"])
        .arg(&tar_path)
        .args(["-C"])
        .arg(&stage_dir)
        .output()
        .map_err(|e| format!("解压 Host 更新包失败: {e}"))?;
    if !tar_out.status.success() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(format!(
            "tar 解压失败: {}",
            String::from_utf8_lossy(&tar_out.stderr)
        ));
    }

    let cli_js = stage_dir.join("packages").join("host").join("dist").join("cli.js");
    if !cli_js.is_file() {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err("Host 更新包缺少 packages/host/dist/cli.js".to_string());
    }

    let release_meta = serde_json::json!({
        "version": version,
        "buildId": build_id,
        "installedFrom": download_url,
    });
    let _ = std::fs::write(
        stage_dir.join("release.json"),
        serde_json::to_string_pretty(&release_meta).unwrap_or_default(),
    );

    let dest = managed_host_dir();
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建托管目录失败: {e}"))?;
    }
    let backup = desktop_runtime_root().join("host.bak");
    let _ = std::fs::remove_dir_all(&backup);
    if dest.exists() {
        let _ = std::fs::rename(&dest, &backup);
    }
    if let Err(e) = std::fs::rename(&stage_dir, &dest) {
        if backup.exists() {
            let _ = std::fs::rename(&backup, &dest);
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return Err(format!("写入托管 Host 目录失败: {e}"));
    }
    let _ = std::fs::remove_dir_all(&backup);
    let _ = std::fs::remove_dir_all(&tmp_dir);

    Ok(DesktopInstallResult {
        ok: true,
        source: "relay".to_string(),
        version: Some(version),
        path: Some(dest.join("packages").join("host").join("dist").join("cli.js").to_string_lossy().to_string()),
        output: format!("已从 Relay 安装并校验 Host 包 ({download_url})"),
        error: None,
    })
}

#[tauri::command]
fn install_local_host(
    relay_url: Option<String>,
    package_spec: Option<String>,
) -> DesktopInstallResult {
    let path_env = build_effective_path();
    let custom_spec = package_spec.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty());

    // 1. Prefer signed self-contained tarball directly from user's Relay when no custom npm spec is passed
    let mut relay_err: Option<String> = None;
    if custom_spec.is_none() {
        if let Some(url) = relay_url.as_deref().map(|s| s.trim()).filter(|s| !s.is_empty()) {
            match try_install_host_from_relay(url) {
                Ok(res) => return res,
                Err(err) => relay_err = Some(err),
            }
        }
    }

    // 2. Fallback: install into managed prefix `~/.pi-go/runtime/host` via npm (no sudo required)
    let spec = custom_spec.unwrap_or(DEFAULT_HOST_PACKAGE);
    if !is_valid_npm_host_spec(spec) {
        return DesktopInstallResult {
            ok: false,
            source: "npm".to_string(),
            version: None,
            path: None,
            output: String::new(),
            error: Some(format!("无效的 Host 包名格式: {spec}")),
        };
    }

    let Some(npm_bin) = find_command_in_path("npm", &path_env) else {
        return DesktopInstallResult {
            ok: false,
            source: "npm".to_string(),
            version: None,
            path: None,
            output: relay_err.unwrap_or_default(),
            error: Some("未检测到 npm，请先安装 Node.js 22+（或先在 Relay 发布 Host 更新包）".to_string()),
        };
    };

    let dest = managed_host_dir();
    if let Err(e) = std::fs::create_dir_all(&dest) {
        return DesktopInstallResult {
            ok: false,
            source: "npm".to_string(),
            version: None,
            path: None,
            output: String::new(),
            error: Some(format!("创建托管目录失败: {e}")),
        };
    }
    let pkg_json = dest.join("package.json");
    if !pkg_json.exists() {
        let _ = std::fs::write(&pkg_json, "{\n  \"name\": \"pi-go-desktop-host\",\n  \"private\": true\n}\n");
    }

    let dest_str = dest.to_string_lossy().to_string();
    match run_command_capture(
        &npm_bin,
        &["install", "--no-audit", "--no-fund", "--prefix", &dest_str, spec],
        &path_env,
    ) {
        Ok(out) => {
            let resolved = resolve_local_host_binary(&build_effective_path());
            let (ver, bin_path) = match resolved {
                Some((b, pre, _, v)) => (
                    v,
                    Some(pre.first().cloned().unwrap_or_else(|| b.to_string_lossy().to_string())),
                ),
                None => (None, None),
            };
            DesktopInstallResult {
                ok: true,
                source: "npm".to_string(),
                version: ver,
                path: bin_path,
                output: out,
                error: None,
            }
        }
        Err(err) => {
            let hint = match relay_err {
                Some(re) => format!("{re}\nnpm 回退安装失败: {err}"),
                None => format!("npm 安装 Host 失败: {err}"),
            };
            DesktopInstallResult {
                ok: false,
                source: "npm".to_string(),
                version: None,
                path: None,
                output: hint.clone(),
                error: Some(hint),
            }
        }
    }
}

#[tauri::command]
fn install_or_update_local_pi(
    package_spec: Option<String>,
    global_install: Option<bool>,
) -> DesktopInstallResult {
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

    let run_res = if global_install.unwrap_or(false) {
        run_command_capture(&npm_bin, &["install", "-g", "--no-audit", "--no-fund", spec], &path_env)
    } else {
        let dest = managed_pi_dir();
        if let Err(e) = std::fs::create_dir_all(&dest) {
            return DesktopInstallResult {
                ok: false,
                source: "npm".to_string(),
                version: None,
                path: None,
                output: String::new(),
                error: Some(format!("创建 Pi 托管目录失败: {e}")),
            };
        }
        let pkg_json = dest.join("package.json");
        if !pkg_json.exists() {
            let _ = std::fs::write(&pkg_json, "{\n  \"name\": \"pi-go-desktop-pi\",\n  \"private\": true\n}\n");
        }
        let dest_str = dest.to_string_lossy().to_string();
        run_command_capture(
            &npm_bin,
            &["install", "--no-audit", "--no-fund", "--prefix", &dest_str, spec],
            &path_env,
        )
    };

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
                source: if global_install.unwrap_or(false) {
                    "npm-global".to_string()
                } else {
                    "npm-managed".to_string()
                },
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

#[tauri::command]
fn download_app_update(
    state: State<'_, DesktopUpdateState>,
    version: String,
    url: String,
    expected_sha256: String,
) -> Result<String, String> {
    let clean_url = url.trim();
    if !(clean_url.starts_with("https://") || clean_url.starts_with("http://")) {
        return Err("Update URL must be http(s)".to_string());
    }
    let safe_ver: String = version
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let filename = clean_url
        .split('?')
        .next()
        .and_then(|u| u.rsplit('/').next())
        .filter(|s| !s.is_empty() && !s.contains(".."))
        .unwrap_or("pi-go-update.bin");

    let updates_dir = std::env::temp_dir().join("pi-go-updates").join(&safe_ver);
    std::fs::create_dir_all(&updates_dir)
        .map_err(|e| format!("Failed to prepare update directory: {e}"))?;
    let dest = updates_dir.join(filename);
    let tmp = updates_dir.join(format!("{filename}.part"));

    let status = Command::new("curl")
        .args(["-fsSL", "--max-time", "300", "-o"])
        .arg(&tmp)
        .arg(clean_url)
        .status()
        .map_err(|e| format!("Failed to launch curl for update download: {e}"))?;
    if !status.success() {
        let _ = std::fs::remove_file(&tmp);
        return Err(format!("Update download failed with status: {status}"));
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
        version: safe_ver,
        file_path: dest.clone(),
    });
    Ok(dest.to_string_lossy().to_string())
}

#[tauri::command]
fn install_app_update_and_restart(
    app: tauri::AppHandle,
    state: State<'_, DesktopUpdateState>,
) -> Result<(), String> {
    let staged = {
        let guard = state.staged.lock().unwrap();
        guard
            .as_ref()
            .map(|s| (s.version.clone(), s.file_path.clone()))
            .ok_or_else(|| "No downloaded desktop update is staged".to_string())?
    };
    let (_version, file_path) = staged;
    if !file_path.exists() {
        return Err("Staged update file is missing on disk".to_string());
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
        Command::new("cmd")
            .args(["/C", "start", ""])
            .arg(&file_path)
            .spawn()
            .map_err(|e| format!("Failed to launch Windows installer: {e}"))?;
    }

    app.exit(0);
    Ok(())
}

#[tauri::command]
fn local_host_status(state: State<'_, LocalHostState>) -> LocalHostStatus {
    let mut guard = state.child.lock().unwrap();
    let mut port_guard = state.active_port.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        match child.try_wait() {
            Ok(None) => {
                let port = port_guard.unwrap_or(DEFAULT_HOST_PORT);
                return LocalHostStatus {
                    running: true,
                    managed_by_desktop: true,
                    pid: Some(child.id()),
                    direct_url: Some(format!("http://127.0.0.1:{port}")),
                };
            }
            _ => {
                *guard = None;
                *port_guard = None;
            }
        }
    }
    LocalHostStatus {
        running: false,
        managed_by_desktop: false,
        pid: None,
        direct_url: None,
    }
}

#[tauri::command]
fn start_local_host(
    state: State<'_, LocalHostState>,
    relay_url: Option<String>,
    port: Option<u16>,
    relay_secret: Option<String>,
    host_name: Option<String>,
) -> Result<LocalHostStatus, String> {
    let mut guard = state.child.lock().unwrap();
    let mut port_guard = state.active_port.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        if matches!(child.try_wait(), Ok(None)) {
            let active = port_guard.unwrap_or(DEFAULT_HOST_PORT);
            return Ok(LocalHostStatus {
                running: true,
                managed_by_desktop: true,
                pid: Some(child.id()),
                direct_url: Some(format!("http://127.0.0.1:{active}")),
            });
        }
        *guard = None;
        *port_guard = None;
    }

    let target_port = resolve_target_port(port);
    let path_env = build_effective_path();

    let (bin, pre_args, _managed, _ver) = resolve_local_host_binary(&path_env).ok_or_else(|| {
        "未检测到本机 pi-go-host，请先在「设置 → 本机 Host 与 Pi 内核」中点击一键安装 Host".to_string()
    })?;

    let mut cmd = Command::new(&bin);
    for arg in &pre_args {
        cmd.arg(arg);
    }
    cmd.arg("supervisor");
    cmd.env("PI_GO_LISTEN_PORT", target_port.to_string());
    cmd.env("PATH", &path_env);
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

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动本机 pi-go-host 失败: {e}"))?;
    let pid = child.id();

    // Wait for /healthz readiness (up to 6s) and detect premature exit before reporting running=true
    let deadline = Instant::now() + Duration::from_secs(6);
    let mut healthy = false;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Err(format!(
                    "本机 pi-go-host 在端口 {target_port} 提前退出 (status: {status})"
                ));
            }
            Ok(None) => {
                if probe_healthz(target_port) {
                    healthy = true;
                    break;
                }
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("监控本机 pi-go-host 进程失败: {e}"));
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }

    if !healthy {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!(
            "本机 pi-go-host 未能在 6 秒内通过 http://127.0.0.1:{target_port}/healthz 就绪检查"
        ));
    }

    *guard = Some(child);
    *port_guard = Some(target_port);

    Ok(LocalHostStatus {
        running: true,
        managed_by_desktop: true,
        pid: Some(pid),
        direct_url: Some(format!("http://127.0.0.1:{target_port}")),
    })
}

#[tauri::command]
fn stop_local_host(state: State<'_, LocalHostState>) -> LocalHostStatus {
    let mut guard = state.child.lock().unwrap();
    let mut port_guard = state.active_port.lock().unwrap();
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    *port_guard = None;
    LocalHostStatus {
        running: false,
        managed_by_desktop: false,
        pid: None,
        direct_url: None,
    }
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
            active_port: Mutex::new(None),
        })
        .manage(DesktopUpdateState {
            staged: Mutex::new(None),
        })
        .invoke_handler(tauri::generate_handler![
            local_host_status,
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
                let state = window.state::<LocalHostState>();
                let mut guard = state.child.lock().unwrap();
                let mut port_guard = state.active_port.lock().unwrap();
                if let Some(mut child) = guard.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
                *port_guard = None;
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Pi-Go desktop application");
}
