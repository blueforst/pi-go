use super::{
    build_effective_path, find_bin_in_dir, install_recovery, resolve_local_pi_binary,
    run_cancellable, run_command_capture, versions, CancelToken, DesktopInstallResult,
};
use std::fs;
use std::path::{Path, PathBuf};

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
    OfflinePi,
}

// Managed packages always live in a standalone project with a local
// executable. Preserve the user's registry, proxy and script policy.
pub(super) fn project_npm_args<'a>(command: &'a str, extra: &[&'a str]) -> Vec<&'a str> {
    let mut args = vec![
        command,
        "--no-global",
        "--location=project",
        "--no-workspaces",
        "--no-update-notifier",
        "--no-json",
    ];
    if matches!(command, "install" | "ci") {
        args.extend([
            "--bin-links",
            "--no-package-lock-only",
            "--no-dry-run",
            "--no-audit",
            "--no-fund",
        ]);
    }
    args.extend_from_slice(extra);
    args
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
        Runtime::OfflinePi => ("pi", "pi", "npm-offline"),
    };
    stage_runtime(root, name, cancel, |temp, stage| {
        let output = if matches!(runtime, Runtime::OfflinePi) {
            crate::dependencies::offline_pi::install(root, temp, stage, npm, path_env, cancel)?
        } else {
            fs::write(
                stage.join("package.json"),
                format!(r#"{{"name":"pi-go-desktop-{name}","private":true}}"#),
            )
            .map_err(|e| e.to_string())?;
            run_cancellable(
                npm,
                &project_npm_args("install", &["--prefix", &stage.to_string_lossy(), spec]),
                path_env,
                cancel,
            )?
        };
        let bin = find_bin_in_dir(&stage.join("node_modules/.bin"), executable)
            .ok_or_else(|| format!("此 npm 包没有提供 {executable} 命令，已保留原安装"))?;
        let version = if matches!(runtime, Runtime::Pi | Runtime::OfflinePi) {
            let out = run_cancellable(&bin, &["--version"], path_env, cancel)
                .map_err(|e| format!("Pi 启动验证失败，已保留原安装 ({e})"))?;
            Some(versions::verify_pi(stage, spec, &out).map_err(|e| format!("{e}，已保留原安装"))?)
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

// npm's global bin directory may be absent from PATH, or shadowed by the
// desktop installation. Verify the exact prefix npm wrote to in either case.
fn global_pi_paths(prefix_output: &str) -> Result<(PathBuf, PathBuf), String> {
    let prefix = prefix_output
        .lines()
        .map(str::trim)
        .map(Path::new)
        .find(|p| p.is_absolute())
        .ok_or("无法识别 npm 全局目录")?;
    let (bin_dir, root) = if cfg!(windows) {
        (prefix.to_owned(), prefix.to_owned())
    } else {
        (prefix.join("bin"), prefix.join("lib"))
    };
    let bin = find_bin_in_dir(&bin_dir, "pi")
        .ok_or_else(|| format!("{} 中没有 pi 命令", bin_dir.display()))?;
    Ok((bin, root))
}

fn verify_global_pi(npm: &Path, spec: &str, path: &str) -> Result<(PathBuf, String), String> {
    let prefix = run_command_capture(npm, &["prefix", "-g", "--no-update-notifier"], path)?;
    let (bin, root) = global_pi_paths(&prefix)?;
    let out = run_command_capture(&bin, &["--version"], path)?;
    let version = versions::verify_pi(&root, spec, &out)?;
    Ok((bin, version))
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
    let (bin, version) = verify_global_pi(npm, spec, &next_path)
        .map_err(|e| format!("npm 已完成全局安装，但验证 Pi 失败。{e}"))?;
    let warning = match resolve_local_pi_binary(&next_path) {
        Some((_, true)) => Some(format!("已全局安装 Pi v{version}，桌面端仍优先使用托管版")),
        Some((active, false))
            if active == bin
                || fs::canonicalize(&active)
                    .is_ok_and(|p| fs::canonicalize(&bin).is_ok_and(|b| b == p)) =>
        {
            None
        }
        Some(_) => Some(format!(
            "已全局安装 Pi v{version}，系统 PATH 中的其他 Pi 仍排在前面"
        )),
        None => Some(format!(
            "已全局安装 Pi v{version}，请将全局命令目录加入 PATH 或使用托管安装"
        )),
    };
    let mut output = format!("{output}\n全局 Pi v{version} · {}", bin.display());
    if let Some(note) = &warning {
        output.push('\n');
        output.push_str(note);
    }
    Ok(DesktopInstallResult {
        ok: true,
        source: "npm-global".to_string(),
        version: Some(version),
        path: Some(bin.to_string_lossy().into_owned()),
        output,
        error: None,
        warning,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_install_checks_only_the_returned_prefix() {
        let temp = tempfile::Builder::new()
            .prefix("Pi 全局 & ")
            .tempdir()
            .unwrap();
        let prefix = temp.path();
        let reported = format!("{}\r\nnpm warn: check settings", prefix.display());
        assert!(global_pi_paths(&reported).is_err());
        let bin = if cfg!(windows) {
            prefix.join("pi.cmd")
        } else {
            prefix.join("bin/pi")
        };
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::write(&bin, b"pi").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o644)).unwrap();
            assert!(global_pi_paths(&reported).is_err());
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (command, root) = global_pi_paths(&reported).unwrap();
        assert_eq!(command, bin);
        assert_eq!(
            root,
            if cfg!(windows) {
                prefix.to_owned()
            } else {
                prefix.join("lib")
            }
        );
        assert!(global_pi_paths("relative/path").is_err());
    }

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
