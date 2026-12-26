use command_group::{CommandGroup, GroupChild};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

const MAX_CAPTURE: usize = 256 * 1024;

#[derive(Default)]
pub(super) struct CancelToken(AtomicBool);

impl CancelToken {
    pub(super) fn cancel(&self) {
        self.0.store(true, Ordering::Relaxed);
    }

    pub(super) fn check(&self) -> Result<(), &'static str> {
        if self.0.load(Ordering::Relaxed) {
            Err("安装已取消")
        } else {
            Ok(())
        }
    }
}

pub(super) fn spawn_group(command: &mut Command) -> io::Result<GroupChild> {
    let mut group = command.group();
    #[cfg(windows)]
    group
        .creation_flags(super::CREATE_NO_WINDOW)
        .kill_on_drop(true);
    group.spawn()
}

pub(super) fn terminate(child: &mut GroupChild) {
    if child.kill().is_err() {
        let _ = child.inner().kill();
    }
    #[cfg(windows)]
    {
        // GroupChild::wait() can wait indefinitely for a Windows job
        // notification. Check the process handle directly and bound shutdown.
        // Dropping the job also terminates its remaining descendants.
        let deadline = Instant::now() + Duration::from_secs(1);
        while matches!(child.inner().try_wait(), Ok(None)) && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
    }
    #[cfg(not(windows))]
    let _ = child.wait();
}

fn read_log(mut file: File) -> io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    let size = file.metadata()?.len();
    file.rewind()?;
    if size > MAX_CAPTURE as u64 {
        (&mut file)
            .take((MAX_CAPTURE / 4) as u64)
            .read_to_end(&mut bytes)?;
        bytes.extend_from_slice("\n… 中间日志已省略 …\n".as_bytes());
        file.seek(SeekFrom::Start(size - (MAX_CAPTURE - bytes.len()) as u64))?;
    }
    file.take((MAX_CAPTURE - bytes.len()) as u64)
        .read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// A probe or installer can block on its own helpers. Keep stdout and stderr
/// draining independently even if a helper holds a stream open after exit.
pub(super) fn output(
    command: &mut Command,
    timeout: Duration,
    cancel: &CancelToken,
) -> io::Result<Output> {
    let check = || {
        cancel
            .check()
            .map_err(|e| io::Error::new(io::ErrorKind::Interrupted, e))
    };
    check()?;
    let stdout = tempfile::tempfile()?;
    let stderr = tempfile::tempfile()?;
    command
        .stdin(Stdio::null())
        .stdout(stdout.try_clone()?)
        .stderr(stderr.try_clone()?);
    let mut child = spawn_group(command)?;
    let deadline = Instant::now() + timeout;
    let error = loop {
        if let Err(e) = check() {
            break e;
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                return Ok(Output {
                    status,
                    stdout: read_log(stdout)?,
                    stderr: read_log(stderr)?,
                })
            }
            Err(error) => break error,
            Ok(None) if Instant::now() >= deadline => {
                break io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!("运行命令超过 {} 秒，已超时", timeout.as_secs()),
                )
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(25)),
        }
    };
    terminate(&mut child);
    Err(error)
}

#[cfg(all(test, feature = "bundled-host"))]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::time::Instant;

    #[test]
    fn captures_large_output_without_blocking_and_retains_failure_details() {
        let result = output(
            Command::new("node").args([
                "-e",
                "console.log('z'.repeat(800000));console.error('e'.repeat(800000));console.error('末尾信息');process.exitCode=9",
            ]),
            Duration::from_secs(10), &CancelToken::default(),
        )
        .unwrap();
        assert_eq!(result.status.code(), Some(9));
        assert!(result.stdout.len() <= MAX_CAPTURE);
        assert!(result.stderr.len() <= MAX_CAPTURE);
        assert!(String::from_utf8_lossy(&result.stderr)
            .trim_end()
            .ends_with("末尾信息"));
    }

    #[test]
    fn timeout_also_stops_the_helper_launched_by_the_command() {
        check_helper_stops(false);
    }

    #[test]
    fn cancellation_stops_a_blocked_command_and_its_helper() {
        check_helper_stops(true);
    }

    fn check_helper_stops(cancel_early: bool) {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("slow.cjs");
        std::fs::write(
            &script,
            r#"
if (process.argv[2] === 'child') {
  const listener = require('node:net').createServer();
  listener.listen(0, '127.0.0.1', () => {
    require('node:fs').writeFileSync('port', String(listener.address().port));
  });
  setTimeout(() => listener.close(), 6000);
} else {
  require('node:child_process').spawn(process.execPath, [__filename, 'child'], { stdio: 'inherit' });
}
"#,
        ).unwrap();
        let start = Instant::now();
        let token = CancelToken::default();
        let error = std::thread::scope(|scope| {
            if cancel_early {
                scope.spawn(|| {
                    while !dir.path().join("port").is_file()
                        && start.elapsed() < Duration::from_secs(5)
                    {
                        std::thread::sleep(Duration::from_millis(20));
                    }
                    token.cancel();
                });
            }
            output(
                Command::new("node").arg(script).current_dir(dir.path()),
                Duration::from_secs(if cancel_early { 30 } else { 3 }),
                &token,
            )
            .unwrap_err()
        });
        assert_eq!(
            error.kind(),
            if cancel_early {
                io::ErrorKind::Interrupted
            } else {
                io::ErrorKind::TimedOut
            }
        );
        assert!(start.elapsed() < Duration::from_secs(6));
        let port: u16 = std::fs::read_to_string(dir.path().join("port"))
            .unwrap()
            .parse()
            .unwrap();
        while TcpListener::bind(("127.0.0.1", port)).is_err() {
            assert!(
                start.elapsed() < Duration::from_secs(6),
                "child still listening"
            );
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
