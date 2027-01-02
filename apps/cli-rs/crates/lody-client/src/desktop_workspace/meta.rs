//! Workspace Meta: availability, the catalog observation and metadata commands.

use super::docs::is_native_session_doc_id;
use super::{
    DesktopChannel, DesktopWindow, ObservationId, elapsed_ms, params, unsupported, validate_id,
};
use crate::e2ee::VerifiedNamespaceEncryption;
use crate::error::map_client_err;
use crate::rooms::{SESSION_DOC_PREFIX, json_from_wire_value, wire_value_from_json};
use crate::runtime::LodyClientRuntime;
use lody_ports::{ClockPort, DataPlaneRoom, PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_client::loro_repo_types::repo_meta::RepoMetaSnapshot;
use loro_repo_client::loro_repo_types::{
    ClientRequest, FlockKey, FlockOp, FlockPageCursor, FlockReadBudget, FlockReadSelector,
    FlockScanQuery, FlockStateEntry, RepoError, RoomKey, RpcResult, TxId, UpdateOrigin, WireValue,
};
use loro_repo_client::{ClientError, ConnectionState, Namespace, Observed, ReadMode, RepoClient};
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Map, Number, Value, json};
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::ops::Bound;
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;
use tokio::sync::{Notify, watch};
use tokio_util::sync::CancellationToken;

const MAX_META_SUBSCRIBER_PENDING_DELTAS: usize = 256;

const READ_BUDGET: FlockReadBudget = FlockReadBudget {
    max_rows: 4096,
    max_bytes: 1024 * 1024,
};
const MAX_CONFLICT_RETRIES: usize = 4;
const MAX_LEGACY_META_SCAN_ATTEMPTS: usize = 16;
const DOC_BODY_PREFIXES: [&str; 3] = ["m", "f", "ld"];
const MAX_PATCH_FIELDS: usize = 256;
const MAX_PATCH_KEY_LEN: usize = 256;
const MAX_NEXT_LOG_IDS: usize = 4096;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WorkspaceParams {
    workspace_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OpenParams {
    workspace_id: String,
    observation_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CommitParams {
    workspace_id: String,
    command: MetaCommand,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
enum MetaCommand {
    UpsertDoc {
        #[serde(rename = "docId")]
        doc_id: String,
        patch: Map<String, Value>,
        /// Fields to remove. JSON has no `undefined`, so the page names them.
        #[serde(default)]
        clear: Vec<String>,
    },
    EnsureDoc {
        #[serde(rename = "docId")]
        doc_id: String,
    },
    DeleteDoc {
        #[serde(rename = "docId")]
        doc_id: String,
    },
    RestoreDoc {
        #[serde(rename = "docId")]
        doc_id: String,
    },
    PurgeDoc {
        #[serde(rename = "docId")]
        doc_id: String,
    },
    EnsureFlock {
        #[serde(rename = "flockDocId")]
        flock_doc_id: String,
        #[serde(rename = "expiresAtMs")]
        expires_at_ms: Option<f64>,
    },
    DeleteFlock {
        #[serde(rename = "flockDocId")]
        flock_doc_id: String,
    },
    RestoreFlock {
        #[serde(rename = "flockDocId")]
        flock_doc_id: String,
    },
    PurgeFlock {
        #[serde(rename = "flockDocId")]
        flock_doc_id: String,
    },
}

impl MetaCommand {
    fn validate(&self) -> PortResult<()> {
        match self {
            Self::UpsertDoc {
                doc_id,
                patch,
                clear,
            } => {
                validate_id(doc_id, "docId")?;
                if patch.len() + clear.len() > MAX_PATCH_FIELDS {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "meta patch has too many fields",
                    ));
                }
                for key in patch.keys().chain(clear) {
                    if key.len() > MAX_PATCH_KEY_LEN {
                        return Err(PortError::new(
                            PortErrorKind::InvalidInput,
                            "meta patch key too long",
                        ));
                    }
                }
                Ok(())
            }
            Self::EnsureDoc { doc_id }
            | Self::DeleteDoc { doc_id }
            | Self::RestoreDoc { doc_id }
            | Self::PurgeDoc { doc_id } => validate_id(doc_id, "docId"),
            Self::EnsureFlock {
                flock_doc_id,
                expires_at_ms,
            } => {
                validate_id(flock_doc_id, "flockDocId")?;
                if let Some(ms) = expires_at_ms
                    && (!ms.is_finite() || *ms < 0.0)
                {
                    return Err(PortError::new(
                        PortErrorKind::InvalidInput,
                        "invalid expiresAtMs",
                    ));
                }
                Ok(())
            }
            Self::DeleteFlock { flock_doc_id }
            | Self::RestoreFlock { flock_doc_id }
            | Self::PurgeFlock { flock_doc_id } => validate_id(flock_doc_id, "flockDocId"),
        }
    }

    fn selectors(&self) -> PortResult<Vec<FlockReadSelector>> {
        match self {
            Self::EnsureFlock { flock_doc_id, .. }
            | Self::DeleteFlock { flock_doc_id }
            | Self::RestoreFlock { flock_doc_id }
            | Self::PurgeFlock { flock_doc_id } => Ok(vec![
                FlockReadSelector::Key {
                    key: flock_key(&["ef", flock_doc_id])?,
                },
                FlockReadSelector::Key {
                    key: flock_key(&["efx", flock_doc_id])?,
                },
            ]),
            Self::PurgeDoc { doc_id } => {
                let mut out = vec![
                    FlockReadSelector::Key {
                        key: flock_key(&["e", doc_id])?,
                    },
                    FlockReadSelector::Key {
                        key: flock_key(&["ts", doc_id])?,
                    },
                ];
                for prefix in DOC_BODY_PREFIXES {
                    out.push(FlockReadSelector::Prefix {
                        prefix: flock_key(&[prefix, doc_id])?,
                    });
                }
                Ok(out)
            }
            Self::UpsertDoc {
                doc_id,
                patch,
                clear,
            } => {
                let mut out = Vec::with_capacity(1 + patch.len() + clear.len());
                out.push(FlockReadSelector::Key {
                    key: flock_key(&["e", doc_id])?,
                });
                for field in patch.keys().chain(clear) {
                    out.push(FlockReadSelector::Key {
                        key: flock_key(&["m", doc_id, field])?,
                    });
                }
                Ok(out)
            }
            Self::EnsureDoc { doc_id }
            | Self::DeleteDoc { doc_id }
            | Self::RestoreDoc { doc_id } => Ok(vec![FlockReadSelector::Key {
                key: flock_key(&["e", doc_id])?,
            }]),
        }
    }

    fn ops_for(&self, results: &[Vec<FlockStateEntry>]) -> PortResult<Vec<FlockOp>> {
        let first = results.first().and_then(|rows| live_row(rows));
        let exists = first.and_then(|row| row.value.0.as_bool());
        let known = exists.is_some();

        match self {
            Self::EnsureDoc { doc_id } => {
                if known {
                    Ok(Vec::new())
                } else {
                    Ok(vec![put_bool(&["e", doc_id], true)?])
                }
            }
            Self::DeleteDoc { doc_id } => {
                if exists == Some(false) {
                    Ok(Vec::new())
                } else {
                    Ok(vec![put_bool(&["e", doc_id], false)?])
                }
            }
            Self::RestoreDoc { doc_id } => {
                if exists == Some(false) {
                    Ok(vec![put_bool(&["e", doc_id], true)?])
                } else {
                    Ok(Vec::new())
                }
            }
            Self::PurgeDoc { .. } | Self::PurgeFlock { .. } => Ok(results
                .iter()
                .flat_map(|rows| rows.iter())
                .filter(|row| !row.deleted)
                .map(|row| FlockOp::Delete {
                    key: row.key.clone(),
                })
                .collect()),
            Self::UpsertDoc { doc_id, patch, .. } => {
                let mut ops = Vec::new();
                if !known {
                    ops.push(put_bool(&["e", doc_id], true)?);
                }
                for (index, (field, value)) in patch.iter().enumerate() {
                    let current = results.get(index + 1).and_then(|rows| live_row(rows));
                    let current_json = current
                        .map(|row| json_from_wire_value(row.value.clone()))
                        .transpose()?;
                    if current_json.as_ref() != Some(value) {
                        ops.push(FlockOp::Put {
                            key: flock_key(&["m", doc_id, field])?,
                            value: wire_value_from_json(value)?,
                        });
                    }
                }
                let cleared = results.iter().skip(1 + patch.len());
                ops.extend(
                    cleared
                        .filter_map(|rows| live_row(rows))
                        .map(|row| FlockOp::Delete {
                            key: row.key.clone(),
                        }),
                );
                Ok(ops)
            }
            Self::EnsureFlock {
                flock_doc_id,
                expires_at_ms,
            } => {
                let mut ops = Vec::new();
                if !known {
                    ops.push(put_bool(&["ef", flock_doc_id], true)?);
                }
                if let Some(next) = expires_at_ms
                    && next.is_finite()
                    && *next >= 0.0
                {
                    let current_expiry = results
                        .get(1)
                        .and_then(|rows| live_row(rows))
                        .and_then(|row| wire_nonneg_f64(&row.value));
                    if !current_expiry.is_some_and(|cur| cur >= *next) {
                        let num = f64_to_json_value(*next)?;
                        ops.push(FlockOp::Put {
                            key: flock_key(&["efx", flock_doc_id])?,
                            value: wire_value_from_json(&num)?,
                        });
                    }
                }
                Ok(ops)
            }
            Self::DeleteFlock { flock_doc_id } => {
                if exists == Some(false) {
                    Ok(Vec::new())
                } else {
                    Ok(vec![put_bool(&["ef", flock_doc_id], false)?])
                }
            }
            Self::RestoreFlock { flock_doc_id } => {
                if exists == Some(false) {
                    Ok(vec![put_bool(&["ef", flock_doc_id], true)?])
                } else {
                    Ok(Vec::new())
                }
            }
        }
    }

    fn deleted_session_doc_id(&self) -> Option<&str> {
        match self {
            Self::DeleteDoc { doc_id } | Self::PurgeDoc { doc_id }
                if is_native_session_doc_id(doc_id) =>
            {
                Some(doc_id.as_str())
            }
            _ => None,
        }
    }
}

pub(super) async fn execute(
    window: &Arc<DesktopWindow>,
    action: &str,
    payload: Value,
) -> PortResult<Value> {
    match action {
        "available" => available(window, payload).await,
        "ownsTodayPages" => owns_today_pages(window, payload).await,
        "roostSupported" => roost_supported(window, payload).await,
        "open" => open(window, payload).await,
        "commit" => commit(window, payload).await,
        _ => Err(unsupported(action)),
    }
}

/// Opens the workspace on the shared engine. A failure is an error, never `false`: that would make
/// the page fall back to its own copy.
async fn available(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: WorkspaceParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let ws = WorkspaceId(input.workspace_id);
    window
        .runtime()
        .ensure_workspace_connected(&ws, None)
        .await?;
    Ok(json!(true))
}

async fn owns_today_pages(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: WorkspaceParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    let info = window
        .runtime()
        .cached_engine_info()
        .await
        .map_err(map_client_err)?;
    Ok(json!(info.capabilities.iter().any(|c| c == "route_tail")))
}

async fn roost_supported(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: WorkspaceParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    match window.runtime().cached_engine_info().await {
        Ok(info) => {
            let has_v04 = info.capabilities.iter().any(|c| c == "roost_v04");
            let has_sync = info.capabilities.iter().any(|c| c == "roost_sync");
            Ok(json!(has_v04 && has_sync))
        }
        Err(ClientError::Rpc(RepoError::Unsupported(_))) => Ok(json!(false)),
        Err(err) => Err(map_client_err(err)),
    }
}

async fn open(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: OpenParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    let obs_id = ObservationId::parse_uuid(&input.observation_id)?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    open_inner(window, ws, obs_id).await
}

async fn open_inner(
    window: &Arc<DesktopWindow>,
    ws: WorkspaceId,
    obs_id: ObservationId,
) -> PortResult<Value> {
    let clock = window.runtime().clock();
    let start_ms = clock.now_epoch_ms().as_i64();
    let guard = window.register_observation(obs_id.clone())?;
    let cancel = guard.token().clone();
    let shared = acquire_shared_meta(window.runtime(), &ws).await?;
    let acquire_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64());
    let wait_start_ms = clock.now_epoch_ms().as_i64();
    tokio::select! {
        biased;
        () = cancel.cancelled() => {
            return Err(PortError::new(
                PortErrorKind::Unavailable,
                "desktop window closed",
            ));
        }
        res = shared.wait_ready() => res?,
    }
    if cancel.is_cancelled() {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "desktop window closed",
        ));
    }

    let wait_ready_ms = elapsed_ms(wait_start_ms, clock.now_epoch_ms().as_i64());
    let (sub_id, snapshot, rx) = shared.subscribe();
    let docs_count = snapshot
        .get("docs")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let flocks_count = snapshot
        .get("flockDocs")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let revision = snapshot
        .get("revision")
        .and_then(Value::as_u64)
        .unwrap_or(0);
    lody_telemetry::tracing::debug!(
        workspace_id = %ws.0,
        obs_id = %obs_id.as_str(),
        acquire_ms,
        wait_ready_ms,
        duration_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64()),
        docs_count,
        flocks_count,
        revision,
        "desktop meta opened"
    );
    let window_for_task = Arc::clone(window);
    // Release may cancel the observation before its future is first polled.
    // Dropping even an unpolled future must unregister this subscriber.
    let subscriber = SubscriberGuard { shared, sub_id };

    window.spawn_observation(guard, async move {
        let _guard = subscriber;
        while let Some(update) = rx.recv(&_guard.shared).await {
            let mut event = Map::new();
            event.insert("update".to_owned(), Arc::unwrap_or_clone(update));
            window_for_task.push(DesktopChannel::Update, obs_id.as_str(), event);
        }
    });

    Ok(snapshot)
}

async fn commit(window: &Arc<DesktopWindow>, payload: Value) -> PortResult<Value> {
    let input: CommitParams = params(payload)?;
    validate_id(&input.workspace_id, "workspaceId")?;
    input.command.validate()?;
    let ws = WorkspaceId(input.workspace_id);
    window.require_attached(&ws)?;
    window.authorize_workspace_write(&ws).await?;
    let reply = commit_inner(window.runtime(), &ws, input.command).await?;
    window.edited(&ws, DataPlaneRoom::Meta);
    Ok(reply)
}

async fn commit_inner(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
    command: MetaCommand,
) -> PortResult<Value> {
    let ns = match runtime.open_namespace(ws).await {
        Ok(ns) => ns,
        Err(err) => return Ok(not_committed(&err.message)),
    };
    let writer = match resolve_writer(runtime, ws) {
        Ok(writer) => writer,
        Err(err) => return Ok(not_committed(&err.message)),
    };
    // Ensure the Meta room exists before reading/writing.
    if let Err(err) = ns.meta().read(ReadMode::LocalOnly).await {
        return Ok(not_committed(&err.to_string()));
    }

    let selectors = command.selectors()?;
    let base_selector_len = selectors.len();
    let shared = existing_shared_meta(runtime, ws);
    let gated_session_doc = command
        .deleted_session_doc_id()
        .filter(|_| !runtime.is_local_only_workspace(ws))
        .map(ToOwned::to_owned);

    // Deleting an already-deleted conversation is a no-op and must succeed without network calls
    // or permission refusal (e.g. legacy backlog replay of an already-deleted session).
    if matches!(command, MetaCommand::DeleteDoc { .. })
        && let Some(ref doc_id) = gated_session_doc
    {
        let (e_slots, _) = crate::rpc::session_delete::read_meta_selectors(
            runtime,
            ws,
            vec![FlockReadSelector::Key {
                key: flock_key(&["e", doc_id])?,
            }],
        )
        .await?;
        let already_deleted = e_slots
            .first()
            .and_then(|rows| live_row(rows))
            .and_then(|row| row.value.0.as_bool())
            == Some(false);
        if already_deleted {
            let revision = shared.as_ref().map_or(0, |s| s.current_revision());
            return Ok(json!({ "outcome": "committed", "revision": revision }));
        }
    }

    // Fetch all remote role and visibility facts ONCE before entering the row-conditioned loop.
    let auth_snapshot = if let Some(ref doc_id) = gated_session_doc {
        let session_id = doc_id
            .strip_prefix("session-")
            .unwrap_or(doc_id.as_str())
            .to_owned();
        let (machine_ids_hint, machines_in_meta_hint) =
            crate::rpc::session_delete::collect_local_machine_hints(
                runtime,
                ws,
                std::slice::from_ref(&session_id),
            )
            .await?;
        Some(
            crate::rpc::session_delete::fetch_session_delete_auth_snapshot(
                runtime,
                ws,
                &machine_ids_hint,
                &machines_in_meta_hint,
            )
            .await?,
        )
    } else {
        None
    };

    let clock = runtime.clock();
    let start_ms = clock.now_epoch_ms().as_i64();
    for attempt in 0..MAX_CONFLICT_RETRIES {
        let mut loop_selectors = selectors.clone();
        let mut parent_id_for_check: Option<String> = None;
        if let Some(ref doc_id) = gated_session_doc {
            let (probe_parent, _) = crate::rpc::session_delete::read_meta_selectors(
                runtime,
                ws,
                vec![
                    FlockReadSelector::Key {
                        key: flock_key(&["m", doc_id, "parentSessionId"])?,
                    },
                    FlockReadSelector::Key {
                        key: flock_key(&["m", doc_id])?,
                    },
                ],
            )
            .await?;
            let (Some(p0), Some(p1)) = (probe_parent.first(), probe_parent.get(1)) else {
                return Ok(not_committed("missing parent meta selector slots"));
            };
            parent_id_for_check = slot_or_legacy_field(p0, p1, "parentSessionId")
                .and_then(|v| v.as_str().map(str::trim).map(ToOwned::to_owned))
                .filter(|s| !s.is_empty());

            for field in ["userId", "parentSessionId", "machineId", "project"] {
                loop_selectors.push(FlockReadSelector::Key {
                    key: flock_key(&["m", doc_id, field])?,
                });
            }
            loop_selectors.push(FlockReadSelector::Key {
                key: flock_key(&["m", doc_id])?,
            });
            if let Some(ref pid) = parent_id_for_check {
                let pdoc = format!("session-{pid}");
                loop_selectors.push(FlockReadSelector::Key {
                    key: flock_key(&["e", &pdoc])?,
                });
                loop_selectors.push(FlockReadSelector::Key {
                    key: flock_key(&["m", &pdoc, "userId"])?,
                });
                loop_selectors.push(FlockReadSelector::Key {
                    key: flock_key(&["m", &pdoc])?,
                });
            }
        }

        let read_res = runtime
            .repo_client()
            .raw_call(ClientRequest::FlockReadMany {
                namespace: ws.0.clone(),
                room: RoomKey::meta(),
                selectors: loop_selectors,
                budget: READ_BUDGET,
            })
            .await;
        let (results, read_set) = match read_res {
            Ok(RpcResult::FlockReadMany {
                results, read_set, ..
            }) => (results, read_set),
            Ok(other) => return Ok(not_committed(&format!("unexpected rpc result: {other:?}"))),
            Err(err) => return Ok(not_committed(&err.to_string())),
        };

        let Some(base_results) = results.get(..base_selector_len) else {
            return Ok(not_committed("missing meta selector base results"));
        };
        let ops = command.ops_for(base_results)?;
        if ops.is_empty() {
            let revision = shared.as_ref().map_or(0, |s| s.current_revision());
            return Ok(json!({ "outcome": "committed", "revision": revision }));
        }

        if let (Some(doc_id), Some(snapshot)) = (&gated_session_doc, &auth_snapshot) {
            let session_id = doc_id
                .strip_prefix("session-")
                .unwrap_or(doc_id.as_str())
                .to_owned();
            let slot_at = |offset: usize| results.get(base_selector_len.saturating_add(offset));
            let (Some(s0), Some(s1), Some(s2), Some(s3), Some(legacy_slot)) =
                (slot_at(0), slot_at(1), slot_at(2), slot_at(3), slot_at(4))
            else {
                return Ok(not_committed("missing gated meta selector slots"));
            };
            let actual_parent = slot_or_legacy_field(s1, legacy_slot, "parentSessionId")
                .and_then(|v| v.as_str().map(str::trim).map(ToOwned::to_owned))
                .filter(|s| !s.is_empty());
            if actual_parent != parent_id_for_check {
                continue;
            }
            let record = crate::rpc::session_delete::session_record_from_slots(
                session_id,
                slot_or_legacy_field(s0, legacy_slot, "userId"),
                slot_or_legacy_field(s1, legacy_slot, "parentSessionId"),
                slot_or_legacy_field(s2, legacy_slot, "machineId"),
                slot_or_legacy_field(s3, legacy_slot, "project"),
            );
            let mut parents_by_id = HashMap::new();
            if let Some(ref pid) = parent_id_for_check
                && slot_at(5)
                    .and_then(|rows| crate::rpc::session_delete::live_slot_json(rows))
                    .and_then(|v| v.as_bool())
                    == Some(true)
                && let (Some(p_user), Some(p_legacy)) = (slot_at(6), slot_at(7))
            {
                parents_by_id.insert(
                    pid.clone(),
                    crate::rpc::session_delete::session_record_from_slots(
                        pid.clone(),
                        slot_or_legacy_field(p_user, p_legacy, "userId"),
                        None,
                        None,
                        None,
                    ),
                );
            }
            crate::rpc::session_delete::check_session_delete_targets_local(
                snapshot,
                &[record],
                &parents_by_id,
            )?;
        }

        let write_res = runtime
            .repo_client()
            .raw_call(ClientRequest::FlockBatchConditional {
                namespace: ws.0.clone(),
                room: RoomKey::meta(),
                ops,
                read_set,
                writer: writer.clone(),
            })
            .await;

        let tx_id = match write_res {
            Ok(RpcResult::Ack { tx_id, .. }) => tx_id,
            Ok(other) => {
                return Err(PortError::new(
                    PortErrorKind::Internal,
                    format!("expected ack for meta commit, got {other:?}"),
                ));
            }
            Err(ClientError::Rpc(RepoError::PreconditionFailed { .. })) => continue,
            Err(err) => return Err(map_client_err(err)),
        };

        let revision = if let Some(shared) = &shared {
            shared.wait_tx_visible(tx_id).await?
        } else {
            tx_id.0
        };

        if let Some(doc_id) = command.deleted_session_doc_id() {
            drop(ns.doc(doc_id, None).delete().await);
        }

        lody_telemetry::tracing::debug!(
            workspace_id = %ws.0,
            retries = attempt,
            revision,
            duration_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64()),
            "desktop meta commit succeeded"
        );
        return Ok(json!({ "outcome": "committed", "revision": revision }));
    }

    lody_telemetry::tracing::warn!(
        workspace_id = %ws.0,
        retries = MAX_CONFLICT_RETRIES,
        duration_ms = elapsed_ms(start_ms, clock.now_epoch_ms().as_i64()),
        "desktop meta commit conflict limit exceeded"
    );
    Ok(not_committed("native_meta_conflict"))
}

fn not_committed(reason: &str) -> Value {
    json!({ "outcome": "not-committed", "reason": reason })
}

fn resolve_writer(runtime: &LodyClientRuntime, ws: &WorkspaceId) -> PortResult<Option<String>> {
    let mode = runtime.e2ee_engine().workspace_security_mode(ws);
    match VerifiedNamespaceEncryption::from_security_mode(ws, &mode)? {
        VerifiedNamespaceEncryption::Plaintext => Ok(None),
        VerifiedNamespaceEncryption::Encrypted { writer, .. } => Ok(Some(writer.into_string())),
    }
}

// ---------------------------------------------------------------------------
// Shared per-workspace Meta projection (ref-counted across windows)
// ---------------------------------------------------------------------------

type MetaRegistryKey = (usize, String);

fn meta_registry() -> &'static Mutex<HashMap<MetaRegistryKey, Weak<SharedWorkspaceMeta>>> {
    static REGISTRY: OnceLock<Mutex<HashMap<MetaRegistryKey, Weak<SharedWorkspaceMeta>>>> =
        OnceLock::new();
    REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

fn registry_key(runtime: &Arc<LodyClientRuntime>, ws: &WorkspaceId) -> MetaRegistryKey {
    (Arc::as_ptr(runtime) as usize, ws.0.clone())
}

fn existing_shared_meta(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
) -> Option<Arc<SharedWorkspaceMeta>> {
    let key = registry_key(runtime, ws);
    meta_registry().lock().get(&key).and_then(Weak::upgrade)
}

async fn acquire_shared_meta(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
) -> PortResult<Arc<SharedWorkspaceMeta>> {
    let key = registry_key(runtime, ws);
    if let Some(existing) = meta_registry().lock().get(&key).and_then(Weak::upgrade) {
        return Ok(existing);
    }

    let ns = runtime.open_namespace(ws).await?;
    let mut reg = meta_registry().lock();
    if let Some(existing) = reg.get(&key).and_then(Weak::upgrade) {
        return Ok(existing);
    }

    let shared = SharedWorkspaceMeta::spawn(Arc::clone(runtime), key.clone(), ws.clone(), ns);
    reg.insert(key, Arc::downgrade(&shared));
    Ok(shared)
}

struct SharedWorkspaceMeta {
    _runtime: Arc<LodyClientRuntime>,
    key: MetaRegistryKey,
    cancel: CancellationToken,
    state: Mutex<SharedMetaState>,
    progress_tx: watch::Sender<u64>,
}

/// Only the last change to each session matters: readers take the current
/// projection, never replay intermediate states. A long stream of edits to
/// one session must not evict unrelated changes for a paused second window.
#[derive(Default)]
struct NextChangeLog {
    base_revision: u64,
    latest: HashMap<Arc<str>, u64>,
    by_revision: BTreeSet<(u64, Arc<str>)>,
}

impl NextChangeLog {
    fn new(current_revision: u64) -> Self {
        Self {
            base_revision: current_revision,
            ..Self::default()
        }
    }

    fn reset(&mut self, current_revision: u64) {
        *self = Self::new(current_revision);
    }

    fn record(&mut self, revision: u64, doc_ids: &BTreeSet<String>) {
        let sessions = doc_ids
            .iter()
            .filter(|doc| is_native_session_doc_id(doc))
            .filter_map(|doc| doc.strip_prefix(SESSION_DOC_PREFIX));
        for (index, id) in sessions.enumerate() {
            if index == MAX_NEXT_LOG_IDS {
                self.reset(revision);
                return;
            }
            let key = if let Some((key, prior)) = self.latest.remove_entry(id) {
                self.by_revision.remove(&(prior, key.clone()));
                key
            } else {
                Arc::<str>::from(id)
            };
            self.latest.insert(key.clone(), revision);
            self.by_revision.insert((revision, key));
            if self.latest.len() > MAX_NEXT_LOG_IDS
                && let Some((expired, key)) = self.by_revision.pop_first()
            {
                self.latest.remove(&key);
                self.base_revision = expired;
            }
        }
    }

    fn since(&self, since: u64, current: u64) -> Option<impl Iterator<Item = &str>> {
        (self.base_revision..=current).contains(&since).then(|| {
            self.by_revision
                .iter()
                .rev()
                .take_while(move |(rev, _)| *rev > since)
                .map(|(_, id)| id.as_ref())
        })
    }

    fn changed_since(&self, since: u64, current: u64, id: Option<&str>) -> bool {
        if !(self.base_revision..=current).contains(&since) {
            return true;
        }
        match id {
            Some(id) => self.latest.get(id).is_some_and(|rev| *rev > since),
            None => self.by_revision.last().is_some_and(|(rev, _)| *rev > since),
        }
    }
}

#[derive(Default)]
struct MetaSubscriberInner {
    deltas: VecDeque<Arc<Value>>,
    pending_resync: bool,
    sender_closed: bool,
}

struct MetaSubscriberQueue {
    inner: Mutex<MetaSubscriberInner>,
    notify: Notify,
    closed: CancellationToken,
}

impl MetaSubscriberQueue {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(MetaSubscriberInner::default()),
            notify: Notify::new(),
            closed: CancellationToken::new(),
        })
    }

    fn send(&self, update: Arc<Value>) -> bool {
        if self.closed.is_cancelled() {
            return false;
        }
        {
            let mut st = self.inner.lock();
            if st.pending_resync {
                return true;
            }
            if st.deltas.len() >= MAX_META_SUBSCRIBER_PENDING_DELTAS {
                st.deltas.clear();
                st.pending_resync = true;
            } else {
                st.deltas.push_back(update);
            }
        }
        self.notify.notify_one();
        true
    }

    #[cfg(test)]
    async fn closed(&self) {
        self.closed.cancelled().await;
    }
}

#[derive(Clone)]
struct MetaSubscriberTx(Arc<MetaSubscriberQueue>);

impl MetaSubscriberTx {
    fn send(&self, update: Arc<Value>) -> bool {
        self.0.send(update)
    }

    #[cfg(test)]
    async fn closed(&self) {
        self.0.closed().await;
    }
}

impl Drop for MetaSubscriberTx {
    fn drop(&mut self) {
        self.0.inner.lock().sender_closed = true;
        self.0.notify.notify_one();
    }
}

struct MetaSubscriberRx(Arc<MetaSubscriberQueue>);

impl Drop for MetaSubscriberRx {
    fn drop(&mut self) {
        self.0.closed.cancel();
    }
}

impl MetaSubscriberRx {
    async fn recv(&self, shared: &SharedWorkspaceMeta) -> Option<Arc<Value>> {
        loop {
            let notified = self.0.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            {
                // Strict lock order matches producers: `shared.state` -> `queue.inner`.
                // Capturing the resync snapshot and clearing queued deltas while holding both
                // locks guarantees no older delta can be delivered after a newer snapshot.
                let st = shared.state.lock();
                let mut inner = self.0.inner.lock();
                if inner.pending_resync {
                    inner.deltas.clear();
                    inner.pending_resync = false;
                    return Some(Arc::new(json!({
                        "kind": "snapshot",
                        "snapshot": st.projection.snapshot(st.revision),
                        "by": "live",
                    })));
                }
                if let Some(update) = inner.deltas.pop_front() {
                    return Some(update);
                }
                if inner.sender_closed {
                    return None;
                }
            }
            if shared.cancel.is_cancelled() {
                return None;
            }
            tokio::select! {
                () = notified => {}
                () = shared.cancel.cancelled() => return None,
            }
        }
    }
}

#[derive(Default)]
struct SharedMetaState {
    projection: MetaProjection,
    revision: u64,
    snapshot_gen: u64,
    observed_tx_id: TxId,
    initialized: bool,
    failed: Option<String>,
    next_sub_id: u64,
    subscribers: HashMap<u64, MetaSubscriberTx>,
    next_log: Weak<Mutex<NextChangeLog>>,
}

impl SharedMetaState {
    fn advance_snapshot(&mut self) {
        self.revision = self.revision.saturating_add(1);
        if let Some(log) = self.next_log.upgrade() {
            log.lock().reset(self.revision);
        }
    }

    fn advance_delta(&mut self, doc_ids: &BTreeSet<String>) {
        self.revision = self.revision.saturating_add(1);
        if let Some(log) = self.next_log.upgrade() {
            log.lock().record(self.revision, doc_ids);
        }
    }

    fn can_diff_snapshot(&self) -> bool {
        self.initialized && self.failed.is_none() && self.next_log.upgrade().is_some()
    }

    fn record_snapshot_diff(&mut self, changed_sessions: Option<BTreeSet<String>>) {
        match changed_sessions {
            Some(changed) => self.advance_delta(&changed),
            None => self.advance_snapshot(),
        }
    }

    fn apply_snapshot_and_advance(
        &mut self,
        snap: &RepoMetaSnapshot,
        legacy_docs: BTreeMap<String, Map<String, Value>>,
    ) {
        let changed = self
            .projection
            .apply_snapshot(snap, legacy_docs, self.can_diff_snapshot());
        self.record_snapshot_diff(changed);
    }
}

struct SubscriberGuard {
    shared: Arc<SharedWorkspaceMeta>,
    sub_id: u64,
}

impl Drop for SubscriberGuard {
    fn drop(&mut self) {
        self.shared.state.lock().subscribers.remove(&self.sub_id);
    }
}

impl Drop for SharedWorkspaceMeta {
    fn drop(&mut self) {
        self.cancel.cancel();
        let mut reg = meta_registry().lock();
        if reg
            .get(&self.key)
            .is_some_and(|weak| weak.strong_count() == 0)
        {
            reg.remove(&self.key);
        }
    }
}

/// Pages drop a snapshot whose revision is lower than the one they have, so counting starts from
/// the clock: a page that outlives this process or this projection still takes the next snapshot.
fn first_revision(clock: &dyn ClockPort) -> u64 {
    clock.now_epoch_ms().as_u64().saturating_mul(1_000)
}

impl SharedWorkspaceMeta {
    fn spawn(
        runtime: Arc<LodyClientRuntime>,
        key: MetaRegistryKey,
        ws: WorkspaceId,
        ns: Namespace,
    ) -> Arc<Self> {
        let cancel = CancellationToken::new();
        let (progress_tx, _) = watch::channel(0_u64);
        let clock = Arc::clone(runtime.clock());
        let revision = first_revision(clock.as_ref());
        let repo_client = Arc::clone(runtime.repo_client());
        let shared = Arc::new(Self {
            _runtime: runtime,
            key,
            cancel: cancel.clone(),
            state: Mutex::new(SharedMetaState {
                revision,
                ..SharedMetaState::default()
            }),
            progress_tx,
        });
        let weak = Arc::downgrade(&shared);
        lody_task_scope::spawn_named("desktop_workspace.meta_observe", async move {
            cancel
                .run_until_cancelled(run_meta_observation(weak, repo_client, clock, ws, ns))
                .await;
        });
        shared
    }

    fn notify_progress(&self) {
        self.progress_tx.send_modify(|n| *n = n.wrapping_add(1));
    }

    async fn wait_ready(&self) -> PortResult<()> {
        let mut rx = self.progress_tx.subscribe();
        loop {
            {
                let st = self.state.lock();
                if st.initialized {
                    return Ok(());
                }
                if let Some(err) = &st.failed {
                    return Err(PortError::new(PortErrorKind::Unavailable, err.clone()));
                }
            }
            if rx.changed().await.is_err() {
                return Err(PortError::new(
                    PortErrorKind::Unavailable,
                    "native_meta_closed",
                ));
            }
        }
    }

    fn current_revision(&self) -> u64 {
        self.state.lock().revision
    }

    async fn wait_tx_visible(&self, tx_id: TxId) -> PortResult<u64> {
        let start_snap_gen = self.state.lock().snapshot_gen;
        let mut rx = self.progress_tx.subscribe();
        loop {
            {
                let st = self.state.lock();
                if st.observed_tx_id >= tx_id || st.snapshot_gen > start_snap_gen {
                    return Ok(st.revision);
                }
                if let Some(err) = &st.failed {
                    return Err(PortError::new(PortErrorKind::Unavailable, err.clone()));
                }
            }
            tokio::select! {
                res = rx.changed() => {
                    if res.is_err() {
                        return Err(PortError::new(PortErrorKind::Unavailable, "native_meta_closed"));
                    }
                }
                () = self.cancel.cancelled() => {
                    return Err(PortError::new(PortErrorKind::Unavailable, "native_meta_closed"));
                }
            }
        }
    }

    /// Atomically registers a subscriber and captures the matching snapshot so no
    /// change between snapshot and subsequent deltas can be lost.
    fn subscribe(&self) -> (u64, Value, MetaSubscriberRx) {
        let queue = MetaSubscriberQueue::new();
        let rx = MetaSubscriberRx(Arc::clone(&queue));
        let tx = MetaSubscriberTx(queue);
        let mut st = self.state.lock();
        st.next_sub_id = st.next_sub_id.wrapping_add(1);
        let sub_id = st.next_sub_id;
        st.subscribers.insert(sub_id, tx);
        let snapshot = st.projection.snapshot(st.revision);
        (sub_id, snapshot, rx)
    }
}

/// Scans legacy 2-element `["m", docId] -> { ... }` whole-object metadata rows
/// that `loro-repo-types::RepoMetaSnapshot::from_entries` omits.
async fn scan_legacy_meta_objects(
    repo_client: &RepoClient,
    ws: &WorkspaceId,
) -> PortResult<BTreeMap<String, Map<String, Value>>> {
    let query = FlockScanQuery {
        prefix: Some(flock_key(&["m"])?),
        ..Default::default()
    };
    for attempt in 0..MAX_LEGACY_META_SCAN_ATTEMPTS {
        let mut cursor: Option<FlockPageCursor> = None;
        let mut legacy = BTreeMap::new();

        loop {
            let res = repo_client
                .raw_call(ClientRequest::FlockScanPage {
                    namespace: ws.0.clone(),
                    room: RoomKey::meta(),
                    query: query.clone(),
                    budget: READ_BUDGET,
                    cursor: cursor.take(),
                })
                .await;
            match res {
                Ok(RpcResult::FlockPage { page, .. }) => {
                    for entry in page.entries {
                        if entry.deleted || entry.key.len() != 2 {
                            continue;
                        }
                        if entry.key.first().and_then(wire_as_str) != Some("m") {
                            continue;
                        }
                        let Some(doc_id) = entry.key.get(1).and_then(wire_as_str) else {
                            continue;
                        };
                        if let Ok(Value::Object(obj)) = json_from_wire_value(entry.value) {
                            legacy.insert(doc_id.to_owned(), obj);
                        }
                    }
                    if page.eof {
                        return Ok(legacy);
                    }
                    cursor = page.cursor;
                    if cursor.is_none() {
                        return Ok(legacy);
                    }
                }
                Ok(other) => {
                    return Err(PortError::new(
                        PortErrorKind::Internal,
                        format!("expected flock_page for legacy meta scan, got {other:?}"),
                    ));
                }
                Err(ClientError::Rpc(RepoError::PreconditionFailed { .. }))
                    if attempt + 1 < MAX_LEGACY_META_SCAN_ATTEMPTS =>
                {
                    break;
                }
                Err(err) => {
                    let mapped = map_client_err(err);
                    if mapped.kind == PortErrorKind::NotFound {
                        return Ok(BTreeMap::new());
                    }
                    return Err(mapped);
                }
            }
        }
    }
    Err(PortError::new(
        PortErrorKind::Unavailable,
        "legacy meta scan exceeded retry limit",
    ))
}

async fn run_meta_observation(
    weak: Weak<SharedWorkspaceMeta>,
    repo_client: Arc<RepoClient>,
    clock: Arc<dyn ClockPort>,
    ws: WorkspaceId,
    ns: Namespace,
) {
    let mut last_failed_generation = None;
    let mut delay = Duration::ZERO;
    while let Err(message) = observe_meta_once(&weak, &repo_client, clock.as_ref(), &ws, &ns).await
    {
        {
            let Some(shared) = weak.upgrade() else {
                return;
            };
            let closed = *repo_client.connection_state().borrow() == ConnectionState::Closed;
            let mut st = shared.state.lock();
            // Fail the first open promptly. For an existing projection, allow one
            // quick retry before waking pending commits with an availability error.
            let terminal = closed || !st.initialized;
            if terminal || last_failed_generation == Some(st.snapshot_gen) {
                st.failed = Some(message);
                drop(st);
                shared.notify_progress();
                if terminal {
                    return;
                }
            } else {
                last_failed_generation = Some(st.snapshot_gen);
                delay = Duration::from_millis(100);
            }
        }
        // Drop the failed observation before waiting so its unbounded delta queue
        // cannot grow. Hold no strong reference to the projection during backoff.
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_secs(5));
    }
}

async fn observe_meta_once(
    weak: &Weak<SharedWorkspaceMeta>,
    repo_client: &RepoClient,
    clock: &dyn ClockPort,
    ws: &WorkspaceId,
    ns: &Namespace,
) -> Result<(), String> {
    let ready_start_ms = clock.now_epoch_ms().as_i64();
    let mut obs = ns.meta().observe();
    if let Err(err) = obs.ready().await {
        lody_telemetry::tracing::warn!(
            workspace_id = %ws.0,
            duration_ms = elapsed_ms(ready_start_ms, clock.now_epoch_ms().as_i64()),
            error = %err,
            "desktop meta observation ready failed"
        );
        return Err(err.to_string());
    }
    lody_telemetry::tracing::debug!(
        workspace_id = %ws.0,
        duration_ms = elapsed_ms(ready_start_ms, clock.now_epoch_ms().as_i64()),
        "desktop meta observation ready"
    );

    while let Some(event) = obs.next().await {
        let Some(shared) = weak.upgrade() else {
            return Ok(());
        };
        match event {
            Observed::Snapshot(snap) => {
                let scan_start_ms = clock.now_epoch_ms().as_i64();
                let legacy_docs = match scan_legacy_meta_objects(repo_client, ws).await {
                    Ok(docs) => docs,
                    Err(err) => {
                        lody_telemetry::tracing::warn!(
                            workspace_id = %ws.0,
                            duration_ms = elapsed_ms(scan_start_ms, clock.now_epoch_ms().as_i64()),
                            error = %err.message,
                            "desktop meta legacy scan failed"
                        );
                        return Err(err.message);
                    }
                };
                let legacy_scan_ms = elapsed_ms(scan_start_ms, clock.now_epoch_ms().as_i64());
                let snap_docs = snap.docs.len();
                let legacy_m2_docs = legacy_docs.len();
                let legacy_m2_only_docs = legacy_docs
                    .keys()
                    .filter(|id| !snap.docs.contains_key(id.as_str()))
                    .count();
                let mut st = shared.state.lock();
                st.apply_snapshot_and_advance(&snap, legacy_docs);
                st.snapshot_gen = st.snapshot_gen.saturating_add(1);
                let was_initialized = st.initialized;
                st.initialized = true;
                st.failed = None;
                let total_docs = st.projection.docs.len();
                let total_flocks = st.projection.flocks.len();
                let subscribers = st.subscribers.len();
                let revision = st.revision;
                if was_initialized && !st.subscribers.is_empty() {
                    let update = Arc::new(json!({
                        "kind": "snapshot",
                        "snapshot": st.projection.snapshot(st.revision),
                        "by": "live",
                    }));
                    st.subscribers.retain(|_, tx| tx.send(Arc::clone(&update)));
                }
                drop(st);
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws.0,
                    legacy_scan_ms,
                    snap_docs,
                    legacy_m2_docs,
                    legacy_m2_only_docs,
                    total_docs,
                    total_flocks,
                    subscribers,
                    was_initialized,
                    revision,
                    "desktop meta snapshot applied"
                );
                shared.notify_progress();
            }
            Observed::Delta(delta) => {
                let raw_entries = delta.entries.len();
                let delta_tx_id = delta.tx_id.0;
                let mut deleted_sessions = Vec::new();
                let mut delta_summary: Option<(usize, usize, usize, u64)> = None;
                {
                    let mut st = shared.state.lock();
                    if delta.tx_id > st.observed_tx_id {
                        st.observed_tx_id = delta.tx_id;
                    }
                    let (doc_ids, flock_ids) = st.projection.apply_delta(&delta.entries);
                    if !doc_ids.is_empty() || !flock_ids.is_empty() {
                        // Only explicit deletion (`e` set to false or tombstoned while still absent)
                        // may delete the local session doc; out-of-order `m`-only deltas have
                        // `exists == None` and must not trigger deletion.
                        let purged_sessions: BTreeSet<&str> = delta
                            .entries
                            .iter()
                            .filter(|entry| {
                                entry.deleted
                                    && entry.key.len() == 2
                                    && entry.key.first().and_then(wire_as_str) == Some("e")
                            })
                            .filter_map(|entry| entry.key.get(1).and_then(wire_as_str))
                            .collect();
                        let should_delete_session =
                            |id: &str, docs: &BTreeMap<String, DocState>| {
                                is_native_session_doc_id(id)
                                    && match docs.get(id).and_then(|d| d.exists) {
                                        Some(false) => true,
                                        None => purged_sessions.contains(id),
                                        Some(true) => false,
                                    }
                            };
                        let changed_docs = doc_ids.len();
                        let changed_flocks = flock_ids.len();
                        st.advance_delta(&doc_ids);
                        let has_subscribers = !st.subscribers.is_empty();
                        if !has_subscribers {
                            for id in doc_ids {
                                if should_delete_session(&id, &st.projection.docs) {
                                    deleted_sessions.push(id);
                                }
                            }
                        } else {
                            let mut docs = Vec::new();
                            let mut removed_doc_ids = Vec::new();
                            for id in doc_ids {
                                match st.projection.doc_row(&id) {
                                    Some(row) => {
                                        let is_deleted = row
                                            .get("deleted")
                                            .and_then(Value::as_bool)
                                            .unwrap_or(false);
                                        if is_deleted && is_native_session_doc_id(&id) {
                                            deleted_sessions.push(id);
                                        }
                                        docs.push(row);
                                    }
                                    None => {
                                        if should_delete_session(&id, &st.projection.docs) {
                                            deleted_sessions.push(id.clone());
                                        }
                                        removed_doc_ids.push(id);
                                    }
                                }
                            }
                            let mut flock_docs = Vec::new();
                            let mut removed_flock_doc_ids = Vec::new();
                            for id in flock_ids {
                                match st.projection.flock_row(&id) {
                                    Some(row) => flock_docs.push(row),
                                    None => removed_flock_doc_ids.push(id),
                                }
                            }
                            let by = match delta.origin {
                                Some(UpdateOrigin::Local) => "local",
                                _ => "sync",
                            };
                            let update = Arc::new(json!({
                                "kind": "changes",
                                "changes": {
                                    "revision": st.revision,
                                    "docs": docs,
                                    "flockDocs": flock_docs,
                                    "removedDocIds": removed_doc_ids,
                                    "removedFlockDocIds": removed_flock_doc_ids,
                                },
                                "by": by,
                            }));
                            st.subscribers.retain(|_, tx| tx.send(Arc::clone(&update)));
                        }
                        delta_summary = Some((
                            changed_docs,
                            changed_flocks,
                            st.subscribers.len(),
                            st.revision,
                        ));
                    }
                }
                if let Some((changed_docs, changed_flocks, subscribers, revision)) = delta_summary {
                    lody_telemetry::tracing::debug!(
                        workspace_id = %ws.0,
                        tx_id = delta_tx_id,
                        raw_entries,
                        changed_docs,
                        changed_flocks,
                        deleted_sessions = deleted_sessions.len(),
                        subscribers,
                        revision,
                        "desktop meta delta applied"
                    );
                }
                shared.notify_progress();
                let search_dir = shared
                    ._runtime
                    .base_data_dir()
                    .map(|base| base.join("native-repo").join("v1"));
                for doc_id in deleted_sessions {
                    let ns_clone = ns.clone();
                    if let (Some(dir), Some(sid)) = (
                        search_dir.clone(),
                        doc_id.strip_prefix(SESSION_DOC_PREFIX).map(str::to_owned),
                    ) {
                        let ws_id = ws.0.clone();
                        drop(tokio::task::spawn_blocking(move || {
                            drop(super::roost_search_index::delete_roost_search_session(
                                &dir, &ws_id, &sid,
                            ));
                        }));
                    }
                    lody_task_scope::spawn_named(
                        "desktop_workspace.meta_delete_session_doc",
                        async move {
                            drop(ns_clone.doc(doc_id, None).delete().await);
                        },
                    );
                }
            }
            Observed::Invalidated => {
                lody_telemetry::tracing::debug!(
                    workspace_id = %ws.0,
                    "desktop meta observation invalidated; awaiting resync snapshot"
                );
                // `loro-repo-client` automatically resubscribes and delivers a fresh
                // `Observed::Snapshot`, which emits `{ kind: "snapshot", by: "live" }`.
            }
        }
    }

    lody_telemetry::tracing::debug!(
        workspace_id = %ws.0,
        "desktop meta observation loop ended"
    );

    // The client can end just this observation if its own resync scan fails.
    Err("native_meta_closed".to_owned())
}

// ---------------------------------------------------------------------------
// Incremental Meta Projection
// ---------------------------------------------------------------------------

#[derive(Default, PartialEq)]
struct DocState {
    exists: Option<bool>,
    /// Base fields from legacy 2-element `["m", docId]` whole-object rows.
    legacy_meta: Map<String, Value>,
    /// Authoritative per-field entries from 3-element `["m", docId, field]` rows.
    field_meta: Map<String, Value>,
}

#[derive(Default)]
struct FlockState {
    exists: Option<bool>,
    expires_at_ms: Option<f64>,
}

#[derive(Default)]
struct MetaProjection {
    docs: BTreeMap<String, DocState>,
    flocks: BTreeMap<String, FlockState>,
}

impl MetaProjection {
    fn apply_snapshot(
        &mut self,
        snap: &RepoMetaSnapshot,
        legacy_docs: BTreeMap<String, Map<String, Value>>,
        track_session_diff: bool,
    ) -> Option<BTreeSet<String>> {
        // Move the previous map out without deep-cloning it so reconnect snapshots
        // can emit exact bounded session deltas instead of resetting `NextChangeLog`.
        let old_docs = track_session_diff.then(|| std::mem::take(&mut self.docs));
        self.docs.clear();
        self.flocks.clear();
        for (id, rec) in &snap.docs {
            let mut field_meta = Map::new();
            for (k, v) in &rec.meta {
                if let Ok(val) = json_from_wire_value(WireValue(v.clone())) {
                    field_meta.insert(k.clone(), val);
                }
            }
            self.docs.insert(
                id.clone(),
                DocState {
                    exists: rec.exists,
                    legacy_meta: Map::new(),
                    field_meta,
                },
            );
        }
        for (id, legacy_meta) in legacy_docs {
            self.docs.entry(id).or_default().legacy_meta = legacy_meta;
        }
        let changed = old_docs
            .as_ref()
            .and_then(|prev| diff_session_docs(prev, &self.docs, MAX_NEXT_LOG_IDS));
        drop(old_docs);
        for (id, rec) in &snap.flocks {
            self.flocks.insert(
                id.clone(),
                FlockState {
                    exists: Some(!rec.deleted),
                    expires_at_ms: rec.expires_at_ms.and_then(|v| (v >= 0).then_some(v as f64)),
                },
            );
        }
        changed
    }

    fn apply_delta(&mut self, entries: &[FlockStateEntry]) -> (BTreeSet<String>, BTreeSet<String>) {
        let mut doc_ids = BTreeSet::new();
        let mut flock_ids = BTreeSet::new();
        for entry in entries {
            let Some(family) = entry.key.first().and_then(wire_as_str) else {
                continue;
            };
            let Some(id) = entry.key.get(1).and_then(wire_as_str) else {
                continue;
            };
            match (family, entry.key.len()) {
                ("e", 2) => {
                    let doc = self.docs.entry(id.to_owned()).or_default();
                    doc.exists = (!entry.deleted).then(|| entry.value.0.as_bool()).flatten();
                    doc_ids.insert(id.to_owned());
                }
                ("m", 2) => {
                    let doc = self.docs.entry(id.to_owned()).or_default();
                    if entry.deleted {
                        doc.legacy_meta.clear();
                    } else if let Ok(Value::Object(obj)) = json_from_wire_value(entry.value.clone())
                    {
                        doc.legacy_meta = obj;
                    } else {
                        doc.legacy_meta.clear();
                    }
                    doc_ids.insert(id.to_owned());
                }
                ("m", 3) => {
                    let Some(field) = entry.key.get(2).and_then(wire_as_str) else {
                        continue;
                    };
                    let doc = self.docs.entry(id.to_owned()).or_default();
                    if entry.deleted {
                        doc.field_meta.remove(field);
                    } else if let Ok(val) = json_from_wire_value(entry.value.clone()) {
                        doc.field_meta.insert(field.to_owned(), val);
                    }
                    doc_ids.insert(id.to_owned());
                }
                ("ef", 2) => {
                    let flock = self.flocks.entry(id.to_owned()).or_default();
                    flock.exists = (!entry.deleted).then(|| entry.value.0.as_bool()).flatten();
                    flock_ids.insert(id.to_owned());
                }
                ("efx", 2) => {
                    let flock = self.flocks.entry(id.to_owned()).or_default();
                    flock.expires_at_ms = (!entry.deleted)
                        .then(|| wire_nonneg_f64(&entry.value))
                        .flatten();
                    flock_ids.insert(id.to_owned());
                }
                _ => {}
            }
        }
        (doc_ids, flock_ids)
    }

    fn doc_row(&self, id: &str) -> Option<Value> {
        let doc = self.docs.get(id)?;
        let exists = doc.exists?;
        let meta = if doc.legacy_meta.is_empty() {
            Value::Object(doc.field_meta.clone())
        } else {
            let mut merged = doc.legacy_meta.clone();
            for (k, v) in &doc.field_meta {
                merged.insert(k.clone(), v.clone());
            }
            Value::Object(merged)
        };
        Some(json!({
            "docId": id,
            "deleted": !exists,
            "meta": meta,
        }))
    }

    fn flock_row(&self, id: &str) -> Option<Value> {
        let flock = self.flocks.get(id)?;
        let exists = flock.exists?;
        let mut obj = Map::new();
        obj.insert("flockDocId".to_owned(), json!(id));
        obj.insert("deleted".to_owned(), json!(!exists));
        if let Some(ms) = flock.expires_at_ms
            && let Ok(val) = f64_to_json_value(ms)
        {
            obj.insert("expiresAtMs".to_owned(), val);
        }
        Some(Value::Object(obj))
    }

    fn snapshot(&self, revision: u64) -> Value {
        let docs: Vec<Value> = self.docs.keys().filter_map(|id| self.doc_row(id)).collect();
        let flock_docs: Vec<Value> = self
            .flocks
            .keys()
            .filter_map(|id| self.flock_row(id))
            .collect();
        json!({
            "revision": revision,
            "docs": docs,
            "flockDocs": flock_docs,
        })
    }
}

fn push_changed(changed: &mut BTreeSet<String>, id: &str, max_changes: usize) -> bool {
    if changed.len() >= max_changes {
        return false;
    }
    changed.insert(id.to_owned());
    true
}

fn diff_session_docs(
    old_docs: &BTreeMap<String, DocState>,
    new_docs: &BTreeMap<String, DocState>,
    max_changes: usize,
) -> Option<BTreeSet<String>> {
    let mut changed = BTreeSet::new();
    let mut old_iter = old_docs
        .range::<str, _>((Bound::Included(SESSION_DOC_PREFIX), Bound::Unbounded))
        .take_while(|(id, _)| id.starts_with(SESSION_DOC_PREFIX))
        .filter(|(id, _)| is_native_session_doc_id(id))
        .peekable();
    let mut new_iter = new_docs
        .range::<str, _>((Bound::Included(SESSION_DOC_PREFIX), Bound::Unbounded))
        .take_while(|(id, _)| id.starts_with(SESSION_DOC_PREFIX))
        .filter(|(id, _)| is_native_session_doc_id(id))
        .peekable();

    loop {
        match (old_iter.peek().copied(), new_iter.peek().copied()) {
            (Some((old_id, old_doc)), Some((new_id, new_doc))) => match old_id.cmp(new_id) {
                Ordering::Less => {
                    if !push_changed(&mut changed, old_id.as_str(), max_changes) {
                        return None;
                    }
                    old_iter.next();
                }
                Ordering::Greater => {
                    if !push_changed(&mut changed, new_id.as_str(), max_changes) {
                        return None;
                    }
                    new_iter.next();
                }
                Ordering::Equal => {
                    if old_doc != new_doc
                        && !push_changed(&mut changed, old_id.as_str(), max_changes)
                    {
                        return None;
                    }
                    old_iter.next();
                    new_iter.next();
                }
            },
            (Some((old_id, _)), None) => {
                if !push_changed(&mut changed, old_id.as_str(), max_changes) {
                    return None;
                }
                old_iter.next();
            }
            (None, Some((new_id, _))) => {
                if !push_changed(&mut changed, new_id.as_str(), max_changes) {
                    return None;
                }
                new_iter.next();
            }
            (None, None) => return Some(changed),
        }
    }
}

fn live_row(rows: &[FlockStateEntry]) -> Option<&FlockStateEntry> {
    rows.iter().find(|row| !row.deleted)
}

fn slot_or_legacy_field(
    field_slot: &[FlockStateEntry],
    legacy_slot: &[FlockStateEntry],
    field: &str,
) -> Option<Value> {
    crate::rpc::session_delete::live_slot_json(field_slot).or_else(|| {
        crate::rpc::session_delete::live_slot_json(legacy_slot)
            .and_then(|v| v.as_object().and_then(|obj| obj.get(field)).cloned())
    })
}

fn flock_key(parts: &[&str]) -> PortResult<FlockKey> {
    parts
        .iter()
        .map(|s| wire_value_from_json(&Value::String((*s).to_owned())))
        .collect()
}

fn put_bool(parts: &[&str], value: bool) -> PortResult<FlockOp> {
    Ok(FlockOp::Put {
        key: flock_key(parts)?,
        value: wire_value_from_json(&Value::Bool(value))?,
    })
}

fn wire_as_str(value: &WireValue) -> Option<&str> {
    value.0.as_str()
}

fn wire_nonneg_f64(value: &WireValue) -> Option<f64> {
    let v = json_from_wire_value(value.clone()).ok()?.as_f64()?;
    (v.is_finite() && v >= 0.0).then_some(v)
}

fn f64_to_json_value(v: f64) -> PortResult<Value> {
    if v.fract() == 0.0 && v >= 0.0 && v <= (u64::MAX as f64) {
        return Ok(Value::Number(Number::from(v as u64)));
    }
    Number::from_f64(v)
        .map(Value::Number)
        .ok_or_else(|| PortError::new(PortErrorKind::InvalidInput, "non-finite number"))
}

#[path = "meta_next.rs"]
mod meta_next;
#[path = "meta_session_actions.rs"]
mod session_actions;
pub use meta_next::NextMeta;

#[cfg(test)]
pub(super) async fn commit_for_test(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
    command: Value,
) -> PortResult<Value> {
    let cmd: MetaCommand = params(command)?;
    cmd.validate()?;
    commit_inner(runtime, ws, cmd).await
}

#[cfg(test)]
pub(super) struct SharedMetaTestHandle(Arc<SharedWorkspaceMeta>);

#[cfg(test)]
pub(super) fn existing_shared_meta_for_test(
    runtime: &Arc<LodyClientRuntime>,
    ws: &WorkspaceId,
) -> Option<SharedMetaTestHandle> {
    existing_shared_meta(runtime, ws).map(SharedMetaTestHandle)
}

#[cfg(test)]
pub(super) fn subscriber_count_for_test(handle: &SharedMetaTestHandle) -> usize {
    handle.0.state.lock().subscribers.len()
}

#[cfg(test)]
pub(super) async fn wait_last_receiver_closed_for_test(handle: &SharedMetaTestHandle) {
    let tx = handle.0.state.lock().subscribers.values().next().cloned();
    if let Some(tx) = tx {
        tokio::time::timeout(Duration::from_secs(2), tx.closed())
            .await
            .expect("last Meta receiver closed");
    }
}

#[cfg(test)]
pub(super) fn revision_for_test(handle: &SharedMetaTestHandle) -> u64 {
    handle.0.current_revision()
}

#[cfg(test)]
pub(super) async fn wait_revision_gt_for_test(handle: &SharedMetaTestHandle, min_exclusive: u64) {
    let mut rx = handle.0.progress_tx.subscribe();
    while handle.0.current_revision() <= min_exclusive {
        rx.changed().await.expect("meta progress channel open");
    }
}

#[cfg(test)]
mod snapshot_diff_tests {
    use super::*;

    fn doc(exists: Option<bool>, legacy: Value, field: Value) -> DocState {
        DocState {
            exists,
            legacy_meta: legacy.as_object().cloned().unwrap_or_default(),
            field_meta: field.as_object().cloned().unwrap_or_default(),
        }
    }

    #[test]
    fn diff_session_docs_tracks_full_row_changes_and_bounds_overflow() {
        let mut old = BTreeMap::from([
            (
                "session-same".to_owned(),
                doc(Some(true), json!({"l": 1}), json!({"title": "ok"})),
            ),
            (
                "session-exists".to_owned(),
                doc(Some(true), json!({}), json!({"title": "t"})),
            ),
            (
                "session-legacy".to_owned(),
                doc(Some(true), json!({"l": 1}), json!({})),
            ),
            (
                "session-field".to_owned(),
                doc(Some(true), json!({}), json!({"title": "old"})),
            ),
            (
                "session-removed".to_owned(),
                doc(Some(true), json!({}), json!({})),
            ),
            (
                "machine-m1".to_owned(),
                doc(Some(true), json!({}), json!({"a": 1})),
            ),
            (
                "session-comment-skip".to_owned(),
                doc(Some(true), json!({}), json!({"a": 1})),
            ),
        ]);
        let mut new = BTreeMap::from([
            (
                "session-same".to_owned(),
                doc(Some(true), json!({"l": 1}), json!({"title": "ok"})),
            ),
            (
                "session-exists".to_owned(),
                doc(Some(false), json!({}), json!({"title": "t"})),
            ),
            (
                "session-legacy".to_owned(),
                doc(Some(true), json!({"l": 2}), json!({})),
            ),
            (
                "session-field".to_owned(),
                doc(Some(true), json!({}), json!({"title": "new"})),
            ),
            (
                "session-added".to_owned(),
                doc(Some(true), json!({}), json!({})),
            ),
            (
                "machine-m2".to_owned(),
                doc(Some(true), json!({}), json!({"a": 2})),
            ),
            (
                "session-comment-skip".to_owned(),
                doc(Some(true), json!({}), json!({"a": 2})),
            ),
        ]);

        assert_eq!(
            diff_session_docs(&old, &old, MAX_NEXT_LOG_IDS),
            Some(BTreeSet::new())
        );
        assert_eq!(
            diff_session_docs(&old, &new, MAX_NEXT_LOG_IDS),
            Some(BTreeSet::from([
                "session-added".to_owned(),
                "session-exists".to_owned(),
                "session-field".to_owned(),
                "session-legacy".to_owned(),
                "session-removed".to_owned(),
            ]))
        );

        for i in 0..MAX_NEXT_LOG_IDS {
            let id = format!("session-overflow-{i:04}");
            old.insert(id.clone(), doc(Some(true), json!({}), json!({"v": 0})));
            new.insert(id, doc(Some(true), json!({}), json!({"v": 1})));
        }
        assert_eq!(diff_session_docs(&old, &new, MAX_NEXT_LOG_IDS), None);
    }

    #[test]
    fn snapshot_diff_preserves_log_when_bounded_and_resets_when_untrusted() {
        let mut st = SharedMetaState {
            revision: 10,
            initialized: false,
            ..SharedMetaState::default()
        };
        let log = Arc::new(Mutex::new(NextChangeLog::new(st.revision)));
        st.next_log = Arc::downgrade(&log);
        let snap = RepoMetaSnapshot::from_entries(&[]);
        let legacy = |title: &str| {
            BTreeMap::from([(
                "session-s1".to_owned(),
                Map::from_iter([("title".to_owned(), json!(title))]),
            )])
        };

        // Cold start cannot diff and resets log.
        assert!(!st.can_diff_snapshot());
        st.apply_snapshot_and_advance(&snap, legacy("old"));
        assert_eq!(st.revision, 11);
        assert!(log.lock().since(10, st.revision).is_none());

        // Identical reconnect snapshot advances revision without resetting log.
        st.initialized = true;
        let rev_before = st.revision;
        assert!(st.can_diff_snapshot());
        st.apply_snapshot_and_advance(&snap, legacy("old"));
        assert_eq!(st.revision, rev_before + 1);
        let seen_empty: Vec<String> = log
            .lock()
            .since(rev_before, st.revision)
            .expect("empty diff preserves log")
            .map(str::to_owned)
            .collect();
        assert!(seen_empty.is_empty());

        // Small diff preserves log and reports only changed session IDs.
        let rev_mid = st.revision;
        st.apply_snapshot_and_advance(&snap, legacy("new"));
        let seen_one: Vec<String> = log
            .lock()
            .since(rev_mid, st.revision)
            .expect("small diff preserves log")
            .map(str::to_owned)
            .collect();
        assert_eq!(seen_one, vec!["s1".to_owned()]);

        // Failed state forbids diffing and forces reset.
        let rev_fail = st.revision;
        st.failed = Some("transient".to_owned());
        assert!(!st.can_diff_snapshot());
        st.apply_snapshot_and_advance(&snap, BTreeMap::new());
        assert!(log.lock().since(rev_fail, st.revision).is_none());
    }

    #[test]
    fn meta_subscriber_queue_bounds_deltas_and_marks_resync_on_overflow() {
        let q = MetaSubscriberQueue::new();
        for i in 0..MAX_META_SUBSCRIBER_PENDING_DELTAS {
            assert!(q.send(Arc::new(json!({ "seq": i }))));
        }
        assert!(!q.inner.lock().pending_resync);
        assert_eq!(
            q.inner.lock().deltas.len(),
            MAX_META_SUBSCRIBER_PENDING_DELTAS
        );

        // One more delta switches to full-snapshot resync instead of growing unboundedly.
        assert!(q.send(Arc::new(
            json!({ "seq": MAX_META_SUBSCRIBER_PENDING_DELTAS })
        )));
        let inner = q.inner.lock();
        assert!(inner.pending_resync);
        assert!(inner.deltas.is_empty());
        drop(inner);

        // Dropping the sender closes the receiver even if `shared.cancel` has not fired.
        let tx = MetaSubscriberTx(Arc::clone(&q));
        drop(tx);
        assert!(q.inner.lock().sender_closed);
    }
}
