//! Cross-day move redirects (contract §2; TS `today-redirects.ts`). A page's root LoroMap
//! `redirects` maps a moved-away TreeID to the `lody://today` link of the node that
//! replaced it. Entries are never pruned.

use lody_ports::PortResult;
use url::Url;

/// Root map of a Today page document: moved-away node id → new node's `lody://today` link.
pub const TODAY_REDIRECTS_MAP: &str = "redirects";
/// Longest chain of cross-day moves a link follows.
pub const TODAY_REDIRECT_MAX_HOPS: usize = 8;

/// One node on one member's page.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct TodayNodeAddress {
    pub workspace_id: String,
    pub user_id: String,
    pub date: String,
    pub node_id: String,
}

/// What a page says about a node id: present, or where it went.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct TodayRedirectLookup {
    pub exists: bool,
    pub redirect: Option<String>,
}

/// `lody://today/<enc userId>/<date>?workspace=<id>&focus=<enc nodeId>` with a node focus.
pub fn parse_today_node_link(raw: &str) -> Option<TodayNodeAddress> {
    let url = Url::parse(raw).ok()?;
    if url.scheme() != "lody" || url.host_str() != Some("today") {
        return None;
    }
    let segments: Vec<&str> = url.path_segments()?.filter(|s| !s.is_empty()).collect();
    let [user, date] = segments.as_slice() else {
        return None;
    };
    let user_id = percent_encoding::percent_decode_str(user)
        .decode_utf8()
        .ok()?
        .into_owned();
    let mut workspace_id = None;
    let mut node_id = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "workspace" => workspace_id = Some(value.into_owned()),
            "focus" => node_id = Some(value.into_owned()),
            _ => {}
        }
    }
    let node_id = node_id.filter(|focus| focus != "day" && !focus.is_empty())?;
    Some(TodayNodeAddress {
        workspace_id: workspace_id?,
        user_id,
        date: (*date).to_string(),
        node_id,
    })
}

/// Follows a node through the `redirects` maps of the pages it moved away from: at most
/// [`TODAY_REDIRECT_MAX_HOPS`] hops, within the start's workspace, stopping on a loop.
/// Returns where the node lives now and whether it moved, or `None` when it is gone.
pub fn follow_today_redirects(
    start: TodayNodeAddress,
    mut lookup: impl FnMut(&TodayNodeAddress) -> PortResult<TodayRedirectLookup>,
) -> PortResult<Option<(TodayNodeAddress, bool)>> {
    let mut current = start.clone();
    let mut seen = std::collections::HashSet::new();
    for hop in 0..=TODAY_REDIRECT_MAX_HOPS {
        if !seen.insert(current.clone()) {
            return Ok(None);
        }
        let found = lookup(&current)?;
        if found.exists {
            return Ok(Some((current, hop > 0)));
        }
        let Some(next) = found.redirect.as_deref().and_then(parse_today_node_link) else {
            return Ok(None);
        };
        if next.workspace_id != start.workspace_id {
            return Ok(None);
        }
        current = next;
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn link(date: &str, focus: &str) -> String {
        format!(
            "lody://today/u1/{date}?workspace=ws1&focus={}",
            focus.replace('@', "%40")
        )
    }

    #[test]
    fn follows_moves_across_days_and_stops_on_loops_and_missing_pages() {
        let pages: HashMap<&str, (Vec<&str>, HashMap<&str, String>)> = HashMap::from([
            (
                "2026-12-15",
                (
                    vec![],
                    HashMap::from([
                        ("1@1", link("2026-12-16", "2@2")),
                        ("8@8", link("2026-12-17", "9@9")),
                    ]),
                ),
            ),
            (
                "2026-12-16",
                (vec![], HashMap::from([("2@2", link("2026-12-17", "3@3"))])),
            ),
            (
                "2026-12-17",
                (
                    vec!["3@3"],
                    HashMap::from([("9@9", link("2026-12-15", "8@8"))]),
                ),
            ),
        ]);
        let lookup = |at: &TodayNodeAddress| {
            Ok(match pages.get(at.date.as_str()) {
                Some((nodes, redirects)) => TodayRedirectLookup {
                    exists: nodes.contains(&at.node_id.as_str()),
                    redirect: redirects.get(at.node_id.as_str()).cloned(),
                },
                None => TodayRedirectLookup::default(),
            })
        };
        let at = |date, focus| parse_today_node_link(&link(date, focus)).unwrap();
        assert_eq!(
            follow_today_redirects(at("2026-12-15", "1@1"), lookup).unwrap(),
            Some((at("2026-12-17", "3@3"), true))
        );
        assert_eq!(
            follow_today_redirects(at("2026-12-17", "3@3"), lookup).unwrap(),
            Some((at("2026-12-17", "3@3"), false))
        );
        // A loop stops as soon as it revisits a node, without opening more pages.
        let mut opened = 0;
        let looped = follow_today_redirects(at("2026-12-15", "8@8"), |node| {
            opened += 1;
            lookup(node)
        });
        assert_eq!((looped.unwrap(), opened), (None, 2));
        assert_eq!(
            follow_today_redirects(at("2026-12-14", "1@1"), lookup).unwrap(),
            None
        );
    }

    #[test]
    fn redirects_never_leave_the_workspace() {
        let start = parse_today_node_link(&link("2026-12-15", "1@1")).unwrap();
        // The other workspace has a node with that id; it is never reached.
        let found = follow_today_redirects(start, |node| {
            Ok(TodayRedirectLookup {
                exists: node.workspace_id == "other",
                redirect: Some("lody://today/u1/2026-12-16?workspace=other&focus=2%402".into()),
            })
        })
        .unwrap();
        assert_eq!(found, None);
    }
}
