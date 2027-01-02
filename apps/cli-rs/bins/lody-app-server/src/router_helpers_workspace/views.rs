#![forbid(unsafe_code)]

//! Read view capture helpers for `Query::{WorkspaceCatalog, MachineFlock, Schedules, Bots, Interactions}`.

use super::{
    DEFAULT_MACHINE_FLOCK_FAMILIES, MAX_BOT_PAGE_LIMIT, MAX_SCAN_BYTES, MAX_SCAN_ROWS,
    ProjectedViewFrame, ProjectedViewRow, ScheduleMetaSnapshot, WORKSPACE_CATALOG_PREFIXES,
};
use crate::router::AppServerState;
use lody_app::{AppQuery, AppResponse, VerifiedPrincipal};
use lody_app_protocol::next::{
    Error as NextError, MachineId, Message, Position, Revision, RowDetail, SessionId, TurnId,
    WorkspaceId,
};
use lody_engine::LoroEngineHub;
use lody_mobile_projection::workspace_views::{
    machine_flock_row_id, project_bot_row, project_machine_flock_rows, project_schedule_row,
    project_workspace_catalog_rows, slice_window, sort_schedule_rows, stable_row_version,
    workspace_catalog_row_id,
};
use lody_ports::PortErrorKind;
use loro_repo_client::loro_repo_types::RoomKey;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

/// Maps a `PortError` from local Flock/engine reads to canonical `NextError`.
pub(super) fn map_flock_err(err: lody_ports::PortError) -> NextError {
    crate::router_helpers::next_wire::port_op(
        "workspace.flock_read",
        crate::router_helpers::next_wire::OpAccess::Read,
        crate::router_helpers::next_wire::DomainConflictPolicy::Default,
        err,
    )
}

pub(super) fn scan_room_prefixes(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
    room: &RoomKey,
    prefixes: &[&[&str]],
) -> Result<Vec<(Vec<String>, Value)>, NextError> {
    let mut rows = Vec::new();
    let mut remaining_rows = MAX_SCAN_ROWS;
    let mut remaining_bytes = MAX_SCAN_BYTES;
    for prefix in prefixes {
        if remaining_rows == 0 || remaining_bytes == 0 {
            break;
        }
        let batch = match hub.flock_scan_prefix_bounded(
            ws,
            room,
            prefix,
            remaining_rows,
            remaining_bytes,
        ) {
            Ok(batch) => batch,
            Err(err) if err.kind == PortErrorKind::NotFound => continue,
            Err(err) => return Err(map_flock_err(err)),
        };
        for (k, v) in batch {
            let approx_bytes = serde_json::to_vec(&v).map(|b| b.len()).unwrap_or(0);
            remaining_rows = remaining_rows.saturating_sub(1);
            remaining_bytes = remaining_bytes.saturating_sub(approx_bytes);
            rows.push((k, v));
            if remaining_rows == 0 || remaining_bytes == 0 {
                break;
            }
        }
    }
    Ok(rows)
}

/// Shared context passed into canonical workspace view capture helpers.
struct ViewCaptureCtx<'a> {
    server: &'a Arc<AppServerState>,
    ws: &'a WorkspaceId,
    user_id: &'a str,
    machine_id: &'a str,
    meta_rev: u64,
    at: &'a Position,
    limit: usize,
    cancel: &'a CancellationToken,
}

/// Captures `Query::WorkspaceCatalog` from `{ws}:wf:workspace`.
async fn capture_workspace_catalog(
    ctx: &ViewCaptureCtx<'_>,
) -> Result<ProjectedViewFrame, NextError> {
    let hub = ctx
        .server
        .owned_engine_hub
        .clone()
        .ok_or(NextError::Unsupported)?;
    let (ws_c, user_c, machine_c, at_c, cancel_c, meta_rev, limit) = (
        ctx.ws.clone(),
        ctx.user_id.to_owned(),
        ctx.machine_id.to_owned(),
        ctx.at.clone(),
        ctx.cancel.clone(),
        ctx.meta_rev,
        ctx.limit,
    );
    tokio::task::spawn_blocking(move || {
        if cancel_c.is_cancelled() {
            return Err(NextError::Closed);
        }
        let room = RoomKey::flock(format!("{}:wf:workspace", ws_c.0));
        let mut prefixes: Vec<Vec<&str>> = WORKSPACE_CATALOG_PREFIXES
            .iter()
            .map(|p| vec![*p])
            .collect();
        prefixes.push(vec!["gitId", user_c.as_str()]);
        let prefix_refs: Vec<&[&str]> = prefixes.iter().map(Vec::as_slice).collect();
        let raw = scan_room_prefixes(&hub, &ws_c, &room, &prefix_refs)?;
        let projected =
            project_workspace_catalog_rows(&raw, &ws_c.0, &user_c, &machine_c, meta_rev);
        let (window, partial) = slice_window(projected, &at_c, limit);
        let rows = window
            .into_iter()
            .map(|entry| {
                let id = workspace_catalog_row_id(&entry);
                let ver = Revision(stable_row_version(meta_rev, meta_rev, &id));
                ProjectedViewRow {
                    message: Message {
                        id: TurnId(id),
                        version: ver,
                        body: String::new(),
                        detail: Some(RowDetail::WorkspaceCatalog(Box::new(entry))),
                    },
                }
            })
            .collect();
        Ok(ProjectedViewFrame {
            revision: meta_rev,
            rows,
            partial,
        })
    })
    .await
    .map_err(|_| NextError::Unconfirmed)?
}

/// Captures `Query::MachineFlock` from `{ws}:mf:{machine_id}`.
async fn capture_machine_flock(
    ctx: &ViewCaptureCtx<'_>,
    requested_machine_id: &MachineId,
    families: Option<&[String]>,
) -> Result<ProjectedViewFrame, NextError> {
    if requested_machine_id.0 != ctx.machine_id {
        return Err(NextError::Unauthorized);
    }
    let hub = ctx
        .server
        .owned_engine_hub
        .clone()
        .ok_or(NextError::Unsupported)?;
    let (ws_c, machine_c, families_c, at_c, cancel_c, meta_rev, limit) = (
        ctx.ws.clone(),
        requested_machine_id.clone(),
        families.map(|f| f.to_vec()),
        ctx.at.clone(),
        ctx.cancel.clone(),
        ctx.meta_rev,
        ctx.limit,
    );
    tokio::task::spawn_blocking(move || {
        if cancel_c.is_cancelled() {
            return Err(NextError::Closed);
        }
        let room = RoomKey::flock(format!("{}:mf:{}", ws_c.0, machine_c.0));
        let fam_storage: Vec<String> = match &families_c {
            Some(list) => list.clone(),
            None => DEFAULT_MACHINE_FLOCK_FAMILIES
                .iter()
                .map(|s| (*s).to_owned())
                .collect(),
        };
        let prefix_vecs: Vec<Vec<&str>> = fam_storage.iter().map(|s| vec![s.as_str()]).collect();
        let prefix_refs: Vec<&[&str]> = prefix_vecs.iter().map(Vec::as_slice).collect();
        let raw = scan_room_prefixes(&hub, &ws_c, &room, &prefix_refs)?;
        let projected =
            project_machine_flock_rows(&raw, &machine_c, families_c.as_deref(), meta_rev);
        let (window, partial) = slice_window(projected, &at_c, limit);
        let rows = window
            .into_iter()
            .map(|entry| {
                let id = machine_flock_row_id(&entry);
                let ver = Revision(stable_row_version(meta_rev, meta_rev, &id));
                ProjectedViewRow {
                    message: Message {
                        id: TurnId(id),
                        version: ver,
                        body: String::new(),
                        detail: Some(RowDetail::MachineFlock(Box::new(entry))),
                    },
                }
            })
            .collect();
        Ok(ProjectedViewFrame {
            revision: meta_rev,
            rows,
            partial,
        })
    })
    .await
    .map_err(|_| NextError::Unconfirmed)?
}

/// Captures `Query::Schedules` from `DaemonRuntime` (`AppQuery::ListSchedules`).
async fn capture_schedules(
    ctx: &ViewCaptureCtx<'_>,
    caller: &VerifiedPrincipal,
) -> Result<ProjectedViewFrame, NextError> {
    let runtime = ctx
        .server
        .agent_subsystem
        .active_runtime()
        .ok_or(NextError::Busy)?;
    let response = runtime
        .query_async(
            caller,
            AppQuery::ListSchedules {
                workspace_id: ctx.ws.clone(),
                invoking_session_id: None,
                filter_query: None,
                limit: 128,
                offset: 0,
            },
        )
        .await
        .map_err(map_flock_err)?;
    let AppResponse::SchedulesListed { result } = response else {
        return Err(NextError::Unconfirmed);
    };
    let mut rows_out = Vec::new();
    for summary in result.schedules {
        if summary.owner_id.0 != ctx.user_id || summary.machine_id.0 != ctx.machine_id {
            continue;
        }
        let val = serde_json::to_value(&summary).map_err(|_| NextError::Unconfirmed)?;
        if let Some(row) = project_schedule_row(&val) {
            rows_out.push(row);
        }
    }
    let sorted = sort_schedule_rows(rows_out);
    let (window, partial) = slice_window(sorted, ctx.at, ctx.limit);
    let rows = window
        .into_iter()
        .map(|schedule| {
            let id = schedule.schedule_id.clone();
            let ver = Revision(stable_row_version(
                ctx.meta_rev,
                schedule.content_revision,
                &id,
            ));
            ProjectedViewRow {
                message: Message {
                    id: TurnId(id),
                    version: ver,
                    body: String::new(),
                    detail: Some(RowDetail::Schedule(Box::new(schedule))),
                },
            }
        })
        .collect();
    Ok(ProjectedViewFrame {
        revision: ctx.meta_rev,
        rows,
        partial,
    })
}

/// Converts paginated JSON replies from `next/bots.rs` into `ProjectedViewFrame`.
fn finalize_bots_frame(
    items: Vec<Value>,
    meta_rev: u64,
    at: &Position,
    limit: usize,
) -> ProjectedViewFrame {
    let projected: Vec<_> = items.iter().filter_map(project_bot_row).collect();
    let (window, partial) = slice_window(projected, at, limit);
    let rows = window
        .into_iter()
        .map(|bot| {
            let id = bot.id.clone();
            let ver = Revision(stable_row_version(meta_rev, bot.revision, &id));
            ProjectedViewRow {
                message: Message {
                    id: TurnId(id),
                    version: ver,
                    body: String::new(),
                    detail: Some(RowDetail::Bot(Box::new(bot))),
                },
            }
        })
        .collect();
    ProjectedViewFrame {
        revision: meta_rev,
        rows,
        partial,
    }
}

/// Builds the next bounded `next/bots.rs` list query payload.
fn bots_page_request(after: Option<&str>, remaining: usize) -> Value {
    let lim = remaining.clamp(1, MAX_BOT_PAGE_LIMIT);
    match after {
        Some(cursor) => json!({ "action": "list", "after": cursor, "limit": lim }),
        None => json!({ "action": "list", "limit": lim }),
    }
}

/// Loads `ScheduleMetaSnapshot` for optimistic revision checks and `schedule/save` results.
pub(super) async fn load_schedule_meta(
    server: &Arc<AppServerState>,
    caller: &VerifiedPrincipal,
    ws: &WorkspaceId,
    user_id: &str,
    machine_id: &str,
    schedule_id: &str,
) -> Result<Option<ScheduleMetaSnapshot>, NextError> {
    let runtime = server
        .agent_subsystem
        .active_runtime()
        .ok_or(NextError::Busy)?;
    let view = runtime
        .get_local_schedule_definition(caller, ws.clone(), schedule_id.to_owned())
        .await
        .map_err(|err| {
            crate::router_helpers::next_wire::port_op(
                "workspace.schedule_meta",
                crate::router_helpers::next_wire::OpAccess::Read,
                crate::router_helpers::next_wire::DomainConflictPolicy::StaleOnNotFound,
                err,
            )
        })?;
    let Some(view) = view else {
        return Ok(None);
    };
    if view.record.workspace_id != *ws
        || view.record.author_user_id.0 != user_id
        || view.record.machine_id.0 != machine_id
    {
        return Err(NextError::Unauthorized);
    }
    Ok(Some(ScheduleMetaSnapshot {
        content_revision: view.record.content_revision,
        activation_id: view.record.activation_id,
        definition_fingerprint: view.record.definition_fingerprint,
        last_content_activity_id: view.last_content_activity_id,
    }))
}

pub(crate) async fn capture_interactions_frame(
    host: &crate::next::Host,
    session_id: &SessionId,
    limit: usize,
    reverse: bool,
) -> Result<crate::next::source::Frame, NextError> {
    use crate::next::source::{Frame, nav_row};
    use lody_mobile_projection::next_cursors::Anchor;
    let items = host.list_interactions_canonical(session_id).await?;
    let partial = items.len() > limit;
    let mut list: Vec<_> = items
        .into_iter()
        .take(limit)
        .map(|item| {
            let h = item.binding_token.bytes().fold(0x811c_9dc5u32, |a, b| {
                (a ^ u32::from(b)).wrapping_mul(0x0100_0193)
            });
            Message {
                id: TurnId(item.request_id.clone()),
                version: Revision(h.max(1)),
                body: String::new(),
                detail: Some(RowDetail::Interaction(Box::new(item))),
            }
        })
        .collect();
    if reverse {
        list.reverse();
    }
    let mut rev_hash = 0xcbf2_9ce4_8422_2325u64 ^ host.meta.revision();
    for m in &list {
        for b in m.id.0.as_bytes() {
            rev_hash = (rev_hash ^ u64::from(*b)).wrapping_mul(0x0100_0000_01b3);
        }
        rev_hash = (rev_hash ^ u64::from(m.version.0)).wrapping_mul(0x0100_0000_01b3);
    }
    let frame_rev = u64::from(((rev_hash ^ (rev_hash >> 32)) as u32).max(1));
    let total = list.len();
    let rows = list
        .into_iter()
        .enumerate()
        .map(|(i, m)| {
            let c = (i + 1 < total).then(|| Anchor::List(m.id.0.clone()));
            if reverse {
                nav_row(m, c, None)
            } else {
                nav_row(m, None, c)
            }
        })
        .collect();
    Ok(Frame {
        revision: frame_rev,
        rows,
        partial,
        continuation: None,
    })
}

pub(crate) async fn capture_workspace_view_frame(
    host: &crate::next::Host,
    query: &lody_app_protocol::next::Query,
    at: &Position,
    limit: usize,
) -> Result<crate::next::source::Frame, NextError> {
    use crate::next::source::{Frame, nav_row};
    use lody_app_protocol::next::{MAX_ROWS, Query};
    use lody_mobile_projection::next_cursors::Anchor;
    let meta_rev = host.meta.revision();
    let ctx = ViewCaptureCtx {
        server: &host.server,
        ws: &host.owner.ws,
        user_id: &host.owner.user.0,
        machine_id: &host.owner.machine.0,
        meta_rev,
        at,
        limit,
        cancel: &host.cancel,
    };
    let projected = match query {
        Query::WorkspaceCatalog { .. } => capture_workspace_catalog(&ctx).await?,
        Query::MachineFlock {
            machine_id,
            families,
            ..
        } => capture_machine_flock(&ctx, machine_id, families.as_deref()).await?,
        Query::Schedules { .. } => capture_schedules(&ctx, &host.caller()).await?,
        Query::Bots { .. } => {
            let mut items = Vec::new();
            let mut after: Option<String> = None;
            let cap = limit.clamp(1, usize::from(MAX_ROWS));
            while items.len() < cap {
                let reply = host
                    .bots(bots_page_request(
                        after.as_deref(),
                        cap.saturating_sub(items.len()),
                    ))
                    .await?;
                if let Some(arr) = reply.get("items").and_then(Value::as_array) {
                    items.extend(arr.iter().cloned());
                }
                after = reply
                    .get("next")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                if after.is_none() {
                    break;
                }
            }
            finalize_bots_frame(items, meta_rev, at, limit)
        }
        _ => return Err(NextError::InvalidRequest),
    };
    let reverse = !matches!(at, Position::Head | Position::After(_));
    let mut items = projected.rows;
    if reverse {
        items.reverse();
    }
    let total = items.len();
    let rows = items
        .into_iter()
        .enumerate()
        .map(|(i, r)| {
            let c = (i + 1 < total).then(|| Anchor::List(r.message.id.0.clone()));
            if reverse {
                nav_row(r.message, c, None)
            } else {
                nav_row(r.message, None, c)
            }
        })
        .collect();
    Ok(Frame {
        revision: projected.revision,
        rows,
        partial: projected.partial,
        continuation: None,
    })
}
