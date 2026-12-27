//! Recover desktop packages left behind by a crash or an installer handoff.
//! Never enumerate the shared system temp directory.
use std::fs::{self, File, Metadata};
use std::io::{self, Read, Write};
use std::path::Path;
use std::time::{Duration, SystemTime};
use tempfile::{Builder, TempDir};

const PREFIX: &str = "pi-go-update-";
const MARKER: &str = ".pi-go-update-v1";
const GRACE: Duration = Duration::from_secs(24 * 60 * 60);
pub(super) const MAX_NAME: usize = 240;

pub(super) fn stage(root: Option<&Path>, name: &str) -> io::Result<(TempDir, Option<File>)> {
    if let Some(root) = root {
        if let Ok((dir, lease)) = managed(root, name) {
            return Ok((dir, Some(lease)));
        }
    }
    // Preserve updates on machines without a writable, lockable app cache.
    Ok((Builder::new().prefix(PREFIX).tempdir()?, None))
}

fn managed(root: &Path, name: &str) -> io::Result<(TempDir, File)> {
    fs::create_dir_all(root)?;
    if !plain(root).is_some_and(|m| m.is_dir()) {
        return Err(io::Error::other("invalid update cache"));
    }
    sweep(root);
    let dir = Builder::new().prefix(PREFIX).tempdir_in(root)?;
    let mut lease = File::create_new(dir.path().join(MARKER))?;
    lease.try_lock()?;
    lease.write_all(name.as_bytes())?;
    Ok((dir, lease))
}

fn plain(path: &Path) -> Option<Metadata> {
    let meta = fs::symlink_metadata(path).ok()?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return None;
        }
    }
    Some(meta)
}

pub(super) fn sweep(root: &Path) {
    if !plain(root).is_some_and(|m| m.is_dir()) {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        if entry.file_name().to_string_lossy().starts_with(PREFIX)
            && plain(&entry.path()).is_some_and(|m| m.is_dir())
        {
            let _ = reclaim(&entry.path(), SystemTime::now());
        }
    }
}

fn reclaim(dir: &Path, now: SystemTime) -> io::Result<()> {
    let marker = dir.join(MARKER);
    if !plain(&marker).is_some_and(|m| m.is_file() && m.len() <= MAX_NAME as u64) {
        return Ok(());
    }
    let lease = File::options().read(true).write(true).open(&marker)?;
    lease.try_lock()?;
    // Check age only once the lock is ours. Another instance might just have
    // refreshed the marker for a slow external installer.
    if now
        .duration_since(lease.metadata()?.modified()?)
        .unwrap_or_default()
        < GRACE
    {
        return Ok(());
    }
    let mut name = String::new();
    (&lease)
        .take(MAX_NAME as u64 + 1)
        .read_to_string(&mut name)?;
    if !name.starts_with("pi-go-") || name.len() > MAX_NAME || name.contains(['/', '\\', ':', '\0'])
    {
        return Ok(());
    }
    // Only unlink matching directory entries. Never resolve a path supplied by
    // the marker, recurse into subdirectories, or erase unrelated files.
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        let file = entry.file_name();
        if (file == "download.part" || file == name.as_str())
            && plain(&entry.path()).is_some_and(|m| m.is_file())
        {
            fs::remove_file(entry.path())?;
        }
    }
    drop(lease);
    fs::remove_file(marker)?;
    fs::remove_dir(dir)
}

#[cfg(test)]
mod tests {
    use super::*;
    const NAME: &str = "pi-go-0.1.0-demo-setup.exe";

    fn age(dir: &Path) {
        File::options()
            .write(true)
            .open(dir.join(MARKER))
            .unwrap()
            .set_modified(SystemTime::now() - GRACE * 2)
            .unwrap();
    }

    #[test]
    fn interrupted_and_handed_off_downloads_expire_after_the_grace_period() {
        let root = tempfile::tempdir().unwrap();
        for file in ["download.part", NAME] {
            let (dir, lease) = managed(root.path(), NAME).unwrap();
            fs::write(dir.path().join(file), b"package").unwrap();
            let dir = dir.keep();
            // Another window may be waiting for the user indefinitely.
            assert_eq!(
                reclaim(&dir, SystemTime::now() + GRACE * 2)
                    .unwrap_err()
                    .kind(),
                io::ErrorKind::WouldBlock
            );
            drop(lease);
            sweep(root.path());
            assert!(dir.join(file).is_file());
            age(&dir);
            sweep(root.path());
            assert!(!dir.exists());
        }
    }

    #[test]
    fn sweep_ignores_unmarked_paths_invalid_names_and_foreign_files() {
        let root = tempfile::tempdir().unwrap();
        let unmarked = root.path().join("pi-go-update-unmarked");
        fs::create_dir(&unmarked).unwrap();
        fs::write(unmarked.join("download.part"), b"keep").unwrap();
        for name in [NAME, "pi-go-../outside.exe", ""] {
            let (dir, lease) = managed(root.path(), name).unwrap();
            drop(lease);
            age(dir.path());
            fs::write(dir.path().join("download.part"), b"data").unwrap();
            fs::write(dir.path().join("pi-go-other.exe"), b"keep").unwrap();
            sweep(root.path());
            assert!(dir.path().join("pi-go-other.exe").exists());
            assert_eq!(dir.path().join("download.part").exists(), name != NAME);
        }
        assert!(unmarked.join("download.part").exists());
    }

    #[cfg(unix)]
    #[test]
    fn sweep_does_not_visit_linked_directories() {
        let root = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let (dir, lease) = managed(elsewhere.path(), NAME).unwrap();
        drop(lease);
        age(dir.path());
        fs::write(dir.path().join(NAME), b"keep").unwrap();
        std::os::unix::fs::symlink(dir.path(), root.path().join("pi-go-update-link")).unwrap();
        sweep(root.path());
        assert!(dir.path().join(NAME).is_file());
    }
}
