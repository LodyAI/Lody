#![forbid(unsafe_code)]

//! Thin host adapter for `Query::Navigation` over L1 `lody_mobile_projection::navigation_cache`.

use super::Host;
use super::source::{Anchor, Frame};
use lody_app_protocol::navigation::{NavigationList, NavigationPart};
use lody_app_protocol::next::{Error, Position};
pub(super) use lody_mobile_projection::navigation_cache::NavCache;

pub(super) async fn capture(
    host: &Host,
    nav_list: &NavigationList,
    part: &NavigationPart,
    seek: Option<(u64, Anchor)>,
    at: &Position,
    limit: usize,
) -> Result<Frame, Error> {
    crate::router_helpers::workspace_commands::capture_navigation_frame(
        host, nav_list, part, seek, at, limit,
    )
    .await
}
