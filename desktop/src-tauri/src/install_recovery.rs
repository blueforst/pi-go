//! A process exit can interrupt an installation before TempDir::drop runs.
//! Share a file lock across desktop instances. Only manage our
//! own marked staging directories, never arbitrary temporary/user files.
use std::fs::{self, File, TryLockError};
use std::io;
use std::path::Path;

const LOCK: &str = ".pi-go-install.lock";
const PREFIX: &str = ".pigo-";
const MARKER: &str = ".pi-go-install-v1";

pub(super) fn stage(root: &Path, name: &str) -> io::Result<tempfile::TempDir> {
    let temp = tempfile::Builder::new().prefix(PREFIX).tempdir_in(root)?;
    fs::write(temp.path().join(MARKER), name)?;
    Ok(temp)
}

// Keep the handle open for the whole install, including the swap. Unlike a
// PID file, the OS releases this lock even when the process is killed.
pub(super) fn begin(root: &Path) -> Result<File, String> {
    fs::create_dir_all(root).map_err(|e| e.to_string())?;
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(root.join(LOCK))
        .map_err(|e| e.to_string())?;
    recover(root, file)
}

// Merely opening settings on a fresh profile must not create any files.
pub(super) fn resume(root: &Path) -> Result<Option<File>, String> {
    match File::open(root.join(LOCK)) {
        Ok(file) => recover(root, file).map(Some),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

fn recover(root: &Path, file: File) -> Result<File, String> {
    file.try_lock().map_err(|e| match e {
        TryLockError::WouldBlock => "其他窗口正在安装或启动本机运行环境，请稍后重试".into(),
        TryLockError::Error(e) => format!("无法锁定本机运行环境 ({e})"),
    })?;
    recover_in(root, &["host", "pi"])?;
    recover_in(&root.join("deps"), &["node", "git", "rg", "fd"])?;
    Ok(file)
}

// Directory entries, including broken links, must not be mistaken for a
// free destination or a missing backup.
pub(super) fn present(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

fn recover_in(root: &Path, allowed: &[&str]) -> Result<(), String> {
    let Ok(entries) = fs::read_dir(root) else {
        return Ok(());
    };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(PREFIX)
            || !entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        let dir = entry.path();
        let marker = dir.join(MARKER);
        if !fs::symlink_metadata(&marker).is_ok_and(|m| m.is_file() && m.len() <= 4) {
            continue;
        }
        let Ok(name) = fs::read_to_string(marker) else {
            continue;
        };
        if !allowed.contains(&name.as_str()) {
            continue;
        }
        let backup = dir.join("previous");
        if present(&backup)? {
            let dest = root.join(&name);
            if !present(&dest)? {
                // The old directory moved, but the new one never took its place.
                fs::rename(&backup, &dest).map_err(|e| {
                    format!("无法恢复 {name}，原安装保留在 {} ({e})", backup.display())
                })?;
            } else if present(&dir.join("stage"))? || !dest.is_dir() {
                // A destination appeared independently after a failed swap.
                // Neither copy can safely be discarded.
                continue;
            }
        }
        // The previous installation is back in place, the swap completed, or
        // this was an interrupted download with no prior install to restore.
        let _ = fs::remove_dir_all(dir);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recovery_skips_active_work_and_unrelated_directories() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("runtime");
        assert!(resume(&root).unwrap().is_none());
        assert!(!root.exists());
        let lock = begin(&root).unwrap();
        let work = stage(&root, "pi").unwrap().keep();
        fs::create_dir(work.join("stage")).unwrap();
        fs::write(work.join("stage/package.json"), "partial").unwrap();
        let unrelated = root.join(".pigo-unrelated");
        fs::create_dir(&unrelated).unwrap();
        fs::write(unrelated.join("keep"), "untouched").unwrap();
        let wrong = stage(&root, "node").unwrap().keep();
        let deps = root.join("deps");
        fs::create_dir(&deps).unwrap();
        let download = stage(&deps, "node").unwrap().keep();
        fs::write(download.join("archive"), "partial").unwrap();
        assert!(begin(&root).is_err());
        assert!(resume(&root).is_err());
        assert!(work.join("stage/package.json").exists());
        assert!(download.exists());
        drop(lock);
        drop(resume(&root).unwrap().unwrap());
        assert!(!work.exists() && !download.exists());
        assert!(wrong.exists() && unrelated.join("keep").exists());
    }

    #[test]
    fn interrupted_swap_restores_previous_but_never_promotes_partial_files() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let lock = begin(root).unwrap();
        for name in ["pi", "host"] {
            let dir = stage(root, name).unwrap().keep();
            fs::create_dir(dir.join("previous")).unwrap();
            fs::write(dir.join("previous/old"), "verified").unwrap();
            fs::create_dir(dir.join("stage")).unwrap();
            fs::write(dir.join("stage/new"), "replacement").unwrap();
            if name == "host" {
                fs::rename(dir.join("stage"), root.join("host")).unwrap();
            }
        }
        drop(lock);
        let _lock = begin(root).unwrap();
        assert!(root.join("pi/old").is_file() && !root.join("pi/new").exists());
        assert!(root.join("host/new").is_file() && !root.join("host/old").exists());
        assert_eq!(fs::read_dir(root).unwrap().count(), 3);
    }

    #[test]
    fn failed_rollback_keeps_both_copies_if_destination_was_recreated() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let lock = begin(root).unwrap();
        let work = stage(root, "pi").unwrap().keep();
        fs::create_dir(work.join("previous")).unwrap();
        fs::create_dir(work.join("stage")).unwrap();
        fs::create_dir(root.join("pi")).unwrap();
        drop(lock);
        let _lock = resume(root).unwrap().unwrap();
        assert!(root.join("pi").exists() && work.join("previous").exists());
    }
}
