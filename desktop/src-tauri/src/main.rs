#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{Manager, State};

const DEFAULT_HOST_PORT: u16 = 7788;

struct LocalHostState {
    child: Mutex<Option<Child>>,
    active_port: Mutex<Option<u16>>,
}

struct StagedDesktopUpdate {
    version: String,
    file_path: std::path::PathBuf,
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

/// Resolves the user's login-shell PATH on macOS/Linux so GUI-launched
/// Desktop instances can locate `node`, `pi`, and `pi-go-host` installed
/// via nvm, fnm, mise, volta, or Homebrew.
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
        None
    }
    #[cfg(not(unix))]
    {
        std::env::var("PATH").ok()
    }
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

fn compute_file_sha256(path: &std::path::Path) -> Result<String, String> {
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
            let current = std::path::PathBuf::from(&appimage);
            let backup = std::path::PathBuf::from(format!("{appimage}.bak"));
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

    let mut cmd = Command::new("pi-go-host");
    cmd.arg("supervisor");
    cmd.env("PI_GO_LISTEN_PORT", target_port.to_string());
    if let Some(url) = relay_url {
        if !url.trim().is_empty() {
            cmd.env("PI_GO_RELAY_URL", url.trim());
        }
    }
    if let Some(path) = resolve_login_shell_path() {
        cmd.env("PATH", path);
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start local pi-go-host: {e}. Ensure @pi-go/host is installed on PATH."))?;
    let pid = child.id();

    // Wait for /healthz readiness (up to 5s) and detect premature exit before reporting running=true
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut healthy = false;
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Err(format!(
                    "Local pi-go-host exited prematurely on port {target_port} with status: {status}"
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
                return Err(format!("Failed to monitor local pi-go-host process: {e}"));
            }
        }
        std::thread::sleep(Duration::from_millis(120));
    }

    if !healthy {
        let _ = child.kill();
        let _ = child.wait();
        return Err(format!(
            "Local pi-go-host did not pass /healthz on http://127.0.0.1:{target_port} within 5s"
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
            install_app_update_and_restart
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
