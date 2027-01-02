#![forbid(unsafe_code)]

//! Real handlers for `navigation/moveSection` and `navigation/moveSession`
//! plus shared `pinSection` Flock loading reused by `next/navigation_source.rs`.

use super::plan::{parse_validated, require_ws, to_value};
use super::views::scan_room_prefixes;
use crate::next::Host;
use crate::next::source::{Frame, ListIndex, nav_row};
use lody_app::local_roost;
use lody_app_protocol::navigation::{NavigationList, NavigationPart};
use lody_app_protocol::next::{Error as NextError, Position, WorkspaceId};
use lody_app_protocol::workspace_commands::{
    NavigationMoveSectionParams, NavigationMoveSectionResult, NavigationMoveSessionParams,
    NavigationMoveSessionResult,
};
use lody_client::desktop_workspace::NextMeta;
use lody_engine::LoroEngineHub;
use lody_mobile_projection::catalog::PinSection;
use lody_mobile_projection::navigation::{NavSessionMeta, NavigationMachineInfo};
use lody_mobile_projection::navigation_cache::{parse_pin_section_rows, parse_pin_section_value};
use lody_mobile_projection::next_cursors::Anchor;
use lody_mobile_projection::next_list;
use lody_mobile_projection::status_rules::{
    MovePlacementError, RawTier, compare_fractional_indices, compare_manual_order,
    is_pin_order_key, plan_move_order_key, plan_section_move_order_key,
};
use loro_repo_client::loro_repo_types::RoomKey;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum MoveTargetGroup {
    Focus,
    Pinned { section_id: Option<String> },
}

/// Parses `navigation/moveSession` `targetGroup`.
/// Matches Electron's `view-transports.ts` encoding (`focus`, `pinned`, `pinned:<id>`)
/// and also accepts `NavGroupDetail.key` (`pinSection:<id>`).
pub(super) fn parse_target_group(raw: Option<&str>) -> Result<MoveTargetGroup, NextError> {
    match raw {
        None | Some("focus") => Ok(MoveTargetGroup::Focus),
        Some("pinned") => Ok(MoveTargetGroup::Pinned { section_id: None }),
        Some(other) => {
            let sec_id = other
                .strip_prefix("pinned:")
                .or_else(|| other.strip_prefix("pinSection:"))
                .ok_or(NextError::InvalidRequest)?;
            let trimmed = sec_id.trim();
            if trimmed.is_empty() || trimmed != sec_id || trimmed.chars().any(char::is_control) {
                return Err(NextError::InvalidRequest);
            }
            Ok(MoveTargetGroup::Pinned {
                section_id: Some(trimmed.to_owned()),
            })
        }
    }
}

fn map_placement_err(err: MovePlacementError) -> NextError {
    match err {
        MovePlacementError::NeighborNotFound | MovePlacementError::InvalidOrder => {
            NextError::InvalidRequest
        }
    }
}

fn non_empty_meta_str<'a>(meta: &'a Map<String, Value>, key: &str) -> Option<&'a str> {
    meta.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
}

fn load_pin_section_records(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
) -> Result<(BTreeMap<String, Value>, Vec<PinSection>), NextError> {
    let room = RoomKey::flock(format!("{}:wf:workspace", ws.0));
    let raw = scan_room_prefixes(hub, ws, &room, &[&["pinSection"]])?;
    let mut raw_map = BTreeMap::new();
    for (key, value) in &raw {
        if key.len() == 2
            && key.first().map(String::as_str) == Some("pinSection")
            && let Some(id) = key.get(1)
        {
            raw_map.insert(id.clone(), value.clone());
        }
    }
    let sections = parse_pin_section_rows(&raw);
    Ok((raw_map, sections))
}

/// Loads sorted `pinSection` rows from `{ws}:wf:workspace` for `Query::Navigation`.
pub(crate) fn load_pin_sections_from_hub(
    hub: &LoroEngineHub,
    ws: &WorkspaceId,
) -> Result<Vec<PinSection>, NextError> {
    let (_raw, sections) = load_pin_section_records(hub, ws)?;
    Ok(sections)
}

fn compute_nav_layout_revision(
    cache: &Arc<ListIndex>,
    meta: &NextMeta,
    pin_sections: &[PinSection],
    now_ms: u64,
    cancel: &CancellationToken,
) -> Result<u64, NextError> {
    if cancel.is_cancelled() {
        return Err(NextError::Closed);
    }
    let mut machines = BTreeMap::new();
    machines.insert(
        cache.owner.machine.0.clone(),
        NavigationMachineInfo {
            name: None,
            is_local: true,
            is_owned_by_current_user: true,
            is_offline: false,
        },
    );
    let current_rev = meta.revision();
    let mut nav = cache.nav.lock();
    let nav_list = nav.active_status_list();
    let proj = nav.get_or_build_with_sections(
        &nav_list,
        pin_sections,
        true,
        current_rev,
        now_ms,
        Some(cache.owner.user.0.as_str()),
        &machines,
        || {
            let mut sessions = Vec::new();
            let meta_rev = meta
                .try_visit(|id, map| {
                    if cancel.is_cancelled() {
                        return Err(NextError::Closed);
                    }
                    if next_list::visible_history(
                        id,
                        map,
                        &cache.owner.user.0,
                        &cache.owner.machine.0,
                    ) && let Some(row) = NavSessionMeta::from_meta_map(id, map)
                    {
                        sessions.push(row);
                    }
                    Ok::<(), NextError>(())
                })
                .map_err(crate::router_helpers::next_wire::port)??;
            Ok((meta_rev, sessions))
        },
    )?;
    Ok(proj.layout_revision())
}

pub(super) async fn execute_move_section(
    host: &Arc<Host>,
    params: Value,
) -> Result<Value, NextError> {
    let p: NavigationMoveSectionParams = parse_validated(params)?;
    p.validate()?;
    require_ws(&p.workspace_id, &host.owner.ws)?;
    let hub = host
        .server
        .owned_engine_hub
        .clone()
        .ok_or(NextError::Unsupported)?;
    let cache = host.list_index().ok_or(NextError::Closed)?;
    let meta = host.meta.clone();
    let ws = host.owner.ws.clone();
    let cancel = host.cancel.clone();
    let now_ms = host.server.ports.clock.now_epoch_ms().as_u64();

    let result = tokio::task::spawn_blocking(move || {
        if cancel.is_cancelled() {
            return Err(NextError::Closed);
        }
        let (mut raw_map, mut sections) = load_pin_section_records(&hub, &ws)?;
        if let Some(expected) = p.expected_layout_revision {
            let cur_rev = compute_nav_layout_revision(&cache, &meta, &sections, now_ms, &cancel)?;
            if cur_rev != expected {
                return Err(NextError::Stale);
            }
        }
        let existing_val = raw_map
            .get(&p.section_id)
            .cloned()
            .ok_or(NextError::NotFound)?;
        let Some(existing_obj) = existing_val.as_object() else {
            return Err(NextError::NotFound);
        };
        if parse_pin_section_value(&p.section_id, &existing_val).is_none() {
            return Err(NextError::InvalidRequest);
        }
        let section_pairs: Vec<(&str, &str)> = sections
            .iter()
            .map(|s| (s.id.as_str(), s.order_key.as_str()))
            .collect();
        let new_order_key = plan_section_move_order_key(
            &section_pairs,
            &p.section_id,
            p.before_section_id.as_deref(),
            p.after_section_id.as_deref(),
        )
        .map_err(map_placement_err)?;

        let mut updated_obj = existing_obj.clone();
        updated_obj.insert("orderKey".to_owned(), json!(new_order_key));
        let updated_val = Value::Object(updated_obj);
        let room = RoomKey::flock(format!("{}:wf:workspace", ws.0));
        hub.flock_put(&ws, &room, &["pinSection", &p.section_id], &updated_val)
            .map_err(crate::router_helpers::next_wire::port_write)?;

        raw_map.insert(p.section_id.clone(), updated_val);
        sections = raw_map
            .iter()
            .filter_map(|(id, val)| parse_pin_section_value(id, val))
            .collect();
        sections.sort_by(|a, b| {
            compare_fractional_indices(&a.order_key, &b.order_key).then_with(|| a.id.cmp(&b.id))
        });
        let layout_revision =
            compute_nav_layout_revision(&cache, &meta, &sections, now_ms, &cancel)?;
        to_value(&NavigationMoveSectionResult {
            section_id: p.section_id,
            layout_revision,
            order_key: Some(new_order_key),
        })
    })
    .await
    .map_err(|_| NextError::Unconfirmed)??;
    host.verify().await?;
    Ok(result)
}

fn parse_meta_ts_ms(val: Option<&Value>) -> Option<f64> {
    match val {
        Some(Value::Number(n)) => n.as_f64().filter(|v| v.is_finite() && *v > 0.0),
        _ => None,
    }
}

fn session_tier_from_meta(meta: &Map<String, Value>, now_ms: f64) -> RawTier {
    if let Some(until) = parse_meta_ts_ms(meta.get("snoozedUntil"))
        && until > now_ms
    {
        return RawTier::Later;
    }
    let activity = parse_meta_ts_ms(meta.get("lastActivityAt"))
        .or_else(|| parse_meta_ts_ms(meta.get("lastMessageAt")))
        .unwrap_or(0.0);
    let expired_snooze = parse_meta_ts_ms(meta.get("snoozedUntil"))
        .filter(|u| *u <= now_ms)
        .unwrap_or(0.0);
    let effective = activity.max(expired_snooze);
    if let Some(settled) = parse_meta_ts_ms(meta.get("settledAt"))
        && effective <= settled
    {
        return RawTier::Settled;
    }
    RawTier::Focus
}

fn collect_target_group_order(
    meta: &NextMeta,
    owner_user: &str,
    owner_machine: &str,
    target: &MoveTargetGroup,
    now_ms: f64,
) -> Result<Vec<(String, Option<String>)>, NextError> {
    struct Entry {
        id: String,
        order_key: Option<String>,
        recency: f64,
    }
    let mut entries = Vec::new();
    meta.try_visit(|id, map| {
        if !next_list::visible(id, map, owner_user, owner_machine) {
            return Ok::<(), NextError>(());
        }
        if local_roost::archived(map) || non_empty_meta_str(map, "parentSessionId").is_some() {
            return Ok(());
        }
        let is_pinned = map.get("isPinned").and_then(Value::as_bool) == Some(true);
        let pin_sec = non_empty_meta_str(map, "pinSectionId");
        let in_target = match target {
            MoveTargetGroup::Focus => {
                !is_pinned && session_tier_from_meta(map, now_ms) == RawTier::Focus
            }
            MoveTargetGroup::Pinned { section_id } => is_pinned && pin_sec == section_id.as_deref(),
        };
        if !in_target {
            return Ok(());
        }
        let order_key = non_empty_meta_str(map, "orderKey")
            .filter(|k| is_pin_order_key(k))
            .map(str::to_owned);
        let recency = parse_meta_ts_ms(map.get("lastActivityAt"))
            .or_else(|| parse_meta_ts_ms(map.get("lastMessageAt")))
            .unwrap_or(0.0);
        entries.push(Entry {
            id: id.to_owned(),
            order_key,
            recency,
        });
        Ok(())
    })
    .map_err(crate::router_helpers::next_wire::port)??;

    match target {
        MoveTargetGroup::Focus => {
            entries.sort_by(|a, b| {
                compare_manual_order(
                    (a.order_key.as_deref(), &a.id),
                    (b.order_key.as_deref(), &b.id),
                )
            });
        }
        MoveTargetGroup::Pinned { .. } => {
            entries.sort_by(
                |a, b| match (a.order_key.as_deref(), b.order_key.as_deref()) {
                    (Some(lk), Some(rk)) => {
                        compare_fractional_indices(lk, rk).then_with(|| a.id.cmp(&b.id))
                    }
                    (Some(_), None) => std::cmp::Ordering::Less,
                    (None, Some(_)) => std::cmp::Ordering::Greater,
                    (None, None) => b
                        .recency
                        .total_cmp(&a.recency)
                        .then_with(|| a.id.cmp(&b.id)),
                },
            );
        }
    }
    Ok(entries.into_iter().map(|e| (e.id, e.order_key)).collect())
}

pub(super) async fn execute_move_session(
    host: &Arc<Host>,
    params: Value,
) -> Result<Value, NextError> {
    let p: NavigationMoveSessionParams = parse_validated(params)?;
    p.validate()?;
    require_ws(&p.workspace_id, &host.owner.ws)?;
    let target = parse_target_group(p.target_group.as_deref())?;
    let hub = host
        .server
        .owned_engine_hub
        .clone()
        .ok_or(NextError::Unsupported)?;
    let cache = host.list_index().ok_or(NextError::Closed)?;
    let now_ms = host.server.ports.clock.now_epoch_ms().as_u64();

    // Check target session exists, is visible to this principal, and is an unarchived root.
    let (_rev, cur_opt) = host
        .meta
        .session(&p.session_id.0)
        .map_err(crate::router_helpers::next_wire::port)?;
    let cur = cur_opt.ok_or(NextError::NotFound)?;
    if !next_list::visible(
        &p.session_id.0,
        &cur,
        &host.owner.user.0,
        &host.owner.machine.0,
    ) {
        return Err(NextError::Unauthorized);
    }
    if local_roost::archived(&cur) || non_empty_meta_str(&cur, "parentSessionId").is_some() {
        return Err(NextError::InvalidRequest);
    }

    let ws_c = host.owner.ws.clone();
    let cancel_c = host.cancel.clone();
    let hub_c = Arc::clone(&hub);
    let pin_sections = tokio::task::spawn_blocking(move || {
        if cancel_c.is_cancelled() {
            return Err(NextError::Closed);
        }
        load_pin_sections_from_hub(&hub_c, &ws_c)
    })
    .await
    .map_err(|_| NextError::Unconfirmed)??;

    if let MoveTargetGroup::Pinned {
        section_id: Some(ref sec_id),
    } = target
        && !pin_sections.iter().any(|s| &s.id == sec_id)
    {
        return Err(NextError::NotFound);
    }

    if let Some(expected) = p.expected_layout_revision {
        let cur_rev =
            compute_nav_layout_revision(&cache, &host.meta, &pin_sections, now_ms, &host.cancel)?;
        if cur_rev != expected {
            return Err(NextError::Stale);
        }
    }

    let ordered = collect_target_group_order(
        &host.meta,
        &host.owner.user.0,
        &host.owner.machine.0,
        &target,
        now_ms as f64,
    )?;
    let ordered_refs: Vec<(&str, Option<&str>)> = ordered
        .iter()
        .map(|(id, key)| (id.as_str(), key.as_deref()))
        .collect();
    let (new_order_key, backfills) = plan_move_order_key(
        &ordered_refs,
        &p.session_id.0,
        p.before_session_id.as_ref().map(|s| s.0.as_str()),
        p.after_session_id.as_ref().map(|s| s.0.as_str()),
    )
    .map_err(map_placement_err)?;

    let (is_pinned, pin_section_val) = match &target {
        MoveTargetGroup::Focus => (false, Value::Null),
        MoveTargetGroup::Pinned { section_id: None } => (true, Value::Null),
        MoveTargetGroup::Pinned {
            section_id: Some(sec_id),
        } => (true, json!(sec_id)),
    };
    let owner_user = host.owner.user.0.clone();
    let owner_machine = host.owner.machine.0.clone();
    let sid_for_edit = p.session_id.0.clone();
    let key_for_edit = new_order_key.clone();
    let meta_for_edit = host.meta.clone();

    host.window()
        .next_edit_session(&host.owner.ws, &p.session_id.0, || {
            let meta_c = meta_for_edit.clone();
            let sid_c = sid_for_edit.clone();
            let owner_u = owner_user.clone();
            let owner_m = owner_machine.clone();
            let key_c = key_for_edit.clone();
            let sec_val = pin_section_val.clone();
            let bf = backfills.clone();
            async move {
                let (_, fresh_opt) = meta_c.session(&sid_c)?;
                let fresh = fresh_opt.ok_or_else(|| {
                    lody_ports::PortError::new(
                        lody_ports::PortErrorKind::NotFound,
                        "missing session",
                    )
                })?;
                if !next_list::visible(&sid_c, &fresh, &owner_u, &owner_m) {
                    return Err(lody_ports::PortError::new(
                        lody_ports::PortErrorKind::Forbidden,
                        "unauthorized session",
                    ));
                }
                if local_roost::archived(&fresh)
                    || non_empty_meta_str(&fresh, "parentSessionId").is_some()
                {
                    return Err(lody_ports::PortError::new(
                        lody_ports::PortErrorKind::InvalidInput,
                        "only unarchived root sessions can be reordered",
                    ));
                }
                let mut patches = BTreeMap::new();
                for (bf_id, bf_key) in bf {
                    if let Ok((_, Some(bf_meta))) = meta_c.session(&bf_id)
                        && next_list::visible(&bf_id, &bf_meta, &owner_u, &owner_m)
                        && !local_roost::archived(&bf_meta)
                        && non_empty_meta_str(&bf_meta, "parentSessionId").is_none()
                    {
                        let mut bf_patch = Map::new();
                        bf_patch.insert("orderKey".to_owned(), json!(bf_key));
                        patches.insert(bf_id, bf_patch);
                    }
                }
                let mut patch = Map::new();
                patch.insert("isPinned".to_owned(), json!(is_pinned));
                patch.insert("pinSectionId".to_owned(), sec_val);
                patch.insert("snoozedUntil".to_owned(), Value::Null);
                patch.insert("settledAt".to_owned(), Value::Null);
                patch.insert("orderKey".to_owned(), json!(key_c));
                patches.insert(sid_c, patch);
                Ok((patches, ()))
            }
        })
        .await
        .map_err(crate::router_helpers::next_wire::port)?;

    let layout_revision =
        compute_nav_layout_revision(&cache, &host.meta, &pin_sections, now_ms, &host.cancel)?;
    host.verify().await?;
    to_value(&NavigationMoveSessionResult {
        session_id: p.session_id,
        layout_revision,
        order_key: Some(new_order_key),
    })
}

/// Captures a `Query::Navigation` frame including workspace `pinSection` rows.
pub(crate) async fn capture_navigation_frame(
    host: &Host,
    nav_list: &NavigationList,
    part: &NavigationPart,
    seek: Option<(u64, Anchor)>,
    at: &Position,
    limit: usize,
) -> Result<Frame, NextError> {
    let nav_seek = match seek {
        None => None,
        Some((r, Anchor::Nav(c))) => Some((r, c)),
        Some(_) => return Err(NextError::Stale),
    };
    let meta = host.meta.clone();
    let nav_list = nav_list.clone();
    let part = part.clone();
    let at = at.clone();
    let cache = host.list_index().ok_or(NextError::Closed)?;
    let now_ms = host.server.ports.clock.now_epoch_ms().as_u64();
    let cancel = host.cancel.clone();
    let is_cloud = host.is_cloud();
    let hub = host.server.owned_engine_hub.clone();
    tokio::task::spawn_blocking(move || {
        if cancel.is_cancelled() {
            return Err(NextError::Closed);
        }
        let (pin_sections, sections_loaded) = match hub.as_deref() {
            Some(h) => (load_pin_sections_from_hub(h, &cache.owner.ws)?, true),
            None => (Vec::new(), false),
        };
        let mut machines = BTreeMap::new();
        if is_cloud {
            meta.visit_machines(|id, map| {
                let name = non_empty_meta_str(map, "name").map(str::to_owned);
                let owner = non_empty_meta_str(map, "ownerUserId")
                    .or_else(|| non_empty_meta_str(map, "userId"));
                let is_owned = owner.is_none_or(|o| o == cache.owner.user.0);
                let status = map.get("status").and_then(Value::as_str);
                let is_offline = status.is_some_and(|s| s.eq_ignore_ascii_case("offline"));
                machines.insert(
                    id.to_owned(),
                    NavigationMachineInfo {
                        name,
                        is_local: !cache.owner.machine.0.is_empty() && id == cache.owner.machine.0,
                        is_owned_by_current_user: is_owned,
                        is_offline,
                    },
                );
            })
            .map_err(crate::router_helpers::next_wire::port)?;
        }
        if !cache.owner.machine.0.is_empty() {
            machines
                .entry(cache.owner.machine.0.clone())
                .or_insert(NavigationMachineInfo {
                    name: None,
                    is_local: true,
                    is_owned_by_current_user: true,
                    is_offline: false,
                });
        }
        let current_rev = meta.revision();
        let mut nav = cache.nav.lock();
        if cancel.is_cancelled() {
            return Err(NextError::Closed);
        }
        let frame = nav.frame_with_sections(
            &nav_list,
            &pin_sections,
            sections_loaded,
            &part,
            nav_seek,
            &at,
            limit,
            current_rev,
            now_ms,
            Some(cache.owner.user.0.as_str()),
            &machines,
            || {
                let mut sessions = Vec::new();
                let meta_rev = meta
                    .try_visit(|id, map| {
                        if cancel.is_cancelled() {
                            return Err(NextError::Closed);
                        }
                        let visible = if is_cloud {
                            next_list::visible_cloud_history(id, map, &cache.owner.user.0)
                        } else {
                            next_list::visible_history(
                                id,
                                map,
                                &cache.owner.user.0,
                                &cache.owner.machine.0,
                            )
                        };
                        if visible && let Some(row) = NavSessionMeta::from_meta_map(id, map) {
                            sessions.push(row);
                        }
                        Ok::<(), NextError>(())
                    })
                    .map_err(crate::router_helpers::next_wire::port)??;
                Ok((meta_rev, sessions))
            },
        )?;
        let rows: Vec<_> = frame
            .rows
            .into_iter()
            .map(|r| {
                nav_row(
                    r.message,
                    r.before.map(Anchor::Nav),
                    r.after.map(Anchor::Nav),
                )
            })
            .collect();
        lody_telemetry::tracing::debug!(
            target: "lody_app_server::next::navigation_source",
            part = match &part {
                NavigationPart::Groups {} => "groups",
                NavigationPart::Roots { .. } => "roots",
                NavigationPart::Children { .. } => "children",
                NavigationPart::Locate { .. } => "locate",
            },
            rows = rows.len(),
            revision = frame.revision,
            "Next navigation capture"
        );
        Ok(Frame {
            revision: frame.revision,
            rows,
            partial: false,
            continuation: None,
        })
    })
    .await
    .map_err(|_| NextError::Busy)?
}
