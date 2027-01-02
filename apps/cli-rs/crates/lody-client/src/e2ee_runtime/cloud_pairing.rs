//! A Next requester owns a private instance of the desktop request state.
//! Legacy account polls can never obtain its secret. Approval continues to
//! use the engine's shared ledger, settled requests and original receipts.
use super::*;
use parking_lot::{Mutex, RwLock};
use std::sync::OnceLock;

pub enum PairingStep {
    Start,
    Check,
    Withdraw,
    Inspect(Zeroizing<String>),
    Approve,
    Decline,
}

/// These are the only outcomes suitable for an ordinary window.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub enum PairingState {
    Waiting,
    Joined,
    Approved,
    Declined,
    Withdrawn,
    Expired,
    Cancelled,
    Unknown,
}

/// Host-only requests have no Serialize or Debug implementation.
pub enum PairingEvent {
    Show {
        code: Zeroizing<String>,
        verification: String,
        expires_at: u64,
    },
    Confirm {
        device: String,
        verification: String,
        expires_at: u64,
    },
    State(PairingState),
}

struct Inspection {
    code: Zeroizing<String>,
    request: String,
}

/// Private to one account, one workspace and one logical window operation.
/// Dropping the operation discards its pending identity, never withdrawing
/// on the user's behalf or deleting existing custody.
pub struct NextPairing {
    pub(crate) server: lody_core::ServerId,
    pub(crate) account: String,
    pub(crate) workspace: WorkspaceId,
    name: String,
    genesis: String,
    pub(super) state: RwLock<DesktopAccountPairingState>,
    generation: OnceLock<(u64, u64)>,
    approver: OnceLock<(String, (u64, u64))>,
    deadline: OnceLock<u64>,
    inspect: Mutex<Option<Inspection>>,
    busy: tokio::sync::Mutex<()>,
}

fn denied() -> PortError {
    err(PortErrorKind::Forbidden, "pairing-unverified")
}

// The protocol's public lookup ID identifies this exact pairing secret.
// Use it verbatim, grouped for human comparison. It grants no authority.
fn verification(id: &str) -> PortResult<String> {
    if id.len() != 32 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(denied());
    }
    Ok(id
        .as_bytes()
        .chunks(4)
        .map(|chunk| String::from_utf8_lossy(chunk).to_ascii_uppercase())
        .collect::<Vec<_>>()
        .join(" "))
}

impl NextPairing {
    pub fn new(
        server: &lody_core::ServerId,
        account: &str,
        workspace: WorkspaceId,
        name: &str,
        genesis: &str,
    ) -> PortResult<Self> {
        super::super::desktop_lifecycle::validate_workspace_id(&workspace.0)?;
        decode_hex_32(genesis, "genesisHash")?;
        if account.trim().is_empty()
            || lody_ports::names_local_workspace(&workspace.0)
            || genesis != genesis.to_ascii_lowercase()
        {
            return Err(denied());
        }
        Ok(Self {
            server: server.clone(),
            account: account.to_owned(),
            workspace,
            name: name.to_owned(),
            genesis: genesis.to_owned(),
            state: RwLock::default(),
            generation: OnceLock::new(),
            approver: OnceLock::new(),
            deadline: OnceLock::new(),
            inspect: Mutex::new(None),
            busy: tokio::sync::Mutex::new(()),
        })
    }

    pub(crate) fn bind_approver(
        &self,
        owner: &str,
        permit: &crate::e2ee::DesktopPersonalRead,
    ) -> PortResult<()> {
        if owner.is_empty() || permit.genesis != self.genesis {
            return Err(denied());
        }
        let bound = self
            .approver
            .get_or_init(|| (owner.to_owned(), permit.generation));
        if bound.0 != owner || bound.1 != permit.generation {
            return Err(denied());
        }
        Ok(())
    }

    fn check_approver(&self, engine: &LoroE2eeRuntimeEngine) -> PortResult<()> {
        let (owner, generation) = self.approver.get().ok_or_else(denied)?;
        if !engine.owns_desktop_reader(&self.workspace, &self.account, owner, *generation) {
            return Err(denied());
        }
        Ok(())
    }

    pub(super) async fn check(&self, engine: &LoroE2eeRuntimeEngine) -> PortResult<String> {
        let generation = *self.generation.get().ok_or_else(denied)?;
        engine.check_read_generation(&self.workspace, generation)?;
        engine.check_pin_isolation(&self.workspace, true)?;
        let backend = engine.control_backend();
        if backend.profile().server_id != self.server
            || !matches!(engine.resolve_account().await, AccountResolution::Confirmed(id) if id == self.account)
            || !Arc::ptr_eq(&backend, &engine.control_backend())
        {
            // Returning to the same account cannot restore an old prompt.
            self.state.write().clear();
            drop(self.inspect.lock().take());
            return Err(denied());
        }
        engine.check_read_generation(&self.workspace, generation)?;
        if self.approver.get().is_some() {
            self.check_approver(engine)?;
        }
        match engine.pinned_mode(&self.workspace) {
            Some(WorkspaceSecurityMode::Plaintext) => return Err(denied()),
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash })
                if genesis_hash != self.genesis =>
            {
                return Err(denied());
            }
            _ => {}
        }
        if self
            .deadline
            .get()
            .is_some_and(|deadline| engine.clock.now_epoch_ms().as_u64() >= *deadline)
        {
            return Err(err_settled("expired"));
        }
        Ok(self.account.clone())
    }

    async fn require_fresh_device(&self, engine: &LoroE2eeRuntimeEngine) -> PortResult<()> {
        let gid = decode_hex_32(&self.genesis, "genesisHash")?;
        let retained = engine
            .store
            .load(&engine.custody_scope(gid))
            .await
            .map_err(|_| denied())?;
        if retained.is_some_and(|row| {
            !row.custody_blob.is_empty()
                || row.upgrade_required
                || row.safety_flags.effective_wipe_reason().is_some()
                || !row.safety_flags.upgrade_halts.is_empty()
        }) {
            return Err(denied());
        }
        Ok(())
    }

    pub(super) async fn check_install(
        &self,
        engine: &LoroE2eeRuntimeEngine,
        target: &PendingWs,
    ) -> PortResult<()> {
        if target.hint.id != self.workspace.0 || hex::encode(target.gid) != self.genesis {
            return Err(denied());
        }
        self.require_fresh_device(engine).await?;
        self.check(engine).await?;
        Ok(())
    }

    fn hints(&self) -> Value {
        json!([{"workspaceId":self.workspace.0,"name":self.name,"genesisHash":self.genesis}])
    }

    fn terminal(&self) -> PortResult<PairingState> {
        let state = self.state.read();
        let active = state.active.as_ref().ok_or_else(denied)?;
        match active.terminal {
            Some("approved") if active.joined.contains(&self.workspace.0) => {
                Ok(PairingState::Joined)
            }
            Some("declined") => Ok(PairingState::Declined),
            Some("withdrawn") => Ok(PairingState::Withdrawn),
            Some("expired") => Ok(PairingState::Expired),
            None => Ok(PairingState::Waiting),
            _ => Err(denied()),
        }
    }

    fn record_matches_active(
        record: &AccountPairingRequestRecord,
        expected: &ActiveRequest,
        expected_request_hex: &str,
    ) -> bool {
        record.lookup_id == expected.lookup_id
            && record.request_hex == expected_request_hex
            && record.request_tag_hex == expected.request_tag_hex
            && !record.summary.request_id.trim().is_empty()
            && expected.secret.is_some()
            && expected.joined.is_empty()
            && expected.approved_geneses.is_empty()
            && !expected.coverage_seen
    }

    async fn confirm_no_approval_or_delivery(
        &self,
        engine: &LoroE2eeRuntimeEngine,
        lookup: &str,
        expected_status: AccountPairingStatus,
    ) -> PortResult<bool> {
        let claim = engine
            .control_adapter(&self.workspace)
            .pairing_claim(lookup)
            .await
            .map_err(map_backend_err)?;
        self.check(engine).await?;
        Ok(match claim {
            None => true,
            Some(reply) => reply.status == expected_status && reply.approvals.is_empty(),
        })
    }

    /// Fallback used strictly when the backend returns `BackendError::Unsupported` for
    /// `pairing_withdraw`: verifies exact remote binding and absence of approval/delivery
    /// before and after `pairing_decline(request_id)`. Any ambiguity returns `Unknown`
    /// without retrying or clearing local authorization/request state.
    async fn withdraw_via_decline(
        &self,
        engine: &LoroE2eeRuntimeEngine,
        expected: &ActiveRequest,
    ) -> PortResult<PairingState> {
        let expected_hex = hex::encode(&expected.request_bytes);
        self.check(engine).await?;
        let Some(before) = engine
            .control_adapter(&self.workspace)
            .pairing_read(&expected.lookup_id)
            .await
            .map_err(map_backend_err)?
        else {
            return Ok(PairingState::Unknown);
        };
        self.check(engine).await?;
        if !Self::record_matches_active(&before, expected, &expected_hex)
            || before.summary.status != AccountPairingStatus::Pending
        {
            return Ok(PairingState::Unknown);
        }
        if !self
            .confirm_no_approval_or_delivery(
                engine,
                &expected.lookup_id,
                AccountPairingStatus::Pending,
            )
            .await?
        {
            return Ok(PairingState::Unknown);
        }
        {
            let state = self.state.read();
            let still_pending = state.active.as_ref().is_some_and(|a| {
                a.lookup_id == expected.lookup_id
                    && a.terminal.is_none()
                    && a.secret.is_some()
                    && a.joined.is_empty()
                    && a.approved_geneses.is_empty()
                    && !a.coverage_seen
            });
            if !still_pending {
                return Ok(PairingState::Unknown);
            }
        }
        let declined = engine
            .control_adapter(&self.workspace)
            .pairing_decline(&before.summary.request_id)
            .await
            .map_err(map_backend_err)?;
        self.check(engine).await?;
        if declined.status != AccountPairingStatus::Declined {
            return Ok(PairingState::Unknown);
        }
        let Some(after) = engine
            .control_adapter(&self.workspace)
            .pairing_read(&expected.lookup_id)
            .await
            .map_err(map_backend_err)?
        else {
            return Ok(PairingState::Unknown);
        };
        self.check(engine).await?;
        if !Self::record_matches_active(&after, expected, &expected_hex)
            || after.summary.request_id != before.summary.request_id
            || after.summary.status != AccountPairingStatus::Declined
        {
            return Ok(PairingState::Unknown);
        }
        if !self
            .confirm_no_approval_or_delivery(
                engine,
                &expected.lookup_id,
                AccountPairingStatus::Declined,
            )
            .await?
        {
            return Ok(PairingState::Unknown);
        }
        self.check(engine).await?;
        {
            let mut state = self.state.write();
            let Some(active) = state.active.as_mut().filter(|a| {
                a.lookup_id == expected.lookup_id
                    && a.terminal.is_none()
                    && a.joined.is_empty()
                    && a.approved_geneses.is_empty()
                    && !a.coverage_seen
            }) else {
                return Ok(PairingState::Unknown);
            };
            active.terminal = Some("withdrawn");
            active.secret = None;
        }
        self.terminal()
    }

    /// A failed or ambiguous withdrawal keeps this request available for
    /// verification. Closing a window is never a successful relay response.
    async fn withdraw(&self, engine: &LoroE2eeRuntimeEngine) -> PortResult<PairingState> {
        let expected = {
            let state = self.state.read();
            state
                .active
                .as_ref()
                .filter(|a| a.terminal.is_none())
                .cloned()
                .ok_or_else(denied)?
        };
        let lookup = expected.lookup_id.clone();
        let reply = match engine
            .control_adapter(&self.workspace)
            .pairing_withdraw(&lookup)
            .await
        {
            Ok(reply) => reply,
            Err(BackendError::Unsupported(_)) => {
                return self.withdraw_via_decline(engine, &expected).await;
            }
            Err(err) => return Err(map_backend_err(err)),
        };
        self.check(engine).await?;
        let term = match reply.status {
            AccountPairingStatus::Withdrawn => "withdrawn",
            AccountPairingStatus::Declined => "declined",
            AccountPairingStatus::Expired => "expired",
            AccountPairingStatus::Pending | AccountPairingStatus::Approved => {
                return Ok(PairingState::Unknown);
            }
        };
        {
            let mut state = self.state.write();
            let active = state
                .active
                .as_mut()
                .filter(|a| a.lookup_id == lookup)
                .ok_or_else(denied)?;
            active.terminal = Some(term);
            active.secret = None;
        }
        self.terminal()
    }

    async fn inspect_request(
        &self,
        engine: &LoroE2eeRuntimeEngine,
        code: Zeroizing<String>,
    ) -> PortResult<PairingEvent> {
        self.check_approver(engine)?;
        if code.len() > 256 || !code.is_ascii() {
            return Err(denied());
        }
        let payload = json!({"pairingString":code.as_str(),"hints":self.hints()});
        let (keys, lookup) = parse_keys_from_payload(&payload)?;
        let (_, request, record) = engine
            .authenticate_relayed(&self.account, &keys, RelayRead::Live)
            .await?
            .ok_or_else(denied)?;
        if record.summary.status != AccountPairingStatus::Pending
            || request.direction != PairingDirection::RequesterShows
            || !matches!(request.rows.as_slice(), [only] if hex::encode(only.genesis) == self.genesis)
        {
            return Err(denied());
        }
        let preview = engine
            .handle_desktop_inspect_account_pairing(&payload)
            .await?;
        let rows = preview
            .get("workspaces")
            .and_then(serde_json::Value::as_array)
            .ok_or_else(denied)?;
        let device = preview
            .get("deviceName")
            .and_then(serde_json::Value::as_str)
            .ok_or_else(denied)?;
        if rows.len() != 1
            || rows.first().is_none_or(|r| {
                r.get("workspaceId").unwrap_or(&Value::Null) != &self.workspace.0
                    || r.get("admitted").unwrap_or(&Value::Null) == true
            })
            || preview.get("requestId").unwrap_or(&serde_json::Value::Null)
                != &record.summary.request_id
            || device.trim().is_empty()
            || device.chars().any(char::is_control)
            || device.chars().count() > 128
        {
            return Err(denied());
        }
        self.deadline
            .set(request.expires_at)
            .map_err(|_| denied())?;
        self.check(engine).await?;
        *self.inspect.lock() = Some(Inspection {
            code,
            request: record.summary.request_id,
        });
        Ok(PairingEvent::Confirm {
            device: device.to_owned(),
            verification: verification(&lookup)?,
            expires_at: request.expires_at,
        })
    }

    async fn decide(
        &self,
        engine: &LoroE2eeRuntimeEngine,
        approve: bool,
    ) -> PortResult<PairingState> {
        let inspected = self.inspect.lock().take().ok_or_else(denied)?;
        self.check_approver(engine)?;
        let payload = json!({
            "pairingString":inspected.code.as_str(),"requestId":inspected.request,
            "workspaceIds":[self.workspace.0],"hints":self.hints(),
        });
        let (keys, lookup) = parse_keys_from_payload(&payload)?;
        let (_, request, record) = engine
            .authenticate_relayed(&self.account, &keys, RelayRead::Live)
            .await?
            .ok_or_else(denied)?;
        if record.summary.request_id != inspected.request
            || record.summary.status != AccountPairingStatus::Pending
            || Some(&request.expires_at) != self.deadline.get()
        {
            return Err(denied());
        }
        self.check(engine).await?;
        if approve {
            let out = Box::pin(engine.approve_account_pairing(&payload, Some(self))).await?;
            let delivered = out
                .get("workspaces")
                .and_then(serde_json::Value::as_array)
                .is_some_and(|rows| {
                    rows.len() == 1
                        && rows.first().is_some_and(|r| {
                            r.get("workspaceId").unwrap_or(&Value::Null) == &self.workspace.0
                                && r.get("outcome").unwrap_or(&Value::Null) == "admitted"
                        })
                });
            return Ok(if delivered {
                PairingState::Approved
            } else {
                PairingState::Unknown
            });
        }
        let reply = engine
            .control_adapter(&self.workspace)
            .pairing_decline(&inspected.request)
            .await
            .map_err(map_backend_err)?;
        if reply.status != AccountPairingStatus::Declined {
            return Ok(PairingState::Unknown);
        }
        self.check(engine).await?;
        engine
            .desktop_account_pairing
            .write()
            .settled
            .insert(lookup, "declined");
        Ok(PairingState::Declined)
    }

    pub(in crate::e2ee_runtime) async fn run(
        &self,
        engine: &LoroE2eeRuntimeEngine,
        step: PairingStep,
    ) -> PortResult<PairingEvent> {
        let _guard = self.busy.try_lock().map_err(|_| denied())?;
        if matches!(step, PairingStep::Start | PairingStep::Inspect(_)) {
            self.generation
                .set(engine.read_generation(&self.workspace))
                .map_err(|_| denied())?;
        }
        if self
            .deadline
            .get()
            .is_some_and(|at| engine.clock.now_epoch_ms().as_u64() >= *at)
        {
            self.state.write().clear();
            drop(self.inspect.lock().take());
            return Ok(PairingEvent::State(PairingState::Expired));
        }
        self.check(engine).await?;
        let event = match step {
            PairingStep::Start => {
                self.require_fresh_device(engine).await?;
                // Do not pass workspaceId here. The original desktop route
                // allows replacement only when that separate field is set.
                let mut value = Box::pin(engine.request_account_pairing(
                    &json!({"hints":self.hints(),"preserveExisting":true}),
                    Some(self),
                ))
                .await?;
                let Some(Value::String(code)) = value.get_mut("pairingString").map(Value::take)
                else {
                    return Err(denied());
                };
                let expires_at = value
                    .get("expiresAt")
                    .and_then(serde_json::Value::as_u64)
                    .ok_or_else(denied)?;
                self.deadline.set(expires_at).map_err(|_| denied())?;
                PairingEvent::Show {
                    code: Zeroizing::new(code),
                    expires_at,
                    verification: verification(
                        value
                            .get("lookupId")
                            .and_then(serde_json::Value::as_str)
                            .ok_or_else(denied)?,
                    )?,
                }
            }
            PairingStep::Check => {
                drop(Box::pin(engine.poll_account_pairing(&Value::Null, Some(self))).await?);
                PairingEvent::State(self.terminal()?)
            }
            PairingStep::Withdraw => PairingEvent::State(self.withdraw(engine).await?),
            PairingStep::Inspect(code) => self.inspect_request(engine, code).await?,
            PairingStep::Approve => PairingEvent::State(self.decide(engine, true).await?),
            PairingStep::Decline => PairingEvent::State(self.decide(engine, false).await?),
        };
        self.check(engine).await?;
        Ok(event)
    }
}
