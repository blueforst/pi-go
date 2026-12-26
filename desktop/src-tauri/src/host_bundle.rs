use super::{
    compute_file_sha256, download::Download, resolve_relay_url, runtime_install::stage_runtime,
    CancelToken, DesktopInstallResult,
};
use flate2::read::GzDecoder;
use serde::Deserialize;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

#[cfg(feature = "bundled-host")]
const EMBEDDED: Option<&[u8]> = Some(include_bytes!("../../build/host.tar.gz"));
#[cfg(not(feature = "bundled-host"))]
const EMBEDDED: Option<&[u8]> = None;

const MAX_BYTES: u64 = 64 * 1024 * 1024;
const CLI: &str = "packages/host/dist/cli.js";

pub(super) fn cli_path(dir: &Path) -> PathBuf {
    let mut path = dir.to_owned();
    path.extend(CLI.split('/'));
    path
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Release {
    version: String,
    build_id: String,
}

// Older installs may carry just a version. Never infer a build identity
// from semver, the directory name or a running process.
pub(super) fn installed_release(dir: &Path) -> (Option<String>, Option<String>) {
    let metadata = fs::File::open(dir.join("release.json"))
        .ok()
        .and_then(|file| {
            serde_json::from_reader::<_, serde_json::Value>(file.take(64 * 1024)).ok()
        });
    let field = |name: &str| {
        let value = metadata.as_ref()?.get(name)?.as_str()?.trim();
        (!value.is_empty()).then(|| value.to_owned())
    };
    (field("version"), field("buildId"))
}

// Read the same release.json that install() unpacks. The local bundle puts
// this entry first. No extraction or writes are needed for an environment probe.
pub(super) fn bundled_build_id() -> Option<&'static str> {
    static BUILD: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    BUILD
        .get_or_init(|| {
            let mut archive = tar::Archive::new(GzDecoder::new(EMBEDDED?));
            for entry in archive.entries().ok()? {
                let entry = entry.ok()?;
                if entry.path().ok()?.as_ref() == Path::new("release.json") {
                    let release: Release = serde_json::from_reader(entry.take(64 * 1024)).ok()?;
                    return Some(release.build_id);
                }
            }
            None
        })
        .as_deref()
}

#[derive(Deserialize)]
struct Artifact {
    url: String,
    sha256: String,
    size: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Payload {
    schema_version: u32,
    target: String,
    #[serde(flatten)]
    release: Release,
    artifact: Artifact,
}

#[derive(Deserialize)]
struct Manifest {
    payload: Payload,
}

// A missing catalog is normal for a new Relay. A broken published release
// must surface as an error, never silently replace an installation.
fn download(
    relay: &str,
    dir: &Path,
    cancel: &CancelToken,
) -> Result<Option<(fs::File, Release)>, String> {
    let url = resolve_relay_url(relay, "/updates/host/manifest.json");
    let manifest = dir.join("manifest.json");
    let output = Download::HostManifest.fetch(&url, &manifest, 1024 * 1024, cancel)?;
    let status = String::from_utf8_lossy(&output.stdout);
    if output.status.success() && status == "404" {
        return Ok(None);
    }
    if !output.status.success() || status != "200" {
        return Err(format!(
            "无法获取 Host 清单 (HTTP {status})，请检查 Relay 地址和网络"
        ));
    }
    let manifest: Manifest =
        serde_json::from_slice(&fs::read(manifest).map_err(|e| e.to_string())?)
            .map_err(|e| format!("Host 清单格式错误 ({e})"))?;
    let payload = manifest.payload;
    let artifact = payload.artifact;
    if payload.schema_version != 1
        || payload.target != "host"
        || artifact.url.trim().is_empty()
        || !(1..=MAX_BYTES).contains(&artifact.size)
        || artifact.sha256.len() != 64
        || !artifact.sha256.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err("无效的 Host 更新清单".into());
    }
    let path = dir.join("host.tar.gz");
    let url = resolve_relay_url(relay, &artifact.url);
    let status = Download::HostBundle
        .fetch(&url, &path, artifact.size, cancel)?
        .status;
    if !status.success() || fs::metadata(&path).map_err(|e| e.to_string())?.len() != artifact.size {
        return Err("Host 下载失败或文件大小不符".into());
    }
    if !compute_file_sha256(&path)?.eq_ignore_ascii_case(&artifact.sha256) {
        return Err("Host 更新包 SHA-256 校验失败".into());
    }
    Ok(Some((
        fs::File::open(path).map_err(|e| e.to_string())?,
        payload.release,
    )))
}

fn extract(reader: impl Read, dir: &Path, cancel: &CancelToken) -> Result<Release, String> {
    let mut archive = tar::Archive::new(GzDecoder::new(reader));
    let mut remaining = MAX_BYTES;
    for (index, file) in archive.entries().map_err(|e| e.to_string())?.enumerate() {
        cancel.check()?;
        let mut file = file.map_err(|e| e.to_string())?;
        if index >= 5_000 || file.size() > remaining || !file.header().entry_type().is_file() {
            return Err("Host 包超出大小限制或包含非普通文件".into());
        }
        remaining -= file.size();
        if !file
            .unpack_in(dir)
            .map_err(|e| format!("解压 Host 失败 ({e})"))?
        {
            return Err("Host 包包含无效路径".into());
        }
    }
    if !cli_path(dir).is_file() {
        return Err(format!("Host 更新包缺少 {CLI}"));
    }
    let data =
        fs::read(dir.join("release.json")).map_err(|e| format!("无法读取 Host 版本 ({e})"))?;
    let release: Release = serde_json::from_slice(&data).map_err(|e| e.to_string())?;
    if release.version.trim().is_empty() || release.build_id.trim().is_empty() {
        return Err("Host 版本信息不完整".into());
    }
    Ok(release)
}

pub(super) fn install(
    root: &Path,
    relay: Option<&str>,
    cancel: &CancelToken,
) -> Result<DesktopInstallResult, String> {
    stage_runtime(root, "host", cancel, |temp, stage| {
        let remote = relay
            .map(|url| download(url, temp, cancel))
            .transpose()?
            .flatten();
        let (source, release, label) = if let Some((reader, expected)) = remote {
            let actual = extract(reader, stage, cancel)?;
            if actual.version != expected.version || actual.build_id != expected.build_id {
                return Err("Host 包版本与清单不一致".into());
            }
            ("relay", actual, "Relay")
        } else {
            let bytes = EMBEDDED.ok_or("当前构建不含 Host，请使用 tauri:build 构建或指定安装源")?;
            ("bundled", extract(bytes, stage, cancel)?, "桌面端内置包")
        };
        Ok(DesktopInstallResult {
            ok: true,
            source: source.into(),
            version: Some(release.version),
            path: Some(CLI.into()),
            output: format!("已从{label}安装 Host ({})", release.build_id),
            error: None,
            warning: None,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    #[test]
    fn reads_legacy_and_current_release_metadata_without_requiring_a_build_id() {
        let root = tempfile::tempdir().unwrap();
        let release = root.path().join("release.json");
        assert_eq!(installed_release(root.path()), (None, None));
        fs::write(&release, r#"{"version":"0.1.0"}"#).unwrap();
        assert_eq!(installed_release(root.path()), (Some("0.1.0".into()), None));
        fs::write(&release, r#"{"version":"0.1.0","buildId":"local-A"}"#).unwrap();
        assert_eq!(
            installed_release(root.path()),
            (Some("0.1.0".into()), Some("local-A".into()))
        );
        fs::write(&release, r#"{"version":"#).unwrap();
        assert_eq!(installed_release(root.path()), (None, None));
    }

    #[test]
    fn rejects_links_and_preserves_the_previous_install_on_failure() {
        let root = tempfile::tempdir().unwrap();
        let previous = root.path().join("host");
        fs::create_dir(&previous).unwrap();
        fs::write(previous.join("sentinel"), b"previous").unwrap();
        let mut tar = tar::Builder::new(flate2::write::GzEncoder::new(
            Vec::new(),
            flate2::Compression::fast(),
        ));
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(tar::EntryType::Symlink);
        header.set_size(0);
        tar.append_link(&mut header, "cli", "not-a-file").unwrap();
        let bytes = tar.into_inner().unwrap().finish().unwrap();
        let error = stage_runtime(root.path(), "host", &CancelToken::default(), |_, stage| {
            extract(bytes.as_slice(), stage, &CancelToken::default())?;
            panic!("link was accepted")
        })
        .unwrap_err();
        assert!(error.contains("非普通文件"), "{error}");
        assert_eq!(fs::read(previous.join("sentinel")).unwrap(), b"previous");
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    // Serve a catalog on a loopback subpath, without production credentials.
    fn relay(responses: Vec<(&'static str, &'static str, Vec<u8>)>) -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let base = format!("http://{}/pi-go", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for (path, status, bytes) in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut line = String::new();
                use std::io::BufRead;
                let mut reader = std::io::BufReader::new(&stream);
                reader.read_line(&mut line).unwrap();
                assert!(
                    line.starts_with(&format!("GET /pi-go/updates/host/{path} ")),
                    "{line}"
                );
                loop {
                    line.clear();
                    if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                }
                write!(
                    stream,
                    "HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: {}\r\n\r\n",
                    bytes.len()
                )
                .unwrap();
                stream.write_all(&bytes).unwrap();
            }
        });
        base
    }

    #[test]
    fn rejects_checksum_mismatch_without_falling_back_or_overwriting() {
        let root = tempfile::tempdir().unwrap();
        let old = root.path().join("host");
        fs::create_dir(&old).unwrap();
        fs::write(old.join("old"), b"original").unwrap();
        let manifest = serde_json::json!({"payload": {
            "schemaVersion":1, "target":"host", "version":"0.1.0", "buildId":"test",
            "artifact":{"url":"/updates/host/package.tar.gz", "size":3, "sha256":"0".repeat(64)}
        }});
        let url = relay(vec![
            ("manifest.json", "200 OK", manifest.to_string().into_bytes()),
            ("package.tar.gz", "200 OK", b"bad".to_vec()),
        ]);
        let error = install(root.path(), Some(&url), &CancelToken::default()).unwrap_err();
        assert!(error.contains("SHA-256"), "{error}");
        assert_eq!(fs::read(old.join("old")).unwrap(), b"original");
    }

    #[cfg(feature = "bundled-host")]
    #[test]
    fn installs_a_valid_private_release_and_rejects_mismatched_metadata() {
        let root = tempfile::tempdir().unwrap();
        let bytes = EMBEDDED.unwrap();
        let installed = install(root.path(), None, &CancelToken::default()).unwrap();
        let cli = installed.path.unwrap();
        let data = fs::read(root.path().join("host/release.json")).unwrap();
        let release: Release = serde_json::from_slice(&data).unwrap();
        assert_eq!(bundled_build_id(), Some(release.build_id.as_str()));
        assert_eq!(
            installed_release(&root.path().join("host")).1.as_deref(),
            bundled_build_id()
        );
        let download = root.path().join("private.tar.gz");
        fs::write(&download, bytes).unwrap();
        let checksum = compute_file_sha256(&download).unwrap();
        let serve = |build_id: &str| {
            let manifest = serde_json::json!({"payload": {
                "schemaVersion": 1, "target": "host", "version": release.version, "buildId": build_id,
                "artifact": { "url": "/updates/host/private[42].tar.gz", "size": bytes.len(), "sha256": checksum }
            }});
            relay(vec![
                ("manifest.json", "200 OK", manifest.to_string().into_bytes()),
                ("private[42].tar.gz", "200 OK", bytes.to_vec()),
            ])
        };
        let old = root.path().join("host/old");
        fs::write(&old, "previous").unwrap();
        let error = install(
            root.path(),
            Some(&serve("wrong-build")),
            &CancelToken::default(),
        )
        .unwrap_err();
        assert!(error.contains("版本与清单不一致"), "{error}");
        assert!(old.is_file() && Path::new(&cli).is_file());
        let remote = install(
            root.path(),
            Some(&serve(&release.build_id)),
            &CancelToken::default(),
        )
        .unwrap();
        assert_eq!(remote.source, "relay");
        assert_eq!(remote.path.as_ref(), Some(&cli));
        assert!(!old.exists() && Path::new(&cli).is_file());
    }

    #[cfg(feature = "bundled-host")]
    #[test]
    fn uses_the_embedded_host_when_no_release_has_been_published() {
        let root = tempfile::tempdir().unwrap();
        let url = relay(vec![("manifest.json", "404 Not Found", vec![])]);
        let result = install(root.path(), Some(&url), &CancelToken::default()).unwrap();
        assert_eq!(result.source, "bundled");
        assert!(Path::new(&result.path.unwrap()).is_file());
    }

    #[test]
    fn relay_error_is_not_treated_as_a_missing_manifest() {
        let root = tempfile::tempdir().unwrap();
        let url = relay(vec![("manifest.json", "503 Service Unavailable", vec![])]);
        let err = install(root.path(), Some(&url), &CancelToken::default()).unwrap_err();
        assert!(err.contains("HTTP 503"), "{err}");
        assert!(!root.path().join("host").exists());
    }
}
