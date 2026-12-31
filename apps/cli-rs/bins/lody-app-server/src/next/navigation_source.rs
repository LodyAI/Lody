#![forbid(unsafe_code)]

//! Thin host adapter for `Query::Navigation` over L1 `lody_mobile_projection::navigation_cache`.

use super::source::{Anchor, Frame, check_cancelled, nav_row};
use super::{Host, list, port};
use lody_app_protocol::navigation::{NavigationList, NavigationPart};
use lody_app_protocol::next::{Error, Position};
use lody_mobile_projection::navigation::{NavSessionMeta, NavigationMachineInfo};
pub(super) use lody_mobile_projection::navigation_cache::NavCache;
use std::collections::BTreeMap;

pub(super) async fn capture(
    host: &Host,
    nav_list: &NavigationList,
    part: &NavigationPart,
    seek: Option<(u64, Anchor)>,
    at: &Position,
    limit: usize,
) -> Result<Frame, Error> {
    let nav_seek = match seek {
        None => None,
        Some((r, Anchor::Nav(c))) => Some((r, c)),
        Some(_) => return Err(Error::Stale),
    };
    let meta = host.meta.clone();
    let nav_list = nav_list.clone();
    let part = part.clone();
    let at = at.clone();
    let cache = host.list_index.lock().clone().ok_or(Error::Closed)?;
    let now_ms = host.server.ports.clock.now_epoch_ms().as_u64();
    let cancel = host.cancel.clone();
    tokio::task::spawn_blocking(move || {
        check_cancelled(&cancel)?;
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
        check_cancelled(&cancel)?;
        let frame = nav.frame(
            &nav_list,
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
                        check_cancelled(&cancel)?;
                        if list::visible_history(
                            id,
                            map,
                            &cache.owner.user.0,
                            &cache.owner.machine.0,
                        ) && let Some(row) = NavSessionMeta::from_meta_map(id, map)
                        {
                            sessions.push(row);
                        }
                        Ok::<(), Error>(())
                    })
                    .map_err(port)??;
                Ok((meta_rev, sessions))
            },
        )?;
        let part_kind = match &part {
            NavigationPart::Groups {} => "groups",
            NavigationPart::Roots { .. } => "roots",
            NavigationPart::Children { .. } => "children",
            NavigationPart::Locate { .. } => "locate",
        };
        let rows: Vec<_> = frame
            .rows
            .into_iter()
            .map(|r| nav_row(r.message, r.before.map(Anchor::Nav), r.after.map(Anchor::Nav)))
            .collect();
        lody_telemetry::tracing::debug!(
            part = part_kind,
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
    .map_err(|_| Error::Busy)?
}
