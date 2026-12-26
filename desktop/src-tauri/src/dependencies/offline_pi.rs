//! Optional installation media consists only of the original npm archives.
//! The package list, versions and integrity values come from this build.
use super::Sources;
use crate::{run_cancellable, CancelToken, DEFAULT_PI_PACKAGE};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha512};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const LOCK: &str = include_str!("pi-npm.lock.json");
const VERSION: &str = "1.12.0";
const MAX_ARCHIVE: u64 = 16 * 1024 * 1024;

fn folder(root: &Path) -> Option<PathBuf> {
    Sources {
        downloads: &root.join("downloads"),
        offline_only: true,
    }
    .local(&format!("pi-{VERSION}"))
    .find(|p| p.is_dir())
}

pub(crate) fn available(root: &Path) -> Option<&'static str> {
    folder(root).map(|_| VERSION)
}

pub(crate) fn matches(spec: &str) -> bool {
    spec == format!("{DEFAULT_PI_PACKAGE}@{VERSION}")
}

fn copy_package(package: &mut Value, src: &Path, dest: &Path) -> Result<(), String> {
    let digest = package["integrity"]
        .as_str()
        .and_then(|s| s.strip_prefix("sha512-"))
        .and_then(|s| STANDARD.decode(s).ok())
        .filter(|bytes| bytes.len() == 64)
        .ok_or("Pi 离线依赖清单无效")?;
    let id: String = digest[..16].iter().map(|n| format!("{n:02x}")).collect();
    let name = format!("{id}.tgz");
    let file = src.join(&name);
    let mut data = Vec::new();
    fs::File::open(&file)
        .and_then(|input| input.take(MAX_ARCHIVE + 1).read_to_end(&mut data))
        .map_err(|e| format!("无法读取 Pi 离线包 {} ({e})", file.display()))?;
    if data.len() as u64 > MAX_ARCHIVE || Sha512::digest(&data).as_slice() != digest {
        return Err(format!(
            "Pi 离线包 {name} 的 SHA-512 校验失败，请重新复制离线文件"
        ));
    }
    // Only verified bytes are made available to npm, even if the source
    // folder is removed or changed after this check.
    fs::write(dest.join(&name), data).map_err(|e| e.to_string())?;
    package["resolved"] = Value::String(format!("file:../offline/{name}"));
    Ok(())
}

fn prepare(root: &Path, temp: &Path, stage: &Path, cancel: &CancelToken) -> Result<(), String> {
    let src = folder(root).ok_or("找不到 Pi 离线包，请重新检测本机环境")?;
    let dest = temp.join("offline");
    fs::create_dir(&dest).map_err(|e| e.to_string())?;
    let mut lock: Value = serde_json::from_str(LOCK).map_err(|e| e.to_string())?;
    let packages = lock["packages"]
        .as_object_mut()
        .ok_or("Pi 离线依赖清单无效")?;
    for (name, package) in packages {
        cancel.check()?;
        if !name.is_empty() {
            copy_package(package, &src, &dest)?;
        }
    }
    let mut manifest = lock["packages"][""].clone();
    manifest["private"] = json!(true);
    fs::write(stage.join("package.json"), manifest.to_string()).map_err(|e| e.to_string())?;
    fs::write(stage.join("package-lock.json"), lock.to_string()).map_err(|e| e.to_string())
}

pub(crate) fn install(
    root: &Path,
    temp: &Path,
    stage: &Path,
    npm: &Path,
    path: &str,
    cancel: &CancelToken,
) -> Result<String, String> {
    prepare(root, temp, stage, cancel)?;
    let log = run_cancellable(
        npm,
        &[
            "ci",
            "--offline",
            "--ignore-scripts",
            "--no-audit",
            "--no-fund",
            "--no-update-notifier",
            "--cache",
            &temp.join("cache").to_string_lossy(),
            "--prefix",
            &stage.to_string_lossy(),
        ],
        path,
        cancel,
    )?;
    fs::write(stage.join("package-lock.json"), LOCK).map_err(|e| e.to_string())?;
    Ok(format!(
        "已从本地文件离线安装 {DEFAULT_PI_PACKAGE}@{VERSION}\n{log}"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::runtime_install::{install_npm, Runtime};

    #[test]
    fn lock_is_consistent_and_only_pins_official_tarballs() {
        let lock: Value = serde_json::from_str(LOCK).unwrap();
        assert_eq!(lock["lockfileVersion"], 3);
        let packages = lock["packages"].as_object().unwrap();
        assert_eq!(packages[""]["dependencies"][DEFAULT_PI_PACKAGE], VERSION);
        assert_eq!(
            packages[&format!("node_modules/{DEFAULT_PI_PACKAGE}")]["version"],
            VERSION
        );
        for (name, pkg) in packages {
            if !name.is_empty() {
                let url = pkg["resolved"].as_str().unwrap();
                assert!(url.starts_with("https://registry.npmjs.org/") && url.ends_with(".tgz"));
                let hash = pkg["integrity"]
                    .as_str()
                    .unwrap()
                    .strip_prefix("sha512-")
                    .unwrap();
                assert_eq!(STANDARD.decode(hash).unwrap().len(), 64);
            }
        }
        assert!(matches(&format!("{DEFAULT_PI_PACKAGE}@{VERSION}")));
        assert!(!matches(&format!("{DEFAULT_PI_PACKAGE}@latest")));
        assert!(!matches(&format!(
            "@mariozechner/pi-coding-agent@{VERSION}"
        )));
    }

    #[test]
    fn missing_or_tampered_media_does_not_replace_pi() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let prior = root.join("pi/keep");
        fs::create_dir(root.join("pi")).unwrap();
        fs::write(&prior, b"intact").unwrap();
        let source = root.join("downloads").join(format!("pi-{VERSION}"));
        fs::create_dir_all(&source).unwrap();
        assert_eq!(available(root), Some(VERSION));
        let run = || {
            install_npm(
                Runtime::OfflinePi,
                root,
                Path::new("missing-npm"),
                "",
                &format!("{DEFAULT_PI_PACKAGE}@{VERSION}"),
                &CancelToken::default(),
            )
            .unwrap_err()
        };
        assert!(run().contains("无法读取"));
        let lock: Value = serde_json::from_str(LOCK).unwrap();
        let pkg = &lock["packages"]
            .as_object()
            .unwrap()
            .iter()
            .find(|(k, _)| !k.is_empty())
            .unwrap()
            .1;
        let hash = STANDARD
            .decode(
                pkg["integrity"]
                    .as_str()
                    .unwrap()
                    .strip_prefix("sha512-")
                    .unwrap(),
            )
            .unwrap();
        let id: String = hash[..16].iter().map(|n| format!("{n:02x}")).collect();
        fs::write(source.join(format!("{id}.tgz")), b"damaged").unwrap();
        assert!(run().contains("SHA-512"));
        assert_eq!(fs::read(prior).unwrap(), b"intact");
        assert_eq!(fs::read_dir(root).unwrap().count(), 2);
    }
}
