//! Best-effort retirement of the shared Sorbet ACP service on daemon exit,
//! matching `apps/cli/src/lib/sorbet-service-retire.ts`.
//!
//! The Sorbet ACP service is a detached TCP daemon owned by Sorbet, not a child of
//! the Lody daemon. On Windows the running daemon holds file locks on its install
//! tree, blocking upgrades until its idle timeout fires. On daemon exit we connect
//! to its registered socket (`<sorbet_data_dir>/acp-service.json`) and write the
//! `_daemonControl: "retire"` control line within a tight wall-clock budget.

use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;

/// Total wall-clock budget for the whole retire attempt, connection included.
pub(crate) const SORBET_SERVICE_RETIRE_BUDGET: Duration = Duration::from_millis(2_000);

const MAX_REGISTRATION_BYTES: usize = 64 * 1024;
const MAX_LINE_BYTES: u64 = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
struct AcpServiceRegistration {
    host: String,
    port: u16,
    token: String,
}

fn parse_registration(raw: &str) -> Option<AcpServiceRegistration> {
    if raw.len() > MAX_REGISTRATION_BYTES {
        return None;
    }
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let obj = parsed.as_object()?;
    let host = obj.get("host")?.as_str()?;
    if host.is_empty() {
        return None;
    }
    let port_u64 = obj.get("port")?.as_u64()?;
    let port = u16::try_from(port_u64).ok()?;
    if port == 0 {
        return None;
    }
    let token = obj.get("token")?.as_str()?;
    if token.len() < 32 {
        return None;
    }
    Some(AcpServiceRegistration {
        host: host.to_owned(),
        port,
        token: token.to_owned(),
    })
}

/// Ask the shared Sorbet ACP service registered in `sorbet_data_dir` to retire.
///
/// Returns `true` only when the service acknowledged the control line (`{"ok":true}`);
/// returns `false` for every other outcome (missing/invalid registration, unreachable
/// or silent service, negative ack, or budget exhaustion). Never panics or errors.
pub(crate) async fn retire_sorbet_acp_service(sorbet_data_dir: &Path, budget: Duration) -> bool {
    if budget.is_zero() {
        return false;
    }
    let path = sorbet_data_dir.join("acp-service.json");
    let work = async move {
        let meta = match tokio::fs::metadata(&path).await {
            Ok(meta) => meta,
            Err(_) => return false,
        };
        if usize::try_from(meta.len()).map_or(true, |len| len > MAX_REGISTRATION_BYTES) {
            return false;
        }
        let raw = match tokio::fs::read_to_string(&path).await {
            Ok(raw) => raw,
            Err(_) => return false,
        };
        let Some(registration) = parse_registration(&raw) else {
            return false;
        };
        request_retire(&registration).await
    };
    tokio::time::timeout(budget, work).await.unwrap_or(false)
}

async fn request_retire(registration: &AcpServiceRegistration) -> bool {
    let Ok(mut stream) = TcpStream::connect((registration.host.as_str(), registration.port)).await
    else {
        return false;
    };
    if stream.set_nodelay(true).is_err() {
        return false;
    }
    let line = format!(
        "{}\n",
        json!({
            "token": registration.token,
            "_daemonControl": "retire",
        })
    );
    if stream.write_all(line.as_bytes()).await.is_err() {
        return false;
    }
    if stream.flush().await.is_err() {
        return false;
    }

    let mut reader = BufReader::new(stream.take(MAX_LINE_BYTES + 1));
    let mut reply = String::new();
    let Ok(bytes) = reader.read_line(&mut reply).await else {
        return false;
    };
    if bytes == 0 || !reply.ends_with('\n') || (reply.len() as u64) > MAX_LINE_BYTES {
        return false;
    }
    let Ok(ack) = serde_json::from_str::<Value>(reply.trim_end_matches(['\r', '\n'])) else {
        return false;
    };
    ack.as_object()
        .and_then(|obj| obj.get("ok"))
        .and_then(Value::as_bool)
        == Some(true)
}

#[cfg(test)]
#[expect(clippy::disallowed_methods, reason = "test helper task")]
mod tests {
    use super::*;
    use std::fs;
    use tokio::net::TcpListener;

    const VALID_TOKEN: &str = "0123456789abcdef0123456789abcdef";

    fn write_registration(dir: &Path, port: u16, token: &str) {
        fs::write(
            dir.join("acp-service.json"),
            json!({
                "host": "127.0.0.1",
                "port": port,
                "token": token,
            })
            .to_string(),
        )
        .expect("write acp-service.json");
    }

    #[tokio::test]
    async fn acknowledges_valid_retire_control_line() {
        let dir = tempfile::tempdir().expect("tempdir");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        write_registration(dir.path(), port, VALID_TOKEN);

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut reader = BufReader::new(&mut sock);
            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read line");
            let msg: Value = serde_json::from_str(line.trim()).expect("parse request");
            assert_eq!(msg["token"], VALID_TOKEN);
            assert_eq!(msg["_daemonControl"], "retire");
            sock.write_all(b"{\"ok\":true}\n").await.expect("write ack");
        });

        let retired = retire_sorbet_acp_service(dir.path(), Duration::from_secs(2)).await;
        server.await.expect("server join");
        assert!(retired);
    }

    #[tokio::test]
    async fn returns_false_on_silent_server_within_budget() {
        let dir = tempfile::tempdir().expect("tempdir");
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        write_registration(dir.path(), port, VALID_TOKEN);

        let _server = tokio::spawn(async move {
            let (_sock, _) = listener.accept().await.expect("accept");
            tokio::time::sleep(Duration::from_secs(10)).await;
        });

        let retired = retire_sorbet_acp_service(dir.path(), Duration::from_millis(150)).await;
        assert!(!retired);
    }

    #[tokio::test]
    async fn returns_false_on_negative_ack_missing_or_invalid_registration() {
        let dir = tempfile::tempdir().expect("tempdir");

        // Missing file
        assert!(!retire_sorbet_acp_service(dir.path(), Duration::from_secs(1)).await);

        // Invalid JSON
        fs::write(dir.path().join("acp-service.json"), "not json").expect("write");
        assert!(!retire_sorbet_acp_service(dir.path(), Duration::from_secs(1)).await);

        // Short token (< 32 chars)
        write_registration(dir.path(), 12345, "short-token");
        assert!(!retire_sorbet_acp_service(dir.path(), Duration::from_secs(1)).await);

        // Negative ack from server
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let port = listener.local_addr().expect("addr").port();
        write_registration(dir.path(), port, VALID_TOKEN);
        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("accept");
            let mut reader = BufReader::new(&mut sock);
            let mut line = String::new();
            reader.read_line(&mut line).await.expect("read line");
            sock.write_all(b"{\"ok\":false,\"error\":\"bad_token\"}\n")
                .await
                .expect("write nack");
        });
        assert!(!retire_sorbet_acp_service(dir.path(), Duration::from_secs(1)).await);
        server.await.expect("server join");
    }
}
