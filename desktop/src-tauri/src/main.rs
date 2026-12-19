#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, State};

struct LocalHostState {
    child: Mutex<Option<Child>>,
    direct_url: String,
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

#[tauri::command]
fn local_host_status(state: State<'_, LocalHostState>) -> LocalHostStatus {
    let mut guard = state.child.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        match child.try_wait() {
            Ok(None) => {
                return LocalHostStatus {
                    running: true,
                    managed_by_desktop: true,
                    pid: Some(child.id()),
                    direct_url: Some(state.direct_url.clone()),
                };
            }
            _ => {
                *guard = None;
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
) -> Result<LocalHostStatus, String> {
    let mut guard = state.child.lock().unwrap();
    if let Some(child) = guard.as_mut() {
        if matches!(child.try_wait(), Ok(None)) {
            return Ok(LocalHostStatus {
                running: true,
                managed_by_desktop: true,
                pid: Some(child.id()),
                direct_url: Some(state.direct_url.clone()),
            });
        }
        *guard = None;
    }

    let mut cmd = Command::new("pi-go-host");
    cmd.arg("daemon");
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

    let child = cmd
        .spawn()
        .map_err(|e| format!("Failed to start local pi-go-host: {e}. Ensure @pi-go/host is installed on PATH."))?;
    let pid = child.id();
    *guard = Some(child);

    Ok(LocalHostStatus {
        running: true,
        managed_by_desktop: true,
        pid: Some(pid),
        direct_url: Some(state.direct_url.clone()),
    })
}

#[tauri::command]
fn stop_local_host(state: State<'_, LocalHostState>) -> LocalHostStatus {
    let mut guard = state.child.lock().unwrap();
    if let Some(mut child) = guard.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    LocalHostStatus {
        running: false,
        managed_by_desktop: false,
        pid: None,
        direct_url: None,
    }
}

#[tauri::command]
fn pick_local_directory() -> Option<String> {
    // Wire tauri-plugin-dialog in native builds; falls back to Host RPC directory picker when None.
    None
}

fn main() {
    tauri::Builder::default()
        .manage(LocalHostState {
            child: Mutex::new(None),
            direct_url: "http://127.0.0.1:7680".to_string(),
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
                if let Some(mut child) = guard.take() {
                    let _ = child.kill();
                    let _ = child.wait();
                }
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Pi-Go desktop application");
}
