#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod command_capture;
mod dependencies;
mod desktop_env;
mod download;
mod host_bundle;
mod install_recovery;
mod local_host;
mod runtime_install;
mod runtime_setup;
mod versions;

use command_capture::CancelToken;
use local_host::{LocalHostState, LocalHostStatus, LocalPairing};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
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
struct DesktopInstallResult {
    ok: bool,
    source: String,
    version: Option<String>,
    path: Option<String>,
    output: String,
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    warning: Option<String>,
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
            warning: None,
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

#[cfg(unix)]
const LOGIN_PATH_PROBE: &str = r#"printf '\000%s\000' "$PATH""#;

#[cfg(unix)]
fn login_path_value(output: &[u8]) -> Option<String> {
    // Startup scripts can print banners to stdout. NUL cannot occur in an
    // environment value and keeps even a leading space in the first path.
    let mut fields = output.split(|&b| b == 0);
    fields.next()?;
    let value = fields.next()?;
    fields.next()?;
    let path = std::str::from_utf8(value).ok()?;
    (!path.is_empty()).then(|| path.to_owned())
}

/// Resolves the user's login-shell PATH on macOS/Linux so GUI-launched
/// Desktop instances can locate `node`, `npm`, `pi`, and `pi-go-host`
/// installed via nvm, fnm, mise, volta, or Homebrew.
fn resolve_login_shell_path() -> Option<String> {
    #[cfg(unix)]
    {
        let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".to_string());
        let output = command_capture::output(
            Command::new(shell).args(["-lc", LOGIN_PATH_PROBE]),
            Duration::from_secs(5),
            &CancelToken::default(),
        )
        .ok()?;
        if output.status.success() {
            return login_path_value(&output.stdout);
        }
        std::env::var("PATH").ok()
    }
    #[cfg(not(unix))]
    {
        std::env::var("PATH").ok()
    }
}

fn build_effective_path() -> String {
    let mut dirs = dependencies::directories(&desktop_runtime_root());
    dirs.push(managed_pi_dir().join("node_modules/.bin"));
    dirs.push(managed_host_dir().join("node_modules/.bin"));
    for value in [resolve_login_shell_path(), std::env::var("PATH").ok()]
        .into_iter()
        .flatten()
    {
        for dir in std::env::split_paths(&value) {
            if !dir.as_os_str().is_empty() && !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }
    std::env::join_paths(dirs)
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|_| std::env::var("PATH").unwrap_or_default())
}

fn find_bin_in_dir(dir: &Path, name: &str) -> Option<PathBuf> {
    #[cfg(windows)]
    let exts = [".cmd", ".exe", ".bat", ""];
    #[cfg(not(windows))]
    let exts = [""];
    for ext in exts {
        let candidate = dir.join(format!("{name}{ext}"));
        if candidate.is_file() {
            #[cfg(unix)]
            if rustix::fs::access(&candidate, rustix::fs::Access::EXEC_OK).is_err() {
                continue;
            }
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
        "pi" => versions::PI_PACKAGES,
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
    run_cancellable(bin, args, path_env, &CancelToken::default())
}

fn run_cancellable(
    bin: &Path,
    args: &[&str],
    path_env: &str,
    cancel: &CancelToken,
) -> Result<String, String> {
    let timeout = match args.first().copied() {
        Some("install" | "ci") => Duration::from_secs(15 * 60),
        Some("view") => Duration::from_secs(20),
        _ => Duration::from_secs(15),
    };
    let out = command_capture::output(cli_command(bin, path_env).args(args), timeout, cancel)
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

#[derive(PartialEq)]
enum HostSource {
    Bundle,
    ManagedNpm,
    System,
}

struct LocalHostBinary {
    path: PathBuf,
    source: HostSource,
    version: Option<String>,
    build_id: Option<String>,
}

impl LocalHostBinary {
    // Installed files and their release identity survive a missing Node.
    // Resolve the interpreter only when actually executing the CLI.
    fn invocation(&self, path_env: &str) -> Result<(PathBuf, Vec<String>), &'static str> {
        if self.source == HostSource::Bundle {
            let node = find_command_in_path("node", path_env)
                .ok_or("缺少 Node.js，请在「本机 Host 与 Pi 内核」中点击「补齐依赖」")?;
            return Ok((node, vec![self.path.to_string_lossy().into_owned()]));
        }
        Ok((self.path.clone(), vec![]))
    }
}

fn package_version(file: PathBuf) -> Option<String> {
    let file = std::fs::File::open(file).ok()?;
    let package: Value = serde_json::from_reader(file.take(1024 * 1024)).ok()?;
    Some(package.get("version")?.as_str()?.to_owned())
}

/// Prefer an installed bundle, then a managed npm binary and finally PATH.
/// Only bundles carry the Pi-Go release identity, independent of semver.
fn resolve_local_host_binary(managed: &Path, path_env: &str) -> Option<LocalHostBinary> {
    let bundled_cli = host_bundle::cli_path(managed);
    if bundled_cli.is_file() {
        let (version, build_id) = host_bundle::installed_release(managed);
        return Some(LocalHostBinary {
            path: bundled_cli,
            source: HostSource::Bundle,
            version: version
                .or_else(|| package_version(managed.join("packages/host/package.json"))),
            build_id,
        });
    }
    if let Some(path) = find_bin_in_dir(&managed.join("node_modules/.bin"), "pi-go-host") {
        return Some(LocalHostBinary {
            path,
            source: HostSource::ManagedNpm,
            version: package_version(managed.join("node_modules/@pi-go/host/package.json")),
            build_id: None,
        });
    }
    find_command_in_path("pi-go-host", path_env).map(|path| LocalHostBinary {
        path,
        source: HostSource::System,
        version: None,
        build_id: None,
    })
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

#[tauri::command(async)]
fn pair_local_host(state: State<'_, LocalHostState>) -> Result<LocalPairing, String> {
    state.pair()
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

    let status = download::Download::AppUpdate
        .fetch(clean_url, &tmp, expected_size, &CancelToken::default())?
        .status;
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
            .arg(file_path)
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
            std::fs::copy(file_path, &current)
                .map_err(|e| format!("Failed to replace AppImage: {e}"))?;
            let _ = Command::new("chmod").args(["+x"]).arg(&current).status();
            Command::new(&current)
                .spawn()
                .map_err(|e| format!("Failed to relaunch updated AppImage: {e}"))?;
        } else {
            Command::new("xdg-open")
                .arg(file_path)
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
    let target_port = resolve_target_port(port);
    // Start cancellation also covers any pending installation recovery.
    let mut _lock = None;
    state.start(target_port, || {
        _lock = install_recovery::resume(&desktop_runtime_root())?;
        let path_env = build_effective_path();
        #[cfg(windows)]
        let path_env = dependencies::host_path(&desktop_runtime_root(), path_env);

        let host = resolve_local_host_binary(&managed_host_dir(), &path_env).ok_or_else(|| {
            "未检测到本机 pi-go-host，请先在「设置 → 本机 Host 与 Pi 内核」中点击一键安装 Host"
                .to_string()
        })?;

        let (bin, pre_args) = host.invocation(&path_env)?;
        let mut cmd = cli_command(&bin, &path_env);
        cmd.args(pre_args).arg("supervisor");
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

        Ok(cmd)
    })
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
        .manage(LocalHostState::default())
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
            desktop_env::desktop_env_status,
            desktop_env::desktop_pi_latest_version,
            runtime_setup::install_local_host,
            runtime_setup::install_or_update_local_pi,
            runtime_setup::repair_local_dependencies,
            runtime_setup::cancel_local_install
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::Destroyed = event {
                let state = window.state::<LocalHostState>();
                state.active_install.cancel(None);
                state.stop();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Pi-Go desktop application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn isolates_login_path_from_startup_and_logout_output() {
        let path = "/home/test/用户 tools/bin:/usr/bin:/path with space ";
        let probe = format!("printf 'Welcome: login\\n'; {LOGIN_PATH_PROBE}; printf 'bye'");
        let output = Command::new("/bin/sh")
            .args(["-c", &probe])
            .env("PATH", path)
            .output()
            .unwrap();
        assert!(output.status.success());
        assert_eq!(login_path_value(&output.stdout).as_deref(), Some(path));
        for data in [b"Welcome".as_slice(), b"\0\0", b"\0/truncated"] {
            assert_eq!(login_path_value(data), None);
        }
    }

    #[cfg(unix)]
    #[test]
    fn skips_nonexecutables_before_an_installed_tool() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let temp = tempfile::tempdir().unwrap();
        let shadow = temp.path().join("old install");
        let active = temp.path().join("实际 Node");
        std::fs::create_dir_all(&shadow).unwrap();
        std::fs::create_dir_all(&active).unwrap();
        let blocked = shadow.join("npm");
        std::fs::write(&blocked, b"not a command").unwrap();
        std::fs::set_permissions(&blocked, std::fs::Permissions::from_mode(0o644)).unwrap();
        symlink("/bin/sh", active.join("npm")).unwrap();
        let path = std::env::join_paths([&shadow, &active]).unwrap();
        assert_eq!(
            find_command_in_path("npm", path.to_str().unwrap()),
            Some(active.join("npm"))
        );
    }

    #[test]
    fn detects_a_bundled_host_without_node_and_recovers_after_repair() {
        let root = tempfile::tempdir().unwrap();
        let managed = root.path().join("原有 Host");
        let cli = managed
            .join("packages")
            .join("host")
            .join("dist")
            .join("cli.js");
        std::fs::create_dir_all(cli.parent().unwrap()).unwrap();
        std::fs::write(
            managed.join("release.json"),
            r#"{"version":"0.1.0","buildId":"old"}"#,
        )
        .unwrap();
        assert!(resolve_local_host_binary(&managed, "").is_none());
        std::fs::write(&cli, b"").unwrap();
        let host = resolve_local_host_binary(&managed, "").unwrap();
        assert_eq!(host.path.as_os_str(), cli.as_os_str());
        assert!(host.source == HostSource::Bundle);
        assert_eq!(host.version.as_deref(), Some("0.1.0"));
        assert_eq!(host.build_id.as_deref(), Some("old"));
        assert!(host.invocation("").unwrap_err().contains("补齐依赖"));

        let node = root
            .path()
            .join(format!("node{}", std::env::consts::EXE_SUFFIX));
        std::fs::write(&node, b"").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&node, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (bin, args) = host.invocation(root.path().to_str().unwrap()).unwrap();
        assert_eq!(bin, node);
        assert_eq!(args, [cli.to_string_lossy()]);
    }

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

    #[cfg(all(feature = "bundled-host", windows))]
    #[test]
    fn windows_npm_reads_a_prefix_with_special_characters() {
        let path_env = std::env::var("PATH").unwrap();
        let npm = find_command_in_path("npm", &path_env).unwrap();
        let version = run_command_capture(&npm, &["--version"], &path_env).unwrap();
        assert!(versions::tool(&version).is_some(), "{version}");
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
}
