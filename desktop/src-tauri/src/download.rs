use crate::{background_command, command_capture, CancelToken};
use std::path::Path;
use std::process::Output;
use std::time::Duration;

pub(super) enum Download {
    Dependency,
    HostManifest,
    HostBundle,
    AppUpdate,
}

impl Download {
    // Keep every curl process in a managed group. In particular closing the
    // desktop window on Windows also closes the job for an in-flight download.
    pub(super) fn fetch(
        self,
        url: &str,
        dest: &Path,
        limit: u64,
        cancel: &CancelToken,
    ) -> Result<Output, String> {
        let timeout = match self {
            Self::HostManifest => 20,
            Self::AppUpdate => 1800,
            Self::HostBundle | Self::Dependency => 180,
        };
        let dependency = matches!(self, Self::Dependency);
        let protocols = if dependency { "=https" } else { "=http,https" };
        let mut cmd = background_command(if cfg!(windows) { "curl.exe" } else { "curl" });
        cmd.args([
            "--disable",
            "--silent",
            "--show-error",
            "--location",
            "--globoff",
            "--proto",
            protocols,
            "--proto-redir",
            protocols,
            "--max-time",
            &timeout.to_string(),
            "--max-filesize",
            &limit.to_string(),
        ]);
        if matches!(self, Self::HostManifest) {
            // Only a real 404 permits fallback to the bundled Host.
            cmd.args(["--write-out", "%{http_code}"]);
        } else {
            cmd.arg("--fail");
        }
        if matches!(self, Self::AppUpdate) {
            cmd.args([
                "--connect-timeout",
                "15",
                "--speed-limit",
                "1",
                "--speed-time",
                "30",
                "--max-redirs",
                "6",
                "--write-out",
                "%{http_code}",
            ]);
        }
        if dependency {
            cmd.args([
                "--max-redirs",
                "6",
                "--connect-timeout",
                "15",
                "--retry",
                "1",
            ]);
        }
        let deadline = if dependency {
            2 * timeout + 20
        } else {
            timeout + 5
        };
        command_capture::output(
            cmd.arg("--output").arg(dest).arg("--").arg(url),
            Duration::from_secs(deadline),
            cancel,
        )
        .map_err(|e| format!("无法运行 curl ({e})"))
    }
}
