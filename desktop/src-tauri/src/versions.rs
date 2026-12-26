use semver::Version;
use std::path::Path;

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

pub(super) fn verify_pi(stage: &Path, spec: &str, output: &str) -> Result<String, String> {
    let actual = pi(output).ok_or("未能识别 Pi 版本，已保留原安装")?;
    let (name, tag) = spec
        .rsplit_once('@')
        .filter(|(name, _)| !name.is_empty())
        .unwrap_or((spec, ""));
    if let Some(expected) = parse(tag) {
        if expected.to_string() != actual {
            return Err(format!(
                "指定安装 Pi v{expected}，实际运行 v{actual}，已保留原安装"
            ));
        }
    }
    // For npm tags such as "latest", the resolved version is known only
    // after installation. Check the package actually providing the binary.
    let manifest = stage.join("node_modules").join(name).join("package.json");
    let pkg: serde_json::Value = std::fs::read(manifest)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or("无法读取已下载的 Pi 包信息，已保留原安装")?;
    if pkg["name"] != name || pkg["version"] != actual {
        return Err(format!(
            "Pi 包信息与运行结果 v{actual} 不一致，已保留原安装"
        ));
    }
    Ok(actual)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::DEFAULT_PI_PACKAGE;
    use std::fs;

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
