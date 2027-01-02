//! Only the active DesktopHost can display or enter the account pairing
//! string and authorize a device. A window sees a status and a local nonce.
//! The nonce is never accepted from a different window or a different login.
use super::super::{Directory, Error, Login, Row, Window, wire};
use super::{Scope, reader_error};
use lody_app_protocol::{
    HostPersonalPairingParams, HostPersonalPairingPrompt as Prompt,
    HostPersonalPairingResult as Reply,
};
use lody_client::{
    desktop_workspace::DesktopWindow,
    e2ee_runtime::{NextPairing, PairingEvent, PairingState, PairingStep},
};
use lody_ports::WorkspaceId;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    sync::{Arc, Weak},
    time::Duration,
};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;
use zeroize::Zeroizing;

pub(in crate::next::cloud) const INTERACTIVE: Duration = Duration::from_secs(180);
const WITHDRAW_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(in crate::next::cloud) enum Request {
    #[serde(rename = "pairStart")]
    Start { workspace_id: String },
    #[serde(rename = "pairCheck")]
    Check {
        workspace_id: String,
        attempt_id: String,
    },
    #[serde(rename = "pairCancel")]
    Cancel {
        workspace_id: String,
        attempt_id: String,
    },
    #[serde(rename = "pairInspect")]
    Inspect {
        workspace_id: String,
        scope_id: String,
    },
}

impl Request {
    pub(in crate::next::cloud) fn interactive(&self) -> bool {
        matches!(self, Self::Start { .. } | Self::Inspect { .. })
    }

    fn workspace(&self) -> &str {
        match self {
            Self::Start { workspace_id }
            | Self::Inspect { workspace_id, .. }
            | Self::Check { workspace_id, .. }
            | Self::Cancel { workspace_id, .. } => workspace_id,
        }
    }
}

#[derive(Default)]
pub(in crate::next::cloud) struct Slot {
    active: Mutex<Option<Arc<Pending>>>,
    busy: tokio::sync::Mutex<()>,
}

struct Pending {
    id: String,
    origin: Weak<()>,
    workspace: WorkspaceId,
    genesis: String,
    expires_at: u64,
    session: Mutex<Option<Arc<NextPairing>>>,
    stop: CancellationToken,
}

impl Drop for Pending {
    fn drop(&mut self) {
        self.stop.cancel();
    }
}

impl Slot {
    pub(in crate::next::cloud) fn clear(&self, origin: Option<&Arc<()>>) {
        let mut slot = self.active.lock();
        if origin.is_none_or(|owner| {
            slot.as_ref()
                .is_some_and(|p| p.origin.ptr_eq(&Arc::downgrade(owner)))
        }) {
            *slot = None;
        }
    }

    fn ensure_free(&self, now: u64) -> Result<(), Error> {
        let mut slot = self.active.lock();
        if slot.as_ref().is_some_and(|p| {
            p.origin.upgrade().is_some() && now < p.expires_at && p.session.lock().is_some()
        }) {
            return Err(Error::Busy);
        }
        *slot = None;
        Ok(())
    }

    fn pending(&self, origin: &Arc<()>, id: &str, ws: &WorkspaceId) -> Result<Arc<Pending>, Error> {
        self.active
            .lock()
            .as_ref()
            .filter(|p| {
                p.id == id && p.workspace == *ws && p.origin.ptr_eq(&Arc::downgrade(origin))
            })
            .cloned()
            .ok_or(Error::Stale)
    }

    fn hold(
        &self,
        pending: Pending,
        now: u64,
        host: CancellationToken,
        mut authority: tokio::sync::watch::Receiver<u64>,
    ) {
        let ttl = Duration::from_millis(pending.expires_at.saturating_sub(now));
        let stop = pending.stop.clone();
        let current = Arc::new(pending);
        let weak = Arc::downgrade(&current);
        *self.active.lock() = Some(current);
        // Do not retain the code after expiry even when the window never
        // checks again. The redacted tombstone can still answer "expired".
        lody_task_scope::spawn_named("app_server.next_cloud_pairing_expiry", async move {
            tokio::select! {
                () = stop.cancelled() => return,
                () = host.cancelled() => {}
                _ = authority.changed() => {}
                () = tokio::time::sleep(ttl) => {}
            }
            if let Some(attempt) = weak.upgrade() {
                *attempt.session.lock() = None;
            }
        });
    }
}

struct Interaction<'a> {
    directory: &'a Directory,
    login: &'a Arc<Login>,
    desktop: &'a DesktopWindow,
    window: &'a Window,
    connection_id: &'a str,
    host_deadline: u64,
    row: &'a Row,
    genesis: String,
    attempt: String,
}

impl Interaction<'_> {
    fn session(&self) -> Result<NextPairing, Error> {
        NextPairing::new(
            &self.directory.server,
            &self.login.owner.user.0,
            self.row.id.clone(),
            &self.row.name,
            &self.genesis,
        )
        .map_err(reader_error)
    }

    async fn recheck(&self) -> Result<(), Error> {
        let (login, session) = self.directory.authenticate().await?;
        if !Arc::ptr_eq(self.login, &login)
            || self
                .directory
                .source
                .pairing_genesis(&session, self.row)
                .await?
                != self.genesis
        {
            return Err(Error::Stale);
        }
        self.directory.confirm(self.login).await
    }

    async fn prompt(&self, prompt: Prompt<'_>, expires_at: u64) -> Result<Reply, Error> {
        self.directory.confirm(self.login).await?;
        let expires_at = expires_at.min(self.host_deadline);
        let now = self.directory.now();
        if now >= expires_at {
            return Err(Error::Stale);
        }
        let params = HostPersonalPairingParams {
            connection_id: self.connection_id,
            attempt_id: &self.attempt,
            workspace_id: &self.row.id.0,
            workspace_name: &self.row.name,
            expires_at,
            prompt,
        };
        let reply = tokio::time::timeout(
            Duration::from_millis(expires_at - now),
            self.directory
                .source
                .pairing_prompt(&self.login.owner, params),
        )
        .await
        .map_err(|_| Error::Unconfirmed)??;
        let id = match &reply {
            Reply::Shown { attempt_id }
            | Reply::Scanned { attempt_id, .. }
            | Reply::Approve { attempt_id }
            | Reply::Decline { attempt_id }
            | Reply::Cancel { attempt_id } => attempt_id,
        };
        if id != &self.attempt {
            return Err(Error::Stale);
        }
        self.recheck().await?;
        Ok(reply)
    }

    async fn step(&self, session: &NextPairing, step: PairingStep) -> Result<PairingEvent, Error> {
        self.desktop
            .next_personal_pairing(session, step)
            .await
            .map_err(reader_error)
    }

    fn result(&self, state: PairingState, expires_at: u64) -> Result<Value, Error> {
        wire(json!({
            "workspaceId": self.row.id.0, "attemptId": self.attempt,
            "state": state, "expiresAt": expires_at,
        }))
    }

    async fn withdraw_on_prompt_failure(
        &self,
        session: &NextPairing,
        err: Error,
        expires_at: u64,
        host: &CancellationToken,
        flight: &super::super::Flight,
    ) -> Error {
        let now = self.directory.now();
        if matches!(err, Error::Stale | Error::Closed | Error::Unauthorized)
            || now >= expires_at
            || host.is_cancelled()
            || flight.stale()
        {
            return err;
        }
        let budget = WITHDRAW_TIMEOUT.min(Duration::from_millis(expires_at - now));
        let attempt = async {
            if self.recheck().await.is_err()
                || self.directory.now() >= expires_at
                || host.is_cancelled()
                || flight.stale()
            {
                return;
            }
            if self.step(session, PairingStep::Withdraw).await.is_err() {
                lody_telemetry::tracing::warn!("Next pairing withdrawal was not confirmed");
            }
        };
        tokio::select! {
            biased;
            () = host.cancelled() => {}
            () = flight.invalidated() => {}
            () = tokio::time::sleep(budget) => {}
            () = attempt => {}
        }
        err
    }

    async fn start(
        &self,
        host: CancellationToken,
        flight: &super::super::Flight,
    ) -> Result<Value, Error> {
        let slot = &self.login.pairing;
        slot.ensure_free(self.directory.now())?;
        let session = Arc::new(self.session()?);
        let PairingEvent::Show {
            code,
            verification,
            expires_at,
        } = self.step(&session, PairingStep::Start).await?
        else {
            return Err(Error::Unconfirmed);
        };
        let prompt_result = self
            .prompt(
                Prompt::Show {
                    pairing_string: code.as_str(),
                    verification_code: &verification,
                },
                expires_at,
            )
            .await;
        drop(code);
        let reply = match prompt_result {
            Ok(reply) => reply,
            Err(err) => {
                // Only withdraw the exact original pairing session when start succeeded
                // and live login, workspace genesis, host lease, flight, and expiry still hold.
                return Err(self
                    .withdraw_on_prompt_failure(&session, err, expires_at, &host, flight)
                    .await);
            }
        };
        let now = self.directory.now();
        if now >= expires_at {
            return self.result(PairingState::Expired, expires_at);
        }
        match reply {
            Reply::Shown { .. } => {
                slot.hold(
                    Pending {
                        id: self.attempt.clone(),
                        origin: Arc::downgrade(&self.window.origin),
                        workspace: self.row.id.clone(),
                        genesis: self.genesis.clone(),
                        expires_at,
                        session: Mutex::new(Some(session)),
                        stop: CancellationToken::new(),
                    },
                    now,
                    host,
                    self.desktop.next_cloud_access_changes(),
                );
                self.result(PairingState::Waiting, expires_at)
            }
            Reply::Cancel { .. } => {
                // Only a positive withdrawal reply can assert "withdrawn".
                let state = match self.step(&session, PairingStep::Withdraw).await {
                    Ok(PairingEvent::State(state)) => state,
                    _ => PairingState::Cancelled,
                };
                self.result(state, expires_at)
            }
            _ => Err(self
                .withdraw_on_prompt_failure(
                    &session,
                    Error::InvalidRequest,
                    expires_at,
                    &host,
                    flight,
                )
                .await),
        }
    }

    async fn poll(&self, withdraw: bool, flight: &super::super::Flight) -> Result<Value, Error> {
        let slot = &self.login.pairing;
        let pending = slot.pending(&self.window.origin, &self.attempt, &self.row.id)?;
        if pending.genesis != self.genesis {
            slot.clear(Some(&self.window.origin));
            return Err(Error::Stale);
        }
        let session = pending.session.lock().clone();
        let state = if self.directory.now() >= pending.expires_at {
            PairingState::Expired
        } else if let Some(session) = session {
            let step = if withdraw {
                PairingStep::Withdraw
            } else {
                PairingStep::Check
            };
            let PairingEvent::State(state) = self.step(&session, step).await? else {
                return Err(Error::Unconfirmed);
            };
            state
        } else {
            slot.clear(Some(&self.window.origin));
            return Err(Error::Stale);
        };
        // Installing the approved device invalidates the old access snapshot.
        // Only a confirmed join may cross that boundary, and only after rechecking
        // the live login, workspace genesis and host. No prior scope is reused.
        if !withdraw && matches!(state, PairingState::Joined) {
            self.recheck().await?;
        } else if flight.stale() {
            return Err(Error::Stale);
        }
        if !matches!(state, PairingState::Waiting | PairingState::Unknown) {
            slot.clear(Some(&self.window.origin));
        }
        self.result(state, pending.expires_at)
    }

    async fn inspect(&self, scope: &Scope) -> Result<Value, Error> {
        let session = self.session()?;
        scope.reader.verify_approver(&session).await?;
        let deadline = self.host_deadline;
        let code = match self.prompt(Prompt::Scan, deadline).await? {
            Reply::Scanned { pairing_string, .. } => Zeroizing::new(pairing_string),
            Reply::Cancel { .. } => return self.result(PairingState::Cancelled, deadline),
            _ => return Err(Error::InvalidRequest),
        };
        scope.reader.verify_approver(&session).await?;
        let PairingEvent::Confirm {
            device,
            verification,
            expires_at,
        } = self.step(&session, PairingStep::Inspect(code)).await?
        else {
            return Err(Error::Unconfirmed);
        };
        let reply = self
            .prompt(
                Prompt::Confirm {
                    device_name: &device,
                    verification_code: &verification,
                },
                expires_at,
            )
            .await?;
        if self.directory.now() >= expires_at {
            return self.result(PairingState::Expired, expires_at);
        }
        let step = match reply {
            Reply::Approve { .. } => PairingStep::Approve,
            Reply::Decline { .. } => PairingStep::Decline,
            Reply::Cancel { .. } => return self.result(PairingState::Cancelled, expires_at),
            _ => return Err(Error::InvalidRequest),
        };
        scope.reader.verify_approver(&session).await?;
        let PairingEvent::State(state) = self.step(&session, step).await? else {
            return Err(Error::Unconfirmed);
        };
        self.result(state, expires_at)
    }
}

impl Directory {
    pub(in crate::next::cloud) async fn pairing(
        &self,
        window: &Window,
        desktop: &DesktopWindow,
        connection_id: &str,
        request: Request,
    ) -> Result<Value, Error> {
        let host_deadline = self.now().saturating_add(INTERACTIVE.as_millis() as u64);
        let _reading = window
            .selection
            .reading
            .try_lock()
            .map_err(|_| Error::Busy)?;
        let (login, session) = self.authenticate().await?;
        if !window
            .login
            .get()
            .is_some_and(|bound| bound.ptr_eq(&Arc::downgrade(&login)))
        {
            return Err(Error::Stale);
        }
        let _busy = login.pairing.busy.try_lock().map_err(|_| Error::Busy)?;
        let flight = login.current.lock().clone().ok_or(Error::Stale)?;
        let row = flight
            .catalog()?
            .rows
            .iter()
            .find(|row| row.id.0 == request.workspace() && row.encrypted)
            .ok_or(Error::Unauthorized)?;
        let host = self.host_lease(login.owner.epoch)?;
        let scope = match &request {
            Request::Inspect { scope_id, .. } => Some(
                window
                    .selection
                    .active
                    .lock()
                    .clone()
                    .filter(|scope| {
                        scope.encrypted
                            && scope.id == *scope_id
                            && scope.workspace == row.id
                            && scope.flight.ptr_eq(&Arc::downgrade(&flight))
                            && !scope.cancel.is_cancelled()
                    })
                    .ok_or(Error::Unauthorized)?,
            ),
            _ if window.selection.active.lock().is_some() => return Err(Error::Busy),
            _ => None,
        };
        let checking = matches!(&request, Request::Check { .. });
        let run = async {
            let attempt = match &request {
                Request::Check { attempt_id, .. } | Request::Cancel { attempt_id, .. } => {
                    login.pairing.pending(&window.origin, attempt_id, &row.id)?;
                    attempt_id.clone()
                }
                _ => Uuid::new_v4().to_string(),
            };
            let genesis = self.source.pairing_genesis(&session, row).await?;
            self.confirm(&login).await?;
            let ctx = Interaction {
                directory: self,
                login: &login,
                desktop,
                window,
                connection_id,
                host_deadline,
                row,
                genesis,
                attempt,
            };
            let result = match request {
                Request::Start { .. } => ctx.start(host.clone(), &flight).await,
                Request::Check { .. } => ctx.poll(false, &flight).await,
                Request::Cancel { .. } => ctx.poll(true, &flight).await,
                Request::Inspect { .. } => ctx.inspect(scope.as_deref().ok_or(Error::Stale)?).await,
            }?;
            self.confirm(&login).await?;
            Ok(result)
        };
        let cancel = scope
            .as_ref()
            .map_or_else(CancellationToken::new, |scope| scope.cancel.clone());
        tokio::select! {
            biased;
            () = host.cancelled() => Err(Error::Closed),
            () = flight.retired.cancelled() => Err(Error::Stale),
            () = flight.invalidated(), if !checking => Err(Error::Stale),
            () = cancel.cancelled() => Err(Error::Stale),
            result = run => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        auth::DesktopHostCoordinator,
        next::cloud::{Input, service::pairing_genesis},
        queue::{OutboundQueue, QueuedOutboundAction},
    };
    use lody_app_protocol::{JsonRpcResponse, METHOD_HOST_NEXT_PERSONAL_PAIRING};

    #[tokio::test]
    async fn next_personal_pairing_prompt_is_one_shot_and_never_replayed_across_hosts() {
        let coordinator = DesktopHostCoordinator::new(INTERACTIVE);
        let queue = Arc::new(OutboundQueue::new(Default::default()));
        let _original = coordinator.activate_host(7, "first".into(), queue.clone());
        let params = serde_json::to_value(HostPersonalPairingParams {
            connection_id: "window-1",
            attempt_id: "attempt-1",
            workspace_id: "ws-one",
            workspace_name: "Vault",
            expires_at: 1_700_000_100_000,
            prompt: Prompt::Show {
                pairing_string: "synthetic",
                verification_code: "1234",
            },
        })
        .unwrap();
        let mut call = Box::pin(coordinator.send_reverse_request_bound(
            METHOD_HOST_NEXT_PERSONAL_PAIRING,
            params.clone(),
            None,
            Some(7),
        ));
        tokio::select! {
            biased;
            _ = &mut call => panic!("expected an outstanding host prompt"),
            () = std::future::ready(()) => {}
        }
        let Some((QueuedOutboundAction::Wire(frame), _, _)) = queue.pop_next_action() else {
            panic!("no request arrived at the active host");
        };
        let request: Value = serde_json::from_slice(&frame.payload).unwrap();
        assert_eq!(request["method"], "host/next-personal-pairing");
        assert_eq!(request["params"]["connectionId"], "window-1");
        assert_eq!(request["params"]["kind"], "show");
        assert_eq!(request["params"]["pairingString"], "synthetic");
        assert_eq!(request["params"]["verificationCode"], "1234");
        assert!(queue.snapshot_replay_state().2.is_empty());
        let answer = || {
            JsonRpcResponse::ok(
                serde_json::from_value(request["id"].clone()).unwrap(),
                json!({"action":"shown","attemptId":"attempt-1"}),
            )
        };
        assert!(!coordinator.resolve_reverse_response(6, answer()));
        assert!(coordinator.resolve_reverse_response(7, answer()));
        assert!(!coordinator.resolve_reverse_response(7, answer()));
        assert!(matches!(
            serde_json::from_value::<Reply>(call.await.unwrap()),
            Ok(Reply::Shown { .. })
        ));
        let replacement = Arc::new(OutboundQueue::new(Default::default()));
        let _new = coordinator.activate_host(8, "next".into(), replacement.clone());
        tokio::select! {
            biased;
            result = coordinator.send_reverse_request_bound(
                METHOD_HOST_NEXT_PERSONAL_PAIRING, params, None, Some(7),
            ) => assert!(result.is_err()),
            () = std::future::ready(()) => panic!("a replacement host was prompted"),
        }
        assert_eq!(replacement.queued_messages(), 0);
    }

    #[test]
    fn next_personal_pairing_denies_renderer_secrets_and_ambiguous_membership() {
        for payload in [
            json!({"op":"pairStart","workspaceId":"ws","accountId":"other"}),
            json!({"op":"pairStart","workspaceId":"ws","genesisHash":"forged"}),
            json!({"op":"pairInspect","workspaceId":"ws","scopeId":"x","pairingString":"secret"}),
            json!({"op":"pairApprove","workspaceId":"ws","attemptId":"forged"}),
            json!({"op":"pairCheck","workspaceId":"ws","attemptId":"a","connectionId":"neighbor"}),
        ] {
            assert!(serde_json::from_value::<Input>(payload).is_err());
        }
        assert!(
            serde_json::from_value::<Reply>(
                json!({"action":"approve","attemptId":"pending","pairingString":"not-allowed"}),
            )
            .is_err()
        );
        let row = Row {
            id: WorkspaceId("ws".into()),
            name: "Vault".into(),
            encrypted: true,
        };
        let genesis = "ab".repeat(32);
        let member = json!({"id":"ws","contentMode":"e2ee","name":"Vault","genesisHash":genesis});
        let mut descriptor = json!({
            "workspaceId":"ws","contentModeVersion":1,"contentMode":"e2ee","genesisHash":genesis,
        });
        assert_eq!(
            pairing_genesis(&row, &json!([member]), &descriptor).unwrap(),
            genesis
        );
        assert!(pairing_genesis(&row, &json!([]), &descriptor).is_err());
        assert!(pairing_genesis(&row, &json!([member, member]), &descriptor).is_err());
        descriptor["genesisHash"] = json!("cd".repeat(32));
        assert!(pairing_genesis(&row, &json!([member]), &descriptor).is_err());
    }

    #[tokio::test]
    async fn next_personal_pairing_only_the_original_window_can_check_or_release() {
        let slot = Slot::default();
        let original = Arc::new(());
        let neighbor = Arc::new(());
        let workspace = WorkspaceId("ws-pair".into());
        let genesis = "ab".repeat(32);
        let session = NextPairing::new(
            &lody_core::ServerId::official_cloud(),
            "member",
            workspace.clone(),
            "Vault",
            &genesis,
        )
        .unwrap();
        let (_authority, receiver) = tokio::sync::watch::channel(0);
        slot.hold(
            Pending {
                origin: Arc::downgrade(&original),
                id: "id".into(),
                genesis,
                workspace: workspace.clone(),
                session: Mutex::new(Some(Arc::new(session))),
                expires_at: 100_000,
                stop: CancellationToken::new(),
            },
            1,
            CancellationToken::new(),
            receiver,
        );
        assert!(slot.pending(&neighbor, "id", &workspace).is_err());
        assert!(slot.pending(&original, "forged", &workspace).is_err());
        assert!(
            slot.pending(&original, "id", &WorkspaceId("other".into()))
                .is_err()
        );
        slot.clear(Some(&neighbor));
        assert!(slot.pending(&original, "id", &workspace).is_ok());
        assert!(matches!(slot.ensure_free(42), Err(Error::Busy)));
        slot.clear(Some(&original));
        assert!(slot.pending(&original, "id", &workspace).is_err());
        assert!(slot.ensure_free(42).is_ok());
    }
}
