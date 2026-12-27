use super::{compute_file_sha256, download::Download, update_cache, CancelToken};
use serde::Serialize;
use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use tauri::{
    ipc::{InvokeBody, Request},
    State,
};

const MAX_PACKAGE: u64 = 256 * 1024 * 1024;
const MAX_CHUNK: usize = 256 * 1024;
const STALE: &str = "更新任务已变更，请重新检查更新";

#[derive(PartialEq, Eq)]
struct Artifact {
    url: String,
    filename: String,
    size: u64,
    sha256: String,
}

impl Artifact {
    fn new(version: String, url: String, sha256: String, size: u64) -> Result<Self, String> {
        if !(1..=MAX_PACKAGE).contains(&size)
            || sha256.len() != 64
            || !sha256.bytes().all(|c| c.is_ascii_hexdigit())
        {
            return Err("无效的更新包大小或 SHA-256".into());
        }
        let parsed = tauri::Url::parse(&url).map_err(|_| "无效的更新包地址")?;
        if !matches!(parsed.scheme(), "https" | "http")
            || !parsed.username().is_empty()
            || parsed.password().is_some()
            || url.contains(['\\', '\r', '\n', '\0'])
        {
            return Err("更新包地址必须是 HTTP 或 HTTPS 链接".into());
        }
        let name = parsed
            .path()
            .rsplit('/')
            .next()
            .filter(|s| !s.is_empty() && !s.contains("..") && !s.contains(['\\', ':']))
            .ok_or("无效的更新包文件名")?;
        #[cfg(windows)]
        if !matches!(
            name.to_ascii_lowercase().rsplit_once('.'),
            Some((_, "exe" | "msi"))
        ) {
            return Err("Windows 更新包必须为 .exe 或 .msi".into());
        }
        let version: String = version
            .chars()
            .take(48)
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        let filename = format!("pi-go-{version}-{name}");
        if filename.len() > update_cache::MAX_NAME {
            return Err("更新包文件名过长".into());
        }
        Ok(Self {
            url,
            filename,
            size,
            sha256: sha256.to_ascii_lowercase(),
        })
    }

    fn verify(&self, path: &Path) -> Result<(), String> {
        if fs::metadata(path).map_err(|e| e.to_string())?.len() != self.size {
            return Err("更新包大小与清单不符，请重新下载".into());
        }
        if compute_file_sha256(path)? != self.sha256 {
            return Err("更新包 SHA-256 校验失败，请重新下载".into());
        }
        Ok(())
    }
}

struct Package {
    // Close the lease before TempDir deletes the directory on Windows.
    lease: Option<File>,
    dir: tempfile::TempDir,
    artifact: Artifact,
}

impl Package {
    fn new(cache: Option<&Path>, artifact: Artifact) -> Result<Self, String> {
        let (dir, lease) = update_cache::stage(cache, &artifact.filename)
            .map_err(|e| format!("无法创建更新目录 ({e})"))?;
        Ok(Self {
            lease,
            dir,
            artifact,
        })
    }

    fn part(&self) -> PathBuf {
        self.dir.path().join("download.part")
    }
    fn installer(&self) -> PathBuf {
        self.dir.path().join(&self.artifact.filename)
    }

    fn finalize(self) -> Result<Self, String> {
        self.artifact.verify(&self.part())?;
        fs::rename(self.part(), self.installer()).map_err(|e| format!("无法保存更新包 ({e})"))?;
        Ok(self)
    }

    fn prepare_install(&self, expected_sha256: Option<&str>) -> Result<PathBuf, String> {
        if expected_sha256.is_some_and(|hash| !hash.eq_ignore_ascii_case(&self.artifact.sha256)) {
            return Err(STALE.into());
        }
        let path = self.installer();
        self.artifact.verify(&path)?;
        // An update can wait for days before the user clicks Install.
        if let Some(lease) = &self.lease {
            lease
                .set_modified(std::time::SystemTime::now())
                .map_err(|e| format!("无法保留安装文件，请重试 ({e})"))?;
        }
        Ok(path)
    }
}

// Close the file before deleting its parent on Windows. The WebView receives
// only a transfer ID and an offset, never a writable path or installer handle.
struct PartialDownload {
    file: File,
    package: Package,
    offset: u64,
}

#[derive(Serialize)]
pub(super) struct Transfer {
    id: u32,
    offset: u64,
    verified: bool,
}

#[derive(Default)]
struct Updates {
    cache: Option<PathBuf>,
    id: u32,
    partial: Option<PartialDownload>,
    staged: Option<Package>,
}

pub(super) struct DesktopUpdateState {
    updates: Mutex<Updates>,
    pub(super) cancel: CancelToken,
}

impl DesktopUpdateState {
    pub(super) fn new(cache: Option<PathBuf>) -> Self {
        Self {
            updates: Mutex::new(Updates {
                cache,
                ..Default::default()
            }),
            cancel: CancelToken::default(),
        }
    }
}

impl Updates {
    fn next(&mut self) -> u32 {
        self.id = self.id.wrapping_add(1);
        self.staged = None;
        self.id
    }

    // Use the same revalidation for the WebView stream and native transfers.
    fn verified(&self, artifact: &Artifact) -> bool {
        self.staged
            .as_ref()
            .is_some_and(|p| p.artifact == *artifact && artifact.verify(&p.installer()).is_ok())
    }

    fn begin(&mut self, artifact: Artifact, restart: bool) -> Result<Transfer, String> {
        if !restart && self.verified(&artifact) {
            return Ok(Transfer {
                id: self.id,
                offset: artifact.size,
                verified: true,
            });
        }
        let id = self.next();
        if !restart {
            if let Some(prev) = &self.partial {
                if prev.package.artifact == artifact {
                    return Ok(Transfer {
                        id,
                        offset: prev.offset,
                        verified: false,
                    });
                }
            }
        }
        self.partial = None;
        let package = Package::new(self.cache.as_deref(), artifact)?;
        let file =
            File::create_new(package.part()).map_err(|e| format!("无法创建更新文件 ({e})"))?;
        self.partial = Some(PartialDownload {
            file,
            package,
            offset: 0,
        });
        Ok(Transfer {
            id,
            offset: 0,
            verified: false,
        })
    }

    fn append(&mut self, id: u32, offset: u64, bytes: &[u8]) -> Result<(), String> {
        if self.id != id {
            return Err(STALE.into());
        }
        let pending = self.partial.as_mut().ok_or(STALE)?;
        if offset != pending.offset
            || bytes.is_empty()
            || bytes.len() > MAX_CHUNK
            || bytes.len() as u64 > pending.package.artifact.size - pending.offset
        {
            return Err("更新包分段位置或大小错误".into());
        }
        if let Err(e) = pending.file.write_all(bytes) {
            self.partial = None;
            return Err(format!("写入更新包失败，请检查磁盘空间 ({e})"));
        }
        pending.offset += bytes.len() as u64;
        Ok(())
    }

    fn finish(&mut self, id: u32) -> Result<(), String> {
        if self.id != id {
            return Err(STALE.into());
        }
        let pending = self.partial.take().ok_or(STALE)?;
        drop(pending.file);
        self.staged = Some(pending.package.finalize()?);
        Ok(())
    }
}

#[tauri::command(async)]
pub(super) fn begin_app_update(
    state: State<'_, DesktopUpdateState>,
    version: String,
    url: String,
    expected_sha256: String,
    expected_size: u64,
    restart: bool,
) -> Result<Transfer, String> {
    let artifact = Artifact::new(version, url, expected_sha256, expected_size)?;
    state.updates.lock().unwrap().begin(artifact, restart)
}

#[tauri::command(async)]
pub(super) fn append_app_update(
    state: State<'_, DesktopUpdateState>,
    request: Request<'_>,
) -> Result<(), String> {
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|h| h.to_str().ok())
            .ok_or(STALE)
    };
    let id = header("x-pigo-id")?.parse().map_err(|_| STALE)?;
    let offset = header("x-pigo-offset")?.parse().map_err(|_| STALE)?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("更新包分段数据格式错误".into());
    };
    state.updates.lock().unwrap().append(id, offset, bytes)
}

#[tauri::command(async)]
pub(super) fn finish_app_update(
    state: State<'_, DesktopUpdateState>,
    id: u32,
) -> Result<(), String> {
    state.updates.lock().unwrap().finish(id)
}

fn download_error(code: Option<i32>, http: &[u8]) -> String {
    let status = std::str::from_utf8(http)
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok());
    match code {
        Some(28) => "下载更新包超时，请检查网络、代理和 Relay 状态后重试".into(),
        Some(6) => "无法解析更新服务器地址，请检查地址和 DNS".into(),
        Some(7) => "无法连接更新服务器，请检查网络和代理".into(),
        Some(22) if matches!(status, Some(400..=599)) => {
            format!("更新包请求失败 (HTTP {})", status.unwrap())
        }
        Some(23) => "写入更新包失败，请检查磁盘空间".into(),
        Some(35 | 60) => "无法验证更新服务器的安全连接，请检查 TLS 证书".into(),
        Some(63) => "更新包超过清单指定的大小".into(),
        Some(n) => format!("更新包下载失败 (curl {n})"),
        None => "更新包下载已中断".into(),
    }
}

// Native fallback for non-Windows platforms and distribution endpoints that
// disallow cross-origin WebView requests. Never expose a signed URL in errors.
#[tauri::command(async)]
pub(super) fn download_app_update(
    state: State<'_, DesktopUpdateState>,
    version: String,
    url: String,
    expected_sha256: String,
    expected_size: u64,
) -> Result<(), String> {
    let artifact = Artifact::new(version, url, expected_sha256, expected_size)?;
    let (package, id) = {
        let mut updates = state.updates.lock().unwrap();
        if updates.verified(&artifact) {
            return Ok(());
        }
        let package = Package::new(updates.cache.as_deref(), artifact)?;
        updates.partial = None;
        (package, updates.next())
    };
    let out = Download::AppUpdate.fetch(
        &package.artifact.url,
        &package.part(),
        expected_size,
        &state.cancel,
    )?;
    if !out.status.success() {
        return Err(download_error(out.status.code(), &out.stdout));
    }
    let package = package.finalize()?;
    let mut updates = state.updates.lock().unwrap();
    if updates.id != id {
        return Err(STALE.into());
    }
    updates.staged = Some(package);
    Ok(())
}

#[tauri::command(async)]
pub(super) fn install_app_update_and_restart(
    app: tauri::AppHandle,
    state: State<'_, DesktopUpdateState>,
    expected_sha256: Option<String>,
) -> Result<(), String> {
    let mut updates = state.updates.lock().unwrap();
    let staged = updates.staged.as_ref().ok_or("请先下载更新包")?;
    let file_path = &staged.prepare_install(expected_sha256.as_deref())?;

    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(file_path)
            .spawn()
            .map_err(|e| format!("Failed to open macOS update package: {e}"))?;
    }

    #[cfg(target_os = "linux")]
    let external_installer = if let Some(appimage) = std::env::var_os("APPIMAGE") {
        super::appimage::replace_and_launch(
            Path::new(&appimage),
            file_path,
            |path| staged.artifact.verify(path),
            |path| Command::new(path).spawn().map(drop),
        )?;
        false
    } else {
        Command::new("xdg-open")
            .arg(file_path)
            .spawn()
            .map_err(|e| format!("Failed to open Linux update package: {e}"))?;
        true
    };
    #[cfg(not(target_os = "linux"))]
    let external_installer = true;

    #[cfg(target_os = "windows")]
    {
        let mut installer = if file_path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("msi"))
        {
            let mut command = Command::new("msiexec.exe");
            command.arg("/i").arg(file_path);
            command
        } else {
            Command::new(file_path)
        };
        // Tauri's NSIS bundles support passive in-place upgrades and restart.
        // Leave MSI and custom installer command lines untouched.
        if staged
            .artifact
            .filename
            .to_ascii_lowercase()
            .ends_with("-setup.exe")
        {
            installer.args(["/P", "/UPDATE", "/R"]);
        }
        installer
            .spawn()
            .map_err(|e| format!("无法启动 Windows 安装程序 ({e})"))?;
    }

    // The external installer may still be opening its input after the app exits.
    let package = updates.staged.take().unwrap();
    if external_installer {
        let _ = package.dir.keep();
    } else {
        drop(package);
    }
    drop(updates);
    app.exit(0);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    const SHA: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    const URL: &str = "https://relay.example/base/update.exe?build=test";

    fn artifact() -> Artifact {
        Artifact::new("0.1.0".into(), URL.into(), SHA.to_uppercase(), 3).unwrap()
    }

    #[test]
    fn rechecks_and_renews_old_packages_before_installer_handoff() {
        use std::time::{Duration, SystemTime};
        let root = tempfile::tempdir().unwrap();
        let mut updates = Updates {
            cache: Some(root.path().to_owned()),
            ..Default::default()
        };
        let transfer = updates.begin(artifact(), false).unwrap();
        updates.append(transfer.id, 0, b"abc").unwrap();
        updates.finish(transfer.id).unwrap();
        let staged = updates.staged.take().unwrap();
        let lease = staged.lease.as_ref().unwrap();
        lease
            .set_modified(SystemTime::now() - Duration::from_secs(3 * 86400))
            .unwrap();
        update_cache::sweep(root.path());
        fs::write(staged.installer(), b"def").unwrap();
        assert!(staged.prepare_install(Some(SHA)).is_err());
        fs::write(staged.installer(), b"abc").unwrap();
        assert_eq!(
            staged.prepare_install(Some(&"0".repeat(64))).unwrap_err(),
            STALE
        );
        let installer = staged.prepare_install(Some(&SHA.to_uppercase())).unwrap();
        let _ = staged.dir.keep();
        drop(staged.lease);
        update_cache::sweep(root.path());
        assert_eq!(fs::read(installer).unwrap(), b"abc");
    }

    #[test]
    fn native_rechecks_do_not_redownload_or_reuse_a_different_package() {
        let mut updates = Updates::default();
        let id = updates.begin(artifact(), false).unwrap().id;
        updates.append(id, 0, b"abc").unwrap();
        updates.finish(id).unwrap();
        assert!(updates.verified(&artifact()));
        let other = Artifact {
            url: "https://other.example/update.exe".into(),
            ..artifact()
        };
        assert!(!updates.verified(&other));
        fs::write(updates.staged.as_ref().unwrap().installer(), b"bad").unwrap();
        assert!(!updates.verified(&artifact()));
    }

    #[test]
    fn resumes_bytes_for_the_same_package_and_rechecks_the_staged_installer() {
        let mut state = Updates::default();
        let a = state.begin(artifact(), false).unwrap();
        state.append(a.id, 0, b"a").unwrap();
        let b = state.begin(artifact(), false).unwrap();
        assert_eq!(b.offset, 1);
        assert!(state.append(a.id, 1, b"bc").is_err());
        assert!(state.finish(a.id).is_err());
        assert!(state.append(b.id, 2, b"c").is_err());
        assert!(state.append(b.id, 1, b"bcd").is_err());
        assert!(state.append(b.id, 1, b"").is_err());
        state.append(b.id, 1, b"bc").unwrap();
        state.finish(b.id).unwrap();
        assert!(state.finish(b.id).is_err());
        assert!(state.begin(artifact(), false).unwrap().verified);
        let staged = state.staged.as_ref().unwrap();
        let file = staged.installer();
        assert_eq!(file.file_name().unwrap(), "pi-go-0.1.0-update.exe");
        assert_eq!(fs::read(&file).unwrap(), b"abc");
        fs::write(&file, b"bad").unwrap();
        assert!(staged
            .artifact
            .verify(&file)
            .unwrap_err()
            .contains("SHA-256"));
        assert!(!state.begin(artifact(), false).unwrap().verified);
        drop(state);
        assert!(!file.exists());
    }

    #[test]
    fn restarts_on_new_artifact_or_full_response_and_removes_abandoned_temp_files() {
        let mut state = Updates::default();
        for change in 0..4 {
            let id = state.begin(artifact(), true).unwrap().id;
            state.append(id, 0, b"ab").unwrap();
            let old = state.partial.as_ref().unwrap().package.part();
            let mut next = artifact();
            match change {
                0 => next.size += 1,
                1 => next.url.push('x'),
                2 => next.sha256 = "0".repeat(64),
                _ => {}
            }
            assert_eq!(state.begin(next, change == 3).unwrap().offset, 0);
            assert!(!old.exists());
        }
    }

    #[test]
    fn failed_integrity_check_clears_the_partial_and_never_stages_it() {
        let mut state = Updates::default();
        for input in [b"ab".as_slice(), b"abd"] {
            let id = state.begin(artifact(), false).unwrap().id;
            state.append(id, 0, input).unwrap();
            assert!(state.finish(id).is_err());
            assert!(state.partial.is_none() && state.staged.is_none());
        }
    }

    #[test]
    fn rejects_unsupported_urls_and_unbounded_writes() {
        for url in [
            "file:///c:/test.exe",
            "http://example.org/",
            "https://name:pass@a/update.exe",
            "https://a/x\\test.exe",
            "https://a/base/drive:bad.exe",
        ] {
            assert!(Artifact::new("0.1.0".into(), url.into(), SHA.into(), 3).is_err());
        }
        #[cfg(windows)]
        for ext in ["exe.bat", "zip", "appimage", "exe%20", "exe."] {
            let url = format!("https://example.org/update.{ext}?fake.exe");
            assert!(Artifact::new("0.1.0".into(), url, SHA.into(), 3).is_err());
        }
        for size in [0, MAX_PACKAGE + 1] {
            assert!(Artifact::new("0.1.0".into(), URL.into(), SHA.into(), size).is_err());
        }
        let mut state = Updates::default();
        let large = Artifact {
            size: MAX_PACKAGE,
            ..artifact()
        };
        let id = state.begin(large, false).unwrap().id;
        assert!(state.append(id, 0, &vec![0; MAX_CHUNK + 1]).is_err());
    }

    #[test]
    fn reports_timeouts_and_status_without_echoing_curl_output() {
        assert!(download_error(Some(28), b"").contains("超时"));
        assert!(download_error(Some(22), b"404").contains("HTTP 404"));
        assert!(!download_error(Some(22), b"secret").contains("secret"));
    }
}
