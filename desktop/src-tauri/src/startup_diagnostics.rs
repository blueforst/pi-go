//! Classify only known Host startup errors. Never forward a raw log line,
//! a JSON parse error, a user path or the contents of a configuration file.
use std::io::{self, BufRead, BufReader, Read};
use std::process::ChildStderr;
use std::sync::mpsc::{self, Receiver, SyncSender};

#[derive(Debug, Copy, Clone, PartialEq, Eq)]
pub(super) struct Problem {
    file: &'static str,
    damaged: bool,
}

impl Problem {
    pub(super) fn message(self) -> String {
        if self.damaged {
            format!(
                "Host 的 {} 格式异常，请保留原件并检查内容或从备份恢复",
                self.file
            )
        } else {
            format!("Host 无法读取 {}，请检查文件权限和磁盘状态", self.file)
        }
    }
}

fn classify(line: &str) -> Option<Problem> {
    let log = line.strip_prefix("[pi-go] ")?;
    let error = log
        .strip_prefix("Cannot read Host registry Error: ")
        .unwrap_or(log);
    let (code, detail) = error.split_once(':')?;
    let file = match code {
        "HOST_CONFIG_INVALID" | "HOST_CONFIG_UNREADABLE" => "config.json",
        "HOST_STORE_INVALID" | "HOST_STORE_UNREADABLE" => {
            // The path is followed by a comma in read errors and is the
            // last field in validation errors. Only retain a known basename.
            let end = detail
                .trim_end()
                .strip_suffix("，请检查磁盘和权限")
                .unwrap_or(detail.trim_end());
            match end.rsplit(['/', '\\']).next()? {
                "devices.json" => "devices.json",
                "workspaces.json" => "workspaces.json",
                "pending-revocations.json" => "pending-revocations.json",
                _ => return None,
            }
        }
        _ => return None,
    };
    Some(Problem {
        file,
        damaged: code.ends_with("_INVALID"),
    })
}

fn drain(input: impl Read, tx: SyncSender<Problem>) {
    let mut input = BufReader::new(input);
    // Bound even a malformed command's output without newlines. The
    // supervisor can continue writing stderr for its whole lifetime.
    for line in (&mut input)
        .take(64 * 1024)
        .split(b'\n')
        .map_while(Result::ok)
    {
        if let Some(problem) = classify(&String::from_utf8_lossy(&line)) {
            if tx.try_send(problem).is_err() {
                break;
            }
        }
    }
    drop(tx);
    let _ = io::copy(&mut input, &mut io::sink());
}

pub(super) fn watch(stderr: ChildStderr) -> io::Result<Receiver<Problem>> {
    let (tx, rx) = mpsc::sync_channel(2);
    std::thread::Builder::new()
        .name("host-stderr".into())
        .spawn(move || drain(stderr, tx))?;
    Ok(rx)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_only_recognized_files_and_reasons() {
        for (line, file, damaged) in [
            ("[pi-go] HOST_CONFIG_INVALID: private", "config.json", true),
            ("[pi-go] HOST_CONFIG_UNREADABLE: private", "config.json", false),
            ("[pi-go] Cannot read Host registry Error: HOST_STORE_INVALID: 数据损坏 C:\\private\\devices.json\r", "devices.json", true),
            ("[pi-go] HOST_STORE_UNREADABLE: 无法读取 /private/workspaces.json，请检查磁盘和权限", "workspaces.json", false),
            ("[pi-go] Cannot read Host registry Error: HOST_STORE_INVALID: /private/pending-revocations.json", "pending-revocations.json", true),
        ] {
            let problem = classify(line).unwrap();
            assert_eq!(problem.file, file);
            assert_eq!(problem.damaged, damaged);
            assert!(problem.message().contains(file));
            assert!(!problem.message().contains("private"));
        }
        assert!(classify("[pi-go] HOST_STORE_INVALID: /tmp/secret").is_none());
        assert!(classify("unexpected HOST_CONFIG_INVALID: secret").is_none());
    }

    #[test]
    fn drains_noisy_commands_and_never_blocks_on_an_unread_report() {
        let (tx, rx) = mpsc::sync_channel(2);
        let mut data = "[pi-go] HOST_CONFIG_INVALID: private\n"
            .repeat(20)
            .into_bytes();
        data.resize(1_000_000, b'x');
        let mut input = data.as_slice();
        drain(&mut input, tx);
        assert!(input.is_empty());
        assert_eq!(rx.iter().count(), 2);
    }
}
