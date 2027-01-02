//! Fixed-target, first-turn creation on a plaintext remote workspace. This
//! deliberately uses the Roost branch's primitives directly: generic mobile
//! creation also accepts caller-selected branches and a legacy history fallback.
use super::{
    collab::session_mcp_selection,
    load_session_meta_fields_cas, now_epoch_ms, now_iso, read_machine_rows, read_session_doc_root,
    roost_access::{
        is_doc_soft_deleted, machine_fields_from_rows, pregate_workspace_write,
        resolve_new_session_history_backend_from_sources,
    },
    roost_ops::{ROOST_RECOVERY_PULL_TIMEOUT_MS, pull_room_strict_bounded},
    roost_write::{
        RoostInitialTurnWriteOutcome, RoostUploadOutcome, RoostUserEntryInput,
        build_lody_message_envelope, build_roost_user_entry, dispatch_roost_initial_turn_rpc,
        load_roost_writer_identity, normalize_roost_input_config, read_recorded_once_turn_id,
        roost_binding_key_b64, write_and_sync_roost_initial_turn,
    },
    turns_helpers::{build_turn_input_config, init_new_session_doc_cas, resolve_agent_identity},
};
use crate::{
    catalog_sync::{map_to_flock_rows, scan_flock_room_all},
    rooms::{
        machine_flock_id, session_doc, session_doc_id, session_roost_id, wire_value_from_json,
    },
    runtime::LodyClientRuntime,
    session_sync_roost::fetch_roost_turns_batch,
};
use lody_mobile_projection::{
    CatalogLabels, FREE_SESSION_LIMIT_PER_WORKSPACE, FlockRow, MachinePresence, SendTurnParams,
    build_creation_options, count_active_workspace_sessions, project_rows, session_present,
};
use lody_ports::{
    EntitlementStatus, MachineId, PlatformCapability, PortError, PortErrorKind, PortResult,
    SessionId, WorkspaceId,
};
use loro_repo_client::{
    Namespace, ReadMode,
    loro_repo_types::{RoomKey, TxId, WritePrecondition, repo_meta::upsert_doc},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

type Fields = BTreeMap<String, Value>;
pub(crate) type Choices = Vec<(String, String, String, String)>;

fn unavailable() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "cloud creation unavailable")
}

fn stale() -> PortError {
    PortError::new(PortErrorKind::Conflict, "cloud creation target changed")
}

fn digest(value: &impl Serialize) -> PortResult<[u8; 32]> {
    Ok(Sha256::digest(serde_json::to_vec(value).map_err(|_| unavailable())?).into())
}

fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
        && !matches!(value, "." | "..")
}

fn label(value: &str) -> bool {
    !value.trim().is_empty()
        && value.len() <= 160
        && !value.contains(['/', '\\'])
        && !value.chars().any(char::is_control)
}

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Target {
    pub(crate) machine: String,
    project: String,
    agent: String,
    cli: String,
    kind: String,
    // Only a digest of the resolved catalog records is retained. It detects
    // replacement under the same key, including a different project root.
    version: [u8; 32],
}

fn record<'a>(rows: &'a [FlockRow], kind: &str, id: &str) -> Option<&'a Value> {
    rows.iter()
        .find(|r| r.key.len() == 2 && r.key[0] == kind && r.key[1] == id)
        .and_then(|r| r.value.as_ref())
}

fn available(value: &Value) -> bool {
    [
        "isDeleted",
        "deleted",
        "needsReview",
        "disabled",
        "isDisabled",
    ]
    .into_iter()
    .all(|key| value.get(key).is_none_or(|v| v == false))
        && value.get("enabled").is_none_or(|v| v == true)
}

fn candidates(
    meta: &[FlockRow],
    machine: &str,
    rows: &[FlockRow],
    owner: &str,
) -> PortResult<Choices> {
    let Some(machine_fields) = machine_fields_from_rows(meta, machine) else {
        return Ok(Vec::new());
    };
    if !identifier(machine)
        || machine == "meta"
        || machine_fields
            .get("ownerUserId")
            .is_some_and(|id| id != owner)
        || machine_fields.get("isDeleted").is_some_and(|v| v != false)
        || resolve_new_session_history_backend_from_sources(Some(rows), meta, machine, true, false)
            != "roost"
    {
        return Ok(Vec::new());
    }
    let projects = project_rows(rows, machine, &CatalogLabels::default()).projects;
    let machines = BTreeMap::from([(machine.to_owned(), rows.to_vec())]);
    let options = build_creation_options(
        None,
        String::new(),
        meta,
        &machines,
        Some(owner),
        &MachinePresence::default(),
        true,
        true,
    )
    .map_err(|_| unavailable())?;
    let mut choices = Vec::new();
    for agent in options.agents {
        let Some(config) = record(rows, "agentConfig", &agent.id) else {
            continue;
        };
        if !identifier(&agent.id)
            || !identifier(&agent.agent_type)
            || !available(config)
            || !label(&agent.machine_name)
            || !label(&agent.name)
            || resolve_agent_identity(rows, machine, &agent.id)
                != Some((agent.cli_type.clone(), agent.agent_type.clone()))
        {
            continue;
        }
        for project in &projects {
            let Some(local) = project.id.strip_prefix(&format!("{machine}:local:")) else {
                continue;
            };
            let Some(registered) = record(rows, "localProject", local) else {
                continue;
            };
            if !identifier(local)
                || project.root_path.trim().is_empty()
                || !label(&project.name)
                || !available(registered)
                || registered.get("id").is_some_and(|id| id != local)
                || registered
                    .get("localProjectId")
                    .is_some_and(|id| id != local)
                || registered.get("machineId").is_some_and(|id| id != machine)
                || rows.iter().any(|r| {
                    r.key.len() == 3
                        && r.key[0] == "cmd"
                        && r.key[1] == "deleteLocalProject"
                        && r.key[2] == local
                        && r.value.is_some()
                })
            {
                continue;
            }
            let target = Target {
                machine: machine.to_owned(),
                project: local.to_owned(),
                agent: agent.id.clone(),
                cli: agent.cli_type.clone(),
                kind: agent.agent_type.clone(),
                version: digest(&(owner, &agent.machine_name, registered, config))?,
            };
            choices.push((
                serde_json::to_string(&target).map_err(|_| unavailable())?,
                agent.machine_name.clone(),
                agent.name.clone(),
                project.name.clone(),
            ));
            if choices.len() > 512 {
                return Err(unavailable());
            }
        }
    }
    Ok(choices)
}

pub(crate) struct Access<'a> {
    pub(crate) runtime: &'a LodyClientRuntime,
    pub(crate) ws: &'a WorkspaceId,
    pub(crate) owner: &'a str,
    pub(crate) machines: &'a BTreeSet<String>,
}

impl Access<'_> {
    async fn pull(&self, ns: &Namespace, room: RoomKey) -> PortResult<()> {
        pull_room_strict_bounded(
            self.runtime,
            ns,
            self.ws,
            &SessionId("cloud-create".to_owned()),
            room,
            false,
            ROOST_RECOVERY_PULL_TIMEOUT_MS,
            "create_target_sync_timeout",
        )
        .await
    }

    async fn snapshot(&self, ns: &Namespace) -> PortResult<(TxId, Vec<FlockRow>)> {
        let ws = self.ws;
        pregate_workspace_write(self.runtime, ws).await?;
        if !self.runtime.verified_plain_workspace(ws) || !self.runtime.namespace_has_remote(ws) {
            return Err(unavailable());
        }
        self.pull(ns, RoomKey::meta()).await?;
        let scan = scan_flock_room_all(self.runtime.repo_client(), ws, RoomKey::meta()).await?;
        let meta = map_to_flock_rows(&scan.rows);
        let backend = self.runtime.control_backend();
        if backend.profile().supports(PlatformCapability::Billing) {
            let entitlement = backend.entitlement().ok_or_else(unavailable)?;
            if !matches!(
                entitlement.workspace_entitlement(ws).await?,
                EntitlementStatus::Active
                    | EntitlementStatus::GracePeriod {
                        remaining_secs: 1..,
                        ..
                    }
            ) {
                return Err(unavailable());
            }
            // The port guarantees a positive answer only for a current,
            // non-pending paid plan. Without that proof keep the free cap.
            if count_active_workspace_sessions(&meta) >= FREE_SESSION_LIMIT_PER_WORKSPACE
                && !entitlement.allows_large_file_download(ws).await?
            {
                return Err(unavailable());
            }
        }
        Ok((scan.room_tx_id, meta))
    }

    async fn machine(
        &self,
        ns: &Namespace,
        meta: &[FlockRow],
        machine: &str,
    ) -> PortResult<Choices> {
        if !self.machines.contains(machine)
            || !identifier(machine)
            || machine_fields_from_rows(meta, machine).is_none()
        {
            return Ok(Vec::new());
        }
        let room = RoomKey::flock(machine_flock_id(self.ws, &MachineId(machine.to_owned())));
        self.pull(ns, room).await?;
        let rows = read_machine_rows(self.runtime, self.ws, machine)
            .await
            .ok_or_else(unavailable)?;
        candidates(meta, machine, &rows, self.owner)
    }

    pub(crate) async fn options(&self) -> PortResult<Choices> {
        let ns = self.runtime.open_namespace(self.ws).await?;
        let (_, meta) = self.snapshot(&ns).await?;
        let mut all = Vec::new();
        for machine in self.machines {
            // A missing machine flock does not grant access or hide another
            // machine. Admission always makes a separate strict target pull.
            if let Ok(choices) = self.machine(&ns, &meta, machine).await {
                all.extend(choices);
            }
            if all.len() > 512 {
                return Err(unavailable());
            }
        }
        Ok(all)
    }

    async fn verify(
        &self,
        ns: &Namespace,
        session: &SessionId,
        target: &Target,
    ) -> PortResult<TxId> {
        let (revision, meta) = self.snapshot(ns).await?;
        let doc_id = session_doc_id(session);
        if session_present(&meta, &doc_id) || is_doc_soft_deleted(&meta, &doc_id) {
            return Err(stale());
        }
        let expected = serde_json::to_string(target).map_err(|_| unavailable())?;
        let choices = self.machine(ns, &meta, &target.machine).await?;
        if !choices.iter().any(|row| row.0 == expected) {
            return Err(stale());
        }
        Ok(revision)
    }
}

#[derive(Clone)]
pub(crate) struct Proof {
    target: Target,
    session: SessionId,
    input: String,
    owner: String,
    writer: String,
    envelope: [u8; 32],
    timestamp: String,
}

impl Proof {
    pub(crate) fn machine_id(&self) -> &str {
        &self.target.machine
    }
}

pub(crate) struct Prepared {
    pub(crate) proof: Proof,
    config: Value,
    text: String,
    fields: Fields,
    now_ms: u64,
}

impl Access<'_> {
    pub(crate) async fn prepare(
        &self,
        session: &str,
        input: &str,
        binding: &str,
        text: &str,
    ) -> PortResult<Prepared> {
        let target: Target = serde_json::from_str(binding).map_err(|_| stale())?;
        if !self.machines.contains(&target.machine) {
            return Err(stale());
        }
        let sid = SessionId(session.to_owned());
        let ns = self.runtime.open_namespace(self.ws).await?;
        self.verify(&ns, &sid, &target).await?;
        let now_ms = now_epoch_ms(self.runtime);
        let timestamp = now_iso(now_ms);
        let fields: Fields = serde_json::from_value(json!({
            "id": session, "userId": self.owner, "ownerUserId": self.owner,
            "machineId": target.machine, "agentConfigId": target.agent,
            "cliType": target.cli, "agentType": target.kind,
            "projectId": format!("{}:local:{}", target.machine, target.project),
            "project": {"kind":"local", "localProjectId":target.project},
            "title": text.chars().take(80).collect::<String>(), "titleSource":"draft",
            "status":{"type":"idle"}, "historyBackend":"roost", "isArchived":false,
            "isPinned":false, "createdAt":timestamp, "lastUserActivityAt":now_ms,
            "messageQueueUpdatedAt":now_ms, "latestUserMsgId":input,
        }))
        .map_err(|_| unavailable())?;
        let mcp = session_mcp_selection(self.runtime, self.ws, &fields, &[], None, None).await?;
        let params = SendTurnParams {
            session_id: session.to_owned(),
            id: Some(input.to_owned()),
            user_id: Some(self.owner.to_owned()),
            machine_id: target.machine.clone(),
            cli_type: Some(target.cli.clone()),
            agent_type: Some(target.kind.clone()),
            text: text.to_owned(),
            mcp_server_ids: mcp,
            ..Default::default()
        };
        let raw = build_turn_input_config(&fields, &params, text, &[], &[]);
        let config = normalize_roost_input_config(&raw, text, &fields);
        let entry = build_roost_user_entry(RoostUserEntryInput {
            turn_id: input,
            user_id: self.owner,
            timestamp: &timestamp,
            input_config: &config,
            fallback_prompt: text,
            author: None,
            user_name: None,
            e2ee_intent: None,
            derived_from: None,
            background_task_id: None,
            is_steer: false,
            meta_fields: &fields,
        });
        let (_, writer) = load_roost_writer_identity(self.runtime).await?;
        let proof = Proof {
            target,
            session: sid,
            input: input.to_owned(),
            owner: self.owner.to_owned(),
            writer,
            timestamp,
            envelope: digest(&build_lody_message_envelope(input, "primary", &entry))?,
        };
        Ok(Prepared {
            proof,
            config,
            text: text.to_owned(),
            fields,
            now_ms,
        })
    }

    pub(crate) async fn seal(&self, prepared: &Prepared) -> PortResult<bool> {
        let proof = &prepared.proof;
        proof.check_owner(self)?;
        let (ns, _, sessions) = self
            .runtime
            .connected_write_context(self.ws, self.owner)
            .await?;
        if !sessions.is_remote_configured() || sessions.is_workspace_receive_halted() {
            return Err(unavailable());
        }
        let sid = &proof.session;
        let doc = session_doc(&ns, sid);
        let roost = ns.roost(session_roost_id(self.ws, sid));
        let key = roost_binding_key_b64("message", &proof.input, "primary");
        if read_recorded_once_turn_id(&roost, &key).await?.is_some() {
            return Err(stale());
        }
        // A reserved UUID is never an instruction to resume a previous doc.
        let (_, initial) = read_session_doc_root(&doc, ReadMode::LocalOnly).await?;
        if !initial.is_null()
            && !initial.as_object().is_some_and(|roots| {
                roots.values().all(|root| {
                    root.as_object().is_some_and(|o| o.is_empty())
                        || root.as_array().is_some_and(Vec::is_empty)
                })
            })
        {
            return Err(stale());
        }
        init_new_session_doc_cas(&doc, ReadMode::LocalOnly, sid, None, None, None).await?;
        let result = Box::pin(write_and_sync_roost_initial_turn(
            self.runtime,
            self.ws,
            &ns,
            sid,
            &doc,
            &sessions,
            true,
            &proof.target.machine,
            &proof.input,
            self.owner,
            prepared.now_ms,
            &proof.timestamp,
            &prepared.text,
            &prepared.config,
            None,
            &prepared.fields,
        ))
        .await?;
        match result {
            RoostInitialTurnWriteOutcome::Confirmed { normalized_cfg }
                if normalized_cfg == prepared.config =>
            {
                proof.check_input(self, &ns).await
            }
            _ => Ok(false),
        }
    }

    pub(crate) async fn publish(&self, prepared: &Prepared) -> PortResult<bool> {
        let proof = &prepared.proof;
        proof.check_owner(self)?;
        let sid = &proof.session;
        let (ns, catalog, sessions) = self
            .runtime
            .connected_write_context(self.ws, self.owner)
            .await?;
        if !sessions.is_remote_configured() || sessions.is_workspace_receive_halted() {
            return Ok(false);
        }
        // Revalidate the same machine, project and provider after uploading
        // both required rooms. No new target or second CAS on a changed Meta.
        let revision = self.verify(&ns, sid, &proof.target).await?;
        let fields = prepared
            .fields
            .iter()
            .map(|(key, value)| Ok((key.clone(), wire_value_from_json(value)?)))
            .collect::<PortResult<Vec<_>>>()?;
        let ops = upsert_doc(session_doc_id(sid), fields, std::iter::empty::<String>());
        let precondition = WritePrecondition::Cas {
            expected_room_tx_id: revision,
        };
        if ns.meta().batch(ops, Some(precondition)).await.is_err() {
            self.runtime.owed_owner().schedule_session(self.ws, sid);
            return Ok(false);
        }
        let (upload, _) = dispatch_roost_initial_turn_rpc(
            self.runtime,
            self.ws,
            &ns,
            sid,
            &sessions,
            &proof.target.machine,
            &proof.input,
            self.owner,
            &proof.timestamp,
            &prepared.config,
        )
        .await;
        if let Err(err) = catalog.flush_after_mutation().await {
            lody_telemetry::tracing::warn!(
                workspace_id = %self.ws.0,
                session_id = %sid.0,
                error = %err,
                "catalog flush after cloud_create publish failed"
            );
        }
        if upload != RoostUploadOutcome::Confirmed {
            if matches!(upload, RoostUploadOutcome::OfflineOrTimeout { .. }) {
                self.runtime.owed_owner().schedule_session(self.ws, sid);
            }
            return Ok(false);
        }
        let roost = ns.roost(session_roost_id(self.ws, sid));
        drop(crate::owed_dispatch::remove_pending_create_row(&roost, &proof.input).await);
        self.runtime
            .owed_owner()
            .maybe_remove_session_index(self.ws, sid, &ns)
            .await;
        sessions.clear_uncertain_input(sid, &proof.input);
        Ok(true)
    }
}

impl Proof {
    fn check_owner(&self, access: &Access<'_>) -> PortResult<()> {
        if self.owner != access.owner
            || !access.machines.contains(&self.target.machine)
            || !access.runtime.verified_plain_workspace(access.ws)
            || !access.runtime.namespace_has_remote(access.ws)
        {
            return Err(stale());
        }
        Ok(())
    }

    fn matches_catalog(&self, fields: &Fields) -> bool {
        let matches =
            |key: &str, expected: &str| fields.get(key).and_then(Value::as_str) == Some(expected);
        matches("id", &self.session.0)
            && matches("userId", &self.owner)
            && matches("ownerUserId", &self.owner)
            && matches("machineId", &self.target.machine)
            && matches("agentConfigId", &self.target.agent)
            && matches("historyBackend", "roost")
            && matches("cliType", &self.target.cli)
            && matches("agentType", &self.target.kind)
            && matches("createdAt", &self.timestamp)
            && matches(
                "projectId",
                &format!("{}:local:{}", self.target.machine, self.target.project),
            )
            && fields.get("project").is_some_and(|project| {
                project["kind"] == "local" && project["localProjectId"] == self.target.project
            })
            && fields.get("parentSessionId").is_none_or(Value::is_null)
            && fields.get("isDeleted").is_none_or(|v| v == false)
    }

    async fn check_input(&self, access: &Access<'_>, ns: &Namespace) -> PortResult<bool> {
        let roost = ns.roost(session_roost_id(access.ws, &self.session));
        let key = roost_binding_key_b64("message", &self.input, "primary");
        let Some(physical) = read_recorded_once_turn_id(&roost, &key).await? else {
            return Ok(false);
        };
        let turns = fetch_roost_turns_batch(&roost, vec![physical.clone()], ReadMode::LocalOnly)
            .await
            .map_err(|_| unavailable())?;
        let Some(turn) = turns.get(&physical) else {
            return Ok(false);
        };
        if turn.turn_id != physical
            || !turn.sealed
            || turn.sealed_hash.is_none()
            || !turn.hash_verified
            || !turn.body_verified
        {
            return Ok(false);
        }
        if self.writer != turn.owner_hex || self.envelope != digest(&turn.content)? {
            return Err(stale());
        }
        let doc = session_doc(ns, &self.session);
        let (_, root) = read_session_doc_root(&doc, ReadMode::LocalOnly).await?;
        Ok(root
            .get("meta")
            .and_then(|m| m.get("sessionId"))
            .and_then(Value::as_str)
            == Some(self.session.0.as_str())
            && root
                .get("humanInputReceipts")
                .and_then(|m| m.get(self.input.as_str()))
                .and_then(|r| r.get("userId"))
                .and_then(Value::as_str)
                == Some(self.owner.as_str()))
    }

    pub(crate) async fn receipt(&self, access: &Access<'_>) -> PortResult<bool> {
        self.check_owner(access)?;
        let ns = access.runtime.open_namespace(access.ws).await?;
        let fields = load_session_meta_fields_cas(access.runtime, access.ws, &self.session).await;
        match fields {
            Ok((_, fields)) if self.matches_catalog(&fields) => {
                if !self.check_input(access, &ns).await? {
                    return Ok(false);
                }
                let remote_configured = access.runtime.workspace_remote_attached(access.ws);
                let verdict = crate::desktop_workspace::resolve_cloud_input_receipt(
                    crate::desktop_workspace::CloudReceiptContext {
                        runtime: access.runtime,
                        ns: &ns,
                        ws: access.ws,
                        sid: &self.session,
                        meta_fields: Some(&fields),
                        local_root: None,
                        input_id: &self.input,
                        remote_configured,
                        encrypted: false,
                        pull_remote: remote_configured,
                    },
                )
                .await?;
                Ok(verdict == crate::desktop_workspace::PlaintextCloudReceipt::Accepted)
            }
            Ok(_) => Err(stale()),
            Err(error) if error.kind == PortErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(key: &[&str], value: Value) -> FlockRow {
        FlockRow {
            key: key.iter().map(|v| json!(v)).collect(),
            value: Some(value),
        }
    }

    fn catalog() -> (Vec<FlockRow>, Vec<FlockRow>) {
        let meta = vec![
            row(&["e", "machine-m"], json!(true)),
            row(&["m", "machine-m", "ownerUserId"], json!("user")),
            row(&["m", "machine-m", "name"], json!("Office")),
            row(
                &["m", "machine-m", "protocolCapabilities"],
                json!({"sessionHistory":5}),
            ),
        ];
        let machine = vec![
            row(
                &["agentConfig", "agent"],
                json!({
                    "id":"agent", "name":"Worker", "machineId":"m",
                    "agentType":"agent", "cliType":"custom",
                }),
            ),
            row(
                &["localProject", "p"],
                json!({
                    "id":"p", "name":"Editor", "rootPath":"/registered/editor"
                }),
            ),
        ];
        (meta, machine)
    }

    #[test]
    fn only_an_existing_project_and_an_approved_agent_on_the_same_roost_machine_are_candidates() {
        let (meta, rows) = catalog();
        let choices = candidates(&meta, "m", &rows, "user").unwrap();
        let [(binding, machine, agent, project)] = choices.as_slice() else {
            panic!("expected one project and provider");
        };
        assert_eq!(
            (machine.as_str(), agent.as_str(), project.as_str()),
            ("Office", "Worker", "Editor")
        );
        assert!(candidates(&meta, "m", &rows, "other").unwrap().is_empty());
        for (i, field, replacement) in [
            (0, "machineId", json!("other")),
            (0, "needsReview", json!(true)),
            (0, "id", json!("unrelated")),
            (1, "rootPath", json!("")),
            (1, "machineId", json!("other")),
        ] {
            let mut disputed = rows.clone();
            disputed[i].value.as_mut().unwrap()[field] = replacement;
            assert!(
                candidates(&meta, "m", &disputed, "user")
                    .unwrap()
                    .is_empty()
            );
        }
        let mut deleting = rows.clone();
        deleting.push(row(&["cmd", "deleteLocalProject", "p"], json!({})));
        assert!(
            candidates(&meta, "m", &deleting, "user")
                .unwrap()
                .is_empty()
        );
        let mut legacy = rows.clone();
        legacy.push(row(&["protocolCapabilities", "sessionHistory"], json!(4)));
        assert!(candidates(&meta, "m", &legacy, "user").unwrap().is_empty());
        let mut moved = rows;
        moved[1].value.as_mut().unwrap()["rootPath"] = json!("/registered/another");
        let revised = candidates(&meta, "m", &moved, "user").unwrap();
        assert_ne!(&revised[0].0, binding);
    }

    #[test]
    fn creation_receipt_binds_original_machine_project_agent_and_author_but_permits_a_later_turn() {
        let (meta, rows) = catalog();
        let choices = candidates(&meta, "m", &rows, "user").unwrap();
        let proof = Proof {
            target: serde_json::from_str(&choices[0].0).unwrap(),
            session: SessionId("session".into()),
            input: "first".into(),
            owner: "user".into(),
            writer: "12".repeat(16),
            envelope: [0; 32],
            timestamp: "2026-01-01T00:00:00.000Z".to_owned(),
        };
        let fields: Fields = serde_json::from_value(json!({
            "id":"session","userId":"user","ownerUserId":"user",
            "machineId":"m","agentConfigId":"agent","historyBackend":"roost",
            "cliType":"custom","agentType":"agent","createdAt":proof.timestamp,
            "projectId":"m:local:p","project":{"kind":"local","localProjectId":"p"},
            "latestUserMsgId":"later","title":"renamed",
        }))
        .unwrap();
        assert!(proof.matches_catalog(&fields));
        for key in [
            "id",
            "ownerUserId",
            "userId",
            "agentConfigId",
            "projectId",
            "machineId",
            "historyBackend",
            "createdAt",
            "parentSessionId",
        ] {
            let mut other = fields.clone();
            other.insert(key.to_owned(), json!("other"));
            assert!(!proof.matches_catalog(&other));
        }
        let mut other = fields;
        other.get_mut("project").unwrap()["localProjectId"] = json!("other");
        assert!(!proof.matches_catalog(&other));
    }
}
