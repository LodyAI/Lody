//! Prepare one seek from a verified local snapshot. The portable service
//! applies the encoded byte budget, including both opaque continuation tokens.
use super::{Host, list, message, port};
use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, IndexedMessage, LocalHistory, LocalRead, LocalWindow};
use lody_client::desktop_workspace::NextRoostPage;
use parking_lot::Mutex;
use std::{collections::VecDeque, sync::Arc};

/// Only the two edges that were actually delivered are kept. The connection
/// owns these tokens. A different window, projection, direction or revision
/// cannot accidentally resume a read.
#[derive(Default)]
pub(super) struct Cursors(VecDeque<Cursor>);

struct Cursor {
    token: String,
    query: Arc<Query>,
    revision: u64,
    older: bool,
    anchor: Anchor,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Anchor {
    List(usize),
    History { key: String, include_sibling: bool },
}

impl Cursors {
    pub(super) fn clear(&mut self) {
        self.0.clear();
    }
    fn seek(&self, query: &Query, at: &Position) -> Result<Option<(u64, Anchor)>, Error> {
        let (token, older) = match at {
            Position::Tail => return Ok(None),
            Position::Before(s) => (s, true),
            Position::After(s) => (s, false),
        };
        self.0
            .iter()
            .rev()
            .find(|c| &c.token == token && c.older == older && c.query.as_ref() == query)
            .map(|c| Some((c.revision, c.anchor.clone())))
            .ok_or(Error::Stale)
    }
    fn remember(&mut self, edge: Cursor) {
        if self.0.iter().any(|c| c.token == edge.token) {
            return;
        }
        if self.0.len() >= 256 {
            self.0.pop_front();
        }
        self.0.push_back(edge);
    }
}

/// One ordered set of *ids* per connection. Other filters and new Meta
/// revisions replace it. Each page re-reads its rows and verifies the revision.
pub(super) struct ListIndex {
    revision: u64,
    query: Query,
    ids: Arc<[String]>,
}

struct Row {
    message: Message,
    before: Option<Anchor>,
    after: Option<Anchor>,
}

struct Frame {
    revision: u64,
    rows: Vec<Row>,
    partial: bool,
    // Raw candidates can all be invisible. Still expose a progressing seek.
    continuation: Option<Anchor>,
}

/// One frame slot per watch. An asynchronous read fills it before each
/// synchronous service step. Slow windows never queue another page here.
#[derive(Clone)]
pub(super) struct Source {
    frame: Arc<Mutex<Option<Frame>>>,
    cursors: Arc<Mutex<Cursors>>,
}

impl Source {
    pub(super) fn replace(&self, next: Source) {
        *self.frame.lock() = next.frame.lock().take();
    }
}

impl LocalHistory for Source {
    type Lease = Self;
    fn subscribe(&self, _: &Watch) -> Result<Self, Error> {
        Ok(self.clone())
    }
}

impl LocalWindow for Source {
    fn snapshot(&self, read: &LocalRead<'_>) -> Result<Page, Error> {
        let Frame {
            revision,
            rows,
            partial,
            continuation,
        } = self.frame.lock().take().ok_or(Error::Busy)?;
        let query = Arc::new(read.query.clone());
        let mut staged = Vec::new();
        let mut cursors = self.cursors.lock();
        let mut make = |older: bool, anchor: Anchor| {
            if let Some(c) = cursors.0.iter().rev().find(|c| {
                c.revision == revision && c.older == older && c.anchor == anchor && c.query == query
            }) {
                return c.token.clone();
            }
            let token = uuid::Uuid::new_v4().simple().to_string();
            staged.push(Cursor {
                token: token.clone(),
                query: query.clone(),
                revision,
                older,
                anchor,
            });
            token
        };
        let mut info = PageInfo {
            before: None,
            after: None,
            consistency: Consistency::Snapshot,
            coverage: if partial {
                Coverage::Partial
            } else {
                Coverage::Complete
            },
            sync: Sync::Local,
        };
        if let Some(anchor) = continuation {
            if read.reverse() {
                info.before = Some(make(true, anchor));
            } else {
                info.after = Some(make(false, anchor));
            }
        }
        let indexed = rows.into_iter().map(|row| {
            Ok(IndexedMessage {
                message: row.message,
                before: row.before.map(|a| make(true, a)),
                after: row.after.map(|a| make(false, a)),
            })
        });
        let page = read.page(Revision(revision as u32), info, indexed)?;
        for cursor in staged {
            if page.info.before.as_ref() == Some(&cursor.token)
                || page.info.after.as_ref() == Some(&cursor.token)
            {
                cursors.remember(cursor);
            }
        }
        Ok(page)
    }
}

impl Host {
    pub(super) async fn capture(&self, query: &Query, window: &Window) -> Result<Source, Error> {
        match self.check(query) {
            Access::Allowed(_) => {}
            Access::Denied => return Err(Error::Unauthorized),
            Access::Unconfirmed => return Err(Error::Unconfirmed),
        }
        let seek = self.cursors.lock().seek(query, &window.at)?;
        let reverse = !matches!(window.at, Position::After(_));
        let limit = usize::from(window.rows);
        let frame = match query {
            Query::Session { session_id, .. } => {
                let revision = self.meta.revision();
                let meta = self.session(session_id)?;
                let message = list::header(&session_id.0, &meta).ok_or(Error::Unauthorized)?;
                Frame {
                    revision,
                    rows: vec![Row {
                        message,
                        before: None,
                        after: None,
                    }],
                    partial: false,
                    continuation: None,
                }
            }
            Query::Sessions {
                filter,
                sort,
                group,
                ..
            } => {
                let meta = self.meta.clone();
                let user = self.owner.user.clone();
                let machine = self.owner.machine.clone();
                let (filter, sort, group) = (filter.clone(), *sort, *group);
                let query = query.clone();
                let cache = self.list_index.clone();
                tokio::task::spawn_blocking(move || {
                    let current = meta.revision();
                    let start = match seek {
                        Some((rev, Anchor::List(index))) if rev == current => index,
                        None => 0,
                        _ => return Err(Error::Stale),
                    };
                    let cached = cache
                        .lock()
                        .as_ref()
                        .filter(|idx| idx.revision == current && idx.query == query)
                        .map(|idx| idx.ids.clone());
                    let project = |id: &str, m: &serde_json::Map<String, serde_json::Value>| {
                        if !list::visible(id, m, &user.0, &machine.0) {
                            return None;
                        }
                        list::row(id, m, &filter)
                    };
                    let position = |step| {
                        if reverse {
                            start.checked_add(step)
                        } else {
                            start.checked_sub(step)
                        }
                    };
                    let row = |i: usize, message: Message, count: usize| Row {
                        message,
                        before: (i + 1 < count).then_some(Anchor::List(i + 1)),
                        after: i.checked_sub(1).map(Anchor::List),
                    };
                    if let Some(ids) = cached {
                        let mut rows = Vec::with_capacity(limit);
                        for i in (0..limit).map_while(position) {
                            let Some(id) = ids.get(i) else { break };
                            let Some(message) = meta
                                .session(id)
                                .map_err(port)?
                                .as_ref()
                                .and_then(|m| project(id, m))
                            else {
                                break;
                            };
                            rows.push(row(i, message, ids.len()));
                        }
                        if meta.revision() == current {
                            return Ok(Frame {
                                revision: current,
                                rows,
                                partial: false,
                                continuation: None,
                            });
                        }
                        if seek.is_some() {
                            return Err(Error::Stale);
                        }
                    }
                    // Build from a single Meta cut. Keep only identifiers after
                    // projection. A concurrent update during sort wakes the watch
                    // again instead of invalidating the live first page.
                    let mut entries = Vec::new();
                    let revision = meta
                        .visit(|id, m| {
                            if let Some(message) = project(id, m) {
                                entries.push(message);
                            }
                        })
                        .map_err(port)?;
                    if revision != current && seek.is_some() {
                        return Err(Error::Stale);
                    }
                    entries.sort_unstable_by(|a, b| list::order(a, b, sort, group));
                    let rows = (0..limit)
                        .map_while(position)
                        .map_while(|i| entries.get(i).map(|m| row(i, m.clone(), entries.len())))
                        .collect();
                    let ids = entries.into_iter().map(|m| m.id.0).collect();
                    *cache.lock() = Some(ListIndex {
                        revision,
                        query,
                        ids,
                    });
                    Ok(Frame {
                        revision,
                        rows,
                        partial: false,
                        continuation: None,
                    })
                })
                .await
                .map_err(|_| Error::Busy)??
            }
            Query::History {
                workspace_id,
                session_id,
                ..
            } => {
                let boundary = history_boundary(seek.as_ref(), reverse)?;
                let raw = self
                    .window
                    .next_roost_page(
                        workspace_id,
                        session_id,
                        reverse,
                        boundary.as_deref(),
                        limit,
                    )
                    .await
                    .map_err(port)?;
                lody_telemetry::tracing::debug!(
                    tail = seek.is_none(),
                    scanned = raw.scanned,
                    read = raw.entries.len(),
                    partial = raw.partial,
                    limit,
                    "Next history seek"
                );
                history(raw, reverse, seek.as_ref())?
            }
        };
        self.verify().await?;
        Ok(Source {
            frame: Arc::new(Mutex::new(Some(frame))),
            cursors: self.cursors.clone(),
        })
    }
}

/// The Roost cursor is exclusive. To split a legacy user + assistant pair,
/// re-read the same physical row and drop the half already shown.
fn inclusive(key: &str, reverse: bool) -> Result<String, Error> {
    let n = u128::from_str_radix(key, 16).map_err(|_| Error::Stale)?;
    let adjacent = if reverse {
        n.checked_add(1)
    } else {
        n.checked_sub(1)
    }
    .ok_or(Error::Stale)?;
    Ok(format!("{adjacent:032x}"))
}

fn history_boundary(seek: Option<&(u64, Anchor)>, reverse: bool) -> Result<Option<String>, Error> {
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

fn history(
    raw: NextRoostPage,
    reverse: bool,
    seek: Option<&(u64, Anchor)>,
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
        && raw.entries.first().map(|row| &row.key)
            != seek.and_then(|(_, a)| match a {
                Anchor::History { key, .. } => Some(key),
                _ => None,
            })
    {
        return Err(Error::Stale);
    }
    let has_near = seek.is_some();
    let mut rows = Vec::new();
    // The shared projection may already have split one compact physical
    // turn into a user and assistant. Group those before applying the
    // boundary, including when the byte budget cuts between the two.
    for (position, group) in raw.entries.chunk_by(|a, b| a.key == b.key).enumerate() {
        let Some(primary) = group.first() else {
            continue;
        };
        let messages: Vec<_> = group
            .iter()
            .flat_map(|entry| {
                let Some(value) = entry.entry.as_ref() else {
                    return vec![Message {
                        id: TurnId(format!("unavailable:{}", entry.key)),
                        body: String::new(),
                        version: Revision(raw.revision as u32),
                        detail: Some(RowDetail::Unavailable {}),
                    }];
                };
                let mut logical = message::project(value);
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
                key: primary.key.clone(),
                include_sibling: pair && (older == reverse) == (i == 0),
            };
            rows.push(Row {
                message,
                before: Some(edge(true)),
                after: Some(edge(false)),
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
            key: raw.continuation.ok_or(Error::Gap)?,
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

#[cfg(test)]
mod tests {
    use super::*;
    use lody_client::desktop_workspace::NextPrimary;
    use serde_json::json;

    const K0: &str = "00000000000000000000000000000008";
    const K1: &str = "00000000000000000000000000000010";
    struct Allow;
    impl Authority for Allow {
        fn check(&self, _: &Query) -> Access {
            Access::Allowed(ScopeId(1))
        }
    }

    fn query(sid: &str) -> Query {
        Query::History {
            workspace_id: WorkspaceId("lw_test".into()),
            session_id: SessionId(sid.into()),
            projection: Projection::Messages,
        }
    }

    fn sample(body: &str) -> Vec<NextPrimary> {
        vec![
            NextPrimary {
                key: K0.into(),
                entry: Some(json!({"id":"u0","role":"user","items":[{"type":"text","text":body}]})),
            },
            NextPrimary {
                key: K1.into(),
                entry: Some(json!({"id":"u1","role":"user","items":[{"type":"text","text":body}]})),
            },
            NextPrimary {
                key: K1.into(),
                entry: Some(
                    json!({"id":"a1","userTurnId":"u1","role":"assistant","items":[{"type":"text","text":body}]}),
                ),
            },
        ]
    }

    fn raw_slice(
        entries: &[NextPrimary],
        reverse: bool,
        boundary: Option<&str>,
        limit: usize,
        rev: u64,
    ) -> NextRoostPage {
        let matched: Vec<_> = if reverse {
            entries
                .iter()
                .rev()
                .filter(|e| boundary.is_none_or(|b| e.key.as_str() < b))
                .cloned()
                .collect()
        } else {
            entries
                .iter()
                .filter(|e| boundary.is_none_or(|b| e.key.as_str() > b))
                .cloned()
                .collect()
        };
        let (mut taken, mut keys, mut last) = (Vec::new(), 0usize, None);
        for item in &matched {
            if last != Some(item.key.as_str()) {
                if keys >= limit {
                    break;
                }
                keys += 1;
                last = Some(item.key.as_str());
            }
            taken.push(item.clone());
        }
        let more = taken.len() < matched.len();
        let continuation = more.then(|| taken.last().map(|e| e.key.clone())).flatten();
        NextRoostPage {
            scanned: taken.len(),
            entries: taken,
            more,
            continuation,
            partial: false,
            revision: rev,
        }
    }

    fn fetch(
        cursors: &Arc<Mutex<Cursors>>,
        entries: &[NextPrimary],
        q: &Query,
        window: Window,
        rev: u64,
    ) -> Result<Page, Error> {
        let seek = cursors.lock().seek(q, &window.at)?;
        let reverse = !matches!(window.at, Position::After(_));
        let boundary = history_boundary(seek.as_ref(), reverse)?;
        let raw = raw_slice(
            entries,
            reverse,
            boundary.as_deref(),
            usize::from(window.rows),
            rev,
        );
        let frame = history(raw, reverse, seek.as_ref())?;
        let src = Source {
            frame: Arc::new(Mutex::new(Some(frame))),
            cursors: Arc::clone(cursors),
        };
        let req = PageRequest {
            query: q.clone(),
            window,
        };
        Ok(
            lody_app_service::read(&Allow, &src, super::super::CAPS, 1, &req)?
                .result
                .page,
        )
    }

    fn ids(page: &Page) -> Vec<&str> {
        page.items.iter().map(|m| m.id.0.as_str()).collect()
    }

    #[test]
    fn an_unconfirmed_edit_preserves_paging_without_exposing_old_text() -> Result<(), Error> {
        let mut entries = sample("healthy");
        entries.truncate(2);
        entries.last_mut().ok_or(Error::Gap)?.entry = None;
        let cursors = Arc::new(Mutex::new(Cursors::default()));
        let q = query("s1");
        let read = |at| {
            fetch(
                &cursors,
                &entries,
                &q,
                Window {
                    at,
                    rows: 1,
                    bytes: MESSAGE_BYTES,
                },
                5,
            )
        };
        let page = read(Position::Tail)?;
        let row = page.items.first().ok_or(Error::Gap)?;
        assert_eq!(row.detail, Some(RowDetail::Unavailable {}));
        assert!(row.body.is_empty());
        let previous = read(Position::Before(
            page.info.before.clone().ok_or(Error::Gap)?,
        ))?;
        assert_eq!(ids(&previous), vec!["u0"]);
        assert_eq!(
            read(Position::After(previous.info.after.ok_or(Error::Gap)?))?.items,
            page.items
        );
        Ok(())
    }

    #[test]
    fn same_key_pair_pages_and_truncates_and_rejects_bad_cursors() -> Result<(), Error> {
        let entries = sample(&"x".repeat(48));
        let cursors = Arc::new(Mutex::new(Cursors::default()));
        let (q, other) = (query("s1"), query("s2"));
        let w = |at, rows, bytes| Window { at, rows, bytes };

        // Backward limit=1 splits same-key user + assistant without skipping or duplicating.
        let p_a1 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Tail, 1, MESSAGE_BYTES),
            5,
        )?;
        let b1 = p_a1.info.before.clone().ok_or(Error::Gap)?;
        assert_eq!((ids(&p_a1), p_a1.info.after.as_deref()), (vec!["a1"], None));
        let p_u1 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(b1.clone()), 1, MESSAGE_BYTES),
            5,
        )?;
        let b2 = p_u1.info.before.clone().ok_or(Error::Gap)?;
        assert_eq!(ids(&p_u1), vec!["u1"]);
        let p_u0 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(b2), 1, MESSAGE_BYTES),
            5,
        )?;
        let a0 = p_u0.info.after.clone().ok_or(Error::Gap)?;
        assert_eq!(
            (ids(&p_u0), p_u0.info.before.as_deref()),
            (vec!["u0"], None)
        );

        // Forward limit=1 walks back through the same-key pair in display order.
        let f_u1 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::After(a0), 1, MESSAGE_BYTES),
            5,
        )?;
        let a1 = f_u1.info.after.clone().ok_or(Error::Gap)?;
        assert_eq!(ids(&f_u1), vec!["u1"]);
        let f_a1 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::After(a1), 1, MESSAGE_BYTES),
            5,
        )?;
        assert_eq!((ids(&f_a1), f_a1.info.after.as_deref()), (vec!["a1"], None));

        // Byte truncation splits the same-key pair cleanly with identical rows/bytes.
        let one_row = Reply {
            id: u32::MAX,
            result: Snapshot {
                scope_id: ScopeId(1),
                push: None,
                page: p_u1,
            },
        };
        let budget = encoded_len(&one_row, MESSAGE_BYTES)? + 16;
        let t1 = fetch(&cursors, &entries, &q, w(Position::Tail, 4, budget), 5)?;
        let tb1 = t1.info.before.clone().ok_or(Error::Gap)?;
        assert_eq!(ids(&t1), vec!["a1"]);
        let t2 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(tb1), 4, budget),
            5,
        )?;
        let tb2 = t2.info.before.clone().ok_or(Error::Gap)?;
        assert_eq!(ids(&t2), vec!["u1"]);
        let t3 = fetch(
            &cursors,
            &entries,
            &q,
            w(Position::Before(tb2), 4, budget),
            5,
        )?;
        assert_eq!((ids(&t3), t3.info.before.as_deref()), (vec!["u0"], None));

        // Cross-query, wrong-direction, stale-revision, and unknown tokens are rejected.
        assert_eq!(
            fetch(
                &cursors,
                &entries,
                &other,
                w(Position::Before(b1.clone()), 1, MESSAGE_BYTES),
                5
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            fetch(
                &cursors,
                &entries,
                &q,
                w(Position::After(b1.clone()), 1, MESSAGE_BYTES),
                5
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            fetch(
                &cursors,
                &entries,
                &q,
                w(Position::Before(b1), 1, MESSAGE_BYTES),
                6
            ),
            Err(Error::Stale)
        );
        assert_eq!(
            fetch(
                &cursors,
                &entries,
                &q,
                w(Position::Before("bogus".into()), 1, MESSAGE_BYTES),
                5
            ),
            Err(Error::Stale)
        );
        Ok(())
    }
}
