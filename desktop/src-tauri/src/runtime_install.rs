use super::{
    build_effective_path, extract_semver, find_bin_in_dir, install_recovery,
    resolve_local_pi_binary, run_cancellable, run_command_capture, CancelToken,
    DesktopInstallResult,
};
use std::fs;
use std::path::Path;

// A failed download, npm install or unpack must leave the previous installation usable.
// Swapping a clean directory also prevents an old bundle from shadowing npm's bin.
pub(super) fn stage_runtime(
    root: &Path,
    name: &str,
    cancel: &CancelToken,
    prepare: impl FnOnce(&Path, &Path) -> Result<DesktopInstallResult, String>,
) -> Result<DesktopInstallResult, String> {
    let mut result = stage_directory(root, name, cancel, |temp, stage| {
        fs::create_dir(stage).map_err(|e| e.to_string())?;
        prepare(temp, stage)
    })?;
    if let Some(path) = &result.path {
        result.path = Some(root.join(name).join(path).to_string_lossy().into_owned());
    }
    Ok(result)
}

pub(super) fn stage_directory<T>(
    root: &Path,
    name: &str,
    cancel: &CancelToken,
    prepare: impl FnOnce(&Path, &Path) -> Result<T, String>,
) -> Result<T, String> {
    cancel.check()?;
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let temp = install_recovery::stage(root, name).map_err(|e| e.to_string())?;
    let stage = temp.path().join("stage");
    // The callback creates the directory. On Windows a rename cannot
    // replace even an empty directory at the destination.
    let result = prepare(temp.path(), &stage)?;
    if !stage.is_dir() {
        return Err(format!("未找到 {name} 安装目录，已保留原安装"));
    }
    let dest = root.join(name);
    let backup = temp.path().join("previous");
    let replacing = install_recovery::present(&dest)?;
    // Once the swap starts it must run to completion, even if a late
    // cancellation arrives while we're replacing the live directory.
    cancel.check()?;
    if replacing {
        fs::rename(&dest, &backup).map_err(|e| {
            format!("无法备份 {name}，请先停止本机 Host 并关闭正在使用它的进程 ({e})")
        })?;
    }
    if let Err(e) = fs::rename(&stage, &dest) {
        if replacing && fs::rename(&backup, &dest).is_err() {
            let _ = temp.keep();
            return Err(format!(
                "写入 {name} 失败，原安装保留在 {} ({e})",
                backup.display()
            ));
        }
        return Err(format!("写入 {name} 失败 ({e})"));
    }
    Ok(result)
}

pub(super) enum Runtime {
    Host,
    Pi,
}

pub(super) fn install_npm(
    runtime: Runtime,
    root: &Path,
    npm: &Path,
    path_env: &str,
    spec: &str,
    cancel: &CancelToken,
) -> Result<DesktopInstallResult, String> {
    let (name, executable, source) = match runtime {
        Runtime::Host => ("host", "pi-go-host", "npm"),
        Runtime::Pi => ("pi", "pi", "npm-managed"),
    };
    stage_runtime(root, name, cancel, |_, stage| {
        fs::write(
            stage.join("package.json"),
            format!(r#"{{"name":"pi-go-desktop-{name}","private":true}}"#),
        )
        .map_err(|e| e.to_string())?;
        let output = run_cancellable(
            npm,
            &[
                "install",
                "--no-audit",
                "--no-fund",
                "--no-update-notifier",
                "--prefix",
                &stage.to_string_lossy(),
                spec,
            ],
            path_env,
            cancel,
        )?;
        let bin = find_bin_in_dir(&stage.join("node_modules/.bin"), executable)
            .ok_or_else(|| format!("此 npm 包没有提供 {executable} 命令，已保留原安装"))?;
        let version = if matches!(runtime, Runtime::Pi) {
            let out = run_cancellable(&bin, &["--version"], path_env, cancel)
                .map_err(|e| format!("Pi 启动验证失败，已保留原安装 ({e})"))?;
            Some(extract_semver(&out).ok_or("未能识别 Pi 版本，已保留原安装")?)
        } else {
            None
        };
        Ok(DesktopInstallResult {
            ok: true,
            source: source.into(),
            version,
            path: Some(
                bin.strip_prefix(stage)
                    .map_err(|e| e.to_string())?
                    .to_string_lossy()
                    .into_owned(),
            ),
            output,
            error: None,
            warning: None,
        })
    })
}

pub(super) fn install_global_pi(
    npm: &Path,
    path: &str,
    spec: &str,
) -> Result<DesktopInstallResult, String> {
    let output = run_command_capture(
        npm,
        &[
            "install",
            "-g",
            "--no-audit",
            "--no-fund",
            "--no-update-notifier",
            spec,
        ],
        path,
    )?;
    let next_path = build_effective_path();
    let bin = resolve_local_pi_binary(&next_path).map(|(bin, _)| bin);
    let version = bin
        .as_ref()
        .and_then(|b| run_command_capture(b, &["--version"], &next_path).ok())
        .and_then(|s| extract_semver(&s));
    Ok(DesktopInstallResult {
        ok: true,
        source: "npm-global".to_string(),
        version,
        path: bin.map(|p| p.to_string_lossy().into_owned()),
        output,
        error: None,
        warning: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_after_preparation_preserves_the_live_install() {
        let root = tempfile::tempdir().unwrap();
        let live = root.path().join("pi");
        fs::create_dir(&live).unwrap();
        fs::write(live.join("version"), "previous").unwrap();
        let token = CancelToken::default();
        let err = stage_directory(root.path(), "pi", &token, |_, stage| {
            fs::create_dir(stage).unwrap();
            fs::write(stage.join("version"), "replacement").unwrap();
            token.cancel();
            Ok(())
        })
        .unwrap_err();
        assert_eq!(err, "安装已取消");
        assert_eq!(
            fs::read_to_string(live.join("version")).unwrap(),
            "previous"
        );
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }
}
