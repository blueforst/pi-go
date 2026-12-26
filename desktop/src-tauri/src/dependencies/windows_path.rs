use super::Tool;
use std::ffi::OsString;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use windows_sys::Win32::Storage::FileSystem::GetShortPathNameW;

// The Windows bash launcher is a WSL shim and may have no distribution.
fn is_shell_dir(dir: &Path) -> bool {
    dir.is_absolute()
        && !dir
            .iter()
            .any(|part| part.eq_ignore_ascii_case("WindowsApps"))
        && !std::env::var_os("SystemRoot").is_some_and(|root| {
            dir.ancestors()
                .any(|p| p.as_os_str().eq_ignore_ascii_case(&root))
        })
}

fn git_bash_dirs(git: Option<&Path>) -> Option<[PathBuf; 2]> {
    let dir = git?.parent()?;
    let name = dir.file_name()?;
    if !name.eq_ignore_ascii_case("cmd") && !name.eq_ignore_ascii_case("bin") {
        return None;
    }
    let root = dir.parent()?;
    Some([root.join("bin"), root.join("usr/bin")])
}

fn fallback_bash_dir(path: &str, git: Option<&Path>) -> Option<PathBuf> {
    git_bash_dirs(git)
        .into_iter()
        .flatten()
        .chain(std::env::split_paths(path))
        .filter(|dir| is_shell_dir(dir))
        .find(|dir| dir.join("bash.exe").is_file())
}

pub(super) fn bash(path: &str, git: Option<&Path>) -> Option<PathBuf> {
    ["ProgramFiles", "ProgramFiles(x86)"]
        .into_iter()
        .filter_map(std::env::var_os)
        .map(|root| PathBuf::from(root).join("Git/bin/bash.exe"))
        .find(|path| path.is_absolute() && path.is_file())
        .or_else(|| fallback_bash_dir(path, git).map(|dir| dir.join("bash.exe")))
}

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
    let path = match ascii_alias(root) {
        Some(alias) => use_alias(path, root, &alias),
        None => path,
    };
    // Pi knows Git for Windows' bin launcher, but portable distributions
    // can have only usr/bin/bash.exe, with just cmd on PATH. Keep ordinary
    // PATH precedence and make a usable shell visible before a WSL shim.
    let mut dirs: Vec<_> = std::env::split_paths(&path).collect();
    let first = dirs.iter().position(|dir| dir.join("bash.exe").is_file());
    if let Some(i) = first.filter(|&i| is_shell_dir(&dirs[i])) {
        let Some(alias) = ascii_alias(&dirs[i]) else {
            return path;
        };
        dirs[i] = alias;
    } else {
        let git = crate::find_command_in_path("git", &path);
        let Some(dir) = fallback_bash_dir(&path, git.as_deref()) else {
            return path;
        };
        let entry = ascii_alias(&dir).unwrap_or(dir);
        dirs.retain(|dir| *dir != entry);
        dirs.insert(first.unwrap_or(dirs.len()).min(dirs.len()), entry);
    }
    std::env::join_paths(dirs)
        .ok()
        .and_then(|s| s.into_string().ok())
        .unwrap_or(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn executable(dir: &Path, name: &str) -> PathBuf {
        std::fs::create_dir_all(dir).unwrap();
        let file = dir.join(name);
        std::fs::write(&file, b"test").unwrap();
        file
    }

    #[test]
    fn portable_git_shell_is_available_to_pi_even_with_only_cmd_on_path() {
        let home = tempfile::tempdir().unwrap();
        let git = home.path().join("Portable Git");
        let cmd = git.join("cmd");
        let tools = git.join("usr/bin");
        let binary = executable(&cmd, "git.exe");
        let shell = executable(&tools, "bash.exe");
        let shims = home.path().join("WindowsApps");
        executable(&shims, "bash.exe");
        let root = home.path().join("runtime");
        for dirs in [
            vec![&cmd],
            vec![&shims, &cmd],
            vec![&cmd, &tools],
            vec![&shims, &cmd, &tools],
        ] {
            let raw = std::env::join_paths(dirs).unwrap().into_string().unwrap();
            let path = host_path(&root, raw);
            assert_eq!(
                crate::find_command_in_path("bash", &path)
                    .unwrap()
                    .canonicalize()
                    .unwrap(),
                shell.canonicalize().unwrap()
            );
            assert_eq!(
                crate::find_command_in_path("git", &path),
                Some(binary.clone())
            );
            assert_eq!(host_path(&root, path.clone()), path);
        }
    }

    #[test]
    fn preserves_an_existing_shell_and_ignores_wsl_regardless_of_case() {
        let home = tempfile::tempdir().unwrap();
        let existing = home.path().join("myshell");
        let shell = executable(&existing, "bash.exe");
        let cmd = home.path().join("git/cmd");
        executable(&cmd, "git.exe");
        executable(&home.path().join("git/usr/bin"), "bash.exe");
        let raw = std::env::join_paths([cmd, existing]).unwrap();
        let path = host_path(home.path(), raw.into_string().unwrap());
        assert_eq!(
            crate::find_command_in_path("bash", &path)
                .unwrap()
                .canonicalize()
                .unwrap(),
            shell.canonicalize().unwrap()
        );
        let system = std::env::var("SystemRoot").unwrap().to_ascii_uppercase();
        assert!(!is_shell_dir(&Path::new(&system).join("System32")));
    }

    #[test]
    fn unrelated_directories_next_to_git_are_not_added_to_path() {
        let home = tempfile::tempdir().unwrap();
        let dir = home.path().join("tools");
        executable(&dir, "git.exe");
        executable(&home.path().join("usr/bin"), "bash.exe");
        let raw = dir.to_string_lossy().into_owned();
        assert_eq!(host_path(home.path(), raw.clone()), raw);
    }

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
