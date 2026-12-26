// Desktop-owned tools live next to the managed Host and Pi installations.
// No global PATH changes, package-manager elevation or writes to Pi settings.
mod archives;
pub(super) mod offline_pi;
mod search;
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

#[derive(Clone, Copy)]
pub(super) struct Sources<'a> {
    pub downloads: &'a Path,
    pub offline_only: bool,
}

impl Sources<'_> {
    fn local(&self, name: &str) -> impl Iterator<Item = PathBuf> {
        let bundled = std::env::current_exe()
            .ok()
            .and_then(|exe| Some(exe.parent()?.join("dependencies").join(name)));
        std::iter::once(self.downloads.join(name)).chain(bundled)
    }
}

// A partial copy left in runtime/downloads must not mask intact media
// beside the executable. The caller verifies every candidate against this
// build's catalog. A bad local copy never triggers a network request.
fn first_verified<T>(
    candidates: &[PathBuf],
    cancel: &CancelToken,
    read: impl Fn(&Path) -> Result<T, String>,
) -> Result<T, String> {
    let mut errors = Vec::new();
    for path in candidates {
        cancel.check()?;
        match read(path) {
            Ok(value) => return Ok(value),
            Err(err) => errors.push(format!("{} ({err})", path.display())),
        }
    }
    cancel.check()?;
    Err(errors.join("\n"))
}

#[cfg(test)]
fn offline(downloads: &Path) -> Sources<'_> {
    Sources {
        downloads,
        offline_only: true,
    }
}

#[derive(Debug, Default, Clone, Serialize)]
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
    #[serde(skip_serializing_if = "Vec::is_empty")]
    search_tools: Vec<search::Status>,
    dependencies_ready: bool,
}

#[derive(Clone, Copy)]
enum Tool {
    Node,
    Git,
    Search(&'static str),
}

impl Tool {
    fn key(self) -> &'static str {
        match self {
            Self::Node => "node",
            Self::Git => "git",
            Self::Search(name) => name,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Node => "Node.js 和 npm",
            Self::Git if cfg!(windows) => "Git 和 Bash",
            Self::Git => "Git",
            Self::Search("rg") => "ripgrep (rg)",
            Self::Search(name) => name,
        }
    }

    fn directories(self, base: &Path) -> Vec<PathBuf> {
        match self {
            Self::Search(_) => vec![base.into()],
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
            Self::Search(name) => status
                .search_tools
                .iter()
                .any(|s| s.name == name && s.version.is_some()),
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
    [
        Tool::Node,
        Tool::Git,
        Tool::Search("rg"),
        Tool::Search("fd"),
    ]
    .into_iter()
    .flat_map(|tool| tool.directories(&root.join("deps").join(tool.key())))
    .collect()
}

fn version(bin: Option<&Path>, path: &str, cancel: &CancelToken) -> Option<String> {
    let output = run_cancellable(bin?, &["--version"], path, cancel).ok()?;
    // Git for Windows reports e.g. 2.56.1.windows.2.
    versions::tool(output.split(".windows.").next()?)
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
    let bash = windows_path::bash(path, git.as_deref());
    #[cfg(unix)]
    let bash = find_command_in_path("bash", path);
    let managed = root.join("deps");
    let version_of = |bin: &Option<PathBuf>| version(bin.as_deref(), path, cancel);
    // Use at most two helpers, regardless of the number of optional tools.
    // All probes share cancellation and finish before any installation starts.
    let ((node_version, npm_version), (git_version, bash_version), search_tools) =
        std::thread::scope(|scope| {
            let runtime = versions::probe(scope, node.is_some() || npm.is_some(), || {
                (version_of(&node), version_of(&npm))
            });
            let git_tools = versions::probe(scope, git.is_some() || bash.is_some(), || {
                (version_of(&git), version_of(&bash))
            });
            let search = search::inspect(&search::agent_dir(), &managed, path, cancel);
            (runtime(), git_tools(), search)
        });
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
        search_tools,
        dependencies_ready: false,
    };
    let ready = required(&status, Scope::Full).all(|tool| tool.usable(&status));
    status.dependencies_ready = ready;
    status
}

fn required(status: &Status, scope: Scope) -> impl Iterator<Item = Tool> + '_ {
    [Tool::Node, Tool::Git]
        .into_iter()
        .filter(move |_| scope != Scope::Search)
        .chain(status.search_tools.iter().map(|s| Tool::Search(s.name)))
}

fn provision(
    tool: Tool,
    root: &Path,
    sources: Sources<'_>,
    path: &str,
    progress: &impl Fn(&str),
    cancel: &CancelToken,
) -> Result<(), String> {
    stage_directory(&root.join("deps"), tool.key(), cancel, |temp, stage| {
        archives::unpack(tool.key(), sources, temp, stage, progress, cancel)?;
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
            Tool::Search(name) => verify(&dirs[0], name, (1, 0, 0)),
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

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Scope {
    EmbeddedHost,
    Full,
    Search,
}

pub(super) fn ensure(
    root: &Path,
    sources: Sources<'_>,
    path: &str,
    scope: Scope,
    cancel: &CancelToken,
    progress: impl Fn(&str),
) -> Result<Report, String> {
    let status = if scope == Scope::Search {
        progress("正在检测 Pi 搜索工具");
        Status {
            search_tools: search::inspect(&search::agent_dir(), &root.join("deps"), path, cancel),
            ..Status::default()
        }
    } else {
        progress("正在检测 Node.js、npm、Git 和 Bash");
        inspect(root, path, cancel)
    };
    let mut log = Vec::new();
    let mut warnings = Vec::new();
    for tool in required(&status, scope) {
        cancel.check()?;
        let name = tool.label();
        if tool.usable(&status) {
            log.push(format!("沿用已有的 {name}"));
            continue;
        }
        if let Some(path) = status
            .search_tools
            .iter()
            .find(|s| s.name == tool.key() && s.agent_override)
            .and_then(|s| s.path.as_ref())
        {
            warnings.push(format!(
                "Pi 优先使用的 {} 无法运行，请检查该文件",
                path.display()
            ));
            continue;
        }
        match provision(tool, root, sources, path, &progress, cancel) {
            Ok(()) => log.push(format!("已自动配置 {name}")),
            Err(e) => {
                cancel.check()?;
                let reason = format!("自动配置 {name} 失败。{e}");
                // Git is optional for ordinary chat. An embedded Host can
                // also run on Node 22 without npm. Preserve that offline use.
                if matches!(tool, Tool::Node)
                    && (scope == Scope::Full || !at_least(&status.node_version, (22, 0, 0)))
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
    fn search_setup_is_limited_to_tools_enabled_in_pi() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        std::fs::write(
            root.join("settings.json"),
            r#"{"defaultTools":["grep","-find"]}"#,
        )
        .unwrap();
        let status = Status {
            search_tools: search::inspect(root, root, "", &CancelToken::default()),
            ..Status::default()
        };
        let tools = |scope| required(&status, scope).map(Tool::key).collect::<Vec<_>>();
        assert_eq!(tools(Scope::Search), ["rg"]);
        assert_eq!(tools(Scope::Full), ["node", "git", "rg"]);
        assert_eq!(tools(Scope::EmbeddedHost), ["node", "git", "rg"]);
    }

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
    #[ignore = "set PI_GO_DEPENDENCY_ARCHIVES to a folder with the original rg and fd archives"]
    fn provision_and_reuse_search_tools() {
        let offline = PathBuf::from(std::env::var_os("PI_GO_DEPENDENCY_ARCHIVES").unwrap());
        let home = tempfile::Builder::new()
            .prefix("搜索 100% & ")
            .tempdir()
            .unwrap();
        let root = home.path();
        let agent = root.join("agent");
        let work = root.join("新建 目录");
        std::fs::create_dir(&agent).unwrap();
        std::fs::create_dir(&work).unwrap();
        std::fs::write(work.join("搜索文件.md"), "test-marker\n").unwrap();
        std::fs::write(
            agent.join("settings.json"),
            r#"{"defaultTools":["+grep","+find"]}"#,
        )
        .unwrap();
        let managed = root.join("deps");
        let path = std::env::join_paths(directories(root)).unwrap();
        let path = path.to_string_lossy();
        let cancel = CancelToken::default();
        let inspect = || search::inspect(&agent, &managed, &path, &cancel);
        let tools = inspect();
        assert_eq!(tools.len(), 2);
        for tool in tools {
            assert!(tool.version.is_none());
            assert!(archives::fixture_path(&offline, tool.name).is_file());
            provision(
                Tool::Search(tool.name),
                root,
                super::offline(&offline),
                &path,
                &|msg| eprintln!("{msg}"),
                &cancel,
            )
            .unwrap();
        }
        let tools = inspect();
        for tool in &tools {
            let exe = tool.path.as_deref().unwrap();
            assert!(exe.starts_with(&managed));
            assert!(tool.version.is_some());
            let pattern = if tool.name == "rg" {
                "test-marker"
            } else {
                "md$"
            };
            let text =
                run_command_capture(exe, &[pattern, &work.to_string_lossy()], &path).unwrap();
            assert!(text.contains("搜索文件.md"), "{text}");
        }
        // Debian's fd package uses fdfind. Pi also checks agent/bin before PATH.
        let bin = agent.join("bin");
        std::fs::create_dir(&bin).unwrap();
        for tool in tools {
            let target = if tool.name == "rg" { "rg" } else { "fdfind" };
            std::fs::rename(
                tool.path.unwrap(),
                bin.join(format!("{target}{}", std::env::consts::EXE_SUFFIX)),
            )
            .unwrap();
        }
        let tools = search::inspect(&agent, &managed, &bin.to_string_lossy(), &cancel);
        assert!(tools[0].agent_override && tools[0].version.is_some());
        assert!(!tools[1].agent_override && tools[1].version.is_some());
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
        let first = ensure(
            root,
            super::offline(&partial),
            &path,
            Scope::Full,
            &CancelToken::default(),
            |s| eprintln!("{s}"),
        )
        .unwrap();
        assert!(first.warning.unwrap().contains("SHA-256"));
        assert!(!root.join("deps/git").exists());
        let report = ensure(
            root,
            super::offline(&offline),
            &path,
            Scope::Full,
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
            super::offline(&offline),
            &path,
            Scope::Full,
            &CancelToken::default(),
            |msg| {
                assert!(!msg.contains("下载") && !msg.contains("解压"), "{msg}");
            },
        )
        .unwrap();
        assert!(report.log.iter().all(|line| line.starts_with("沿用")));
    }
}
