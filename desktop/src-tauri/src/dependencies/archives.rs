use super::{first_verified, Sources};
use crate::{compute_file_sha256, download::Download, CancelToken};
use serde::Deserialize;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

// Only the compiled catalog can select a URL or checksum. Offline packages
// sitting alongside the desktop app are subject to the same verification.
const CATALOG: &str = include_str!("packages.json");
const MAX_DOWNLOAD: u64 = 96 * 1024 * 1024;
const MAX_UNPACKED: u64 = 384 * 1024 * 1024;
const MAX_FILES: usize = 16_384;

#[derive(Deserialize)]
struct Package {
    url: String,
    sha256: String,
}

fn package(name: &str) -> Result<Package, String> {
    let target = format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH);
    let packages: serde_json::Value = serde_json::from_str(CATALOG).map_err(|e| e.to_string())?;
    serde_json::from_value(packages[&target][name].clone())
        .map_err(|_| format!("{target} 暂无可自动安装的 {name} 包"))
}

#[cfg(test)]
pub(super) fn fixture_path(dir: &Path, component: &str) -> PathBuf {
    let url = package(component).unwrap().url;
    dir.join(url.rsplit('/').next().unwrap())
}

fn download(url: &str, dest: &Path, cancel: &CancelToken) -> Result<(), String> {
    let response = Download::Dependency.fetch(url, dest, MAX_DOWNLOAD, cancel)?;
    if !response.status.success() {
        return Err(format!(
            "下载失败 ({})",
            String::from_utf8_lossy(&response.stderr).trim()
        ));
    }
    Ok(())
}

fn copy_local(path: &Path, dest: &Path) -> Result<(), String> {
    let file = File::open(path).map_err(|e| e.to_string())?;
    if file.metadata().map_err(|e| e.to_string())?.len() > MAX_DOWNLOAD {
        return Err("离线依赖包体积异常".into());
    }
    let mut input = file.take(MAX_DOWNLOAD + 1);
    let mut output = File::create(dest).map_err(|e| e.to_string())?;
    let copied = std::io::copy(&mut input, &mut output).map_err(|e| e.to_string())?;
    if copied > MAX_DOWNLOAD {
        return Err("离线依赖包体积异常".into());
    }
    Ok(())
}

fn acquire(
    source: &Package,
    name: &str,
    sources: Sources<'_>,
    temp: &Path,
    progress: &impl Fn(&str),
    cancel: &CancelToken,
) -> Result<PathBuf, String> {
    let dest = temp.join("archive");
    let verify = || {
        cancel.check()?;
        progress(&format!("正在校验 {name}"));
        if fs::metadata(&dest).map_err(|e| e.to_string())?.len() > MAX_DOWNLOAD
            || compute_file_sha256(&dest)? != source.sha256
        {
            return Err(format!(
                "{name} 的 SHA-256 校验失败，请重新下载并替换离线包"
            ));
        }
        Ok(())
    };
    let candidates: Vec<_> = sources.local(name).filter(|f| f.is_file()).collect();
    if !candidates.is_empty() {
        first_verified(&candidates, cancel, |path| {
            progress(&format!("正在读取离线依赖包 {name}"));
            copy_local(path, &dest)?;
            verify()
        })?;
    } else if sources.offline_only {
        return Err(format!("离线安装缺少 {name}，请补齐依赖包"));
    } else {
        progress(&format!("正在下载 {name}"));
        download(&source.url, &dest, cancel).map_err(|e| {
            format!(
                "{e}。也可从 {} 下载原始文件，放入 {} 后重试",
                source.url,
                sources.downloads.display()
            )
        })?;
        verify()?;
    }
    Ok(dest)
}

pub(super) fn unpack(
    component: &str,
    sources: Sources<'_>,
    temp: &Path,
    stage: &Path,
    progress: &impl Fn(&str),
    cancel: &CancelToken,
) -> Result<(), String> {
    let source = package(component)?;
    let file = source.url.rsplit('/').next().ok_or("依赖包名无效")?;
    let archive = acquire(&source, file, sources, temp, progress, cancel)?;
    progress(&format!("正在解压 {file}"));
    let contents = temp.join("unpacked");
    fs::create_dir(&contents).map_err(|e| e.to_string())?;
    let reader = File::open(archive).map_err(|e| e.to_string())?;
    extract(reader, &contents, cancel)?;
    // The official Node, ripgrep and fd archives use the archive stem as
    // their single top-level directory. Git archives unpack at the root.
    let root = if matches!(component, "node" | "rg" | "fd") {
        contents.join(
            file.strip_suffix(".zip")
                .or_else(|| file.strip_suffix(".tar.gz"))
                .ok_or("未知依赖包格式")?,
        )
    } else {
        contents
    };
    fs::rename(root, stage).map_err(|e| format!("依赖包目录异常 ({e})"))
}

fn check_size(index: usize, remaining: &mut u64, size: u64) -> Result<(), String> {
    if index >= MAX_FILES || size > *remaining {
        return Err("依赖包解压体积或文件数量超出限制".into());
    }
    *remaining -= size;
    Ok(())
}

#[cfg(windows)]
fn extract(reader: File, dir: &Path, cancel: &CancelToken) -> Result<(), String> {
    let mut archive = zip::ZipArchive::new(reader).map_err(|e| e.to_string())?;
    let mut remaining = MAX_UNPACKED;
    for i in 0..archive.len() {
        cancel.check()?;
        let entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let size = entry.size();
        check_size(i, &mut remaining, size)?;
        let name = entry.enclosed_name().ok_or("依赖包包含越界路径")?;
        if !name
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_)))
            || entry.is_symlink()
        {
            return Err("依赖包包含无效路径或链接".into());
        }
        let path = dir.join(name);
        if entry.is_dir() {
            fs::create_dir_all(path).map_err(|e| e.to_string())?;
        } else {
            fs::create_dir_all(path.parent().ok_or("缺少父目录")?).map_err(|e| e.to_string())?;
            let mut file = File::create_new(path).map_err(|e| e.to_string())?;
            if std::io::copy(&mut entry.take(size + 1), &mut file).map_err(|e| e.to_string())?
                != size
            {
                return Err("依赖包文件大小不匹配".into());
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
fn extract(reader: File, dir: &Path, cancel: &CancelToken) -> Result<(), String> {
    use flate2::read::GzDecoder;
    let mut archive = tar::Archive::new(GzDecoder::new(reader));
    let mut remaining = MAX_UNPACKED;
    let mut links = Vec::new();
    for (index, entry) in archive.entries().map_err(|e| e.to_string())?.enumerate() {
        cancel.check()?;
        let mut file = entry.map_err(|e| e.to_string())?;
        check_size(index, &mut remaining, file.size())?;
        let kind = file.header().entry_type();
        if kind.is_symlink() {
            // npm and Git include relative links to their own executables.
            // Create them last so no archive entry can write through a link.
            let name = file.path().map_err(|e| e.to_string())?;
            let target = file
                .link_name()
                .map_err(|e| e.to_string())?
                .ok_or("无效依赖链接")?;
            if !name.components().all(|c| {
                matches!(
                    c,
                    std::path::Component::Normal(_) | std::path::Component::CurDir
                )
            }) || target.is_absolute()
            {
                return Err("依赖包链接路径无效".into());
            }
            links.push((dir.join(name), target.into_owned()));
        } else if !(kind.is_file() || kind.is_dir())
            || !file.unpack_in(dir).map_err(|e| e.to_string())?
        {
            return Err("依赖包包含无效条目".into());
        }
    }
    let root = dir.canonicalize().map_err(|e| e.to_string())?;
    for (path, target) in links {
        cancel.check()?;
        let resolved = path
            .parent()
            .ok_or("缺少父目录")?
            .join(&target)
            .canonicalize()
            .map_err(|e| e.to_string())?;
        if !resolved.starts_with(&root) || !resolved.is_file() {
            return Err("依赖包链接指向无效位置".into());
        }
        std::os::unix::fs::symlink(target, path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_packages_are_pinned_to_a_known_source() {
        let targets: std::collections::HashMap<String, std::collections::HashMap<String, Package>> =
            serde_json::from_str(CATALOG).unwrap();
        for os in ["windows", "macos", "linux"] {
            for arch in ["x86_64", "aarch64"] {
                let packages = &targets[&format!("{os}-{arch}")];
                assert!(packages["node"].url.starts_with("https://nodejs.org/dist/"));
                let origin = if os == "windows" {
                    "git-for-windows/git"
                } else {
                    "desktop/dugite-native"
                };
                assert!(packages["git"]
                    .url
                    .starts_with(&format!("https://github.com/{origin}/releases/download/")));
                for (tool, repo) in [("rg", "BurntSushi/ripgrep"), ("fd", "sharkdp/fd")] {
                    assert!(packages[tool]
                        .url
                        .starts_with(&format!("https://github.com/{repo}/releases/download/")));
                }
                for source in packages.values() {
                    assert_eq!(source.sha256.len(), 64);
                    assert!(source.sha256.bytes().all(|b| b.is_ascii_hexdigit()));
                    assert!(source
                        .url
                        .ends_with(if os == "windows" { ".zip" } else { ".tar.gz" }));
                }
            }
        }
    }

    #[test]
    fn a_shorter_valid_copy_replaces_only_the_staged_archive() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let files = [root.join("download"), root.join("bundle")];
        let staged = root.join("archive");
        fs::write(&files[0], b"stale download").unwrap();
        fs::write(&files[1], b"intact").unwrap();
        let expected = compute_file_sha256(&files[1]).unwrap();
        let cancel = CancelToken::default();
        let read = |path: &Path| {
            copy_local(path, &staged)?;
            if compute_file_sha256(&staged)? != expected {
                return Err("wrong hash".into());
            }
            Ok(())
        };
        first_verified(&files, &cancel, read).unwrap();
        assert_eq!(fs::read(&staged).unwrap(), b"intact");
        assert_eq!(fs::read(&files[0]).unwrap(), b"stale download");
        cancel.cancel();
        assert!(first_verified(&files, &cancel, read)
            .unwrap_err()
            .contains("取消"));
        assert_eq!(fs::read(staged).unwrap(), b"intact");
    }

    #[test]
    fn invalid_offline_archive_does_not_replace_an_existing_installation() {
        let Ok(source) = package("node") else { return };
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let dest = root.join("deps/node");
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("keep"), b"old").unwrap();
        let name = source.url.rsplit('/').next().unwrap();
        fs::write(root.join(name), b"truncated download").unwrap();
        let result = super::super::provision(
            super::super::Tool::Node,
            root,
            super::super::offline(root),
            "",
            &|_| {},
            &CancelToken::default(),
        );
        assert!(result.unwrap_err().contains("SHA-256"));
        assert_eq!(fs::read(dest.join("keep")).unwrap(), b"old");
        assert_eq!(fs::read_dir(root.join("deps")).unwrap().count(), 1);
    }
}
