//! Pure Layer-1 history, badge, and navigation frame projection shared by the
//! Desktop Next app-server views without I/O or host dependencies.

use crate::next_cursors::Anchor;
use crate::next_message::{project, project_turns};
use lody_app_protocol::next::{Error, Message, Projection, Revision, RowDetail, TurnId};
use serde_json::Value;

pub const BADGE_ROW_ID: &str = "badge";

/// One projected row inside a bounded [`Frame`].
#[derive(Debug, Clone)]
pub struct Row {
    pub message: Message,
    pub before: Option<Anchor>,
    pub after: Option<Anchor>,
    pub loro_idx: Option<u64>,
    pub roost_key: Option<String>,
}

/// One bounded frame ready for cursor assignment and wire serialization.
#[derive(Debug, Clone)]
pub struct Frame {
    pub revision: u64,
    pub rows: Vec<Row>,
    pub partial: bool,
    /// Raw candidates can all be invisible; still expose a progressing seek.
    pub continuation: Option<Anchor>,
}

/// Borrowed slice view of a Loro history window for pure frame projection.
#[derive(Debug, Clone, Copy)]
pub struct LoroWindowView<'a> {
    pub start: u64,
    pub end: u64,
    pub len: u64,
    pub room_tx_id: u64,
    pub truncated: bool,
    pub rows: &'a [Value],
}

/// Borrowed slice view of a Roost history page for pure frame projection.
#[derive(Debug, Clone)]
pub struct RoostPageView<'a> {
    pub revision: u64,
    pub partial: bool,
    pub more: bool,
    pub continuation: Option<&'a str>,
    pub entries: Vec<(&'a str, Option<&'a Value>)>,
}

pub fn nav_row(message: Message, before: Option<Anchor>, after: Option<Anchor>) -> Row {
    Row {
        message,
        before,
        after,
        loro_idx: None,
        roost_key: None,
    }
}

pub fn next_badge_revision(
    prev: Option<(u32, (u32, u32))>,
    counts: (u32, u32),
) -> (u32, (u32, u32)) {
    match prev {
        Some((rev, prev_counts)) if prev_counts == counts => (rev, prev_counts),
        Some((rev, _)) => (rev.wrapping_add(1).max(1), counts),
        None => (1, counts),
    }
}

pub fn badge_frame(revision: u32, unread: u32, waiting: u32) -> Frame {
    Frame {
        revision: u64::from(revision),
        rows: vec![Row {
            message: Message {
                id: TurnId(BADGE_ROW_ID.to_owned()),
                version: Revision(revision),
                body: String::new(),
                detail: Some(RowDetail::Badge { unread, waiting }),
            },
            before: None,
            after: None,
            loro_idx: None,
            roost_key: None,
        }],
        partial: false,
        continuation: None,
    }
}

pub fn empty_around_frame(partial: bool) -> Frame {
    Frame {
        revision: 0,
        rows: Vec::new(),
        partial,
        continuation: None,
    }
}

pub fn set_frame_after(frame: &mut Frame, key: String) {
    if let Some(first) = frame.rows.first_mut() {
        first.after = Some(Anchor::History {
            key,
            include_sibling: false,
        });
    }
}

/// The Roost cursor is exclusive. To split a legacy user + assistant pair,
/// re-read the same physical row and drop the half already shown.
pub fn inclusive(key: &str, reverse: bool) -> Result<String, Error> {
    let n = u128::from_str_radix(key, 16).map_err(|_| Error::Stale)?;
    let adjacent = if reverse {
        n.checked_add(1)
    } else {
        n.checked_sub(1)
    }
    .ok_or(Error::Stale)?;
    Ok(format!("{adjacent:032x}"))
}

pub fn history_boundary(
    seek: Option<&(u64, Anchor)>,
    reverse: bool,
) -> Result<Option<String>, Error> {
    match seek {
        Some((
            _,
            Anchor::History {
                key,
                include_sibling,
            },
        )) => Ok(Some(if *include_sibling {
            inclusive(key, reverse)?
        } else {
            key.clone()
        })),
        None => Ok(None),
        _ => Err(Error::Stale),
    }
}

pub fn loro_seek(seek: Option<&(u64, Anchor)>) -> Result<Option<(u64, u64)>, Error> {
    match seek {
        None => Ok(None),
        Some((rev, Anchor::Loro(idx))) => Ok(Some((*rev, *idx))),
        Some(_) => Err(Error::Stale),
    }
}

pub fn project_loro_row_with(entry: &Value, projection: Projection) -> Option<Message> {
    let role = entry.get("role").and_then(Value::as_str)?;
    if !matches!(role, "user" | "assistant" | "system") {
        return None;
    }
    let mut projected = match projection {
        Projection::Messages => project(entry),
        Projection::Turns => project_turns(entry),
    };
    (projected.len() == 1).then(|| projected.pop()).flatten()
}

pub fn loro_unavailable_frame(
    idx: u64,
    len: u64,
    room_tx_id: u64,
    reverse: bool,
    has_near: bool,
) -> Frame {
    let mut before = (idx > 0).then_some(Anchor::Loro(idx));
    let mut after = (idx + 1 < len).then_some(Anchor::Loro(idx + 1));
    if !has_near {
        if reverse {
            after = None;
        } else {
            before = None;
        }
    }
    Frame {
        revision: room_tx_id,
        rows: vec![Row {
            message: Message {
                id: TurnId(format!("unavailable:loro:{idx}")),
                body: String::new(),
                version: Revision(room_tx_id as u32),
                detail: Some(RowDetail::Unavailable {}),
            },
            before,
            after,
            loro_idx: None,
            roost_key: None,
        }],
        partial: false,
        continuation: None,
    }
}

pub fn loro_frame_with_projection(
    window: LoroWindowView<'_>,
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
    projection: Projection,
) -> Result<Frame, Error> {
    let bounded = loro_seek(seek)?;
    if bounded.is_some_and(|(rev, _)| rev != window.room_tx_id) {
        return Err(Error::Stale);
    }
    let has_near = bounded.is_some();
    let mut rows = Vec::new();
    let pairs: Vec<(u64, &Value)> = (window.start..window.end).zip(window.rows).collect();
    let iter: Box<dyn Iterator<Item = (u64, &Value)>> = if reverse {
        Box::new(pairs.into_iter().rev())
    } else {
        Box::new(pairs.into_iter())
    };
    for (idx, entry) in iter {
        let Some(message) = project_loro_row_with(entry, projection) else {
            continue;
        };
        rows.push(Row {
            message,
            before: (idx > 0).then_some(Anchor::Loro(idx)),
            after: (idx + 1 < window.len).then_some(Anchor::Loro(idx + 1)),
            loro_idx: Some(idx),
            roost_key: None,
        });
    }
    if !has_near && let Some(first) = rows.first_mut() {
        if reverse {
            first.after = None;
        } else {
            first.before = None;
        }
    }
    let mut continuation = if reverse {
        (window.start > 0).then_some(Anchor::Loro(window.start))
    } else {
        (window.end < window.len).then_some(Anchor::Loro(window.end))
    };
    if let Some(last) = rows.last_mut() {
        if reverse {
            last.before = continuation.take();
        } else {
            last.after = continuation.take();
        }
    }
    Ok(Frame {
        revision: window.room_tx_id,
        partial: window.truncated || (rows.is_empty() && continuation.is_some()),
        rows,
        continuation,
    })
}

pub fn is_loro_hint_candidate(detail: Option<&RowDetail>) -> bool {
    match detail {
        Some(RowDetail::Message {
            role, truncated, ..
        }) => *truncated || role == "assistant",
        _ => false,
    }
}

pub fn extract_loro_entry(
    window: LoroWindowView<'_>,
    room_tx_id: u64,
    idx: u64,
    id: &str,
    version: Revision,
) -> Result<Value, Error> {
    let end = idx.checked_add(1).ok_or(Error::Stale)?;
    if window.room_tx_id != room_tx_id
        || window.start != idx
        || window.end != end
        || idx >= window.len
    {
        return Err(Error::Stale);
    }
    let [entry] = window.rows else {
        return Err(Error::Stale);
    };
    let projected = project_loro_row_with(entry, Projection::Messages).ok_or(Error::Stale)?;
    if projected.id.0 != id || projected.version != version {
        return Err(Error::Stale);
    }
    Ok(entry.clone())
}

pub fn history_frame_with_projection(
    raw: RoostPageView<'_>,
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
    projection: Projection,
) -> Result<Frame, Error> {
    if seek.is_some_and(|(v, _)| *v != raw.revision) {
        return Err(Error::Stale);
    }
    let sibling = matches!(
        seek,
        Some((
            _,
            Anchor::History {
                include_sibling: true,
                ..
            }
        ))
    );
    if sibling
        && raw.entries.first().map(|(key, _)| *key)
            != seek.and_then(|(_, a)| match a {
                Anchor::History { key, .. } => Some(key.as_str()),
                _ => None,
            })
    {
        return Err(Error::Stale);
    }
    let has_near = seek.is_some();
    let mut rows = Vec::new();
    for (position, group) in raw.entries.chunk_by(|a, b| a.0 == b.0).enumerate() {
        let Some((primary_key, _)) = group.first() else {
            continue;
        };
        let messages: Vec<_> = group
            .iter()
            .flat_map(|(key, entry)| {
                let Some(value) = entry else {
                    return vec![Message {
                        id: TurnId(format!("unavailable:{key}")),
                        body: String::new(),
                        version: Revision(raw.revision as u32),
                        detail: Some(RowDetail::Unavailable {}),
                    }];
                };
                let mut logical = match projection {
                    Projection::Messages => project(value),
                    Projection::Turns => project_turns(value),
                };
                if reverse {
                    logical.reverse();
                }
                logical
            })
            .collect();
        let pair = messages.len() == 2;
        let skip = sibling && position == 0;
        if skip && !pair {
            return Err(Error::Stale);
        }
        for (i, message) in messages.into_iter().enumerate().skip(usize::from(skip)) {
            let edge = |older: bool| Anchor::History {
                key: (*primary_key).to_owned(),
                include_sibling: pair && (older == reverse) == (i == 0),
            };
            rows.push(Row {
                message,
                before: Some(edge(true)),
                after: Some(edge(false)),
                loro_idx: None,
                roost_key: Some((*primary_key).to_owned()),
            });
        }
    }
    if !has_near && let Some(first) = rows.first_mut() {
        if reverse {
            first.after = None;
        } else {
            first.before = None;
        }
    }
    let mut continuation = if raw.more {
        Some(Anchor::History {
            key: raw.continuation.ok_or(Error::Gap)?.to_owned(),
            include_sibling: false,
        })
    } else {
        None
    };
    if let Some(last) = rows.last_mut() {
        if reverse {
            last.before = continuation.take();
        } else {
            last.after = continuation.take();
        }
    }
    Ok(Frame {
        revision: raw.revision,
        rows,
        partial: raw.partial,
        continuation,
    })
}

/// Builds a reverse [`Frame`] anchored so `target_id` is always the newest
/// (last displayed) row, dropping a leading sibling on a legacy compact pair
/// when `target_id` is the user half.
pub fn anchored_history_frame(
    raw: RoostPageView<'_>,
    anchor_key: &str,
    target_id: &str,
) -> Result<Frame, Error> {
    if raw.entries.first().map(|(key, _)| *key) != Some(anchor_key) {
        return Err(Error::Stale);
    }
    let seek = (
        raw.revision,
        Anchor::History {
            key: anchor_key.to_owned(),
            include_sibling: false,
        },
    );
    let mut frame = history_frame_with_projection(raw, true, Some(&seek), Projection::Messages)?;
    let Some(idx) = frame
        .rows
        .iter()
        .position(|row| row.message.id.0 == target_id)
    else {
        if frame
            .rows
            .first()
            .is_some_and(|row| matches!(row.message.detail, Some(RowDetail::Unavailable {})))
        {
            return Err(Error::Busy);
        }
        return Err(Error::Stale);
    };
    if idx > 0 {
        frame.rows.drain(..idx);
    }
    Ok(frame)
}
