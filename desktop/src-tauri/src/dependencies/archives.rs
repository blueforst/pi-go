use crate::{background_command, command_capture, compute_file_sha256};
use serde::Deserialize;
use std::fs::{self, File};
use std::path::{Path, PathBuf};
use std::time::Duration;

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

fn download(url: &str, dest: &Path) -> Result<(), String> {
    let response = command_capture::output(
        background_command(if cfg!(windows) { "curl.exe" } else { "curl" })
            .args([
                "-q",
                "--fail",
                "--silent",
                "--show-error",
                "--location",
                "--proto",
                "=https",
                "--proto-redir",
                "=https",
                "--max-redirs",
                "6",
                "--connect-timeout",
                "15",
                "--max-time",
                "180",
                "--retry",
                "1",
                "--max-filesize",
                &MAX_DOWNLOAD.to_string(),
                "--output",
            ])
            .arg(dest)
            .arg(url),
        Duration::from_secs(380),
    )
    .map_err(|e| format!("无法运行 curl ({e})"))?;
    if !response.status.success() {
        return Err(format!(
            "下载失败 ({})",
            String::from_utf8_lossy(&response.stderr).trim()
        ));
    }
    Ok(())
}

fn acquire(
    source: &Package,
    name: &str,
    offline: &Path,
    temp: &Path,
    progress: &impl Fn(&str),
) -> Result<PathBuf, String> {
    let dest = temp.join("archive");
    let local = offline.join(name);
    let bundled = std::env::current_exe()
        .ok()
        .and_then(|exe| Some(exe.parent()?.join("dependencies").join(name)));
    if let Some(path) = [Some(local), bundled]
        .into_iter()
        .flatten()
        .find(|f| f.is_file())
    {
        progress(&format!("正在读取离线依赖包 {name}"));
        if path.metadata().map_err(|e| e.to_string())?.len() > MAX_DOWNLOAD {
            return Err(format!("离线依赖包体积异常 ({})", path.display()));
        }
        fs::copy(path, &dest).map_err(|e| e.to_string())?;
    } else {
        progress(&format!("正在下载 {name}"));
        download(&source.url, &dest).map_err(|e| {
            format!(
                "{e}。也可从 {} 下载原始文件，放入 {} 后重试",
                source.url,
                offline.display()
            )
        })?;
    }
    progress(&format!("正在校验 {name}"));
    if fs::metadata(&dest).map_err(|e| e.to_string())?.len() > MAX_DOWNLOAD
        || compute_file_sha256(&dest)? != source.sha256
    {
        return Err(format!(
            "{name} 的 SHA-256 校验失败，请重新下载并替换离线包"
        ));
    }
    Ok(dest)
}

pub(super) fn unpack(
    component: &str,
    offline: &Path,
    temp: &Path,
    stage: &Path,
    progress: &impl Fn(&str),
) -> Result<(), String> {
    let source = package(component)?;
    let file = source.url.rsplit('/').next().ok_or("依赖包名无效")?;
    let archive = acquire(&source, file, offline, temp, progress)?;
    progress(&format!("正在解压 {file}"));
    let contents = temp.join("unpacked");
    fs::create_dir(&contents).map_err(|e| e.to_string())?;
    let reader = File::open(archive).map_err(|e| e.to_string())?;
    extract(reader, &contents)?;
    // Official Node archives have a single versioned top-level directory.
    let root = if component == "node" {
        contents.join(
            file.strip_suffix(".zip")
                .or_else(|| file.strip_suffix(".tar.gz"))
                .ok_or("未知 Node.js 格式")?,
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
fn extract(reader: File, dir: &Path) -> Result<(), String> {
    use std::io::Read;
    let mut archive = zip::ZipArchive::new(reader).map_err(|e| e.to_string())?;
    let mut remaining = MAX_UNPACKED;
    for i in 0..archive.len() {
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
fn extract(reader: File, dir: &Path) -> Result<(), String> {
    use flate2::read::GzDecoder;
    let mut archive = tar::Archive::new(GzDecoder::new(reader));
    let mut remaining = MAX_UNPACKED;
    let mut links = Vec::new();
    for (index, entry) in archive.entries().map_err(|e| e.to_string())?.enumerate() {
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
    fn invalid_offline_archive_does_not_replace_an_existing_installation() {
        let Ok(source) = package("node") else { return };
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let dest = root.join("deps/node");
        fs::create_dir_all(&dest).unwrap();
        fs::write(dest.join("keep"), b"old").unwrap();
        let name = source.url.rsplit('/').next().unwrap();
        fs::write(root.join(name), b"truncated download").unwrap();
        let result = super::super::provision(super::super::Tool::Node, root, root, "", &|_| {});
        assert!(result.unwrap_err().contains("SHA-256"));
        assert_eq!(fs::read(dest.join("keep")).unwrap(), b"old");
        assert_eq!(fs::read_dir(root.join("deps")).unwrap().count(), 1);
    }
}
