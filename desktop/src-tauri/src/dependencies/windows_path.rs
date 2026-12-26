use super::Tool;
use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

// Pi reads where.exe output as UTF-8. OEM code pages can corrupt a valid
// path or even lose it entirely. Only use an ASCII alias returned by Windows.
fn ascii_alias(root: &Path) -> Option<PathBuf> {
    if !root.is_absolute() || root.to_string_lossy().is_ascii() {
        return None;
    }
    let input: Vec<u16> = root.as_os_str().encode_wide().chain([0]).collect();
    // SAFETY: the input is NUL terminated. The first call asks for the
    // required capacity, including the terminator. The second call writes
    // at most that many UTF-16 code units into our allocated buffer.
    let capacity = unsafe { GetShortPathNameW(input.as_ptr(), std::ptr::null_mut(), 0) };
    if capacity == 0 {
        return None;
    }
    let mut output = vec![0u16; capacity as usize];
    let size = unsafe { GetShortPathNameW(input.as_ptr(), output.as_mut_ptr(), capacity) };
    if size == 0 || size >= capacity {
        return None;
    }
    let alias = PathBuf::from(OsString::from_wide(&output[..size as usize]));
    (alias.is_absolute() && alias.to_string_lossy().is_ascii()).then_some(alias)
}

fn use_alias(path: String, root: &Path, alias: &Path) -> String {
    let git = root.join("deps/git");
    let dirs = Tool::Git.directories(&git);
    let mapped = std::env::split_paths(&path).map(|dir| {
        if dirs.contains(&dir) {
            if let Ok(suffix) = dir.strip_prefix(root) {
                return alias.join(suffix);
            }
        }
        dir
    });
    std::env::join_paths(mapped)
        .ok()
        .and_then(|s| s.into_string().ok())
        .unwrap_or(path)
}

// Keep the UI and install paths in their original Unicode spelling. The
// runtime root already exists when the Host starts, even if Git is added later.
pub(crate) fn host_path(root: &Path, path: String) -> String {
    match ascii_alias(root) {
        Some(alias) => use_alias(path, root, &alias),
        None => path,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_rewrites_managed_git_directories_in_the_child_path() {
        let root = Path::new(r"C:\用户\测试\.pi-go\runtime");
        let alias = Path::new(r"C:\USERS~1\TEST~1\PI-GO~1\runtime");
        let dir = root.join("deps/git");
        let before = [
            root.join("deps/node"),
            dir.join("cmd"),
            dir.join("usr/bin"),
            PathBuf::from(r"C:\用户\系统 Git\cmd"),
            dir.join("cmd-extra"),
        ];
        let original = std::env::join_paths(&before)
            .unwrap()
            .into_string()
            .unwrap();
        let mapped = use_alias(original, root, alias);
        let mut expected = before;
        expected[1] = alias.join("deps/git/cmd");
        expected[2] = alias.join("deps/git/usr/bin");
        assert_eq!(std::env::split_paths(&mapped).collect::<Vec<_>>(), expected);
        assert!(ascii_alias(Path::new(r"C:\Users\agent")).is_none());
    }

    #[test]
    fn managed_path_still_works_if_git_is_installed_after_host_startup() {
        let home = tempfile::Builder::new()
            .prefix("用户 100% & Pi ")
            .tempdir()
            .unwrap();
        let root = home.path().join(".pi-go/runtime");
        std::fs::create_dir_all(&root).unwrap();
        let bin = root.join("deps/git/usr/bin");
        let path = host_path(&root, bin.to_string_lossy().into_owned());
        if ascii_alias(&root).is_some() {
            assert!(path.is_ascii());
        } else {
            // Windows can disable short names on a per-volume basis.
            assert_eq!(Path::new(&path), bin);
        }
        std::fs::create_dir_all(&bin).unwrap();
        std::fs::write(bin.join("bash.exe"), b"test").unwrap();
        assert_eq!(
            std::fs::read(Path::new(&path).join("bash.exe")).unwrap(),
            b"test"
        );
    }
}
