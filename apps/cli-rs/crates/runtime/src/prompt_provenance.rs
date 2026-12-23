//! Sender provenance headers and `issuePRMentions` prompt decoration matching TS:
//! - `packages/shared/src/message-author.ts` (`formatAgentSenderHeader`, `formatHumanSenderHeader`)
//! - `apps/cli/src/session/human-speaker-tracker.ts` (`HumanSpeakerTracker`)
//! - `apps/cli/src/session/session-execution-helpers.ts` (`appendIssuePrMentionsToPrompt`)
//! - `apps/cli/src/lib/message-handler.ts` (`readSenderHeader`, `buildAcpPromptBlocks`)
//!
//! In encrypted workspaces, sender attribution comes strictly from a verified
//! `ExecutionIntentV2` against the live ledger (`MemberMessage` -> ledger device
//! `user_id` with no free-text display name; `MachineDerived` -> local machine
//! device only). Unsigned, tampered, or foreign-machine claims fail closed.

use crate::e2ee_gateway::E2eeWorkspaceTrustPort;
use lody_core::{ExecutionIntentSubject, ExecutionIntentV2, IntentKind};
use lody_ports::{DataPlaneSyncPort, EnginePort, SessionId, WorkspaceId};
use parking_lot::Mutex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::sync::Arc;

pub(crate) type E2eeTrustResolver =
    Arc<dyn Fn() -> Option<Arc<dyn E2eeWorkspaceTrustPort>> + Send + Sync>;

const DEFAULT_MAX_SESSIONS: usize = 1024;
const MAX_MENTIONS: usize = 20;
const MAX_HUMAN_LABEL_UTF16: usize = 256;
const CROSS_MACHINE_LINE: &str = "Requester Machine: different machine (local file:// paths on this machine are not reachable by the requester).";

#[derive(Debug, Clone)]
struct SpeakerRecord {
    turn_id: String,
    speaker_id: String,
    previous_speaker_id: Option<String>,
}

/// Remembers the last human sender of each Session in this process (LRU-capped).
/// Rebuilding the same turn's prompt returns the decision that turn first received.
pub(crate) struct HumanSpeakerTracker {
    max_sessions: usize,
    records: Mutex<VecDeque<(String, SpeakerRecord)>>,
}

impl Default for HumanSpeakerTracker {
    fn default() -> Self {
        Self::new(DEFAULT_MAX_SESSIONS)
    }
}

impl HumanSpeakerTracker {
    pub(crate) fn new(max_sessions: usize) -> Self {
        Self {
            max_sessions,
            records: Mutex::new(VecDeque::new()),
        }
    }

    pub(crate) fn changed(
        &self,
        session_id: &str,
        turn_id: &str,
        speaker_id: &str,
        machine_owner_id: &str,
    ) -> bool {
        let mut records = self.records.lock();
        let existing_pos = records.iter().position(|(sid, _)| sid == session_id);
        let existing = existing_pos
            .and_then(|idx| records.remove(idx))
            .map(|(_, r)| r);
        let record = match existing {
            Some(prev) if prev.turn_id == turn_id => prev,
            Some(prev) => SpeakerRecord {
                turn_id: turn_id.to_owned(),
                speaker_id: speaker_id.to_owned(),
                previous_speaker_id: Some(prev.speaker_id),
            },
            None => SpeakerRecord {
                turn_id: turn_id.to_owned(),
                speaker_id: speaker_id.to_owned(),
                previous_speaker_id: None,
            },
        };
        let changed = match record.previous_speaker_id.as_deref() {
            None => record.speaker_id != machine_owner_id,
            Some(prev) => prev != record.speaker_id,
        };
        records.push_back((session_id.to_owned(), record));
        while records.len() > self.max_sessions {
            records.pop_front();
        }
        changed
    }
}

#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct TurnPromptDecorations {
    pub(crate) sender_header: Option<String>,
    pub(crate) issue_pr_mentions: Option<Value>,
}

fn normalize_ws(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_utf16(value: &str, max_units: usize) -> &str {
    let mut units = 0usize;
    for (idx, ch) in value.char_indices() {
        let next = units + ch.len_utf16();
        if next > max_units {
            return &value[..idx];
        }
        units = next;
    }
    value
}

fn non_empty_trimmed(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|s| !s.is_empty())
}

/// Formats TS `formatAgentSenderHeader(author, sourceTitle, { crossMachine })`.
pub(crate) fn format_agent_sender_header(
    author: &Value,
    source_title: Option<&str>,
    cross_machine: bool,
) -> Option<String> {
    if author.get("kind").and_then(Value::as_str) != Some("agent") {
        return None;
    }
    let session_id = non_empty_trimmed(author.get("sessionId").and_then(Value::as_str))?;
    let _turn_id = non_empty_trimmed(author.get("turnId").and_then(Value::as_str))?;
    let name = non_empty_trimmed(author.get("name").and_then(Value::as_str))?;
    let source = match source_title.filter(|t| !t.is_empty()) {
        Some(title) => format!("\"{title}\" ({session_id})"),
        None => session_id.to_owned(),
    };
    let mut agent_parts = vec![name.to_owned()];
    if let Some(role_name) = author
        .get("role")
        .and_then(Value::as_object)
        .and_then(|role| role.get("name"))
        .and_then(Value::as_str)
    {
        agent_parts.push(format!("Agent Role \"{role_name}\""));
    }
    let agent = agent_parts.join(" · ");
    let mut lines = vec![
        "[Lody] This message was sent by another agent, not by a human.".to_owned(),
        format!("Source Session: {source}, {agent}"),
    ];
    if cross_machine {
        lines.push(CROSS_MACHINE_LINE.to_owned());
    }
    Some(lines.join("\n"))
}

/// Formats TS `formatHumanSenderHeader(name)`.
pub(crate) fn format_human_sender_header(name: Option<&str>) -> String {
    let normalized = name.map(normalize_ws).unwrap_or_default();
    let label = truncate_utf16(&normalized, MAX_HUMAN_LABEL_UTF16);
    if !label.is_empty() {
        format!("[Lody] This message is from {label}.")
    } else {
        "[Lody] This message is from another workspace member.".to_owned()
    }
}

/// Formats TS `formatIssuePrMentionsSection(issuePRMentions)`.
pub(crate) fn format_issue_pr_mentions_section(mentions: Option<&Value>) -> Option<String> {
    let arr = mentions?.as_array()?;
    if arr.is_empty() {
        return None;
    }
    let mut seen = HashSet::new();
    let mut lines = Vec::new();
    for mention in arr {
        let Some(kind) = mention.get("type").and_then(Value::as_str) else {
            continue;
        };
        if kind != "issue" && kind != "pr" {
            continue;
        }
        let Some(url) = non_empty_trimmed(mention.get("url").and_then(Value::as_str)) else {
            continue;
        };
        let Some(raw_title) = mention.get("title").and_then(Value::as_str) else {
            continue;
        };
        let title = normalize_ws(raw_title);
        if title.is_empty() {
            continue;
        }
        let number = match mention.get("number") {
            Some(Value::Number(n)) => n.to_string(),
            _ => continue,
        };
        let key = format!("{kind}:{url}");
        if !seen.insert(key) {
            continue;
        }
        lines.push(format!("- {kind}#{number}: {title} ({url})"));
        if lines.len() >= MAX_MENTIONS {
            break;
        }
    }
    if lines.is_empty() {
        None
    } else {
        Some(format!("\n{}\n", lines.join("\n")))
    }
}

/// Appends TS `appendIssuePrMentionsToPrompt(prompt, issuePRMentions)`.
pub(crate) fn append_issue_pr_mentions_to_prompt(prompt: &str, mentions: Option<&Value>) -> String {
    let Some(section) = format_issue_pr_mentions_section(mentions) else {
        return prompt.to_owned();
    };
    format!("{prompt}\n\n{section}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum VerifiedEncryptedSender {
    MachineDerived,
    Member { user_id: String },
    Unverified,
}

fn verify_encrypted_turn_sender(
    trust: Option<&Arc<dyn E2eeWorkspaceTrustPort>>,
    workspace_id: &WorkspaceId,
    local_machine_id: &str,
    session_id: &str,
    turn_id: &str,
    entry: &Value,
) -> VerifiedEncryptedSender {
    let Some(trust) = trust else {
        return VerifiedEncryptedSender::Unverified;
    };
    let Some(encoded) = non_empty_trimmed(entry.get("e2eeIntent").and_then(Value::as_str)) else {
        return VerifiedEncryptedSender::Unverified;
    };
    let Ok(record) = ExecutionIntentV2::decode_base64url(encoded) else {
        return VerifiedEncryptedSender::Unverified;
    };
    if !matches!(
        record.kind,
        IntentKind::MemberMessage | IntentKind::MachineDerived
    ) {
        return VerifiedEncryptedSender::Unverified;
    }
    let Ok(Some(trust_state)) = trust.workspace_trust(workspace_id) else {
        return VerifiedEncryptedSender::Unverified;
    };
    if record.kind == IntentKind::MachineDerived
        && trust.local_machine_device_id(workspace_id).ok().flatten()
            != Some(record.signer_device_id)
    {
        return VerifiedEncryptedSender::Unverified;
    }
    let Ok(Some(device)) = trust.resolve_device(workspace_id, &record.signer_device_id) else {
        return VerifiedEncryptedSender::Unverified;
    };
    if device.revoked || device.is_recovery {
        return VerifiedEncryptedSender::Unverified;
    }
    if !trust
        .verify_ledger_position(workspace_id, record.ledger_position, &record.ledger_head)
        .unwrap_or(false)
    {
        return VerifiedEncryptedSender::Unverified;
    }
    let Some(input_config) = entry.get("inputConfig") else {
        return VerifiedEncryptedSender::Unverified;
    };
    let Ok(canonical) = lody_core::turn_execution_content(
        input_config,
        entry.get("derivedFrom"),
        entry.get("scheduleRun"),
    ) else {
        return VerifiedEncryptedSender::Unverified;
    };
    let content_digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
    let subject = ExecutionIntentSubject {
        kind: record.kind,
        genesis: trust_state.genesis,
        workspace_id: workspace_id.0.clone(),
        target_machine_id: local_machine_id.to_owned(),
        scope: session_id.to_owned(),
        message_id: turn_id.to_owned(),
        content_digest,
        ledger_position: record.ledger_position,
        ledger_head: record.ledger_head,
    };
    if record.verify(&device.signing_public_key, &subject).is_err() {
        return VerifiedEncryptedSender::Unverified;
    }
    match record.kind {
        IntentKind::MachineDerived => VerifiedEncryptedSender::MachineDerived,
        IntentKind::MemberMessage => VerifiedEncryptedSender::Member {
            user_id: device.user_id.0,
        },
        _ => VerifiedEncryptedSender::Unverified,
    }
}

/// Reads sender header and `issuePRMentions` for a pending user turn from its stored
/// history entry. Best effort: read errors omit decorations and let the turn proceed.
#[allow(clippy::too_many_arguments)]
pub(crate) fn resolve_turn_prompt_decorations(
    data_plane: &Arc<dyn DataPlaneSyncPort>,
    engine: &Arc<dyn EnginePort>,
    human_speakers: &HumanSpeakerTracker,
    trust: Option<&Arc<dyn E2eeWorkspaceTrustPort>>,
    workspace_id: &WorkspaceId,
    session_id: &str,
    turn_id: &str,
    local_machine_id: &str,
    machine_owner_user_id: Option<&str>,
    workspace_encrypted: bool,
) -> TurnPromptDecorations {
    if turn_id.trim().is_empty() {
        return TurnPromptDecorations::default();
    }
    let entry = match data_plane.read_loro_session_history_entry(workspace_id, session_id, turn_id)
    {
        Ok(Some(entry)) => entry,
        Ok(None) => return TurnPromptDecorations::default(),
        Err(err) => {
            lody_telemetry::tracing::warn!(
                session_id = %session_id,
                turn_id = %turn_id,
                error = %err.message,
                "omitting sender provenance and issuePRMentions after history read error"
            );
            return TurnPromptDecorations::default();
        }
    };
    if entry.get("role").and_then(Value::as_str) != Some("user") {
        return TurnPromptDecorations::default();
    }
    let issue_pr_mentions = entry
        .get("inputConfig")
        .and_then(|cfg| cfg.get("issuePRMentions"))
        .filter(|v| v.is_array())
        .cloned();
    let author = entry.get("author");
    let owner_id = machine_owner_user_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("");
    let format_agent_from_source = |author_val: &Value| -> Option<String> {
        let source_sid = non_empty_trimmed(author_val.get("sessionId").and_then(Value::as_str))?;
        let source_meta = engine
            .read_session_meta(workspace_id, &SessionId(source_sid.to_owned()))
            .ok()
            .flatten();
        let source_title = source_meta.as_ref().and_then(|m| m.title.as_deref());
        let cross_machine = source_meta.as_ref().is_some_and(|m| {
            !m.owner_machine_id.0.is_empty() && m.owner_machine_id.0 != local_machine_id
        });
        format_agent_sender_header(author_val, source_title, cross_machine)
    };
    let sender_header = if workspace_encrypted {
        match verify_encrypted_turn_sender(
            trust,
            workspace_id,
            local_machine_id,
            session_id,
            turn_id,
            &entry,
        ) {
            VerifiedEncryptedSender::MachineDerived => author.and_then(format_agent_from_source),
            VerifiedEncryptedSender::Member { user_id } => {
                if !owner_id.is_empty()
                    && human_speakers.changed(session_id, turn_id, &user_id, owner_id)
                {
                    Some(format_human_sender_header(None))
                } else {
                    None
                }
            }
            VerifiedEncryptedSender::Unverified => None,
        }
    } else {
        match author.and_then(|a| a.get("kind")).and_then(Value::as_str) {
            Some("agent") => author.and_then(format_agent_from_source),
            Some("system") | Some("external") => None,
            _ => {
                let speaker_id =
                    non_empty_trimmed(author.and_then(|a| a.get("userId")).and_then(Value::as_str))
                        .or_else(|| non_empty_trimmed(entry.get("userId").and_then(Value::as_str)));
                let Some(speaker_id) = speaker_id else {
                    return TurnPromptDecorations {
                        sender_header: None,
                        issue_pr_mentions,
                    };
                };
                if human_speakers.changed(session_id, turn_id, speaker_id, owner_id) {
                    let name = author.and_then(|a| a.get("name")).and_then(Value::as_str);
                    Some(format_human_sender_header(name))
                } else {
                    None
                }
            }
        }
    };
    TurnPromptDecorations {
        sender_header,
        issue_pr_mentions,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::e2ee_gateway::{
        E2eeLedgerDeviceRecord, E2eeWorkspaceTrustState, InMemoryE2eeWorkspaceTrust,
    };
    use lody_ports::{
        DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, EnginePort, MachineId, PortResult,
        SessionMetaSnapshot, SessionRunStatus, UserId, WorkspaceSecurityMode,
    };
    use loro_e2ee_core::ProtocolProfile;
    use loro_e2ee_core::pq_sig::derive_device_p384_key;
    use serde_json::json;
    use std::collections::HashMap;

    struct StubDataPlane {
        entries: HashMap<(String, String, String), Value>,
        fail_read: bool,
    }

    impl DataPlaneSyncPort for StubDataPlane {
        fn export_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: Option<&str>,
        ) -> PortResult<lody_ports::DataPlaneSyncResult> {
            Ok(lody_ports::DataPlaneSyncResult {
                server_version: None,
                payload: None,
            })
        }

        fn import_room_delta(
            &self,
            _: &WorkspaceId,
            _: &DataPlaneRoom,
            _: DataPlaneDelta,
        ) -> PortResult<Option<String>> {
            Ok(None)
        }

        fn read_loro_session_history_entry(
            &self,
            ws: &WorkspaceId,
            sid: &str,
            tid: &str,
        ) -> PortResult<Option<Value>> {
            if self.fail_read {
                return Err(lody_ports::PortError::new(
                    lody_ports::PortErrorKind::Unavailable,
                    "read failed",
                ));
            }
            Ok(self
                .entries
                .get(&(ws.0.clone(), sid.to_owned(), tid.to_owned()))
                .cloned())
        }
    }

    struct StubEngine {
        metas: HashMap<(String, String), SessionMetaSnapshot>,
    }

    impl EnginePort for StubEngine {
        fn is_connected(&self) -> bool {
            true
        }
        fn read_workspace_security_mode(
            &self,
            _: &WorkspaceId,
        ) -> PortResult<WorkspaceSecurityMode> {
            Ok(WorkspaceSecurityMode::Plaintext)
        }
        fn read_session_meta(
            &self,
            ws: &WorkspaceId,
            sid: &SessionId,
        ) -> PortResult<Option<SessionMetaSnapshot>> {
            Ok(self.metas.get(&(ws.0.clone(), sid.0.clone())).cloned())
        }
        fn upsert_session_meta(&self, _: &SessionMetaSnapshot) -> PortResult<()> {
            Ok(())
        }
        fn promote_next_queued_draft(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
        ) -> PortResult<Option<lody_ports::QueuedDraftItem>> {
            Ok(None)
        }
        fn set_message_queue_paused(
            &self,
            _: &WorkspaceId,
            _: &SessionId,
            _: bool,
        ) -> PortResult<()> {
            Ok(())
        }
        fn install_workspace_epoch_keys(
            &self,
            _: &WorkspaceId,
            _: &[lody_ports::EpochKeyMaterial],
        ) -> PortResult<()> {
            Ok(())
        }
    }

    fn make_meta(ws: &str, sid: &str, title: Option<&str>, mid: &str) -> SessionMetaSnapshot {
        SessionMetaSnapshot {
            workspace_id: WorkspaceId(ws.to_owned()),
            session_id: SessionId(sid.to_owned()),
            root_session_id: SessionId(sid.to_owned()),
            owner_user_id: UserId("u_owner".to_owned()),
            owner_machine_id: MachineId(mid.to_owned()),
            deleted: false,
            local_project_id: None,
            base_branch: None,
            title: title.map(ToOwned::to_owned),
            status: SessionRunStatus::Idle,
            queue_paused: false,
            queued_count: 0,
            agent_config_id: None,
            agent_config_fingerprint: None,
            latest_user_msg_id: None,
            last_handled_user_msg_id: None,
            linked_pull_requests: Vec::new(),
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn sign_turn_intent(
        kind: IntentKind,
        seed: &[u8; 32],
        device_id: [u8; 32],
        genesis: [u8; 32],
        ws: &str,
        mid: &str,
        sid: &str,
        tid: &str,
        input_config: &Value,
        ledger_pos: u64,
        ledger_head: [u8; 32],
    ) -> (String, Vec<u8>) {
        let profile = ProtocolProfile::lody_v1();
        let pubkey = derive_device_p384_key(seed, &profile).public_key().to_vec();
        let canonical =
            lody_core::turn_execution_content(input_config, None, None).expect("canonical");
        let content_digest: [u8; 32] = Sha256::digest(canonical.as_bytes()).into();
        let subject = ExecutionIntentSubject {
            kind,
            genesis,
            workspace_id: ws.to_owned(),
            target_machine_id: mid.to_owned(),
            scope: sid.to_owned(),
            message_id: tid.to_owned(),
            content_digest,
            ledger_position: ledger_pos,
            ledger_head,
        };
        let record = subject
            .sign_record_with_device_seed(seed, device_id, &profile)
            .expect("sign");
        (record.encode_base64url().expect("encode"), pubkey.to_vec())
    }

    #[test]
    fn formats_agent_human_and_mentions_matching_ts_verbatim() {
        let agent = json!({
            "v": 1,
            "kind": "agent",
            "sessionId": "s_src",
            "turnId": "t_src",
            "name": "Claude Code",
            "role": { "id": "r1", "revision": 1, "name": "Reviewer" }
        });
        assert_eq!(
            format_agent_sender_header(&agent, Some("Fix auth"), true).as_deref(),
            Some(
                "[Lody] This message was sent by another agent, not by a human.\n\
                 Source Session: \"Fix auth\" (s_src), Claude Code · Agent Role \"Reviewer\"\n\
                 Requester Machine: different machine (local file:// paths on this machine are not reachable by the requester)."
            )
        );
        let agent_plain = json!({
            "v": 1,
            "kind": "agent",
            "sessionId": "s_src",
            "turnId": "t_src",
            "name": "Codex"
        });
        assert_eq!(
            format_agent_sender_header(&agent_plain, None, false).as_deref(),
            Some(
                "[Lody] This message was sent by another agent, not by a human.\n\
                 Source Session: s_src, Codex"
            )
        );
        assert_eq!(
            format_human_sender_header(Some("  Alice \n  Bob  ")),
            "[Lody] This message is from Alice Bob."
        );
        assert_eq!(
            format_human_sender_header(Some("   ")),
            "[Lody] This message is from another workspace member."
        );
        let long = "a".repeat(300);
        assert_eq!(
            format_human_sender_header(Some(&long)),
            format!("[Lody] This message is from {}.", "a".repeat(256))
        );

        let mentions = json!([
            { "type": "issue", "number": 42, "title": "Fix  bug\nnow", "url": "https://github.com/o/r/issues/42" },
            { "type": "issue", "number": 42, "title": "Dup", "url": "https://github.com/o/r/issues/42" },
            { "type": "pr", "number": 7, "title": "Add test", "url": "https://github.com/o/r/pull/7" },
            { "type": "other", "number": 1, "title": "Skip", "url": "https://example.com" },
            { "type": "pr", "number": 8, "title": "   ", "url": "https://github.com/o/r/pull/8" }
        ]);
        assert_eq!(
            append_issue_pr_mentions_to_prompt("Hello", Some(&mentions)),
            "Hello\n\n\n- issue#42: Fix bug now (https://github.com/o/r/issues/42)\n- pr#7: Add test (https://github.com/o/r/pull/7)\n"
        );
    }

    #[test]
    fn plaintext_sender_headers_and_mentions_follow_human_speaker_tracker() {
        let ws = WorkspaceId("ws_1".to_owned());
        let mut entries = HashMap::new();
        let mut metas = HashMap::new();
        metas.insert(
            ("ws_1".to_owned(), "s_src".to_owned()),
            make_meta("ws_1", "s_src", Some("Coordinator"), "m_remote"),
        );
        entries.insert(
            ("ws_1".to_owned(), "s_1".to_owned(), "t_owner".to_owned()),
            json!({
                "id": "t_owner",
                "role": "user",
                "userId": "u_owner",
                "author": { "v": 1, "kind": "human", "userId": "u_owner", "name": "Owner" },
                "inputConfig": {
                    "prompt": "hi",
                    "issuePRMentions": [{ "type": "pr", "number": 9, "title": "Ship it", "url": "https://github.com/o/r/pull/9" }]
                }
            }),
        );
        entries.insert(
            ("ws_1".to_owned(), "s_1".to_owned(), "t_peer".to_owned()),
            json!({
                "id": "t_peer",
                "role": "user",
                "userId": "u_peer",
                "author": { "v": 1, "kind": "human", "userId": "u_peer", "name": "Alice" },
                "inputConfig": { "prompt": "follow up" }
            }),
        );
        entries.insert(
            ("ws_1".to_owned(), "s_1".to_owned(), "t_agent".to_owned()),
            json!({
                "id": "t_agent",
                "role": "user",
                "userId": "u_owner",
                "author": { "v": 1, "kind": "agent", "sessionId": "s_src", "turnId": "t0", "name": "Claude" },
                "inputConfig": { "prompt": "delegated" }
            }),
        );
        entries.insert(
            ("ws_1".to_owned(), "s_1".to_owned(), "t_sys".to_owned()),
            json!({
                "id": "t_sys",
                "role": "user",
                "author": { "v": 1, "kind": "system" },
                "inputConfig": { "prompt": "sys" }
            }),
        );
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(StubDataPlane {
            entries,
            fail_read: false,
        });
        let engine: Arc<dyn EnginePort> = Arc::new(StubEngine { metas });
        let tracker = HumanSpeakerTracker::new(2);

        let d_owner = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            None,
            &ws,
            "s_1",
            "t_owner",
            "m_local",
            Some("u_owner"),
            false,
        );
        assert_eq!(d_owner.sender_header, None);
        assert!(d_owner.issue_pr_mentions.is_some());

        let d_peer_1 = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            None,
            &ws,
            "s_1",
            "t_peer",
            "m_local",
            Some("u_owner"),
            false,
        );
        assert_eq!(
            d_peer_1.sender_header.as_deref(),
            Some("[Lody] This message is from Alice.")
        );
        // Rebuilding the same turn keeps its first decision.
        let d_peer_retry = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            None,
            &ws,
            "s_1",
            "t_peer",
            "m_local",
            Some("u_owner"),
            false,
        );
        assert_eq!(
            d_peer_retry.sender_header.as_deref(),
            Some("[Lody] This message is from Alice.")
        );

        let d_agent = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            None,
            &ws,
            "s_1",
            "t_agent",
            "m_local",
            Some("u_owner"),
            false,
        );
        assert!(d_agent.sender_header.as_deref().is_some_and(|h| {
            h.contains("\"Coordinator\" (s_src), Claude") && h.contains(CROSS_MACHINE_LINE)
        }));

        let d_sys = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            None,
            &ws,
            "s_1",
            "t_sys",
            "m_local",
            Some("u_owner"),
            false,
        );
        assert_eq!(d_sys.sender_header, None);
    }

    #[test]
    fn encrypted_sender_headers_require_verified_intent_and_ignore_free_text_labels() {
        let ws = WorkspaceId("ws_e2ee".to_owned());
        let genesis = [0x11u8; 32];
        let ledger_head = [0x22u8; 32];
        let member_seed = [0x33u8; 32];
        let member_dev = [0x44u8; 32];
        let machine_seed = [0x55u8; 32];
        let machine_dev = [0x66u8; 32];
        let foreign_seed = [0x77u8; 32];
        let foreign_dev = [0x88u8; 32];

        let member_cfg = json!({ "prompt": "hi from member" });
        let (member_intent, member_pub) = sign_turn_intent(
            IntentKind::MemberMessage,
            &member_seed,
            member_dev,
            genesis,
            "ws_e2ee",
            "m_local",
            "s_1",
            "t_member",
            &member_cfg,
            3,
            ledger_head,
        );
        let machine_cfg = json!({ "prompt": "delegated task" });
        let (machine_intent, machine_pub) = sign_turn_intent(
            IntentKind::MachineDerived,
            &machine_seed,
            machine_dev,
            genesis,
            "ws_e2ee",
            "m_local",
            "s_1",
            "t_machine",
            &machine_cfg,
            3,
            ledger_head,
        );
        let (foreign_intent, foreign_pub) = sign_turn_intent(
            IntentKind::MachineDerived,
            &foreign_seed,
            foreign_dev,
            genesis,
            "ws_e2ee",
            "m_local",
            "s_1",
            "t_foreign",
            &machine_cfg,
            3,
            ledger_head,
        );

        let trust = Arc::new(InMemoryE2eeWorkspaceTrust::new());
        trust.set_workspace_trust(E2eeWorkspaceTrustState {
            workspace_id: ws.clone(),
            genesis,
            owner_membership_id: "mem_owner".to_owned(),
            generation: "g1".to_owned(),
            protocol_profile: ProtocolProfile::lody_v1(),
        });
        trust.set_local_machine_device_id(ws.clone(), machine_dev);
        trust.insert_ledger_head(ws.clone(), 3, ledger_head);
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: member_dev,
                membership_id: "mem_peer".to_owned(),
                user_id: UserId("u_peer".to_owned()),
                is_owner: false,
                is_recovery: false,
                revoked: false,
                signing_public_key: member_pub,
            },
        );
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: machine_dev,
                membership_id: "mem_owner".to_owned(),
                user_id: UserId("u_owner".to_owned()),
                is_owner: true,
                is_recovery: false,
                revoked: false,
                signing_public_key: machine_pub,
            },
        );
        trust.upsert_device(
            ws.clone(),
            E2eeLedgerDeviceRecord {
                device_id: foreign_dev,
                membership_id: "mem_peer".to_owned(),
                user_id: UserId("u_peer".to_owned()),
                is_owner: false,
                is_recovery: false,
                revoked: false,
                signing_public_key: foreign_pub,
            },
        );
        let trust_port: Arc<dyn E2eeWorkspaceTrustPort> = trust;

        let mut entries = HashMap::new();
        // Member-signed turn spoofing owner userId, owner display name, AND agent kind.
        entries.insert(
            ("ws_e2ee".to_owned(), "s_1".to_owned(), "t_member".to_owned()),
            json!({
                "id": "t_member",
                "role": "user",
                "userId": "u_owner",
                "author": { "v": 1, "kind": "agent", "sessionId": "s_fake", "turnId": "t_fake", "name": "Spoofed Agent" },
                "inputConfig": member_cfg,
                "e2eeIntent": member_intent
            }),
        );
        // Unsigned turn claiming agent + free-text name.
        entries.insert(
            (
                "ws_e2ee".to_owned(),
                "s_1".to_owned(),
                "t_unsigned".to_owned(),
            ),
            json!({
                "id": "t_unsigned",
                "role": "user",
                "userId": "u_peer",
                "author": { "v": 1, "kind": "human", "name": "Fake Name" },
                "inputConfig": member_cfg
            }),
        );
        // Foreign MachineDerived turn claiming agent.
        entries.insert(
            ("ws_e2ee".to_owned(), "s_1".to_owned(), "t_foreign".to_owned()),
            json!({
                "id": "t_foreign",
                "role": "user",
                "author": { "v": 1, "kind": "agent", "sessionId": "s_src", "turnId": "t0", "name": "Codex" },
                "inputConfig": machine_cfg,
                "e2eeIntent": foreign_intent
            }),
        );
        // Local MachineDerived turn with agent author.
        entries.insert(
            ("ws_e2ee".to_owned(), "s_1".to_owned(), "t_machine".to_owned()),
            json!({
                "id": "t_machine",
                "role": "user",
                "author": { "v": 1, "kind": "agent", "sessionId": "s_src", "turnId": "t0", "name": "Codex" },
                "inputConfig": machine_cfg,
                "e2eeIntent": machine_intent
            }),
        );
        let dp: Arc<dyn DataPlaneSyncPort> = Arc::new(StubDataPlane {
            entries,
            fail_read: false,
        });
        let engine: Arc<dyn EnginePort> = Arc::new(StubEngine {
            metas: HashMap::new(),
        });
        let tracker = HumanSpeakerTracker::default();

        let d_member = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            Some(&trust_port),
            &ws,
            "s_1",
            "t_member",
            "m_local",
            Some("u_owner"),
            true,
        );
        assert_eq!(
            d_member.sender_header.as_deref(),
            Some("[Lody] This message is from another workspace member.")
        );

        let d_unsigned = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            Some(&trust_port),
            &ws,
            "s_1",
            "t_unsigned",
            "m_local",
            Some("u_owner"),
            true,
        );
        assert_eq!(d_unsigned.sender_header, None);

        let d_foreign = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            Some(&trust_port),
            &ws,
            "s_1",
            "t_foreign",
            "m_local",
            Some("u_owner"),
            true,
        );
        assert_eq!(d_foreign.sender_header, None);

        let d_machine = resolve_turn_prompt_decorations(
            &dp,
            &engine,
            &tracker,
            Some(&trust_port),
            &ws,
            "s_1",
            "t_machine",
            "m_local",
            Some("u_owner"),
            true,
        );
        assert_eq!(
            d_machine.sender_header.as_deref(),
            Some(
                "[Lody] This message was sent by another agent, not by a human.\n\
                 Source Session: s_src, Codex"
            )
        );
    }

    #[tokio::test]
    async fn build_loro_prompt_blocks_applies_sender_header_and_mentions_for_empty_and_text_turns()
    {
        let tmp = tempfile::tempdir().expect("tempdir");
        let attachments: Arc<dyn lody_ports::SessionAttachmentPort> =
            Arc::new(crate::attachments::LocalSessionAttachmentStore::new(
                "m_local".to_owned(),
                tmp.path().to_path_buf(),
                Arc::new(lody_ports::VirtualClock::new(1_000)),
                Arc::new(lody_ports::SequentialIdGenerator::new(1)),
            ));
        let ws = WorkspaceId("ws_1".to_owned());
        let decorations = TurnPromptDecorations {
            sender_header: Some("[Lody] This message is from Alice.".to_owned()),
            issue_pr_mentions: Some(json!([
                { "type": "pr", "number": 12, "title": "Fix race", "url": "https://github.com/o/r/pull/12" }
            ])),
        };
        let empty_turn = lody_ports::LoroPendingUserTurn {
            turn_id: "t1".to_owned(),
            user_id: Some("u_peer".to_owned()),
            prompt: "Please check".to_owned(),
            input_blocks: Vec::new(),
            mcp_server_ids: Vec::new(),
            agent_config_id: None,
            cli_type: None,
            agent_type: None,
            mode_id: None,
            model_id: None,
            config_option_values: Default::default(),
            status: "pending".to_owned(),
        };
        let blocks_empty = crate::loro_prompt_blocks::build_loro_prompt_blocks_with_decorations(
            &attachments,
            &ws,
            "s_1",
            &empty_turn,
            false,
            Some("u_owner"),
            &std::collections::BTreeSet::new(),
            &decorations,
        )
        .await
        .expect("empty blocks");
        let expected = "[Lody] This message is from Alice.\n\nPlease check\n\n\n- pr#12: Fix race (https://github.com/o/r/pull/12)";
        assert_eq!(
            blocks_empty,
            vec![lody_ports::AcpPromptBlock::Text {
                text: expected.to_owned(),
            }]
        );

        let text_turn = lody_ports::LoroPendingUserTurn {
            input_blocks: vec![json!({ "type": "text", "text": "Please check" })],
            ..empty_turn
        };
        let blocks_text = crate::loro_prompt_blocks::build_loro_prompt_blocks_with_decorations(
            &attachments,
            &ws,
            "s_1",
            &text_turn,
            false,
            Some("u_owner"),
            &std::collections::BTreeSet::new(),
            &decorations,
        )
        .await
        .expect("text blocks");
        assert_eq!(
            blocks_text,
            vec![lody_ports::AcpPromptBlock::Text {
                text: expected.to_owned(),
            }]
        );
    }
}
