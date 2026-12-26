//! Pi's optional grep/find tools need external binaries. Respect Pi's
//! existing overrides without writing to the agent directory.
use crate::{find_command_in_path, user_home_dir, CancelToken};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Status {
    pub name: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<PathBuf>,
    managed: bool,
    pub agent_override: bool,
}

pub(super) fn agent_dir() -> PathBuf {
    let configured = ["PI_CODING_AGENT_DIR", "PI_AGENT_DIR"]
        .into_iter()
        .filter_map(std::env::var_os)
        .find(|p| !p.is_empty())
        .map(PathBuf::from);
    match configured {
        Some(path) => match path.strip_prefix("~") {
            Ok(relative) => user_home_dir().join(relative),
            Err(_) => path,
        },
        None => user_home_dir().join(".pi/agent"),
    }
}

fn settings(agent: &Path) -> Option<serde_json::Value> {
    let file = agent.join("settings.json");
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > 1024 * 1024 {
        return None;
    }
    let text = std::fs::read_to_string(file).ok()?;
    serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()
}

// As in PiConfigManager, plain names form the baseline and +/- modifiers
// apply in order. Neither search tool belongs to Pi's default tool set.
fn enabled(settings: &serde_json::Value, tool: &str) -> bool {
    let Some(tools) = settings["defaultTools"].as_array() else {
        return false;
    };
    let names = tools.iter().filter_map(|v| v.as_str());
    let mut active = names.clone().any(|name| name == tool);
    for name in names {
        if name.strip_prefix('+') == Some(tool) {
            active = true;
        } else if name.strip_prefix('-') == Some(tool) {
            active = false;
        }
    }
    active
}

pub(super) fn inspect(
    agent: &Path,
    managed: &Path,
    path: &str,
    cancel: &CancelToken,
) -> Vec<Status> {
    let Some(settings) = settings(agent) else {
        return Vec::new();
    };
    let mut tools = Vec::new();
    for (tool, name) in [("grep", "rg"), ("find", "fd")] {
        if !enabled(&settings, tool) {
            continue;
        }
        let local = agent
            .join("bin")
            .join(format!("{name}{}", std::env::consts::EXE_SUFFIX));
        let agent_override = local.exists();
        let binary = if agent_override {
            Some(local)
        } else {
            find_command_in_path(name, path).or_else(|| match name {
                "fd" => find_command_in_path("fdfind", path),
                _ => None,
            })
        };
        tools.push(Status {
            name,
            version: super::version(binary.as_deref(), path, cancel),
            managed: binary.as_ref().is_some_and(|p| p.starts_with(managed)),
            path: binary,
            agent_override,
        });
    }
    tools
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::fs;

    #[test]
    fn only_configured_search_tools_are_required() {
        for (names, grep, find) in [
            (vec![], false, false),
            (vec!["read", "bash"], false, false),
            (vec!["grep", "find", "-find"], true, false),
            (vec!["+grep", "-grep", "+find"], false, true),
            (vec!["-find", "find", "+find", "grep"], true, true),
        ] {
            let settings = json!({"defaultTools": names});
            assert_eq!(enabled(&settings, "grep"), grep);
            assert_eq!(enabled(&settings, "find"), find);
        }
        assert!(!enabled(&json!({"defaultTools": "grep"}), "grep"));
    }

    #[test]
    fn settings_and_broken_overrides_are_not_modified() {
        let root = tempfile::tempdir().unwrap();
        let agent = root.path().join("agent");
        let managed = root.path().join("managed");
        let read = || inspect(&agent, &managed, "", &CancelToken::default());
        assert!(read().is_empty());
        assert!(!agent.exists());
        fs::create_dir_all(agent.join("bin")).unwrap();
        let file = agent.join("settings.json");
        fs::write(&file, "{").unwrap();
        assert!(read().is_empty());
        let source = "\u{feff}{\"defaultTools\":[\"+grep\"]}";
        fs::write(&file, source).unwrap();
        let binary = agent
            .join("bin")
            .join(format!("rg{}", std::env::consts::EXE_SUFFIX));
        fs::write(&binary, b"broken").unwrap();
        let result = read();
        assert_eq!(result.len(), 1);
        assert!(result[0].agent_override && result[0].version.is_none());
        assert_eq!(result[0].path.as_deref(), Some(binary.as_path()));
        assert_eq!(fs::read_to_string(binary).unwrap(), "broken");
        assert_eq!(fs::read_to_string(file).unwrap(), source);
    }
}
