use crate::{
    build_effective_path, dependencies, desktop_runtime_root, extract_semver, find_command_in_path,
    host_bundle, managed_pi_dir, parse_semver_tuple, resolve_local_host_binary,
    resolve_local_pi_binary, run_command_capture, LocalHostBinary, LocalHostState,
    DEFAULT_PI_PACKAGE,
};
use serde::Serialize;
use tauri::State;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DesktopEnvStatus {
    runtime_dir: String,
    #[serde(flatten)]
    dependencies: dependencies::Status,
    can_repair_dependencies: bool,
    can_cancel_install: bool,
    host_installed: bool,
    host_managed: bool,
    host_version: Option<String>,
    host_build_id: Option<String>,
    bundled_host_build_id: Option<&'static str>,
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

fn latest_pi_version(path: &str, package: &str) -> Option<String> {
    let npm = find_command_in_path("npm", path)?;
    let output = run_command_capture(
        &npm,
        &[
            "view",
            package,
            "version",
            "--fetch-retries=0",
            "--fetch-timeout=10000",
            "--no-update-notifier",
        ],
        path,
    )
    .ok()?;
    extract_semver(&output)
}

#[tauri::command(async)]
pub(super) fn desktop_pi_latest_version(pi_package: Option<String>) -> Option<String> {
    let package = extract_pi_package_name(pi_package.as_deref());
    latest_pi_version(&build_effective_path(), &package)
}

#[tauri::command(async)]
pub(super) fn desktop_env_status(
    state: State<'_, LocalHostState>,
    check_latest: Option<bool>,
    pi_package: Option<String>,
) -> DesktopEnvStatus {
    let root = desktop_runtime_root();
    // If an installer is active, simply inspect the current live version.
    let _ = crate::install_recovery::resume(&root);
    let path_env = build_effective_path();
    let host_found = resolve_local_host_binary(&path_env);
    let (host_installed, host_managed, host_version, host_build_id, host_path) = match host_found {
        Some(LocalHostBinary {
            bin,
            pre_args,
            managed,
            version,
            build_id,
        }) => {
            let display_path = pre_args
                .first()
                .cloned()
                .unwrap_or_else(|| bin.to_string_lossy().to_string());
            let ver = version.or_else(|| {
                let mut args: Vec<&str> = pre_args.iter().map(|s| s.as_str()).collect();
                args.push("status");
                run_command_capture(&bin, &args, &path_env)
                    .ok()
                    .and_then(|s| extract_semver(&s))
            });
            (true, managed, ver, build_id, Some(display_path))
        }
        None => (false, false, None, None, None),
    };

    let pi_pkg = extract_pi_package_name(pi_package.as_deref());
    let pi = resolve_local_pi_binary(&path_env);
    let read_version = || {
        let (bin, _) = pi.as_ref()?;
        let output = run_command_capture(bin, &["--version"], &path_env).ok()?;
        extract_semver(&output)
    };
    // Independent local checks can overlap. Limit this to one helper thread
    // and fall back to serial probes on resource-constrained systems.
    let (dependencies, pi_version) = std::thread::scope(|scope| {
        let pending = if pi.is_some() {
            std::thread::Builder::new()
                .spawn_scoped(scope, read_version)
                .ok()
        } else {
            None
        };
        let dependencies = dependencies::inspect(&root, &path_env, &Default::default());
        let version = pending
            .and_then(|task| task.join().ok())
            .unwrap_or_else(read_version);
        (dependencies, version)
    });

    // Keep the combined command for existing native bridge callers. New
    // settings screens request npm metadata separately from local status.
    let pi_latest_version = if check_latest.unwrap_or(false) {
        latest_pi_version(&path_env, &pi_pkg)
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
        runtime_dir: root.to_string_lossy().into_owned(),
        dependencies,
        can_repair_dependencies: true,
        can_cancel_install: true,
        host_installed,
        host_managed,
        host_version,
        host_build_id,
        bundled_host_build_id: host_bundle::bundled_build_id(),
        host_path,
        host_running: host_live.running,
        host_pid: host_live.pid,
        host_direct_url: host_live.direct_url,
        pi_installed: pi_version.is_some(),
        pi_managed: pi.as_ref().is_some_and(|(_, managed)| *managed),
        pi_package: pi_pkg,
        pi_version,
        pi_latest_version,
        pi_update_available,
        pi_path: pi.map(|(bin, _)| bin.to_string_lossy().into_owned()),
        checked_at: format!(
            "{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0)
        ),
    }
}
