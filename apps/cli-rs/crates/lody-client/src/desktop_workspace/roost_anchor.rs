//! Bounded point-lookup anchor resolution for local plaintext Roost conversations.
//!
//! Resolves a message `businessId` (or local legacy synthetic `"assistant:<id>"`) directly
//! through `lody_mc_biz_v1` to the verified 32-char lowercase hex physical `TurnId` without
//! scanning from the tail page or falling back to a full-stream catch-up/replay.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use lody_mobile_projection::roost_history::{RoostIndexTurnInfo, inspect_roost_turn_for_index};
use lody_ports::{PortError, PortErrorKind, PortResult, SessionId, WorkspaceId};
use loro_repo_client::{ReadMode, RoostHandle};
use serde_json::Value;

use super::next::{
    authorize_local_plaintext_check, authorize_local_session, catch_up_local_bounded,
};
use super::{
    DesktopWindow, invalid_input, map_read_err, open_roost, validate_roost_session_id,
    validate_workspace_id,
};
use crate::owed_dispatch::next_hidden_suppressed;
use crate::roost_index_client::{
    CorruptIndex, McBizIndex, advance_next_index, read_biz_entries_batch, read_roost_event_cursor,
};
use crate::rpc::roost_write::{is_hex_bytes, load_roost_writer_identity};
use crate::session_sync_roost::{RoostReadError, fetch_roost_turns_batch};

const MAX_ANCHOR_ID_BYTES: usize = 512;
const ANCHOR_SUPP_BATCH: usize = 64;
const ANCHOR_MAX_SUPP_PROBES: usize = 512;
const ANCHOR_MAX_ATTEMPTS: usize = 3;
const LEGACY_ASSISTANT_PREFIX: &str = "assistant:";

fn validate_anchor_args(ws: &WorkspaceId, sid: &SessionId, id: &str) -> PortResult<()> {
    validate_workspace_id(&ws.0)?;
    validate_roost_session_id(&sid.0)?;
    if id.is_empty() || id.len() > MAX_ANCHOR_ID_BYTES || id.contains('\0') || id.trim() != id {
        return Err(invalid_input("invalid next roost anchor id"));
    }
    Ok(())
}

fn is_corrupt_index(err: &RoostReadError) -> bool {
    matches!(err, RoostReadError::Port(e) if e.source.as_deref().is_some_and(|s| s.is::<CorruptIndex>()))
}

fn synthetic_legacy_base(id: &str) -> Option<&str> {
    let base = id.strip_prefix(LEGACY_ASSISTANT_PREFIX)?;
    (!base.is_empty()).then_some(base)
}

/// Returns `true` when `content` represents a local legacy compact record that projects a
/// synthetic `"assistant:<id>"` row (matching `lody-app-server/src/next/message.rs`):
/// no `lodyHistory` envelope, no string `role`, and at least one non-empty trimmed
/// `assistantBlocks` item with `kind == "text"`.
fn is_legacy_compact_assistant(content: &Value) -> bool {
    if content.get("lodyHistory").is_some() {
        return false;
    }
    let entry = content.get("rawEntry").unwrap_or(content);
    let Some(obj) = entry.as_object() else {
        return false;
    };
    if obj.get("role").and_then(Value::as_str).is_some() {
        return false;
    }
    obj.get("assistantBlocks")
        .and_then(Value::as_array)
        .is_some_and(|blocks| {
            blocks.iter().any(|block| {
                block.get("kind").and_then(Value::as_str) == Some("text")
                    && block
                        .get("text")
                        .and_then(Value::as_str)
                        .is_some_and(|text| !text.trim().is_empty())
            })
        })
}

async fn pick_live_primary(
    roost: &RoostHandle,
    group: &McBizIndex,
    local_owner_hex: Option<&str>,
) -> PortResult<String> {
    let superseded: HashSet<String> = group
        .superseded_turn_ids
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let mut candidates: Vec<String> = group
        .primary_turn_ids
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .filter(|tid| !superseded.contains(tid))
        .collect();
    candidates.sort();
    candidates.dedup();
    if candidates.is_empty() {
        return Err(PortError::new(
            PortErrorKind::NotFound,
            "next_roost_anchor_not_found",
        ));
    }

    let mut probed = 0usize;
    let mut end = candidates.len();
    while end > 0 {
        let remaining = ANCHOR_MAX_SUPP_PROBES.saturating_sub(probed);
        if remaining == 0 {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "next_roost_anchor_unconfirmed",
            ));
        }
        let batch_len = end.min(ANCHOR_SUPP_BATCH).min(remaining);
        let start = end.saturating_sub(batch_len);
        let batch: Vec<String> = candidates
            .get(start..end)
            .unwrap_or(&[])
            .iter()
            .rev()
            .cloned()
            .collect();
        let suppressed = next_hidden_suppressed(roost, &batch, &HashMap::new(), local_owner_hex)
            .await
            .map_err(map_read_err)?;
        probed = probed.saturating_add(batch.len());
        if let Some(winner) = batch.into_iter().find(|tid| !suppressed.contains(tid)) {
            if !is_hex_bytes(&winner, 16) {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "next_roost_anchor_unconfirmed",
                ));
            }
            return Ok(winner);
        }
        end = start;
    }

    Err(PortError::new(
        PortErrorKind::NotFound,
        "next_roost_anchor_not_found",
    ))
}

async fn resolve_anchor_point_lookup(
    roost: &RoostHandle,
    id: &str,
    local_owner_hex: Option<&str>,
) -> PortResult<String> {
    let legacy_base = synthetic_legacy_base(id);
    let mut query_ids = Vec::with_capacity(2);
    query_ids.push(id.to_owned());
    if let Some(base) = legacy_base {
        query_ids.push(base.to_owned());
    }

    let mut biz_map = match read_biz_entries_batch(roost, &query_ids).await {
        Ok(map) => map,
        Err(err) if is_corrupt_index(&err) => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "next_roost_index_corrupt",
            ));
        }
        Err(err) => return Err(map_read_err(err)),
    };

    // Prefer an exact `businessId` entry even when all of its candidates are hidden,
    // so a deleted `"assistant:<id>"` message never aliases onto a legacy compact row.
    let (expected_biz, group, synthetic_legacy) = match biz_map.remove(id) {
        Some(group) if !group.primary_turn_ids.is_empty() => (id, group, false),
        _ => match legacy_base.and_then(|base| biz_map.remove(base).map(|g| (base, g))) {
            Some((base, group)) if !group.primary_turn_ids.is_empty() => (base, group, true),
            _ => {
                return Err(PortError::new(
                    PortErrorKind::NotFound,
                    "next_roost_anchor_not_found",
                ));
            }
        },
    };

    let winner = pick_live_primary(roost, &group, local_owner_hex).await?;
    let mut turns = fetch_roost_turns_batch(roost, vec![winner.clone()], ReadMode::LocalOnly)
        .await
        .map_err(map_read_err)?;
    let Some(turn) = turns.remove(&winner) else {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "next_roost_anchor_unconfirmed",
        ));
    };

    let verified = matches!(
        inspect_roost_turn_for_index(&turn, false),
        RoostIndexTurnInfo::Primary {
            business_id: Some(ref biz),
            ..
        } if biz == expected_biz
    ) && (!synthetic_legacy || is_legacy_compact_assistant(&turn.content));
    if !verified {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "next_roost_anchor_unconfirmed",
        ));
    }

    Ok(winner)
}

impl DesktopWindow {
    /// Resolves a message `businessId` (or local legacy synthetic `"assistant:<id>"`) to its
    /// verified 32-char lowercase hex physical `TurnId` using a bounded `lody_mc_biz_v1` point
    /// lookup. Never scans from the tail page or triggers a full-stream catch-up/replay.
    pub async fn next_roost_anchor(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        id: &str,
    ) -> PortResult<String> {
        self.next_roost_anchor_inner(ws, sid, id, false).await
    }

    /// Variant for explicit search/locate jumps: if the derived `lody_mc_biz_v1` index is
    /// uninitialized or behind, advances it via the same bounded `catch_up_local_bounded` step
    /// as non-tail paging so jumping to an older hit on a cold session succeeds.
    pub async fn next_roost_anchor_for_locate(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        id: &str,
    ) -> PortResult<String> {
        self.next_roost_anchor_inner(ws, sid, id, true).await
    }

    async fn next_roost_anchor_inner(
        self: &Arc<Self>,
        ws: &WorkspaceId,
        sid: &SessionId,
        id: &str,
        allow_catch_up: bool,
    ) -> PortResult<String> {
        validate_anchor_args(ws, sid, id)?;
        let session = authorize_local_session(self, ws, sid).await?;
        let open = open_roost(self, &session).await?;
        let mut attempted_repair = false;

        for _attempt in 0..ANCHOR_MAX_ATTEMPTS {
            let rev_before = read_roost_event_cursor(&open.roost)
                .await
                .map_err(map_read_err)?;
            let ready = match advance_next_index(&open.roost, rev_before).await {
                Ok(ready) => ready,
                Err(err) if allow_catch_up && is_corrupt_index(&err) && !attempted_repair => false,
                Err(err) if is_corrupt_index(&err) => {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "next_roost_index_corrupt",
                    ));
                }
                Err(err) => return Err(map_read_err(err)),
            };
            if !ready {
                if !allow_catch_up {
                    return Err(PortError::new(
                        PortErrorKind::Unavailable,
                        "next_roost_index_not_ready",
                    ));
                }
                catch_up_local_bounded(self, &open, ws, sid, rev_before, &mut attempted_repair)
                    .await
                    .map_err(map_read_err)?;
            }

            let local_owner_hex = load_roost_writer_identity(self.runtime())
                .await
                .ok()
                .map(|(_, hex)| hex);
            let anchor =
                resolve_anchor_point_lookup(&open.roost, id, local_owner_hex.as_deref()).await?;
            authorize_local_plaintext_check(self, ws, sid).await?;
            let rev_after = read_roost_event_cursor(&open.roost)
                .await
                .map_err(map_read_err)?;
            if rev_after == rev_before {
                return Ok(anchor);
            }
        }

        Err(PortError::new(
            PortErrorKind::Conflict,
            "next_roost_revision_changed",
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;
    use loro_repo_client::NamespaceConfig;
    use loro_repo_client::loro_repo_types::{
        ClientRequest, RoostQuery, RpcResult, ServerMessage, TxId,
    };
    use parking_lot::Mutex;
    use serde_json::{Value, json};
    use sha2::{Digest, Sha256};

    use super::*;
    use crate::desktop_workspace::test_support::spawn_duplex_repo_server;
    use crate::roost_index_client::{
        MC_IDX_BIZ_TABLE, MC_IDX_META_TABLE, MC_IDX_SUPP_TABLE, McBizIndex, McIndexMeta,
    };

    fn hex_tid(n: u32) -> String {
        format!("{n:032x}")
    }

    fn biz_key(biz: &str) -> Vec<u8> {
        let mut h = Sha256::new();
        h.update(biz.as_bytes());
        h.finalize().to_vec()
    }

    fn primary_user_turn(tid: &str, owner: &str, biz: &str, text: &str) -> Value {
        json!({
            "turn_id": tid,
            "owner": owner,
            "parents": [],
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "lodyHistory": {
                    "version": "1",
                    "kind": "message",
                    "businessId": biz,
                    "segmentId": "primary"
                },
                "content": {
                    "id": biz,
                    "role": "user",
                    "status": "handled",
                    "timestamp": "2026-01-01T00:00:00.000Z",
                    "items": [{ "type": "text", "text": text }]
                }
            }
        })
    }

    fn legacy_compact_turn(
        tid: &str,
        owner: &str,
        biz: &str,
        assistant_text: Option<&str>,
    ) -> Value {
        let blocks = match assistant_text {
            Some(text) => json!([{ "kind": "text", "text": text }]),
            None => json!([{ "kind": "tool_call", "name": "bash" }]),
        };
        json!({
            "turn_id": tid,
            "owner": owner,
            "parents": [],
            "next_seq": 1,
            "sealed": true,
            "body_verified": true,
            "hash_verified": true,
            "content": {
                "id": biz,
                "lodyTurnId": biz,
                "authorUserId": "user-1",
                "userPrompt": "hi",
                "assistantBlocks": blocks,
                "outcome": "finished"
            }
        })
    }

    #[derive(Default)]
    struct MockAnchorStore {
        turns: Vec<Value>,
        index: BTreeMap<(String, Vec<u8>), Vec<u8>>,
        forbidden_scans: AtomicUsize,
    }

    impl MockAnchorStore {
        fn set_meta(&mut self, cursor: u64) {
            let meta = McIndexMeta {
                version: 2,
                encrypted: false,
                event_cursor: cursor,
                rebuilding: false,
                generation: 9,
            };
            self.index.insert(
                (MC_IDX_META_TABLE.to_string(), b"state".to_vec()),
                serde_json::to_vec(&meta).expect("encode meta"),
            );
        }

        fn set_biz(&mut self, biz: &str, primary_turn_ids: Vec<String>, superseded: Vec<String>) {
            let rec = McBizIndex {
                business_id: biz.to_string(),
                primary_turn_ids,
                superseded_turn_ids: superseded,
                used_segments: Vec::new(),
            };
            self.index.insert(
                (MC_IDX_BIZ_TABLE.to_string(), biz_key(biz)),
                serde_json::to_vec(&rec).expect("encode biz"),
            );
        }

        fn suppress(&mut self, tid: &str) {
            self.index.insert(
                (
                    MC_IDX_SUPP_TABLE.to_string(),
                    format!("supp:{}", tid.to_ascii_lowercase()).into_bytes(),
                ),
                b"1".to_vec(),
            );
        }
    }

    fn spawn_anchor_roost(
        store: Arc<Mutex<MockAnchorStore>>,
    ) -> (RoostHandle, tokio::task::JoinHandle<()>) {
        let srv = spawn_duplex_repo_server(256 * 1024, move |env, out_tx| {
            let reply = match env.request {
                ClientRequest::RoostRead { query, .. } => {
                    let st = store.lock();
                    match query {
                        RoostQuery::Changes => ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({ "data": { "cursor": "0" } }))
                                    .expect("changes"),
                            },
                        },
                        RoostQuery::IndexRead { keys } => {
                            let values_b64: Vec<Value> = keys
                                .iter()
                                .map(|k| {
                                    let raw_k = STANDARD.decode(&k.key_b64).unwrap_or_default();
                                    match st.index.get(&(k.table.clone(), raw_k)) {
                                        Some(v) => Value::String(STANDARD.encode(v)),
                                        None => Value::Null,
                                    }
                                })
                                .collect();
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(
                                        json!({ "data": { "values_b64": values_b64 } }),
                                    )
                                    .expect("index_read"),
                                },
                            }
                        }
                        RoostQuery::Turns { turn_ids } => {
                            let turns: Vec<Value> = turn_ids
                                .iter()
                                .filter_map(|id| {
                                    st.turns
                                        .iter()
                                        .find(|t| t["turn_id"].as_str() == Some(id.as_str()))
                                        .map(|t| json!({ "status": "found", "turn": t }))
                                })
                                .collect();
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(
                                        json!({ "data": { "turns": turns } }),
                                    )
                                    .expect("turns"),
                                },
                            }
                        }
                        RoostQuery::Headers { .. }
                        | RoostQuery::IndexScan { .. }
                        | RoostQuery::Events { .. } => {
                            st.forbidden_scans.fetch_add(1, Ordering::SeqCst);
                            ServerMessage::Ok {
                                req_id: env.req_id,
                                data: RpcResult::DocSnapshot {
                                    tx_id: TxId(1),
                                    room_tx_id: TxId(1),
                                    value: serde_json::from_value(json!({ "data": {} }))
                                        .expect("scan"),
                                },
                            }
                        }
                        _ => ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::DocSnapshot {
                                tx_id: TxId(1),
                                room_tx_id: TxId(1),
                                value: serde_json::from_value(json!({ "data": {} }))
                                    .expect("other"),
                            },
                        },
                    }
                }
                _ => ServerMessage::Ok {
                    req_id: env.req_id,
                    data: RpcResult::Ack {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        receiving_held: false,
                    },
                },
            };
            drop(out_tx.send(reply));
        });
        let ns = srv
            .repo_client
            .namespace("lw_anchor", NamespaceConfig::default());
        (ns.roost("lw_anchor:sh:s1"), srv.server_task)
    }

    #[test]
    fn validate_and_legacy_helpers_enforce_bounds() {
        let ws = WorkspaceId("lw_test".to_string());
        let sid = SessionId("s-1".to_string());
        assert!(validate_anchor_args(&ws, &sid, "biz-1").is_ok());
        assert!(validate_anchor_args(&ws, &sid, "assistant:cmp-1").is_ok());
        assert!(validate_anchor_args(&ws, &sid, "").is_err());
        assert!(validate_anchor_args(&ws, &sid, " lead").is_err());
        assert!(validate_anchor_args(&ws, &sid, "a\0b").is_err());
        assert!(validate_anchor_args(&ws, &sid, &"x".repeat(MAX_ANCHOR_ID_BYTES + 1)).is_err());
        assert_eq!(synthetic_legacy_base("assistant:cmp-1"), Some("cmp-1"));
        assert_eq!(synthetic_legacy_base("assistant:"), None);
        assert_eq!(synthetic_legacy_base("cmp-1"), None);

        let owner = "a".repeat(64);
        assert!(is_legacy_compact_assistant(
            &legacy_compact_turn(&hex_tid(1), &owner, "cmp-1", Some("ok"))["content"]
        ));
        assert!(!is_legacy_compact_assistant(
            &legacy_compact_turn(&hex_tid(1), &owner, "cmp-1", None)["content"]
        ));
        assert!(!is_legacy_compact_assistant(
            &primary_user_turn(&hex_tid(1), &owner, "u-1", "hi")["content"]
        ));
    }

    #[tokio::test]
    async fn point_lookup_picks_live_winner_handles_legacy_and_bounds_probes() {
        let owner = "a".repeat(64);
        let store = Arc::new(Mutex::new(MockAnchorStore::default()));
        let (roost, task) = spawn_anchor_roost(Arc::clone(&store));

        // 1. Multiple candidates: newest superseded, middle suppressed, oldest wins.
        let (t1, t2, t3) = (hex_tid(1), hex_tid(2), hex_tid(3));
        {
            let mut st = store.lock();
            st.set_meta(0);
            st.turns.push(primary_user_turn(&t1, &owner, "dup", "live"));
            st.turns
                .push(primary_user_turn(&t2, &owner, "dup", "hidden"));
            st.turns.push(primary_user_turn(&t3, &owner, "dup", "dead"));
            st.set_biz("dup", vec![t1.clone(), t2.clone(), t3.clone()], vec![t3]);
            st.suppress(&t2);
        }
        assert_eq!(
            resolve_anchor_point_lookup(&roost, "dup", None)
                .await
                .expect("dup winner"),
            t1
        );

        // 2. Legacy compact synthetic assistant resolves; standard user does not alias.
        let t_cmp = hex_tid(10);
        let t_user = hex_tid(11);
        {
            let mut st = store.lock();
            st.turns
                .push(legacy_compact_turn(&t_cmp, &owner, "cmp-1", Some("reply")));
            st.set_biz("cmp-1", vec![t_cmp.clone()], Vec::new());
            st.turns
                .push(primary_user_turn(&t_user, &owner, "plain-u", "not legacy"));
            st.set_biz("plain-u", vec![t_user], Vec::new());
        }
        assert_eq!(
            resolve_anchor_point_lookup(&roost, "assistant:cmp-1", None)
                .await
                .expect("legacy synthetic assistant"),
            t_cmp
        );
        assert_eq!(
            resolve_anchor_point_lookup(&roost, "assistant:plain-u", None)
                .await
                .expect_err("must not alias standard user")
                .kind,
            PortErrorKind::Unavailable
        );

        // 3. Exact deleted `"assistant:cmp-1"` entry must not fall through to `"cmp-1"`.
        let t_exact = hex_tid(12);
        {
            let mut st = store.lock();
            st.set_biz("assistant:cmp-1", vec![t_exact.clone()], vec![t_exact]);
        }
        assert_eq!(
            resolve_anchor_point_lookup(&roost, "assistant:cmp-1", None)
                .await
                .expect_err("deleted exact entry must not fall back")
                .kind,
            PortErrorKind::NotFound
        );

        // 4. More than 512 suppressed candidates fails closed without scanning.
        let many: Vec<String> = (1000..1520u32).map(hex_tid).collect();
        {
            let mut st = store.lock();
            for tid in &many {
                st.suppress(tid);
            }
            st.set_biz("many-supp", many, Vec::new());
        }
        assert_eq!(
            resolve_anchor_point_lookup(&roost, "many-supp", None)
                .await
                .expect_err("probe cap")
                .kind,
            PortErrorKind::Unavailable
        );

        // 5. Corrupt biz entry fails closed without scan or reset.
        {
            let mut st = store.lock();
            st.index.insert(
                (MC_IDX_BIZ_TABLE.to_string(), biz_key("bad-biz")),
                b"{corrupt".to_vec(),
            );
        }
        assert_eq!(
            resolve_anchor_point_lookup(&roost, "bad-biz", None)
                .await
                .expect_err("corrupt biz")
                .kind,
            PortErrorKind::Unavailable
        );

        assert_eq!(
            store.lock().forbidden_scans.load(Ordering::SeqCst),
            0,
            "anchor resolution must never scan headers, events, or index tables"
        );
        task.abort();
    }
}
