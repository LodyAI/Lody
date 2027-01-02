//! Compiler-enforced two-phase post-seal Roost send, queue, and create orchestration.
//!
//! Every write path splits strictly at the local durability boundary:
//! - `prepare_*` returns `PortResult<Sealed*>` (`?` is allowed; any failure happens strictly
//!   BEFORE local seal/commit, so callers may safely report `NotSent` / `Err` and retry).
//! - `finish_*` returns `SendTurnResult` or `CreateTurnFinishOutcome` (NEVER `Result<_, _>`):
//!   using `?` after seal is a compile-time error, and every post-seal failure leaves the durable
//!   owed record (`disp:`, `qst:`, or `crt:`) + `pending-roost-dispatches/` index intact, schedules
//!   [`crate::owed_dispatch_owner::OwedDispatchOwner`], and returns `Unknown` (never `NotSent`).

use std::collections::BTreeMap;
use std::sync::Arc;

use lody_mobile_projection::SendTurnResult;
use lody_ports::{
    DataPlaneRoom, PortError, PortErrorKind, PortResult, SessionId, WorkspaceId,
    WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::RoomKey;
use loro_repo_client::{DocHandle, Namespace, ReadMode};
use serde_json::{Value, json};

use super::roost_upload_confirm::{
    RoostPendingUploadTracker, RoostUploadOutcome, confirm_room_upload_bounded,
};
use super::roost_write::{
    AtomicRoostWriteResult, EncryptedSubmission, ROOST_UPLOAD_ACK_TIMEOUT_MS, RoostSendTurnContext,
    RoostUserEntryInput, atomic_write_and_seal_roost_turn_with_parents_and_puts,
    build_lody_message_envelope, build_roost_dispatch_turn_params, build_roost_user_entry,
    dispatch_roost_initial_turn_rpc, latest_sealed_parent, load_roost_writer_identity,
    normalize_roost_input_config, persist_roost_control_receipt, publish_roost_latest_user_msg_cas,
    resolve_roost_e2ee_intent, roost_binding_key_b64, session_roost_and_doc_rooms,
};
use super::turns_helpers::{append_mq_turn_doc_cas, publish_send_meta_cas};
use super::{best_effort_feature_rpc, load_session_meta_fields_cas};
use crate::catalog_sync::WorkspaceCatalogCoordinator;
use crate::host_bridge::{EncryptedTurnAction, EncryptedTurnTarget};
use crate::owed_dispatch::{
    OwedWriteGuard, PendingCreateRowRecord, PendingQueueStampRecord, pending_create_row_index_put,
    pending_dispatch_index_put, remove_pending_create_row, remove_pending_queue_stamp,
    upsert_pending_create_row, upsert_pending_queue_stamp,
};
use crate::owed_dispatch_owner::publish_create_row_meta_cas_with_client;
use crate::rooms::{session_doc_id, session_roost_id};
use crate::roost_index_client::{
    PendingRoostDispatchRecord, remove_pending_roost_dispatch, upsert_pending_roost_dispatch,
};
use crate::runtime::LodyClientRuntime;
use crate::session_sync::WorkspaceSessionCoordinator;
use crate::session_sync_recovery::PendingDispatchMetaAction;

#[cfg(test)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PostSealFaultStep {
    DirectPreSeal,
    DirectAfterSealRequireCurrent,
    DirectUploadTrackerBegin,
    DirectControlReceipt,
    DirectRoomUploadTimeout,
    DirectUploadTrackerFinish,
    DirectReplayGuard,
    DirectPostUploadVerify,
    DirectPublishMetaCas,
    DirectMetaUploadTimeout,
    DirectEncryptedRpc,
    DirectCatalogFlush,
    QueuedPreSeal,
    QueuedDocUploadTimeout,
    QueuedPublishMetaCas,
    QueuedMetaUploadTimeout,
    QueuedCatalogFlush,
    CreatePreSeal,
    CreateUploadTrackerBegin,
    CreateControlReceipt,
    CreateRoomUploadTimeout,
    CreateUploadTrackerFinish,
    CreatePublishMetaCas,
    CreateMetaUploadTimeout,
    CreateCatalogFlush,
}

#[cfg(test)]
tokio::task_local! {
    pub(crate) static INJECTED_POST_SEAL_FAULT: std::cell::Cell<Option<PostSealFaultStep>>;
}

#[cfg(test)]
fn take_injected_fault(step: PostSealFaultStep) -> Option<PortError> {
    INJECTED_POST_SEAL_FAULT
        .try_with(|cell| {
            if cell.get() == Some(step) {
                cell.set(None);
                true
            } else {
                false
            }
        })
        .unwrap_or(false)
        .then(|| {
            PortError::new(
                PortErrorKind::Unavailable,
                format!("injected_fault:{step:?}"),
            )
        })
}

#[cfg(not(test))]
#[inline]
fn take_injected_fault(_step: ()) -> Option<PortError> {
    None
}

macro_rules! check_fault {
    ($step:ident) => {{
        #[cfg(test)]
        {
            take_injected_fault(PostSealFaultStep::$step)
        }
        #[cfg(not(test))]
        {
            drop(take_injected_fault(()));
            None::<PortError>
        }
    }};
}

fn should_track_owed_dispatch(
    runtime: &LodyClientRuntime,
    ws: &WorkspaceId,
    remote_configured: bool,
) -> bool {
    !lody_ports::is_local_workspace_id(&ws.0)
        && (remote_configured || runtime.remote_streams_configured())
}

// ===========================================================================
// Path 1: Direct Roost Send + Replay (shared `finish_direct_roost_turn`)
// ===========================================================================

pub(crate) struct SealedDirectTurn<'a> {
    ctx: RoostSendTurnContext<'a>,
    normalized_cfg: Value,
    write_res: AtomicRoostWriteResult,
    owner_hex: Option<String>,
    encrypted_target: Option<&'a EncryptedTurnTarget<'a>>,
    interrupt_turn_id: Option<&'a str>,
    is_replay: bool,
    remote_configured: bool,
    encrypted: bool,
    track_owed: bool,
    _owed_guard: Option<OwedWriteGuard>,
}

/// Phase 1 (pre-seal, fallible) for direct Roost sends.
///
/// Order: pre-seal checks -> index file (`pending-roost-dispatches/`) -> single SQLite transaction
/// (`CreateOnce + SealOnce + disp:` in `lody_mc_supp_v1`).
pub(crate) async fn prepare_direct_roost_turn<'a>(
    ctx: RoostSendTurnContext<'a>,
    encrypted_input: Option<EncryptedSubmission<'a>>,
    interrupt_turn_id: Option<&'a str>,
) -> PortResult<SealedDirectTurn<'a>> {
    if let Some(err) = check_fault!(DirectPreSeal) {
        return Err(err);
    }
    let (owner_b64, owner_hex) = load_roost_writer_identity(ctx.runtime).await?;
    let normalized_cfg =
        normalize_roost_input_config(ctx.input_config, ctx.composed_text, ctx.meta_fields);
    let roost_entry = build_roost_user_entry(RoostUserEntryInput {
        turn_id: &ctx.turn_id,
        user_id: ctx.user_id,
        timestamp: ctx.iso,
        input_config: &normalized_cfg,
        fallback_prompt: ctx.composed_text,
        author: None,
        user_name: None,
        e2ee_intent: ctx.e2ee_intent,
        derived_from: None,
        background_task_id: ctx.background_task_id,
        is_steer: false,
        meta_fields: ctx.meta_fields,
    });
    let envelope = build_lody_message_envelope(&ctx.turn_id, "primary", &roost_entry);
    let key_b64 = roost_binding_key_b64("message", &ctx.turn_id, "primary");
    let roost = ctx.ns.roost(session_roost_id(ctx.ws, ctx.sid));
    let parents = latest_sealed_parent(&roost).await;
    let target = encrypted_input.as_ref().map(|input| input.target);
    if let Some(input) = encrypted_input {
        let target = input.target;
        if ctx.e2ee_intent.is_none_or(str::is_empty) || normalized_cfg != *ctx.input_config {
            return Err(PortError::new(
                PortErrorKind::Forbidden,
                "e2ee_intent_missing",
            ));
        }
        target.require_current(&ctx)?;
        target.verify(ctx.runtime.e2ee_engine().as_ref()).await?;
        super::roost_access::pregate_workspace_write(ctx.runtime, ctx.ws).await?;
        let (_, fields) = load_session_meta_fields_cas(ctx.runtime, ctx.ws, ctx.sid).await?;
        if fields != *ctx.meta_fields || owner_hex != input.writer || !(input.observed)() {
            return Err(PortError::new(
                PortErrorKind::Conflict,
                "cloud_input_changed",
            ));
        }
        target.require_current(&ctx)?;
        *input.started = true;
    }

    let remote_configured = ctx.session_coord.is_remote_configured();
    let encrypted = target.is_some()
        || matches!(
            ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
            WorkspaceSecurityMode::Encrypted { .. }
        );
    let track_owed = should_track_owed_dispatch(ctx.runtime, ctx.ws, remote_configured);

    // Condition 2: create per-session index file FIRST before sealing message & `disp:`.
    let owed_guard = if track_owed {
        Some(
            ctx.runtime
                .owed_owner()
                .begin_session_write(ctx.ws, ctx.sid)
                .await?,
        )
    } else {
        None
    };

    // Condition 1: commit `disp:` in the EXACT SAME SQLite transaction as `CreateOnce + SealOnce`.
    let extra_puts = if track_owed {
        let disp = PendingRoostDispatchRecord {
            logical_turn_id: ctx.turn_id.clone(),
            physical_turn_id: None,
            created_at_ms: i64::try_from(ctx.now_ms).unwrap_or(i64::MAX),
            mq_item_id: None,
            burned_mq_key: None,
        };
        vec![pending_dispatch_index_put(&disp)?]
    } else {
        Vec::new()
    };

    let write_res = match atomic_write_and_seal_roost_turn_with_parents_and_puts(
        ctx.ns, ctx.ws, ctx.sid, &owner_b64, &key_b64, &envelope, parents, extra_puts,
    )
    .await
    {
        Ok(res) => res,
        Err(err) => {
            drop(owed_guard);
            if track_owed {
                ctx.runtime
                    .owed_owner()
                    .maybe_remove_session_index(ctx.ws, ctx.sid, ctx.ns)
                    .await;
            }
            return Err(err);
        }
    };

    Ok(SealedDirectTurn {
        ctx,
        normalized_cfg,
        write_res,
        owner_hex: Some(owner_hex),
        encrypted_target: target,
        interrupt_turn_id,
        is_replay: false,
        remote_configured,
        encrypted,
        track_owed,
        _owed_guard: owed_guard,
    })
}

/// Phase 1 for replaying an already-sealed pending/seen Roost primary turn without re-sealing.
/// Shares [`finish_direct_roost_turn`] with initial sends.
pub(crate) async fn prepare_replay_roost_direct_turn<'a>(
    ctx: RoostSendTurnContext<'a>,
) -> PortResult<SealedDirectTurn<'a>> {
    let remote_configured = ctx.session_coord.is_remote_configured();
    let encrypted = matches!(
        ctx.runtime.e2ee_engine().workspace_security_mode(ctx.ws),
        WorkspaceSecurityMode::Encrypted { .. }
    );
    let normalized_cfg =
        normalize_roost_input_config(ctx.input_config, ctx.composed_text, ctx.meta_fields);
    let owner_hex = ctx
        .session_coord
        .roost_projection_options_for(ctx.sid)
        .local_owner_hex;
    let track_owed = should_track_owed_dispatch(ctx.runtime, ctx.ws, remote_configured);
    let owed_guard = if track_owed {
        let guard = match ctx
            .runtime
            .owed_owner()
            .begin_session_write(ctx.ws, ctx.sid)
            .await
        {
            Ok(g) => Some(g),
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ctx.ws.0,
                    session_id = %ctx.sid.0,
                    error = %err,
                    "failed to register owed dispatch index file for replay"
                );
                None
            }
        };
        let roost = ctx.ns.roost(session_roost_id(ctx.ws, ctx.sid));
        let disp = PendingRoostDispatchRecord {
            logical_turn_id: ctx.turn_id.clone(),
            physical_turn_id: None,
            created_at_ms: i64::try_from(ctx.now_ms).unwrap_or(i64::MAX),
            mq_item_id: None,
            burned_mq_key: None,
        };
        drop(upsert_pending_roost_dispatch(&roost, &disp).await);
        guard
    } else {
        None
    };

    Ok(SealedDirectTurn {
        ctx,
        normalized_cfg,
        write_res: AtomicRoostWriteResult {
            turn_id_hex: None,
            sealed_hash: None,
            replayed: true,
        },
        owner_hex,
        encrypted_target: None,
        interrupt_turn_id: None,
        is_replay: true,
        remote_configured,
        encrypted,
        track_owed,
        _owed_guard: owed_guard,
    })
}

/// Phase 2 (post-seal, infallible return type) shared by initial direct Roost sends AND replays.
///
/// Returning [`SendTurnResult`] (not `PortResult<SendTurnResult>`) guarantees at compile time
/// that `?` cannot propagate an error after the turn is sealed locally.
pub(crate) async fn finish_direct_roost_turn(sealed: SealedDirectTurn<'_>) -> SendTurnResult {
    let SealedDirectTurn {
        ctx,
        normalized_cfg,
        write_res,
        owner_hex,
        encrypted_target,
        interrupt_turn_id,
        is_replay,
        remote_configured,
        encrypted,
        track_owed,
        _owed_guard,
    } = sealed;

    let roost = ctx.ns.roost(session_roost_id(ctx.ws, ctx.sid));
    let finish_owed_guard = |guard: Option<OwedWriteGuard>| {
        drop(guard);
    };

    // Immediately fence the sealed turn as uncertain before any secondary write so a post-seal
    // failure can never leak `NotSent` on retry (`INV-4`, `REQ-WRITE-08`).
    ctx.session_coord
        .mark_uncertain_input(ctx.sid, ctx.turn_id.clone());

    // Best-effort update `disp:` with the concrete `physical_turn_id` (or ensure `disp:` exists
    // when `CreateOnce` replayed an existing turn without running `index_puts`).
    if track_owed && (write_res.turn_id_hex.is_some() || write_res.replayed) && !is_replay {
        let disp = PendingRoostDispatchRecord {
            logical_turn_id: ctx.turn_id.clone(),
            physical_turn_id: write_res.turn_id_hex.clone(),
            created_at_ms: i64::try_from(ctx.now_ms).unwrap_or(i64::MAX),
            mq_item_id: None,
            burned_mq_key: None,
        };
        drop(upsert_pending_roost_dispatch(&roost, &disp).await);
    }
    finish_owed_guard(_owed_guard);

    // Requirement 4: encrypted permission change after seal must NEVER continue notifying
    // execution AND must NEVER report `NotSent`.
    if let Some(target) = encrypted_target {
        let check_res = check_fault!(DirectAfterSealRequireCurrent)
            .map(Err)
            .unwrap_or_else(|| target.require_current(&ctx));
        if let Err(err) = check_res {
            if track_owed {
                drop(remove_pending_roost_dispatch(&roost, &ctx.turn_id).await);
                ctx.runtime
                    .owed_owner()
                    .maybe_remove_session_index(ctx.ws, ctx.sid, ctx.ns)
                    .await;
            }
            return SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(err.message),
            };
        }
    }

    let tracker_kind = if is_replay {
        "replay_drain"
    } else {
        "user_turn"
    };
    let tracker_res = match check_fault!(DirectUploadTrackerBegin) {
        Some(err) => Err(err),
        None => {
            RoostPendingUploadTracker::begin(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                ctx.session_coord,
                &write_res,
                tracker_kind,
                &ctx.turn_id,
                ctx.now_ms,
                remote_configured,
            )
            .await
        }
    };
    let upload_tracker = match tracker_res {
        Ok(tracker) => tracker,
        Err(err) => {
            if track_owed && err.kind != PortErrorKind::Forbidden {
                ctx.runtime.owed_owner().schedule_session(ctx.ws, ctx.sid);
            }
            ctx.runtime.note_local_edit(
                ctx.ws,
                DataPlaneRoom::RoostStream {
                    session_id: ctx.sid.0.clone(),
                },
            );
            drop(
                ctx.session_coord
                    .refresh_session(ctx.sid, false, true)
                    .await,
            );
            return SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(err.message),
            };
        }
    };

    if !is_replay {
        if let Some(target) = encrypted_target
            && let Err(err) = target.require_current(&ctx)
        {
            let outcome = RoostUploadOutcome::WriteBlocked {
                reason: err.message.clone(),
                http_status: None,
            };
            drop(upload_tracker.finish(ctx.runtime, ctx.ws, &outcome).await);
            if track_owed {
                drop(remove_pending_roost_dispatch(&roost, &ctx.turn_id).await);
                ctx.runtime
                    .owed_owner()
                    .maybe_remove_session_index(ctx.ws, ctx.sid, ctx.ns)
                    .await;
            }
            return SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(err.message),
            };
        }
        let receipt_res = match check_fault!(DirectControlReceipt) {
            Some(err) => Err(err),
            None => {
                persist_roost_control_receipt(
                    ctx.doc,
                    ReadMode::LocalOnly,
                    &ctx.turn_id,
                    ctx.user_id,
                    None,
                )
                .await
            }
        };
        let receipt_doc = match receipt_res {
            Ok(doc_val) => doc_val,
            Err(err) => {
                let outcome = RoostUploadOutcome::OfflineOrTimeout {
                    reason: Some(err.message.clone()),
                };
                drop(upload_tracker.finish(ctx.runtime, ctx.ws, &outcome).await);
                if track_owed && err.kind != PortErrorKind::Forbidden {
                    ctx.runtime.owed_owner().schedule_session(ctx.ws, ctx.sid);
                }
                ctx.runtime.note_local_edit(
                    ctx.ws,
                    DataPlaneRoom::RoostStream {
                        session_id: ctx.sid.0.clone(),
                    },
                );
                drop(
                    ctx.session_coord
                        .refresh_session(ctx.sid, false, true)
                        .await,
                );
                return SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(err.message),
                };
            }
        };
        ctx.session_coord
            .set_doc_value_and_flush(ctx.sid, receipt_doc);
    }

    let target_rooms = session_roost_and_doc_rooms(ctx.ws, ctx.sid);
    let upload = match check_fault!(DirectRoomUploadTimeout) {
        Some(err) => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(err.message),
        },
        None => {
            confirm_room_upload_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                &target_rooms,
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await
        }
    };
    let tracker_finish_res = match check_fault!(DirectUploadTrackerFinish) {
        Some(err) => Err(err),
        None => upload_tracker.finish(ctx.runtime, ctx.ws, &upload).await,
    };
    if let Err(err) = tracker_finish_res {
        if track_owed
            && !matches!(
                upload,
                RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. }
            )
        {
            ctx.runtime.owed_owner().schedule_session(ctx.ws, ctx.sid);
        }
        ctx.runtime.note_local_edit(
            ctx.ws,
            DataPlaneRoom::RoostStream {
                session_id: ctx.sid.0.clone(),
            },
        );
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason: Some(err.message),
        };
    }

    if let Some(reason) = upload.failure_reason(None) {
        match &upload {
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                if track_owed {
                    ctx.runtime.owed_owner().schedule_session(ctx.ws, ctx.sid);
                }
            }
            RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. } => {
                if track_owed {
                    drop(remove_pending_roost_dispatch(&roost, &ctx.turn_id).await);
                    ctx.runtime
                        .owed_owner()
                        .maybe_remove_session_index(ctx.ws, ctx.sid, ctx.ns)
                        .await;
                }
            }
            RoostUploadOutcome::Confirmed => {}
        }
        ctx.runtime.note_local_edit(
            ctx.ws,
            DataPlaneRoom::RoostStream {
                session_id: ctx.sid.0.clone(),
            },
        );
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason,
        };
    }

    // Post-sync TOCTOU replay guard (shared by `is_replay` and `write_res.replayed`).
    let target_primary_turn_id = if is_replay || write_res.replayed {
        let guard_res = match check_fault!(DirectReplayGuard) {
            Some(err) => Err(err),
            None => {
                Box::pin(super::send_replay::evaluate_post_sync_roost_direct_replay(
                    ctx.runtime,
                    ctx.ns,
                    ctx.ws,
                    ctx.sid,
                    ctx.session_coord,
                    &ctx.turn_id,
                    encrypted,
                    remote_configured,
                    owner_hex.as_deref(),
                ))
                .await
            }
        };
        match guard_res {
            Ok(Ok(fresh_primary_id)) => Some(fresh_primary_id),
            Ok(Err(early)) => {
                if track_owed {
                    drop(remove_pending_roost_dispatch(&roost, &ctx.turn_id).await);
                    ctx.runtime
                        .owed_owner()
                        .maybe_remove_session_index(ctx.ws, ctx.sid, ctx.ns)
                        .await;
                }
                // After seal, never leak `NotSent` even if an unexpected early verdict returned it.
                return match early {
                    SendTurnResult::NotSent { reason, .. } => SendTurnResult::Unknown {
                        id: ctx.turn_id,
                        reason: Some(reason),
                    },
                    other => other,
                };
            }
            Err(err) => {
                if track_owed && err.kind != PortErrorKind::Forbidden {
                    ctx.runtime.owed_owner().schedule_session(ctx.ws, ctx.sid);
                }
                drop(
                    ctx.session_coord
                        .refresh_session(ctx.sid, false, true)
                        .await,
                );
                return SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(err.message),
                };
            }
        }
    } else {
        write_res.turn_id_hex.clone()
    };

    if is_replay {
        let receipt_res = match check_fault!(DirectControlReceipt) {
            Some(err) => Err(err),
            None => {
                persist_roost_control_receipt(
                    ctx.doc,
                    ReadMode::LocalOnly,
                    &ctx.turn_id,
                    ctx.user_id,
                    None,
                )
                .await
            }
        };
        match receipt_res {
            Ok(receipt_doc) => {
                ctx.session_coord
                    .set_doc_value_and_flush(ctx.sid, receipt_doc);
            }
            Err(err) => {
                if track_owed && err.kind != PortErrorKind::Forbidden {
                    ctx.runtime.owed_owner().schedule_session(ctx.ws, ctx.sid);
                }
                drop(
                    ctx.session_coord
                        .refresh_session(ctx.sid, false, true)
                        .await,
                );
                return SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(err.message),
                };
            }
        }
    }

    // Requirement 4: verify encrypted target before publishing `:meta` / waking execution.
    if let Some(target) = encrypted_target {
        let verify_res = match check_fault!(DirectPostUploadVerify) {
            Some(err) => Err(err),
            None => match target.verify(ctx.runtime.e2ee_engine().as_ref()).await {
                Ok(()) => target.require_current(&ctx),
                Err(err) => Err(err),
            },
        };
        if let Err(err) = verify_res {
            if track_owed {
                drop(remove_pending_roost_dispatch(&roost, &ctx.turn_id).await);
                ctx.runtime
                    .owed_owner()
                    .maybe_remove_session_index(ctx.ws, ctx.sid, ctx.ns)
                    .await;
            }
            return SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(err.message),
            };
        }
    }

    let publish_res = match check_fault!(DirectPublishMetaCas) {
        Some(err) => Err(err),
        None => {
            Box::pin(publish_roost_latest_user_msg_cas(
                ctx.runtime,
                ctx.ws,
                ctx.ns,
                ctx.sid,
                &ctx.turn_id,
                target_primary_turn_id.as_deref(),
                ctx.now_ms,
                remote_configured,
                encrypted,
                owner_hex.as_deref(),
            ))
            .await
        }
    };
    if let Err(err) = publish_res {
        if track_owed && err.kind != PortErrorKind::Forbidden {
            ctx.runtime.owed_owner().schedule_session(ctx.ws, ctx.sid);
        }
        drop(ctx.catalog_coord.flush_after_mutation().await);
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason: Some(err.message),
        };
    }

    let meta_rooms: Vec<RoomKey> = if is_replay {
        vec![RoomKey::doc(session_doc_id(ctx.sid)), RoomKey::meta()]
    } else {
        vec![RoomKey::meta()]
    };
    let meta_upload = match check_fault!(DirectMetaUploadTimeout) {
        Some(err) => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(err.message),
        },
        None => {
            confirm_room_upload_bounded(
                ctx.runtime,
                ctx.ns,
                ctx.ws,
                ctx.sid,
                &meta_rooms,
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await
        }
    };
    if let Some(reason) = meta_upload.failure_reason(None) {
        match &meta_upload {
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                if track_owed {
                    ctx.runtime.owed_owner().schedule_session(ctx.ws, ctx.sid);
                }
            }
            RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. } => {
                if track_owed {
                    drop(remove_pending_roost_dispatch(&roost, &ctx.turn_id).await);
                    ctx.runtime
                        .owed_owner()
                        .maybe_remove_session_index(ctx.ws, ctx.sid, ctx.ns)
                        .await;
                }
            }
            RoostUploadOutcome::Confirmed => {}
        }
        if let Err(err) = ctx.catalog_coord.flush_after_mutation().await {
            lody_telemetry::tracing::warn!(
                workspace_id = %ctx.ws.0,
                session_id = %ctx.sid.0,
                error = %err,
                "catalog flush after unconfirmed meta upload failed"
            );
        }
        drop(
            ctx.session_coord
                .refresh_session(ctx.sid, false, true)
                .await,
        );
        return SendTurnResult::Unknown {
            id: ctx.turn_id,
            reason,
        };
    }

    // `:meta` upload confirmed: clear `disp:` FIRST, then remove index file under lock if empty.
    if track_owed {
        drop(remove_pending_roost_dispatch(&roost, &ctx.turn_id).await);
        ctx.runtime
            .owed_owner()
            .maybe_remove_session_index(ctx.ws, ctx.sid, ctx.ns)
            .await;
    }
    if is_replay {
        ctx.session_coord.clear_steer_receipt(ctx.sid, &ctx.turn_id);
    }
    ctx.session_coord
        .clear_uncertain_input(ctx.sid, &ctx.turn_id);

    if let Some(expected_turn_id) = interrupt_turn_id
        && !ctx.target_machine_id.is_empty()
        && let Ok(cancel_id) = crate::util::random_uuid_v4()
    {
        drop(
            best_effort_feature_rpc(
                ctx.runtime,
                ctx.ws,
                ctx.target_machine_id,
                "session/cancel",
                json!({
                    "sessionId": ctx.sid.0,
                    "turnId": expected_turn_id,
                    "cancelId": cancel_id,
                    "pauseInbox": false,
                }),
            )
            .await,
        );
    }

    let mut rpc_accepted = Some(false);
    let activation = if let Some(target) = encrypted_target {
        if let Err(err) = target.require_current(&ctx) {
            return SendTurnResult::Unknown {
                id: ctx.turn_id,
                reason: Some(err.message),
            };
        }
        let rpc_res = match check_fault!(DirectEncryptedRpc) {
            Some(err) => Err(err),
            None => match ctx.runtime.host_bridge_ref().remote_machine_rpc() {
                Some(rpc) => {
                    rpc.send_encrypted_turn(
                        target,
                        EncryptedTurnAction::Dispatch {
                            id: &ctx.turn_id,
                            timestamp: ctx.iso,
                            config: &normalized_cfg,
                        },
                    )
                    .await
                }
                None => Err(PortError::capability_unavailable("encrypted_turn")),
            },
        };
        match rpc_res {
            Ok(opt) => opt.map(|reply| reply.result),
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    workspace_id = %ctx.ws.0,
                    session_id = %ctx.sid.0,
                    turn_id = %ctx.turn_id,
                    error = %err,
                    "encrypted fast-path dispatch RPC failed after meta confirm"
                );
                return SendTurnResult::Unknown {
                    id: ctx.turn_id,
                    reason: Some(err.message),
                };
            }
        }
    } else if ctx.target_machine_id.is_empty() {
        None
    } else {
        let rpc_res = best_effort_feature_rpc(
            ctx.runtime,
            ctx.ws,
            ctx.target_machine_id,
            "session/dispatch-turn",
            build_roost_dispatch_turn_params(
                &ctx.sid.0,
                &ctx.turn_id,
                ctx.user_id,
                ctx.iso,
                &normalized_cfg,
                ctx.background_task_id,
            ),
        )
        .await;
        let accepted = rpc_res
            .as_ref()
            .ok()
            .and_then(|reply| reply.get("accepted").and_then(Value::as_bool))
            == Some(true);
        let error_kind = rpc_res.as_ref().err().map(|err| format!("{:?}", err.kind));
        lody_telemetry::tracing::debug!(
            target: "lody_diagnostics::pipeline",
            stage = "dispatch_rpc",
            session_id = %ctx.sid.0,
            input_id = %ctx.turn_id,
            target_machine_id = %ctx.target_machine_id,
            accepted,
            error_kind = error_kind.as_deref().unwrap_or(""),
            "pipeline stage"
        );
        rpc_res.ok()
    };
    if let Some(reply) = activation {
        let accepted = reply.get("accepted").and_then(Value::as_bool) == Some(true);
        if accepted {
            ctx.session_coord
                .mark_rpc_delivered(ctx.sid, ctx.turn_id.clone());
        }
        rpc_accepted = Some(accepted);
    }

    let flush_res = match check_fault!(DirectCatalogFlush) {
        Some(err) => Err(err),
        None => {
            if is_replay {
                ctx.catalog_coord.flush_after_mutation().await
            } else {
                ctx.catalog_coord
                    .flush_session_after_mutation(ctx.sid)
                    .await
            }
        }
    };
    if let Err(err) = flush_res {
        lody_telemetry::tracing::warn!(
            workspace_id = %ctx.ws.0,
            session_id = %ctx.sid.0,
            error = %err,
            "catalog flush after confirmed direct send failed"
        );
    }
    drop(
        ctx.session_coord
            .refresh_session(ctx.sid, false, true)
            .await,
    );
    SendTurnResult::Accepted {
        id: ctx.turn_id,
        rpc_accepted,
    }
}

// ===========================================================================
// Path 2: Queued Roost Send (`prepare_roost_queued_send` / `finish_roost_queued_send`)
// ===========================================================================

pub(crate) struct SealedQueuedSend<'a> {
    runtime: &'a LodyClientRuntime,
    ws: &'a WorkspaceId,
    ns: &'a Namespace,
    sid: &'a SessionId,
    catalog: &'a Arc<WorkspaceCatalogCoordinator>,
    sessions: &'a Arc<WorkspaceSessionCoordinator>,
    input_id: String,
    now_ms: u64,
    updated_doc: Value,
    already_recorded: bool,
    remote_configured: bool,
    track_owed: bool,
    _owed_guard: Option<OwedWriteGuard>,
}

/// Phase 1 (pre-commit, fallible) for Roost queued sends (`cloud_canonical.rs` and `rpc/turns.rs`).
///
/// Strict ordering (Conditions 1 & 2):
/// 1. Create per-session index file (`pending-roost-dispatches/`).
/// 2. Write `qst:<sha256(input_id)>` in `lody_mc_supp_v1` BEFORE writing `:s:<sid>.mq`
///    (separate SQLite rooms; if crash occurs before `mq` write, `OwedDispatchOwner` clears `qst:`
///    harmlessly without writing `:meta`).
/// 3. Append item to `:s:<sid>.mq` via CAS. If step 3 fails, clean up `qst:` + index and return
///    `Err` (`NotStarted`).
#[expect(
    clippy::too_many_arguments,
    reason = "one write carries the full send context"
)]
pub(crate) async fn prepare_roost_queued_send<'a>(
    runtime: &'a LodyClientRuntime,
    ws: &'a WorkspaceId,
    ns: &'a Namespace,
    sid: &'a SessionId,
    doc: &DocHandle,
    catalog: &'a Arc<WorkspaceCatalogCoordinator>,
    sessions: &'a Arc<WorkspaceSessionCoordinator>,
    input_id: String,
    user_id: &str,
    mq_item: &Value,
    now_ms: u64,
) -> PortResult<SealedQueuedSend<'a>> {
    if let Some(err) = check_fault!(QueuedPreSeal) {
        return Err(err);
    }
    let remote_configured = sessions.is_remote_configured();
    let track_owed = should_track_owed_dispatch(runtime, ws, remote_configured);
    let roost = ns.roost(session_roost_id(ws, sid));

    // Step 1: index file FIRST.
    let owed_guard = if track_owed {
        Some(runtime.owed_owner().begin_session_write(ws, sid).await?)
    } else {
        None
    };

    // Step 2: owed `qst:` BEFORE `:s:<sid>.mq`.
    if track_owed {
        let qst = PendingQueueStampRecord {
            logical_turn_id: input_id.clone(),
            created_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
        };
        if let Err(err) = upsert_pending_queue_stamp(&roost, &qst).await {
            drop(owed_guard);
            runtime
                .owed_owner()
                .maybe_remove_session_index(ws, sid, ns)
                .await;
            return Err(super::roost_ops::map_roost_read_error(runtime, ws, err).await);
        }
    }

    // Step 3: commit `:s:<sid>.mq`.
    let (updated_doc, _, _, already_recorded) =
        match append_mq_turn_doc_cas(doc, ReadMode::LocalOnly, &input_id, user_id, mq_item).await {
            Ok(tuple) => tuple,
            Err(err) => {
                if track_owed {
                    drop(remove_pending_queue_stamp(&roost, &input_id).await);
                }
                drop(owed_guard);
                if track_owed {
                    runtime
                        .owed_owner()
                        .maybe_remove_session_index(ws, sid, ns)
                        .await;
                }
                return Err(err);
            }
        };

    Ok(SealedQueuedSend {
        runtime,
        ws,
        ns,
        sid,
        catalog,
        sessions,
        input_id,
        now_ms,
        updated_doc,
        already_recorded,
        remote_configured,
        track_owed,
        _owed_guard: owed_guard,
    })
}

/// Phase 2 (post-commit, infallible return type) for Roost queued sends.
///
/// Requirement 5: catalog flush failure after confirmed queue write logs only, never returns `Err`.
pub(crate) async fn finish_roost_queued_send(sealed: SealedQueuedSend<'_>) -> SendTurnResult {
    let SealedQueuedSend {
        runtime,
        ws,
        ns,
        sid,
        catalog,
        sessions,
        input_id,
        now_ms,
        updated_doc,
        already_recorded,
        remote_configured,
        track_owed,
        _owed_guard,
    } = sealed;

    let roost = ns.roost(session_roost_id(ws, sid));
    drop(_owed_guard);

    if already_recorded {
        if track_owed {
            drop(remove_pending_queue_stamp(&roost, &input_id).await);
            runtime
                .owed_owner()
                .maybe_remove_session_index(ws, sid, ns)
                .await;
        }
        sessions.set_doc_value_and_flush(sid, updated_doc);
        drop(sessions.refresh_session(sid, false, true).await);
        return SendTurnResult::Unknown {
            id: input_id,
            reason: Some("queue_item_removed".to_owned()),
        };
    }

    let doc_room = RoomKey::doc(session_doc_id(sid));
    sessions.mark_uncertain_input(sid, input_id.clone());
    sessions.set_doc_value_and_flush(sid, updated_doc);

    let doc_upload = match check_fault!(QueuedDocUploadTimeout) {
        Some(err) => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(err.message),
        },
        None => {
            confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                std::slice::from_ref(&doc_room),
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await
        }
    };
    if let Some(reason) = doc_upload.failure_reason(None) {
        match &doc_upload {
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                if track_owed {
                    runtime.owed_owner().schedule_session(ws, sid);
                }
            }
            RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. } => {
                if track_owed {
                    drop(remove_pending_queue_stamp(&roost, &input_id).await);
                    runtime
                        .owed_owner()
                        .maybe_remove_session_index(ws, sid, ns)
                        .await;
                }
            }
            RoostUploadOutcome::Confirmed => {}
        }
        drop(sessions.refresh_session(sid, false, true).await);
        return SendTurnResult::Unknown {
            id: input_id,
            reason,
        };
    }

    let publish_res = match check_fault!(QueuedPublishMetaCas) {
        Some(err) => Err(err),
        None => publish_send_meta_cas(runtime, ws, ns, sid, &input_id, now_ms, false).await,
    };
    if let Err(err) = publish_res {
        if track_owed && err.kind != PortErrorKind::Forbidden {
            runtime.owed_owner().schedule_session(ws, sid);
        }
        drop(sessions.refresh_session(sid, false, true).await);
        return SendTurnResult::Unknown {
            id: input_id,
            reason: Some(err.message),
        };
    }

    let meta_upload = match check_fault!(QueuedMetaUploadTimeout) {
        Some(err) => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(err.message),
        },
        None => {
            confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                &[RoomKey::meta()],
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await
        }
    };
    if let Some(reason) = meta_upload.failure_reason(None) {
        match &meta_upload {
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                if track_owed {
                    runtime.owed_owner().schedule_session(ws, sid);
                }
            }
            RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. } => {
                if track_owed {
                    drop(remove_pending_queue_stamp(&roost, &input_id).await);
                    runtime
                        .owed_owner()
                        .maybe_remove_session_index(ws, sid, ns)
                        .await;
                }
            }
            RoostUploadOutcome::Confirmed => {}
        }
        if let Err(err) = catalog.flush_after_mutation().await {
            lody_telemetry::tracing::warn!(
                workspace_id = %ws.0,
                session_id = %sid.0,
                error = %err,
                "catalog flush after unconfirmed queue meta upload failed"
            );
        }
        drop(sessions.refresh_session(sid, false, true).await);
        return SendTurnResult::Unknown {
            id: input_id,
            reason,
        };
    }

    // `:meta` upload confirmed: clear `qst:` FIRST, then remove index file under lock if empty.
    if track_owed {
        drop(remove_pending_queue_stamp(&roost, &input_id).await);
        runtime
            .owed_owner()
            .maybe_remove_session_index(ws, sid, ns)
            .await;
    }
    sessions.clear_uncertain_input(sid, &input_id);

    // Requirement 5: catalog flush failure after confirmed queue write logs only.
    let flush_res = match check_fault!(QueuedCatalogFlush) {
        Some(err) => Err(err),
        None => catalog.flush_after_mutation().await,
    };
    if let Err(err) = flush_res {
        lody_telemetry::tracing::warn!(
            workspace_id = %ws.0,
            session_id = %sid.0,
            error = %err,
            "catalog flush after confirmed queued send failed"
        );
    }
    drop(sessions.refresh_session(sid, false, true).await);
    SendTurnResult::Queued {
        id: input_id,
        revision_id: None,
    }
}

// ===========================================================================
// Path 3: Create Roost Session (`prepare_roost_create_turn` / `finish_roost_create_session`)
// ===========================================================================

pub(crate) struct SealedCreateTurn<'a> {
    runtime: &'a LodyClientRuntime,
    ws: &'a WorkspaceId,
    ns: &'a Namespace,
    sid: &'a SessionId,
    doc: &'a DocHandle,
    catalog: &'a Arc<WorkspaceCatalogCoordinator>,
    sessions: &'a Arc<WorkspaceSessionCoordinator>,
    machine_id: String,
    turn_id: String,
    user_id: String,
    now_ms: u64,
    iso: String,
    normalized_cfg: Value,
    meta_fields: BTreeMap<String, Value>,
    write_res: AtomicRoostWriteResult,
    remote_configured: bool,
    track_owed: bool,
    _owed_guard: Option<OwedWriteGuard>,
}

pub(crate) struct CreateTurnFinishOutcome {
    pub confirmed: bool,
    pub rpc_accepted: bool,
}

impl CreateTurnFinishOutcome {
    pub(crate) fn into_send_turn_result(self, input_id: String) -> SendTurnResult {
        if self.confirmed {
            SendTurnResult::Accepted {
                id: input_id,
                rpc_accepted: Some(self.rpc_accepted),
            }
        } else {
            SendTurnResult::Unknown {
                id: input_id,
                reason: None,
            }
        }
    }
}

/// Phase 1 (pre-seal, fallible) for creating a Roost session with an initial user turn.
///
/// Order: index file (`pending-roost-dispatches/`) -> single SQLite transaction
/// (`CreateOnce + SealOnce + crt:` in `lody_mc_supp_v1`).
#[expect(
    clippy::too_many_arguments,
    reason = "one write carries the full send context"
)]
pub(crate) async fn prepare_roost_create_turn<'a>(
    runtime: &'a LodyClientRuntime,
    ws: &'a WorkspaceId,
    ns: &'a Namespace,
    sid: &'a SessionId,
    doc: &'a DocHandle,
    catalog: &'a Arc<WorkspaceCatalogCoordinator>,
    sessions: &'a Arc<WorkspaceSessionCoordinator>,
    remote_configured: bool,
    machine_id: &str,
    turn_id: &str,
    user_id: &str,
    now_ms: u64,
    iso: &str,
    composed_text: &str,
    raw_input_config: &Value,
    existing_intent: Option<String>,
    meta_fields: BTreeMap<String, Value>,
) -> PortResult<SealedCreateTurn<'a>> {
    if let Some(err) = check_fault!(CreatePreSeal) {
        return Err(err);
    }
    let normalized_cfg =
        normalize_roost_input_config(raw_input_config, composed_text, &meta_fields);
    let intent_opt = resolve_roost_e2ee_intent(
        runtime,
        ws,
        machine_id,
        sid,
        turn_id,
        raw_input_config,
        &normalized_cfg,
        existing_intent,
    )
    .await?;
    let (owner_b64, _owner_hex) = load_roost_writer_identity(runtime).await?;
    let roost_entry = build_roost_user_entry(RoostUserEntryInput {
        turn_id,
        user_id,
        timestamp: iso,
        input_config: &normalized_cfg,
        fallback_prompt: composed_text,
        author: None,
        user_name: None,
        e2ee_intent: intent_opt.as_deref(),
        derived_from: None,
        background_task_id: None,
        is_steer: false,
        meta_fields: &meta_fields,
    });
    let envelope = build_lody_message_envelope(turn_id, "primary", &roost_entry);
    let key_b64 = roost_binding_key_b64("message", turn_id, "primary");
    let roost = ns.roost(session_roost_id(ws, sid));
    let parents = latest_sealed_parent(&roost).await;

    let track_owed = should_track_owed_dispatch(runtime, ws, remote_configured);

    // Condition 2: create per-session index file FIRST before sealing initial turn & `crt:`.
    let owed_guard = if track_owed {
        Some(runtime.owed_owner().begin_session_write(ws, sid).await?)
    } else {
        None
    };

    // Condition 1: commit `crt:` in the EXACT SAME SQLite transaction as `CreateOnce + SealOnce`.
    let extra_puts = if track_owed {
        let crt = PendingCreateRowRecord {
            logical_turn_id: turn_id.to_string(),
            physical_turn_id: None,
            created_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
            meta_fields: meta_fields.clone(),
        };
        vec![pending_create_row_index_put(&crt)?]
    } else {
        Vec::new()
    };

    let write_res = match atomic_write_and_seal_roost_turn_with_parents_and_puts(
        ns, ws, sid, &owner_b64, &key_b64, &envelope, parents, extra_puts,
    )
    .await
    {
        Ok(res) => res,
        Err(err) => {
            drop(owed_guard);
            if track_owed {
                runtime
                    .owed_owner()
                    .maybe_remove_session_index(ws, sid, ns)
                    .await;
            }
            return Err(err);
        }
    };

    Ok(SealedCreateTurn {
        runtime,
        ws,
        ns,
        sid,
        doc,
        catalog,
        sessions,
        machine_id: machine_id.to_string(),
        turn_id: turn_id.to_string(),
        user_id: user_id.to_string(),
        now_ms,
        iso: iso.to_string(),
        normalized_cfg,
        meta_fields,
        write_res,
        remote_configured,
        track_owed,
        _owed_guard: owed_guard,
    })
}

/// Phase 2 (post-seal, infallible return type) for creating a Roost session and publishing `:meta`.
///
/// Shares Condition 4 `:meta` publishing rules with [`crate::owed_dispatch_owner::OwedDispatchOwner`]
/// (re-checks permissions, never resurrects deleted/archived sessions, fills missing fields only
/// when a remote row already exists).
pub(crate) async fn finish_roost_create_session(
    sealed: SealedCreateTurn<'_>,
) -> CreateTurnFinishOutcome {
    let SealedCreateTurn {
        runtime,
        ws,
        ns,
        sid,
        doc,
        catalog,
        sessions,
        machine_id,
        turn_id,
        user_id,
        now_ms,
        iso,
        normalized_cfg,
        meta_fields,
        write_res,
        remote_configured,
        track_owed,
        _owed_guard,
    } = sealed;

    let roost = ns.roost(session_roost_id(ws, sid));
    sessions.mark_uncertain_input(sid, turn_id.clone());

    let crt_record = PendingCreateRowRecord {
        logical_turn_id: turn_id.clone(),
        physical_turn_id: write_res.turn_id_hex.clone(),
        created_at_ms: i64::try_from(now_ms).unwrap_or(i64::MAX),
        meta_fields,
    };
    if track_owed && (write_res.turn_id_hex.is_some() || write_res.replayed) {
        drop(upsert_pending_create_row(&roost, &crt_record).await);
    }
    drop(_owed_guard);

    let tracker_res = match check_fault!(CreateUploadTrackerBegin) {
        Some(err) => Err(err),
        None => {
            RoostPendingUploadTracker::begin(
                runtime,
                ns,
                ws,
                sid,
                sessions,
                &write_res,
                "initial_turn",
                &turn_id,
                now_ms,
                remote_configured,
            )
            .await
        }
    };
    let upload_tracker = match tracker_res {
        Ok(tracker) => tracker,
        Err(err) => {
            if track_owed && err.kind != PortErrorKind::Forbidden {
                runtime.owed_owner().schedule_session(ws, sid);
            }
            runtime.note_local_edit(
                ws,
                DataPlaneRoom::RoostStream {
                    session_id: sid.0.clone(),
                },
            );
            return CreateTurnFinishOutcome {
                confirmed: false,
                rpc_accepted: false,
            };
        }
    };

    let receipt_res = match check_fault!(CreateControlReceipt) {
        Some(err) => Err(err),
        None => {
            persist_roost_control_receipt(doc, ReadMode::LocalOnly, &turn_id, &user_id, None).await
        }
    };
    if let Err(err) = receipt_res {
        let outcome = RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(err.message),
        };
        drop(upload_tracker.finish(runtime, ws, &outcome).await);
        if track_owed {
            runtime.owed_owner().schedule_session(ws, sid);
        }
        runtime.note_local_edit(
            ws,
            DataPlaneRoom::RoostStream {
                session_id: sid.0.clone(),
            },
        );
        return CreateTurnFinishOutcome {
            confirmed: false,
            rpc_accepted: false,
        };
    }

    let target_rooms = session_roost_and_doc_rooms(ws, sid);
    let upload = match check_fault!(CreateRoomUploadTimeout) {
        Some(err) => RoostUploadOutcome::OfflineOrTimeout {
            reason: Some(err.message),
        },
        None => {
            confirm_room_upload_bounded(
                runtime,
                ns,
                ws,
                sid,
                &target_rooms,
                remote_configured,
                ROOST_UPLOAD_ACK_TIMEOUT_MS,
            )
            .await
        }
    };
    let tracker_finish_res = match check_fault!(CreateUploadTrackerFinish) {
        Some(err) => Err(err),
        None => upload_tracker.finish(runtime, ws, &upload).await,
    };
    if tracker_finish_res.is_err() || upload != RoostUploadOutcome::Confirmed {
        match &upload {
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                if track_owed {
                    runtime.owed_owner().schedule_session(ws, sid);
                }
            }
            RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. } => {
                if track_owed {
                    drop(remove_pending_create_row(&roost, &turn_id).await);
                    runtime
                        .owed_owner()
                        .maybe_remove_session_index(ws, sid, ns)
                        .await;
                }
            }
            RoostUploadOutcome::Confirmed => {
                if track_owed {
                    runtime.owed_owner().schedule_session(ws, sid);
                }
            }
        }
        runtime.note_local_edit(
            ws,
            DataPlaneRoom::RoostStream {
                session_id: sid.0.clone(),
            },
        );
        return CreateTurnFinishOutcome {
            confirmed: false,
            rpc_accepted: false,
        };
    }

    // Re-check write permission before publishing `:meta` (Condition 4).
    if super::roost_access::pregate_workspace_write(runtime, ws)
        .await
        .is_err()
        || runtime.is_workspace_receive_halted(ws)
    {
        // The background owner decides: it clears the record when the role is read-only and keeps
        // it when writing is only blocked for now (for example a locked encrypted workspace).
        if track_owed {
            runtime.owed_owner().schedule_session(ws, sid);
        }
        return CreateTurnFinishOutcome {
            confirmed: false,
            rpc_accepted: false,
        };
    }

    let publish_action = match check_fault!(CreatePublishMetaCas) {
        Some(_) => PendingDispatchMetaAction::RetryLater,
        None => {
            publish_create_row_meta_cas_with_client(ns, runtime.repo_client(), ws, sid, &crt_record)
                .await
        }
    };
    match publish_action {
        PendingDispatchMetaAction::NeedsMetaUpload => {}
        PendingDispatchMetaAction::Done => {
            // Session was soft-deleted or archived remotely: do NOT resurrect, clear `crt:`.
            if track_owed {
                drop(remove_pending_create_row(&roost, &turn_id).await);
                runtime
                    .owed_owner()
                    .maybe_remove_session_index(ws, sid, ns)
                    .await;
            }
            return CreateTurnFinishOutcome {
                confirmed: false,
                rpc_accepted: false,
            };
        }
        PendingDispatchMetaAction::RetryLater => {
            if track_owed {
                runtime.owed_owner().schedule_session(ws, sid);
            }
            return CreateTurnFinishOutcome {
                confirmed: false,
                rpc_accepted: false,
            };
        }
        PendingDispatchMetaAction::SkipWithoutRetry => {
            return CreateTurnFinishOutcome {
                confirmed: false,
                rpc_accepted: false,
            };
        }
    }

    let (meta_upload, rpc_accepted) = match check_fault!(CreateMetaUploadTimeout) {
        Some(err) => (
            RoostUploadOutcome::OfflineOrTimeout {
                reason: Some(err.message),
            },
            false,
        ),
        None => {
            dispatch_roost_initial_turn_rpc(
                runtime,
                ws,
                ns,
                sid,
                sessions,
                &machine_id,
                &turn_id,
                &user_id,
                &iso,
                &normalized_cfg,
            )
            .await
        }
    };

    let flush_res = match check_fault!(CreateCatalogFlush) {
        Some(err) => Err(err),
        None => catalog.flush_after_mutation().await,
    };
    if let Err(err) = flush_res {
        lody_telemetry::tracing::warn!(
            workspace_id = %ws.0,
            session_id = %sid.0,
            error = %err,
            "catalog flush after createSession meta publish failed"
        );
    }

    lody_telemetry::tracing::debug!(
        target: "lody_diagnostics::pipeline",
        stage = "create_publish",
        session_id = %sid.0,
        input_id = %turn_id,
        meta_upload = ?meta_upload,
        rpc_accepted,
        "pipeline stage"
    );

    if meta_upload != RoostUploadOutcome::Confirmed {
        match &meta_upload {
            RoostUploadOutcome::OfflineOrTimeout { .. } => {
                if track_owed {
                    runtime.owed_owner().schedule_session(ws, sid);
                }
            }
            RoostUploadOutcome::WriteBlocked { .. } | RoostUploadOutcome::Terminal { .. } => {
                if track_owed {
                    drop(remove_pending_create_row(&roost, &turn_id).await);
                    runtime
                        .owed_owner()
                        .maybe_remove_session_index(ws, sid, ns)
                        .await;
                }
            }
            RoostUploadOutcome::Confirmed => {}
        }
        return CreateTurnFinishOutcome {
            confirmed: false,
            rpc_accepted: false,
        };
    }

    // `:meta` upload confirmed: clear `crt:` FIRST, then remove index file under lock if empty.
    if track_owed {
        drop(remove_pending_create_row(&roost, &turn_id).await);
        runtime
            .owed_owner()
            .maybe_remove_session_index(ws, sid, ns)
            .await;
    }
    sessions.clear_uncertain_input(sid, &turn_id);
    CreateTurnFinishOutcome {
        confirmed: true,
        rpc_accepted,
    }
}
