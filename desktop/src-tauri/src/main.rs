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
    cmd.arg("daemon");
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
        .invoke_handler(tauri::generate_handler![
            local_host_status,
            start_local_host,
            stop_local_host,
            pick_local_directory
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
