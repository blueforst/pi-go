//! Keep the installed AppImage runnable if the target volume fills up or
//! the replacement cannot be launched.
use rustix::fs::{renameat_with, RenameFlags, CWD};
use std::fs::{self, File, Permissions, TryLockError};
use std::io;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::Path;

// A concurrently forked child may briefly inherit a descriptor before exec.
// Release explicitly so a retry in another window need not wait for that child.
struct ImageLock(File);

impl ImageLock {
    fn acquire(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| format!("无法读取 AppImage ({e})"))?;
        file.try_lock().map_err(|e| match e {
            TryLockError::WouldBlock => "其他窗口正在更新 AppImage".into(),
            TryLockError::Error(e) => format!("无法锁定 AppImage 文件 ({e})"),
        })?;
        Ok(Self(file))
    }
}

impl Drop for ImageLock {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

pub(super) fn replace_and_launch(
    current: &Path,
    source: &Path,
    verify: impl FnOnce(&Path) -> Result<(), String>,
    launch: impl Fn(&Path) -> io::Result<()>,
) -> Result<(), String> {
    let prepare_error = |e| format!("无法准备 AppImage 更新，请检查磁盘空间和文件权限 ({e})");
    let current = fs::canonicalize(current).map_err(prepare_error)?;
    let parent = current.parent().ok_or("无效的 AppImage 路径")?;
    let original = ImageLock::acquire(&current)?;
    let meta = original.0.metadata().map_err(prepare_error)?;
    if !meta.is_file() {
        return Err("无效的 AppImage 文件".into());
    }

    // Download and install directories may be on different filesystems.
    let mut temp = tempfile::Builder::new()
        .prefix(".pi-go-appimage-")
        .tempfile_in(parent)
        .map_err(prepare_error)?;
    let mut input = File::open(source).map_err(prepare_error)?;
    io::copy(&mut input, &mut temp).map_err(prepare_error)?;
    let permissions = Permissions::from_mode((meta.mode() & 0o777) | 0o100);
    temp.as_file()
        .set_permissions(permissions)
        .map_err(prepare_error)?;
    temp.as_file().sync_all().map_err(prepare_error)?;
    // A writable handle would prevent exec on Linux.
    let mut staged = temp.into_temp_path();
    verify(&staged)?;
    let _replacement = ImageLock::acquire(&staged)?;
    let latest = fs::symlink_metadata(&current).map_err(prepare_error)?;
    if (latest.dev(), latest.ino()) != (meta.dev(), meta.ino()) {
        return Err("AppImage 已被替换，请重启后再检查更新".into());
    }
    // Exchange in one operation so the path never points at a partial copy.
    renameat_with(CWD, &*staged, CWD, &current, RenameFlags::EXCHANGE)
        .map_err(|e| format!("无法安全替换 AppImage，已保留原文件，请手动更新 ({e})"))?;
    // Another thread may have forked while the new file was open for writing.
    // ETXTBSY guarantees no child started. Allow time for close-on-exec.
    let mut launched = launch(&current);
    for ms in [5, 20, 80, 160] {
        if !matches!(&launched, Err(e) if e.kind() == io::ErrorKind::ExecutableFileBusy) {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(ms));
        launched = launch(&current);
    }
    if let Err(error) = launched {
        if fs::rename(&staged, &current).is_err() {
            staged.disable_cleanup(true);
            return Err(format!(
                "新版启动失败，原文件保留在 {} ({error})",
                staged.display()
            ));
        }
        return Err(format!("新版启动失败，已恢复原版 AppImage ({error})"));
    }
    // A pre-existing .bak can be a user's manual backup.
    let mut backup = current.into_os_string();
    backup.push(".bak");
    let _ = staged.persist_noclobber(backup);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn can_execute_the_verified_copy_and_does_not_overwrite_a_user_backup() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("Pi-Go 桌面.AppImage");
        let backup = dir.path().join("Pi-Go 桌面.AppImage.bak");
        let package = dir.path().join("download");
        fs::write(&current, "installed").unwrap();
        fs::write(&package, "#!/bin/sh\nexit 0\n").unwrap();
        for _ in 0..2 {
            replace_and_launch(
                &current,
                &package,
                |staged| {
                    assert_eq!(fs::read(staged).unwrap(), fs::read(&package).unwrap());
                    Ok(())
                },
                |image| {
                    assert!(Command::new(image).status()?.success());
                    Ok(())
                },
            )
            .unwrap();
            assert_eq!(fs::read(&backup).unwrap(), b"installed");
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
        }
    }

    #[test]
    fn the_original_remains_runnable_if_preparation_or_exec_fails() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("Pi-Go.AppImage");
        let package = dir.path().join("download");
        fs::write(&current, "working").unwrap();
        let inode = fs::metadata(&current).unwrap().ino();
        let launch = |file: &Path| Command::new(file).status().map(drop);
        assert!(replace_and_launch(&current, &package, |_| Ok(()), launch).is_err());
        fs::write(&package, "#!/missing/pi-go-qa-interpreter\n").unwrap();
        assert!(
            replace_and_launch(&current, &package, |_| Err("校验失败".into()), launch).is_err()
        );
        let error = replace_and_launch(&current, &package, |_| Ok(()), launch).unwrap_err();
        assert!(error.contains("已恢复"), "{error}");
        assert_eq!(fs::metadata(&current).unwrap().ino(), inode);
        assert_eq!(fs::read(&current).unwrap(), b"working");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn an_in_progress_update_blocks_another_window() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("Pi-Go.AppImage");
        let package = dir.path().join("download");
        fs::write(&current, "working").unwrap();
        fs::write(&package, "new").unwrap();
        let lock = File::open(&current).unwrap();
        lock.try_lock().unwrap();
        let result = replace_and_launch(
            &current,
            &package,
            |_| Ok(()),
            |_| panic!("unexpected launch"),
        );
        assert!(result.unwrap_err().contains("其他窗口"));
        assert_eq!(fs::read(&current).unwrap(), b"working");
    }

    #[test]
    fn retries_only_an_exec_blocked_by_a_transient_writer() {
        let dir = tempfile::tempdir().unwrap();
        let current = dir.path().join("Pi-Go.AppImage");
        let package = dir.path().join("download");
        fs::write(&current, "working").unwrap();
        fs::write(&package, "new").unwrap();
        let calls = std::cell::Cell::new(0);
        replace_and_launch(
            &current,
            &package,
            |_| Ok(()),
            |_| {
                calls.set(calls.get() + 1);
                if calls.get() == 1 {
                    return Err(io::ErrorKind::ExecutableFileBusy.into());
                }
                Ok(())
            },
        )
        .unwrap();
        assert_eq!(calls.get(), 2);
    }
}
