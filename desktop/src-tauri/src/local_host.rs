use super::{command_capture, startup_diagnostics};
use command_group::GroupChild;
use serde::Serialize;
use serde_json::Value;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const CANCELLED: &str = "本机 Host 启动已取消";

#[derive(Default)]
pub(super) struct LocalHostState {
    // Starting and replacing the runtime must exclude one another. Stopping
    // never needs this lock, even if executable discovery or a probe stalls.
    pub(super) installing: Mutex<()>,
    pub(super) active_install: super::runtime_setup::ActiveInstall,
    slot: Mutex<HostSlot>,
}

#[derive(Default)]
struct HostSlot {
    generation: u64,
    child: Option<ManagedHost>,
}

struct ManagedHost {
    process: GroupChild,
    port: u16,
    ready: bool,
}

impl Drop for ManagedHost {
    fn drop(&mut self) {
        // Include the daemon and its Pi workers, not just the supervisor.
        command_capture::terminate(&mut self.process);
        // The supervisor can exit a few milliseconds before the daemon
        // releases its listener. Bound the wait if another app took over.
        let until = Instant::now() + Duration::from_millis(500);
        while let Err(e) = TcpListener::bind(("127.0.0.1", self.port)) {
            if e.kind() != std::io::ErrorKind::AddrInUse || Instant::now() >= until {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LocalHostStatus {
    pub(super) running: bool,
    managed_by_desktop: bool,
    pub(super) pid: Option<u32>,
    pub(super) direct_url: Option<String>,
}

impl ManagedHost {
    fn status(&self) -> LocalHostStatus {
        LocalHostStatus {
            running: true,
            managed_by_desktop: true,
            pid: Some(self.process.id()),
            direct_url: Some(format!("http://127.0.0.1:{}", self.port)),
        }
    }
}

impl HostSlot {
    fn running(&mut self) -> Option<&ManagedHost> {
        let host = self.child.as_mut()?;
        if !host.ready {
            return None;
        }
        if !matches!(host.process.try_wait(), Ok(None)) {
            self.child = None;
        }
        self.child.as_ref()
    }
}

impl LocalHostState {
    pub(super) fn status(&self) -> LocalHostStatus {
        self.slot
            .lock()
            .unwrap()
            .running()
            .map(ManagedHost::status)
            .unwrap_or_default()
    }

    pub(super) fn stop(&self) {
        let mut slot = self.slot.lock().unwrap();
        slot.generation += 1;
        slot.child = None;
    }

    pub(super) fn start(
        &self,
        port: u16,
        prepare: impl FnOnce() -> Result<Command, String>,
    ) -> Result<LocalHostStatus, String> {
        let _installing = self
            .installing
            .try_lock()
            .map_err(|_| "正在安装或启动 Host")?;
        let generation = {
            let mut slot = self.slot.lock().unwrap();
            if let Some(host) = slot.running() {
                return Ok(host.status());
            }
            slot.generation += 1;
            slot.generation
        };
        check_host_port(port)?;
        let mut command = prepare()?;
        let problems = {
            let mut slot = self.slot.lock().unwrap();
            // A stop while preparing the command must prevent a late spawn.
            if slot.generation != generation {
                return Err(CANCELLED.into());
            }
            let process =
                command_capture::spawn_group(command.stderr(std::process::Stdio::piped()))
                    .map_err(|e| format!("启动本机 pi-go-host 失败 ({e})"))?;
            let mut host = ManagedHost {
                process,
                port,
                ready: false,
            };
            let stderr = host
                .process
                .inner()
                .stderr
                .take()
                .ok_or("无法读取 Host 启动状态")?;
            let problems = startup_diagnostics::watch(stderr)
                .map_err(|e| format!("无法检测 Host 启动状态 ({e})"))?;
            slot.child = Some(host);
            problems
        };
        // The installation guard excludes a replacement until this attempt
        // completes. Only stop() can remove the child while we probe it.
        let result = self.wait_ready(port, problems);
        if result.is_err() {
            self.slot.lock().unwrap().child = None;
        }
        result
    }

    fn wait_ready(
        &self,
        port: u16,
        problems: std::sync::mpsc::Receiver<startup_diagnostics::Problem>,
    ) -> Result<LocalHostStatus, String> {
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut previous = None;
        while Instant::now() < deadline {
            let ready = probe_healthz(port);
            {
                let mut slot = self.slot.lock().unwrap();
                let host = slot.child.as_mut().ok_or(CANCELLED)?;
                if let Some(exit) = host.process.try_wait().map_err(|e| e.to_string())? {
                    if let Some(problem) = problems.try_recv().ok().or(previous) {
                        return Err(problem.message());
                    }
                    return Err(format!("本机 pi-go-host 在端口 {port} 提前退出 ({exit})"));
                }
                if ready {
                    host.ready = true;
                    return Ok(host.status());
                }
            }
            // Allow a transient read error to recover. A second matching
            // failure from the next probe or supervisor retry is actionable.
            if let Ok(problem) = problems.try_recv() {
                if previous == Some(problem) {
                    return Err(problem.message());
                }
                previous = Some(problem);
            }
            std::thread::sleep(Duration::from_millis(120));
        }
        if let Some(problem) = previous {
            return Err(problem.message());
        }
        Err(format!(
            "本机 Host 未能在 15 秒内就绪，请检查 Node.js 版本、Host 配置和端口 {port}"
        ))
    }

    pub(super) fn pair(&self) -> Result<LocalPairing, String> {
        let (port, generation) = {
            let mut slot = self.slot.lock().unwrap();
            let host = slot.running().ok_or("请先启动本机 Host")?;
            (host.port, slot.generation)
        };
        let pairing = request_local_pairing(port)?;
        let mut slot = self.slot.lock().unwrap();
        if slot.generation != generation || slot.running().is_none() {
            return Err("本机 Host 已停止或重启，请重新配对".into());
        }
        Ok(pairing)
    }
}

fn check_host_port(port: u16) -> Result<(), String> {
    TcpListener::bind(("127.0.0.1", port))
        .map(|_| ())
        .map_err(|e| match e.kind() {
            std::io::ErrorKind::AddrInUse => {
                format!("本机端口 {port} 已被占用。请释放端口后重试，或在「高级安装与启动选项」中更换端口。")
            }
            std::io::ErrorKind::PermissionDenied => {
                format!("没有权限监听本机端口 {port}，请在「高级安装与启动选项」中更换端口。")
            }
            _ => format!("无法监听本机端口 {port} ({e})"),
        })
}

// HTTP/1.0 with Connection: close keeps these small loopback responses unchunked.
fn local_request(port: u16, pairing: bool) -> Option<Value> {
    let addr: SocketAddr = ([127, 0, 0, 1], port).into();
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(350)).ok()?;
    stream
        .set_write_timeout(Some(Duration::from_secs(1)))
        .ok()?;
    let request = if pairing {
        "POST /__local/pair/desktop"
    } else {
        "GET /healthz"
    };
    write!(stream,
        "{request} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"
    ).ok()?;
    // A per-read timeout alone lets a trickle of partial data keep startup
    // or pairing pending long after the intended deadline.
    let deadline = Instant::now() + Duration::from_secs(1);
    let mut bytes = [0; 16 * 1024 + 1];
    let mut len = 0;
    loop {
        let remaining = deadline.checked_duration_since(Instant::now())?;
        stream.set_read_timeout(Some(remaining)).ok()?;
        let read = stream.read(&mut bytes[len..]).ok()?;
        if read == 0 {
            break;
        }
        len += read;
        if len == bytes.len() {
            return None;
        }
    }
    let buf = std::str::from_utf8(&bytes[..len]).ok()?;
    let (headers, body) = buf.split_once("\r\n\r\n")?;
    if !(headers.starts_with("HTTP/1.1 200 ") || headers.starts_with("HTTP/1.0 200 ")) {
        return None;
    }
    serde_json::from_str(body).ok()
}

fn probe_healthz(port: u16) -> bool {
    local_request(port, false).is_some_and(|json| {
        json["ok"] == true && json["hostId"].as_str().is_some_and(|id| !id.is_empty())
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct LocalPairing {
    direct_url: String,
    code: String,
    host_sign_pub: String,
}

fn request_local_pairing(port: u16) -> Result<LocalPairing, String> {
    let data = local_request(port, true)
        .ok_or("无法向本机 Host 请求配对，请确认已启动并更新至支持桌面直连的版本")?;
    let code = data["code"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("本机连接凭据无效")?;
    let key = data["hostSignPub"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or("本机 Host 不支持桌面直连，请先更新 Host")?;
    Ok(LocalPairing {
        direct_url: format!("ws://127.0.0.1:{port}/ws/direct"),
        code: code.into(),
        host_sign_pub: key.into(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(feature = "bundled-host")]
    use crate::{background_command, host_bundle};
    #[cfg(feature = "bundled-host")]
    use std::process::Stdio;

    fn free_port() -> u16 {
        TcpListener::bind(("127.0.0.1", 0))
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    #[test]
    fn stop_during_command_preparation_prevents_a_late_launch() {
        let state = LocalHostState::default();
        let result = state.start(free_port(), || {
            state.stop();
            Ok(Command::new("must-not-spawn"))
        });
        assert_eq!(result.unwrap_err(), CANCELLED);
        assert!(!state.status().running);
    }

    #[cfg(feature = "bundled-host")]
    #[test]
    fn stop_interrupts_a_stalled_startup_and_releases_the_port() {
        let temp = tempfile::tempdir().unwrap();
        let port = free_port();
        let marker = temp.path().join("probing");
        let mut command = background_command("node");
        command
            .current_dir(temp.path())
            .arg("-e")
            .arg(
                r#"
const server = require('node:http').createServer(() => {
  require('node:fs').writeFileSync('probing', 'yes');
});
server.listen(Number(process.argv[1]), '127.0.0.1');
setTimeout(() => process.exit(1), 10000);
"#,
            )
            .arg(port.to_string());
        let state = LocalHostState::default();
        std::thread::scope(|scope| {
            let attempt = scope.spawn(|| state.start(port, || Ok(command)));
            let deadline = Instant::now() + Duration::from_secs(6);
            while !marker.exists() && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(20));
            }
            assert!(marker.exists(), "the probe did not reach the child");
            let start = Instant::now();
            assert!(!state.status().running);
            assert!(state.pair().is_err());
            assert!(state.start(port, || panic!("overlapping launch")).is_err());
            state.stop();
            assert_eq!(attempt.join().unwrap().unwrap_err(), CANCELLED);
            assert!(start.elapsed() < Duration::from_secs(3));
        });
        check_host_port(port).unwrap();
    }

    #[test]
    fn refuses_an_occupied_port_and_unrelated_http_response() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let message = check_host_port(port).unwrap_err();
        assert!(message.contains(&port.to_string()));
        assert!(message.contains("更换端口"));
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0; 256];
            let _ = stream.read(&mut buf).unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{\"ok\":true}")
                .unwrap();
        });
        assert!(!probe_healthz(port));
        server.join().unwrap();
    }

    #[test]
    fn a_slow_trickle_cannot_extend_the_health_deadline() {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0; 256];
            let _ = stream.read(&mut buf).unwrap();
            stream.write_all(b"HTTP/1.0 200 OK\r\n\r\n").unwrap();
            for _ in 0..10 {
                std::thread::sleep(Duration::from_millis(175));
                if stream.write_all(b" ").is_err() {
                    return;
                }
            }
            let _ = stream.write_all(br#"{"ok":true,"hostId":"too-late"}"#);
        });
        assert!(!probe_healthz(port));
        server.join().unwrap();
    }

    #[cfg(feature = "bundled-host")]
    fn bundled_command(root: &std::path::Path, port: u16) -> Command {
        let install = host_bundle::install(root, None, &Default::default()).unwrap();
        assert_eq!(install.source, "bundled");
        let mut cmd = background_command("node");
        cmd.arg(install.path.unwrap())
            .arg("supervisor")
            .env("PIGO_CONFIG_DIR", root.join("config"))
            .env("PI_CODING_AGENT_DIR", root.join("agent"))
            .env("PI_GO_LISTEN_PORT", port.to_string())
            .env("PI_GO_AUTO_UPDATE", "0")
            .env("PI_OFFLINE", "1")
            .env_remove("PI_GO_RELAY_URL")
            .env_remove("RELAY_SECRET")
            .env_remove("PI_GO_WORKSPACES")
            .stdin(Stdio::null());
        cmd
    }

    #[cfg(feature = "bundled-host")]
    #[test]
    fn names_damaged_registries_without_exposing_contents_or_overwriting_them() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let config = root.join("config");
        std::fs::create_dir(&config).unwrap();
        let state = LocalHostState::default();
        let port = free_port();
        for name in ["config.json", "devices.json", "workspaces.json"] {
            let file = config.join(name);
            let original = r#"{"private":"never display","incomplete":"#;
            std::fs::write(&file, original).unwrap();
            let error = state
                .start(port, || Ok(bundled_command(root, port)))
                .unwrap_err();
            assert!(error.contains(name), "{error}");
            assert!(!error.contains("never display"));
            assert_eq!(std::fs::read_to_string(&file).unwrap(), original);
            assert!(!state.status().running);
            std::fs::rename(&file, file.with_extension("damaged")).unwrap();
            check_host_port(port).unwrap();
        }
        assert!(
            state
                .start(port, || Ok(bundled_command(root, port)))
                .unwrap()
                .running
        );
        state.stop();
    }

    #[cfg(feature = "bundled-host")]
    #[test]
    fn bundled_supervisor_stops_its_daemon_and_reuses_the_port() {
        let temp = tempfile::Builder::new()
            .prefix("Pi 测试 & 本机 ")
            .tempdir()
            .unwrap();
        let root = temp.path();
        let port = free_port();
        let state = LocalHostState::default();
        for _ in 0..2 {
            let cmd = bundled_command(root, port);
            check_host_port(port).unwrap();
            let status = state.start(port, || Ok(cmd)).unwrap();
            assert!(status.running);
            assert_eq!(state.status().pid, status.pid);
            assert_eq!(
                state.start(port, || panic!("double spawn")).unwrap().pid,
                status.pid
            );
            assert!(probe_healthz(port));
            let pairing = state.pair().unwrap();
            assert_eq!(
                pairing.direct_url,
                format!("ws://127.0.0.1:{port}/ws/direct")
            );
            assert_eq!(pairing.code.replace('-', "").len(), 8);
            assert!(!pairing.host_sign_pub.is_empty());
            state.stop();
            assert!(!state.status().running);
            assert!(state.pair().is_err());
            check_host_port(port).unwrap();
        }
    }
}
