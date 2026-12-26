// Desktop-owned tools live next to the managed Host and Pi installations.
// No global PATH changes, package-manager elevation or writes to Pi settings.
mod archives;
#[cfg(windows)]
mod windows_path;
#[cfg(windows)]
pub(super) use windows_path::host_path;

use crate::{
    find_bin_in_dir, find_command_in_path, run_cancellable, runtime_install::stage_directory,
    versions, CancelToken,
};
use serde::Serialize;
use std::path::{Path, PathBuf};

const NODE_MIN: (u64, u64, u64) = (22, 19, 0);
const GIT_MIN: (u64, u64, u64) = (2, 23, 0);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    node_installed: bool,
    node_version: Option<String>,
    node_path: Option<PathBuf>,
    node_managed: bool,
    npm_installed: bool,
    npm_version: Option<String>,
    git_version: Option<String>,
    git_path: Option<PathBuf>,
    git_managed: bool,
    bash_version: Option<String>,
    bash_path: Option<PathBuf>,
    dependencies_ready: bool,
}

#[derive(Clone, Copy)]
enum Tool {
    Node,
    Git,
}

impl Tool {
    fn key(self) -> &'static str {
        match self {
            Self::Node => "node",
            Self::Git => "git",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Node => "Node.js 和 npm",
            Self::Git if cfg!(windows) => "Git 和 Bash",
            Self::Git => "Git",
        }
    }

    fn directories(self, base: &Path) -> Vec<PathBuf> {
        match self {
            Self::Node if cfg!(windows) => vec![base.into()],
            Self::Git if cfg!(windows) => vec![base.join("cmd"), base.join("usr/bin")],
            _ => vec![base.join("bin")],
        }
    }

    fn usable(self, status: &Status) -> bool {
        match self {
            Self::Node => at_least(&status.node_version, NODE_MIN) && status.npm_installed,
            Self::Git => {
                at_least(&status.git_version, GIT_MIN)
                    && (!cfg!(windows) || status.bash_version.is_some())
            }
        }
    }
}

fn at_least(version: &Option<String>, min: (u64, u64, u64)) -> bool {
    version
        .as_deref()
        .and_then(versions::parse)
        .is_some_and(|v| v >= semver::Version::new(min.0, min.1, min.2))
}

// Include these paths even before they exist. A Host which remains running
// when Pi is installed can then resolve the newly provisioned tools.
pub(super) fn directories(root: &Path) -> Vec<PathBuf> {
    [Tool::Node, Tool::Git]
        .into_iter()
        .flat_map(|tool| tool.directories(&root.join("deps").join(tool.key())))
        .collect()
}

fn version(bin: Option<&Path>, path: &str, cancel: &CancelToken) -> Option<String> {
    let output = run_cancellable(bin?, &["--version"], path, cancel).ok()?;
    // Git for Windows reports e.g. 2.56.1.windows.2.
    versions::tool(output.split(".windows.").next()?)
}

#[cfg(windows)]
fn bash(path: &str, git: Option<&Path>) -> Option<PathBuf> {
    // The System32 bash launcher is a WSL shim and may have no distribution.
    let system = std::env::var_os("SystemRoot").map(PathBuf::from);
    let mut dirs = Vec::new();
    for key in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(dir) = std::env::var_os(key) {
            dirs.push(PathBuf::from(dir).join("Git/bin"));
        }
    }
    if let Some(parent) = git.and_then(Path::parent).and_then(Path::parent) {
        dirs.push(parent.join("bin"));
        dirs.push(parent.join("usr/bin"));
    }
    dirs.into_iter()
        .chain(std::env::split_paths(path))
        .filter(|path| {
            path.is_absolute()
                && !system.as_ref().is_some_and(|root| path.starts_with(root))
                && !path
                    .iter()
                    .any(|part| part.eq_ignore_ascii_case("WindowsApps"))
        })
        .map(|dir| dir.join("bash.exe"))
        .find(|path| path.is_file())
}

pub(super) fn inspect(root: &Path, path: &str, cancel: &CancelToken) -> Status {
    let node = find_command_in_path("node", path);
    let npm = find_command_in_path("npm", path);
    let git = find_command_in_path("git", path);
    #[cfg(target_os = "macos")]
    let git = git.filter(|bin| {
        // Launching Apple's stub without Command Line Tools opens a system
        // installer. Simply opening the settings page must not do that.
        bin != Path::new("/usr/bin/git")
            || run_cancellable(Path::new("/usr/bin/xcode-select"), &["-p"], path, cancel).is_ok()
    });
    #[cfg(windows)]
    let bash = bash(path, git.as_deref());
    #[cfg(unix)]
    let bash = find_command_in_path("bash", path);
    let node_version = version(node.as_deref(), path, cancel);
    let npm_version = version(npm.as_deref(), path, cancel);
    let git_version = version(git.as_deref(), path, cancel);
    let bash_version = version(bash.as_deref(), path, cancel);
    let managed = root.join("deps");
    let mut status = Status {
        node_installed: node_version.is_some(),
        node_managed: node.as_ref().is_some_and(|p| p.starts_with(&managed)),
        node_path: node,
        node_version,
        npm_installed: npm_version.is_some(),
        npm_version,
        git_managed: git.as_ref().is_some_and(|p| p.starts_with(&managed)),
        git_path: git,
        git_version,
        bash_path: bash,
        bash_version,
        dependencies_ready: false,
    };
    status.dependencies_ready = Tool::Node.usable(&status) && Tool::Git.usable(&status);
    status
}

fn provision(
    tool: Tool,
    root: &Path,
    offline: &Path,
    path: &str,
    progress: &impl Fn(&str),
    cancel: &CancelToken,
) -> Result<(), String> {
    stage_directory(&root.join("deps"), tool.key(), cancel, |temp, stage| {
        archives::unpack(tool.key(), offline, temp, stage, progress, cancel)?;
        #[cfg(windows)]
        if matches!(tool, Tool::Git) {
            // The pinned non-BusyBox MinGit distribution ships GNU Bash as
            // sh.exe. Invoke the same binary as bash.exe for Pi's Bash tool.
            let dir = stage.join("usr/bin");
            std::fs::copy(dir.join("sh.exe"), dir.join("bash.exe")).map_err(|e| e.to_string())?;
        }
        progress(&format!("正在验证 {}", tool.label()));
        let dirs = tool.directories(stage);
        let candidate =
            std::env::join_paths(dirs.iter().cloned().chain(std::env::split_paths(path)))
                .map_err(|e| e.to_string())?;
        let path = candidate.to_string_lossy();
        let verify = |dir: &Path, name: &str, minimum| {
            let bin = find_bin_in_dir(dir, name);
            if !at_least(&version(bin.as_deref(), &path, cancel), minimum) {
                return Err(format!("无法运行下载的 {name}，已保留原安装"));
            }
            Ok(())
        };
        match tool {
            Tool::Node => {
                verify(&dirs[0], "node", NODE_MIN)?;
                verify(&dirs[0], "npm", (1, 0, 0))
            }
            Tool::Git => {
                verify(&dirs[0], "git", GIT_MIN)?;
                #[cfg(windows)]
                verify(&dirs[1], "bash", (1, 0, 0))?;
                Ok(())
            }
        }
    })
}

pub(super) struct Report {
    pub log: Vec<String>,
    pub warning: Option<String>,
}

pub(super) fn ensure(
    root: &Path,
    offline: &Path,
    path: &str,
    needs_npm: bool,
    cancel: &CancelToken,
    progress: impl Fn(&str),
) -> Result<Report, String> {
    progress("正在检测 Node.js、npm、Git 和 Bash");
    let status = inspect(root, path, cancel);
    let mut log = Vec::new();
    let mut warnings = Vec::new();
    for tool in [Tool::Node, Tool::Git] {
        cancel.check()?;
        let name = tool.label();
        if tool.usable(&status) {
            log.push(format!("沿用已有的 {name}"));
            continue;
        }
        match provision(tool, root, offline, path, &progress, cancel) {
            Ok(()) => log.push(format!("已自动配置 {name}")),
            Err(e) => {
                cancel.check()?;
                let reason = format!("自动配置 {name} 失败。{e}");
                // Git is optional for ordinary chat. An embedded Host can
                // also run on Node 22 without npm. Preserve that offline use.
                if matches!(tool, Tool::Node)
                    && (needs_npm || !at_least(&status.node_version, (22, 0, 0)))
                {
                    return Err(reason);
                }
                warnings.push(reason);
            }
        }
    }
    Ok(Report {
        log,
        warning: (!warnings.is_empty()).then(|| warnings.join("\n")),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run_command_capture;
    #[test]
    fn version_requirements_match_pi_and_git_switch() {
        assert!(!at_least(&Some("22.18.1".into()), NODE_MIN));
        assert!(!at_least(&Some("22.19.0-rc.2".into()), NODE_MIN));
        assert!(at_least(&Some("22.19.0".into()), NODE_MIN));
        assert!(at_least(&Some("24.0.0".into()), NODE_MIN));
        assert!(!at_least(&None, NODE_MIN));
        assert!(!at_least(&Some("2.22.8".into()), GIT_MIN));
        assert!(at_least(&Some("2.23.0".into()), GIT_MIN));
    }

    #[test]
    #[ignore = "set PI_GO_DEPENDENCY_ARCHIVES to the directory containing the pinned archives"]
    fn bootstrap_and_reuse_an_isolated_runtime() {
        let offline = PathBuf::from(std::env::var_os("PI_GO_DEPENDENCY_ARCHIVES").unwrap());
        for tool in ["node", "git"] {
            let file = archives::fixture_path(&offline, tool);
            assert!(file.is_file(), "missing offline fixture {}", file.display());
        }
        let temp = tempfile::Builder::new()
            .prefix("Pi 环境 100% & ")
            .tempdir()
            .unwrap();
        let root = temp.path();
        let path = std::env::join_paths(directories(root)).unwrap();
        let path = path.to_string_lossy();
        // A broken optional Git download must not prevent Pi from using
        // Node. A subsequent attempt only retries the missing tool.
        let partial = root.join("downloads");
        std::fs::create_dir(&partial).unwrap();
        for tool in ["node", "git"] {
            let to = archives::fixture_path(&partial, tool);
            if tool == "node" {
                std::fs::copy(archives::fixture_path(&offline, tool), to).unwrap();
            } else {
                std::fs::write(to, b"truncated").unwrap();
            }
        }
        let first = ensure(root, &partial, &path, true, &CancelToken::default(), |s| {
            eprintln!("{s}")
        })
        .unwrap();
        assert!(first.warning.unwrap().contains("SHA-256"));
        assert!(!root.join("deps/git").exists());
        let report = ensure(
            root,
            &offline,
            &path,
            true,
            &CancelToken::default(),
            |msg| {
                assert!(!msg.contains("node-v"), "{msg}");
            },
        )
        .unwrap();
        assert!(report.warning.is_none(), "{:?}", report.warning);
        let status = inspect(root, &path, &CancelToken::default());
        assert!(
            status.dependencies_ready && status.node_managed && status.git_managed,
            "{status:?}"
        );
        let npm = find_command_in_path("npm", &path).unwrap();
        assert!(npm.starts_with(root));
        let repo = root.join("新项目 & 目录");
        let git = status.git_path.unwrap();
        run_command_capture(&git, &["init", "-q", &repo.to_string_lossy()], &path).unwrap();
        assert!(repo.join(".git").is_dir());
        #[cfg(windows)]
        assert!(run_command_capture(
            &status.bash_path.unwrap(),
            &["-c", "printf 'bash-%s' \"$BASH_VERSION\""],
            &path
        )
        .unwrap()
        .contains("bash-5."));
        let report = ensure(
            root,
            &offline,
            &path,
            true,
            &CancelToken::default(),
            |msg| {
                assert!(!msg.contains("下载") && !msg.contains("解压"), "{msg}");
            },
        )
        .unwrap();
        assert!(report.log.iter().all(|line| line.starts_with("沿用")));
    }
}
