use semver::Version;
use std::path::Path;

pub(super) const PI_PACKAGES: &[&str] =
    &[crate::DEFAULT_PI_PACKAGE, "@mariozechner/pi-coding-agent"];

/// Overlap independent read-only version checks. If a helper cannot be
/// started, run the same check on the calling thread when collecting it.
pub(super) fn probe<'a, T: Send + 'a>(
    scope: &'a std::thread::Scope<'a, '_>,
    enabled: bool,
    check: impl Fn() -> T + Copy + Send + 'a,
) -> impl FnOnce() -> T + 'a {
    let pending = if enabled {
        std::thread::Builder::new().spawn_scoped(scope, check).ok()
    } else {
        None
    };
    move || {
        pending
            .and_then(|task| task.join().ok())
            .unwrap_or_else(check)
    }
}

pub(super) fn pi_package(spec: &str) -> Option<&'static str> {
    let spec = spec.trim();
    PI_PACKAGES.iter().copied().find(|package| {
        let Some(suffix) = spec.strip_prefix(package) else {
            return false;
        };
        if suffix.is_empty() {
            return true;
        }
        let Some(tag) = suffix.strip_prefix('@') else {
            return false;
        };
        tag.starts_with(|c: char| c.is_ascii_alphanumeric())
            && tag.len() <= 64
            && tag
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_'))
    })
}

// Resolve the same npm shim or symlink that will be used to run Pi. A
// package.json left behind by an inactive installation is not authoritative.
pub(super) fn command_package(bin: &Path) -> Option<&'static str> {
    #[cfg(windows)]
    let script = crate::npm_entry(bin);
    #[cfg(windows)]
    let bin = script.as_deref().unwrap_or(bin);
    let entry = std::fs::canonicalize(bin).ok()?;
    entry.ancestors().skip(1).take(4).find_map(|dir| {
        let path = dir.join("package.json");
        let meta = path.metadata().ok()?;
        if !meta.is_file() || meta.len() > 1024 * 1024 {
            return None;
        }
        let manifest: serde_json::Value =
            serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
        let name = manifest["name"].as_str()?;
        PI_PACKAGES.iter().copied().find(|&item| item == name)
    })
}

pub(super) fn parse(value: &str) -> Option<Version> {
    Version::parse(value.strip_prefix(['v', 'V']).unwrap_or(value)).ok()
}

// Some tools return prose, e.g. "GNU bash, version 5.3.20(1)-release".
pub(super) fn tool(output: &str) -> Option<String> {
    output
        .split(|c: char| c.is_whitespace() || matches!(c, ',' | ';' | '(' | ')'))
        .find_map(parse)
        .map(|v| v.to_string())
}

// An npm notice or a Node.js warning can contain unrelated versions. As in
// the Host, only accept a whole CLI version line, with optional Pi branding.
pub(super) fn pi(output: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let line = line.trim();
        let line = match line.split_once(" (") {
            Some((value, note)) if note.ends_with(')') => value.trim_end(),
            _ => line,
        };
        let (prefix, value) = line.rsplit_once([' ', ':', '\t']).unwrap_or(("", line));
        let prefix = prefix.trim_end().trim_end_matches(':').to_ascii_lowercase();
        if !matches!(prefix.as_str(), "" | "pi" | "pi version") {
            return None;
        }
        parse(value).map(|v| v.to_string())
    })
}

pub(super) fn verify_pi(root: &Path, spec: &str, output: &str) -> Result<String, String> {
    let actual = pi(output).ok_or("未能识别 Pi 版本")?;
    let (name, tag) = spec
        .rsplit_once('@')
        .filter(|(name, _)| !name.is_empty())
        .unwrap_or((spec, ""));
    if let Some(expected) = parse(tag) {
        if expected.to_string() != actual {
            return Err(format!("指定安装 Pi v{expected}，实际运行 v{actual}"));
        }
    }
    // For npm tags such as "latest", the resolved version is known only
    // after installation. Check the package actually providing the binary.
    let manifest = root.join("node_modules").join(name).join("package.json");
    let pkg: serde_json::Value = std::fs::read(manifest)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or("无法读取已下载的 Pi 包信息")?;
    if pkg["name"] != name || pkg["version"] != actual {
        return Err(format!("Pi 包信息与运行结果 v{actual} 不一致"));
    }
    Ok(actual)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DEFAULT_PI_PACKAGE;
    use std::fs;

    #[test]
    fn collects_background_and_inline_checks_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let calls = AtomicUsize::new(0);
        let check = || calls.fetch_add(1, Ordering::SeqCst);
        std::thread::scope(|scope| {
            let inline = probe(scope, false, check);
            assert_eq!(calls.load(Ordering::SeqCst), 0);
            let background = probe(scope, true, check);
            assert_eq!(background(), 0);
            assert_eq!(inline(), 1);
        });
        assert_eq!(calls.load(Ordering::SeqCst), 2);
    }

    #[test]
    fn discovers_the_package_owning_the_command_and_requires_exact_names() {
        let old = "@mariozechner/pi-coding-agent";
        assert_eq!(pi_package(&format!("{old}@0.72.0-beta.1")), Some(old));
        assert_eq!(
            pi_package(crate::DEFAULT_PI_PACKAGE),
            Some(crate::DEFAULT_PI_PACKAGE)
        );
        for bad in ["-extra", "@", "@x/other", "@1.2.3 --prefix"] {
            assert!(pi_package(&format!("{old}{bad}")).is_none());
        }
        let dir = tempfile::tempdir().unwrap();
        let pkg = dir.path().join("node_modules").join(old);
        let entry = pkg.join("dist/bundle/cli.js");
        fs::create_dir_all(entry.parent().unwrap()).unwrap();
        fs::write(&entry, "test").unwrap();
        fs::write(
            pkg.join("package.json"),
            serde_json::json!({
                "name": old, "bin": { "pi": "./dist/bundle/cli.js" }
            })
            .to_string(),
        )
        .unwrap();
        fs::write(
            dir.path().join("package.json"),
            format!(r#"{{"name":"{DEFAULT_PI_PACKAGE}"}}"#),
        )
        .unwrap();
        let shim = dir.path().join(if cfg!(windows) { "pi.cmd" } else { "pi" });
        #[cfg(windows)]
        fs::write(&shim, "@echo off").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&entry, &shim).unwrap();
        assert_eq!(command_package(&shim), Some(old));
    }

    #[test]
    fn ignores_node_and_npm_versions_in_diagnostics() {
        assert_eq!(pi("Failed to load Pi. Node.js v24.22.3"), None);
        assert_eq!(pi("npm notice 10.0.1 -> 11.0.1\n1.0.0 broken"), None);
        assert_eq!(pi("npm 11.1.0\r\nPi v1.2.3\r\n").as_deref(), Some("1.2.3"));
        assert_eq!(
            pi("pi version: 1.2.3-beta.2 (dev)").as_deref(),
            Some("1.2.3-beta.2")
        );
        assert_eq!(
            tool("GNU bash, version 5.3.20(1)-release").as_deref(),
            Some("5.3.20")
        );
    }

    #[test]
    fn checks_pins_and_npm_tags_against_the_staged_package() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let pkg = root.join("node_modules").join(DEFAULT_PI_PACKAGE);
        fs::create_dir_all(&pkg).unwrap();
        fs::write(
            pkg.join("package.json"),
            serde_json::json!({
                "name": DEFAULT_PI_PACKAGE, "version": "1.1.0"
            })
            .to_string(),
        )
        .unwrap();
        let spec = |tag: &str| format!("{DEFAULT_PI_PACKAGE}@{tag}");
        assert!(verify_pi(root, &spec("1.2.0"), "1.1.0").is_err());
        assert!(verify_pi(root, &spec("latest"), "1.2.0").is_err());
        for name in [
            DEFAULT_PI_PACKAGE.to_owned(),
            spec("latest"),
            spec("v1.1.0"),
        ] {
            assert_eq!(verify_pi(root, &name, "v1.1.0").unwrap(), "1.1.0");
        }
    }
}
