use crate::DaemonRuntime;
use lody_ports::{
    DataPlaneRoom, ManagedArtifactSource, PortError, PortErrorKind, PortResult, SessionId,
    VerifiedPrincipal, WorkspaceId,
};
use lody_telemetry::ResultObserveExt as _;
use parking_lot::Mutex;
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::{BufRead, BufReader, Write},
    process::{ChildStdin, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
        mpsc,
    },
    time::Duration,
};

type Pending = Arc<Mutex<BTreeMap<u64, mpsc::Sender<PortResult<Value>>>>>;
#[derive(Default)]
pub(super) struct Supervisor {
    worker: Mutex<Option<Worker>>,
    serial: AtomicU64,
}
struct Worker {
    input: ChildStdin,
    pending: Pending,
    reader: std::thread::JoinHandle<()>,
}
fn unavailable() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "Web preview worker unavailable")
}
impl Supervisor {
    pub(super) fn shutdown(&self) {
        self.worker.lock().take();
    }
    fn launch(rt: &DaemonRuntime) -> PortResult<Worker> {
        let host = lody_env::HostEnv::from_process().map_err(|_| unavailable())?;
        let (node, script) = if lody_agent::node_runtime::EMBEDDED {
            let root = host.data_dir.join("agent-binaries");
            (
                lody_agent::node_runtime::ensure(
                    &root,
                    rt.deps.artifacts.source(),
                    host.https_proxy.as_deref(),
                )?,
                lody_agent::node_runtime::bundle(&root)?.join("lody-preview-worker.mjs"),
            )
        } else {
            (
                "node".into(),
                std::env::current_exe()
                    .map_err(|_| unavailable())?
                    .with_file_name("lody-preview-worker.mjs"),
            )
        };
        let env = host.agent_spawn_env(&node, None);
        let dp = rt
            .data_plane_slot
            .read()
            .clone()
            .or_else(|| rt.data_plane.clone())
            .ok_or_else(unavailable)?;
        let sink = rt.push_sink_slot.clone();
        let mut child = Command::new(node)
            .arg(script)
            .env_clear()
            .envs(env.into_iter().filter(|(k, _)| {
                matches!(
                    k.as_str(),
                    "PATH"
                        | "HOME"
                        | "USERPROFILE"
                        | "SystemRoot"
                        | "TMP"
                        | "TEMP"
                        | "TMPDIR"
                        | "LANG"
                        | "SSL_CERT_FILE"
                )
            }))
            .env(
                lody_env::keys::LODY_DATA_DIR,
                host.data_dir.join("preview-runtime"),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| unavailable())?;
        let input = child.stdin.take().ok_or_else(unavailable)?;
        let output = child.stdout.take().ok_or_else(unavailable)?;
        let pending: Pending = Arc::default();
        let waiters = pending.clone();
        let reader = std::thread::spawn(move || {
            for line in BufReader::new(output).lines().map_while(Result::ok) {
                let Ok(mut frame) = serde_json::from_str::<Value>(&line) else {
                    continue;
                };
                if let Some(id) = frame["id"].as_u64() {
                    if let Some(sender) = waiters.lock().remove(&id) {
                        sender
                            .send(if frame["result"].is_object() {
                                Ok(frame["result"].take())
                            } else {
                                Err(unavailable())
                            })
                            .log_debug_if_err("preview response receiver closed");
                    }
                    continue;
                }
                let (Some(ws), Some(sid), Some(state), Some(summary)) = (
                    frame["workspaceId"].as_str(),
                    frame["sessionId"].as_str(),
                    frame.get("preview"),
                    frame["summary"].as_object(),
                ) else {
                    continue;
                };
                let id = WorkspaceId(ws.to_owned());
                if dp.session_preview(&id, sid, Some(state)).is_err() {
                    lody_telemetry::tracing::warn!("preview document update failed");
                    continue;
                }
                if dp
                    .update_loro_session_meta_fields(
                        &id,
                        sid,
                        &summary.clone().into_iter().collect(),
                    )
                    .is_err()
                {
                    lody_telemetry::tracing::warn!("preview summary update failed");
                }
                if let Some(s) = sink.read().clone() {
                    s.notify_room_updated(
                        ws,
                        DataPlaneRoom::Doc {
                            doc_id: format!("session-{sid}"),
                        },
                    );
                    s.notify_room_updated(ws, DataPlaneRoom::Meta);
                }
            }
            waiters.lock().clear();
            child.wait().log_warn_if_err("preview process wait failed");
        });
        Ok(Worker {
            input,
            pending,
            reader,
        })
    }
    fn call(&self, rt: &DaemonRuntime, mut frame: Value) -> PortResult<Value> {
        let id = self.serial.fetch_add(1, Ordering::Relaxed);
        frame["id"] = json!(id);
        let (tx, rx) = mpsc::channel();
        let pending = {
            let mut slot = self.worker.lock();
            if slot.as_ref().is_none_or(|w| w.reader.is_finished()) {
                *slot = Some(Self::launch(rt)?);
            }
            let w = slot.as_mut().ok_or_else(unavailable)?;
            w.pending.lock().insert(id, tx);
            if writeln!(w.input, "{frame}").is_err() {
                slot.take();
                return Err(unavailable());
            }
            w.pending.clone()
        };
        let result = rx.recv_timeout(Duration::from_secs(100));
        pending.lock().remove(&id);
        result.map_err(|_| unavailable())?
    }
}

impl DaemonRuntime {
    pub(crate) fn request_preview(
        &self,
        caller: &VerifiedPrincipal,
        ws: &WorkspaceId,
        method: &str,
        mut params: Value,
    ) -> PortResult<Value> {
        let sid = SessionId(
            params["sessionId"]
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "missing sessionId"))?
                .to_owned(),
        );
        let denied = || PortError::new(PortErrorKind::Forbidden, "preview session access denied");
        let machine = &self.deps.machine_id;
        if let VerifiedPrincipal::AgentSession {
            session_id,
            workspace_id,
            machine_id,
            ..
        } = caller
            && (session_id != &sid
                || workspace_id != ws
                || machine_id != machine
                || method != "session/preview-candidate-report")
        {
            return Err(denied());
        }
        let dp = self
            .data_plane_slot
            .read()
            .clone()
            .or_else(|| self.data_plane.clone())
            .ok_or_else(unavailable)?;
        let Some(meta) = dp.read_session_meta_entry(ws, &sid.0)? else {
            return Ok(
                json!({"type":format!("{method}_response"),"sessionId":sid.0,"success":false,"error":"session_not_found"}),
            );
        };
        let owner = meta.owner_user_id.as_deref().ok_or_else(denied)?;
        let ordinary = matches!(
            crate::invocation_context::effective_workspace_security_mode(self, ws),
            lody_ports::WorkspaceSecurityMode::Plaintext
        );
        if meta.machine_id != machine.0
            || meta.is_archived
            || meta.is_deleted
            || (caller.is_remote() && !ordinary)
            || params["requestedByUserId"]
                .as_str()
                .is_some_and(|u| u != owner)
            || caller.effective_user_id().is_some_and(|u| u.0 != owner)
        {
            return Err(denied());
        }
        if params["stopProcess"] == true {
            return Ok(
                json!({"type":"session/preview-revoke_response","sessionId":sid.0,"success":false,"error":"stop_process_unsupported"}),
            );
        }
        let active = if matches!(caller, VerifiedPrincipal::AgentSession { .. }) {
            crate::invocation_context::resolve_active_invocation_context(self, caller, ws, &sid)?
                .map(|c| c.requester_user_id)
                .filter(|u| u == owner)
        } else {
            None
        };
        let base = match self.deps.artifacts.source() {
            ManagedArtifactSource::PublicDefault { base_url }
            | ManagedArtifactSource::Mirror { base_url }
                if ordinary && self.is_connected_composition() =>
            {
                Some(base_url)
            }
            _ => None,
        };
        params["workspaceId"] = json!(ws.0);
        params["machineId"] = json!(machine.0);
        params["requestedByUserId"] = json!(owner);
        let preview = dp.session_preview(ws, &sid.0, None)?;
        self.preview_worker.call(
            self,
            json!({
               "owner":owner, "activeUser":active, "runtimeBaseUrl":base,
               "method":method, "params":params, "preview":preview
            }),
        )
    }
}
