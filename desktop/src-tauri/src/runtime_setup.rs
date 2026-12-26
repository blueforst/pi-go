//! Tauri installation commands share dependency checks, the runtime lock,
//! progress reporting and a single installation log.
use super::{
    build_effective_path, dependencies, desktop_runtime_root, find_command_in_path, host_bundle,
    install_recovery,
    runtime_install::{self, Runtime},
    CancelToken, DesktopInstallResult, LocalHostState, DEFAULT_PI_PACKAGE,
};
use std::path::Path;
use std::sync::{Arc, Mutex, Weak};
use tauri::State;

// Independent of the install lock so the cancel command never waits for
// npm/curl. A delayed click must not cancel a newer installation.
#[derive(Default)]
pub(super) struct ActiveInstall(Mutex<(Option<u32>, Weak<CancelToken>)>);

impl ActiveInstall {
    fn register(&self, channel: Option<u32>, token: &Arc<CancelToken>) {
        *self.0.lock().unwrap() = (channel, Arc::downgrade(token));
    }

    pub(super) fn cancel(&self, channel: Option<u32>) -> bool {
        let active = self.0.lock().unwrap();
        if channel.is_some() && channel != active.0 {
            return false;
        }
        let Some(token) = active.1.upgrade() else {
            return false;
        };
        token.cancel();
        true
    }
}

#[tauri::command]
pub(super) fn cancel_local_install(state: State<'_, LocalHostState>, id: u32) -> bool {
    state.active_install.cancel(Some(id))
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

enum Task<'a> {
    Dependencies,
    SearchTools { port: u16, offline: bool },
    Host { relay: Option<&'a str> },
    NpmHost(&'a str),
    Pi { spec: &'a str, global: bool },
    OfflinePi(&'a str),
}

impl Task<'_> {
    fn source(&self) -> &'static str {
        match self {
            Self::Dependencies | Self::SearchTools { .. } => "dependencies",
            Self::Host { .. } => "host",
            Self::NpmHost(_) | Self::Pi { global: true, .. } => "npm",
            Self::Pi { global: false, .. } => "npm-managed",
            Self::OfflinePi(_) => "npm-offline",
        }
    }

    fn install(
        &self,
        root: &Path,
        path: &str,
        cancel: &CancelToken,
    ) -> Result<DesktopInstallResult, String> {
        cancel.check()?;
        let npm = || find_command_in_path("npm", path).ok_or("未能找到 npm");
        match self {
            Self::Host { relay } => host_bundle::install(root, *relay, cancel),
            Self::NpmHost(spec) => {
                runtime_install::install_npm(Runtime::Host, root, &npm()?, path, spec, cancel)
            }
            Self::Pi {
                spec,
                global: false,
            } => runtime_install::install_npm(Runtime::Pi, root, &npm()?, path, spec, cancel),
            Self::Pi { spec, global: true } => {
                runtime_install::install_global_pi(&npm()?, path, spec)
            }
            Self::OfflinePi(spec) => {
                runtime_install::install_npm(Runtime::OfflinePi, root, &npm()?, path, spec, cancel)
            }
            Self::Dependencies | Self::SearchTools { .. } => Ok(DesktopInstallResult {
                ok: true,
                source: self.source().into(),
                version: None,
                path: None,
                output: String::new(),
                error: None,
                warning: None,
            }),
        }
    }
}

fn setup(
    state: &LocalHostState,
    task: Task<'_>,
    webview: tauri::Webview,
    progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> DesktopInstallResult {
    let progress = progress.map(|id| id.channel_on::<_, String>(webview));
    let announce = |message: &str| {
        if let Some(channel) = &progress {
            let _ = channel.send(message.to_owned());
        }
    };
    let source = task.source();
    let Ok(_installing) = state.installing.try_lock() else {
        return DesktopInstallResult::failure(source, "正在安装运行环境或启动 Host");
    };
    let cancel = Arc::new(CancelToken::default());
    // A global npm install writes in place and has no rollback directory.
    if !matches!(task, Task::Pi { global: true, .. }) {
        state
            .active_install
            .register(progress.as_ref().map(|p| p.id()), &cancel);
    }
    if matches!(task, Task::Host { .. } | Task::NpmHost(_)) && state.status().running {
        return DesktopInstallResult::failure(source, "请先停止本机 Host 再安装");
    }
    let scope = match task {
        Task::SearchTools { port, .. } => {
            // Only an explicit save on this desktop's own running Host may
            // prepare tools. Re-read its Pi settings, never client-supplied paths.
            if state.status().direct_url != Some(format!("http://127.0.0.1:{port}")) {
                return DesktopInstallResult::failure(source, "本机 Host 已变更，请重新连接后再试");
            }
            dependencies::Scope::Search
        }
        Task::Host { .. } => dependencies::Scope::EmbeddedHost,
        _ => dependencies::Scope::Full,
    };
    let root = desktop_runtime_root();
    let _lock = match install_recovery::begin(&root) {
        Ok(lock) => lock,
        Err(e) => return DesktopInstallResult::failure(source, e),
    };
    let path = build_effective_path();
    let report = match dependencies::ensure(
        &root,
        dependencies::Sources {
            downloads: &root.join("downloads"),
            offline_only: matches!(
                task,
                Task::OfflinePi(_) | Task::SearchTools { offline: true, .. }
            ),
        },
        &path,
        scope,
        &cancel,
        announce,
    ) {
        Ok(report) => report,
        Err(e) => return DesktopInstallResult::failure("dependencies", e),
    };
    match task {
        Task::OfflinePi(_) => announce("正在校验并离线安装 Pi 内核"),
        Task::Pi { global: true, .. } => announce("正在全局安装 Pi 内核"),
        Task::Pi { global: false, .. } => announce("正在安装 Pi 内核"),
        Task::Host { .. } | Task::NpmHost(_) => announce("正在安装本机 Host"),
        Task::Dependencies | Task::SearchTools { .. } => {}
    }
    let mut result = task.install(&root, &path, &cancel).unwrap_or_else(|e| {
        DesktopInstallResult::failure(source, cancel.check().err().unwrap_or(&e))
    });
    let mut log = report.log;
    if let Some(warning) = report.warning {
        // An optional tool failing is a warning during Host/Pi installation,
        // but must be reported as an unsuccessful repair when requested alone.
        if matches!(task, Task::Dependencies | Task::SearchTools { .. }) {
            result = DesktopInstallResult::failure(source, warning);
        } else {
            log.push(warning.clone());
            result.warning.get_or_insert(warning);
        }
    }
    if let Some(error) = &result.error {
        log.push(error.clone());
    } else if !result.output.is_empty() {
        log.push(result.output);
    }
    result.output = log.join("\n");
    result
}

#[tauri::command(async)]
pub(super) fn repair_local_dependencies(
    state: State<'_, LocalHostState>,
    webview: tauri::Webview,
    search_for_port: Option<u16>,
    offline: Option<bool>,
    progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> DesktopInstallResult {
    let task = search_for_port.map_or(Task::Dependencies, |port| Task::SearchTools {
        port,
        offline: offline.unwrap_or(false),
    });
    setup(&state, task, webview, progress)
}

#[tauri::command(async)]
pub(super) fn install_local_host(
    state: State<'_, LocalHostState>,
    relay_url: Option<String>,
    package_spec: Option<String>,
    webview: tauri::Webview,
    progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> DesktopInstallResult {
    let custom = package_spec
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let task = match custom {
        Some(spec) if is_valid_npm_host_spec(spec) => Task::NpmHost(spec),
        Some(_) => return DesktopInstallResult::failure("npm", "请填写有效的 Host npm 包名或版本"),
        None => Task::Host {
            relay: relay_url
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        },
    };
    setup(&state, task, webview, progress)
}

#[tauri::command(async)]
pub(super) fn install_or_update_local_pi(
    state: State<'_, LocalHostState>,
    package_spec: Option<String>,
    global_install: Option<bool>,
    offline: Option<bool>,
    webview: tauri::Webview,
    progress: Option<tauri::ipc::JavaScriptChannelId>,
) -> DesktopInstallResult {
    let default_spec = format!("{DEFAULT_PI_PACKAGE}@latest");
    let spec = package_spec
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&default_spec);
    if crate::versions::pi_package(spec).is_none() {
        return DesktopInstallResult::failure("npm", format!(
            "不允许的 Pi 内核包名：{spec}（仅允许 @earendil-works/pi-coding-agent 或 @mariozechner/pi-coding-agent）"
        ));
    }
    if offline.unwrap_or(false) {
        if global_install.unwrap_or(false) || !dependencies::offline_pi::matches(spec) {
            return DesktopInstallResult::failure(
                "npm-offline",
                "离线包仅支持安装对应版本的托管 Pi",
            );
        }
        return setup(&state, Task::OfflinePi(spec), webview, progress);
    }
    let task = Task::Pi {
        spec,
        global: global_install.unwrap_or(false),
    };
    setup(&state, task, webview, progress)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_only_applies_to_the_current_channel_and_lifetime() {
        let active = ActiveInstall::default();
        let token = Arc::new(CancelToken::default());
        active.register(Some(1), &token);
        drop(token);
        assert!(!active.cancel(Some(1)));
        let retry = Arc::new(CancelToken::default());
        active.register(Some(2), &retry);
        assert!(!active.cancel(Some(1)));
        retry.check().unwrap();
        assert!(active.cancel(Some(2)));
        assert!(retry.check().is_err());
    }
}
