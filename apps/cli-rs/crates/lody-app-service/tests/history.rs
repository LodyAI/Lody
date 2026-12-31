#![forbid(unsafe_code)]
//! Follow-up requests are the oracle for containment. No wall-clock scheduling.
mod support;
use lody_app_protocol::next::*;
use lody_app_service::{
    Access, Authority, IndexedMessage, LocalRead, LocalWindow, Observation, RefreshError, open,
    read,
};
use lody_client_sdk::{Connection, DraftAction, Retention, Retry, Update, View};
use std::{cell::Cell, rc::Rc};
use support::{CAPS, Fixture, Lease, SCOPE, messages, page, watch};

fn attach(
    client: &Connection,
    store: &Fixture,
    request: Watch,
) -> Result<(View, Observation<Lease>), Error> {
    let (mut view, call) = client.observe(SCOPE, request)?;
    let Request::Watch(params) = call.request else {
        return Err(Error::InvalidRequest);
    };
    let (server, first) = open(store, store, CAPS, view.id(), params)?;
    view.receive(first)?;
    Ok((view, server))
}

fn next(server: &mut Observation<Lease>, store: &Fixture) -> Result<Changed, Error> {
    server.changed();
    let Some(Notice::Changed(frame)) = server.poll(store)? else {
        return Err(Error::Gap);
    };
    Ok(frame)
}

#[test]
fn stalled_window_keeps_bounded_credit_and_cannot_stall_its_peer() -> Result<(), Error> {
    let store = Fixture::new();
    let ca = Connection::new(CAPS);
    let cb = Connection::new(CAPS);
    let (mut a, mut left) = attach(&ca, &store, watch())?;
    let (mut b, mut right) = attach(&cb, &store, watch())?;
    let mut text = "好".to_string();
    for n in 4..=40 {
        text.push('🦀');
        store.set(page(n, &text))?;
        left.changed();
        if n <= 5 {
            let update = next(&mut left, &store)?;
            assert_eq!(a.change(update)?, Update::Applied);
        } else {
            assert_eq!(left.poll(&store)?, None);
        }
        assert_eq!(b.change(next(&mut right, &store)?)?, Update::Applied);
        assert!(right.acknowledge(b.acknowledge().ok_or(Error::Gap)?));
    }
    assert_eq!(b.page(), Some(&page(40, &text)));
    assert_eq!(a.page(), Some(&page(5, "好🦀🦀")));
    let ack = a.acknowledge().ok_or(Error::Gap)?;
    assert!(!left.acknowledge(Ack {
        revision: Revision(40),
        ..ack
    }));
    assert_eq!(left.poll(&store)?, None);
    assert!(left.acknowledge(ack));
    assert!(!left.acknowledge(ack));
    let Some(Notice::Changed(latest)) = left.poll(&store)? else {
        return Err(Error::Gap);
    };
    assert_eq!(latest.seq, 3);
    assert_eq!(a.change(latest)?, Update::Applied);
    assert_eq!(a.page(), b.page());
    assert_eq!(left.poll(&store)?, None);
    left.close();
    assert_eq!(Rc::strong_count(&store.local), 2);
    text.push('!');
    store.set(page(41, &text))?;
    assert_eq!(b.change(next(&mut right, &store)?)?, Update::Applied);
    drop(right);
    assert_eq!(Rc::strong_count(&store.local), 1);
    Ok(())
}

#[test]
fn rewrites_and_oversize_appends_coalesce_until_the_exact_refresh() -> Result<(), Error> {
    let store = Fixture::new();
    let client = Connection::new(CAPS);
    let (mut view, mut server) = attach(&client, &store, watch())?;
    store.set(page(4, &format!("好{}", "大".repeat(400))))?;
    let hint = next(&mut server, &store)?;
    assert_eq!(hint.change, Change::Dirty);
    assert_eq!(view.change(hint.clone())?, Update::Refresh);
    assert_eq!(view.change(hint)?, Update::Duplicate);
    assert!(view.acknowledge().is_none());
    assert!(!server.acknowledge(Ack {
        watch_id: view.id(),
        seen_seq: 1,
        revision: Revision(3)
    }));
    let call = view.refresh()?;
    assert_eq!(view.refresh(), Err(Error::Stale));
    let Request::Read(Read::Refresh(req)) = call.request else {
        return Err(Error::InvalidRequest);
    };
    store.set(page(5, "重写"))?;
    server.changed();
    assert_eq!(server.poll(&store)?, None);
    let wrong = Refresh {
        if_revision: Revision(99),
        ..req
    };
    assert_eq!(
        server.refresh(&store, call.id, wrong),
        Err(RefreshError::Failed(Error::Stale))
    );
    view.receive(
        server
            .refresh(&store, call.id, req)
            .expect("matching refresh"),
    )?;
    assert_eq!(view.page(), Some(&page(5, "重写")));
    store.set(page(6, "重写。"))?;
    assert_eq!(view.change(next(&mut server, &store)?)?, Update::Applied);
    assert_eq!(view.acknowledge().ok_or(Error::Gap)?.seen_seq, 2);
    Ok(())
}

#[test]
fn loss_of_grant_beats_full_credit_and_late_open() -> Result<(), Error> {
    let client = Connection::new(CAPS);
    let store = Fixture::new();
    let (mut view, mut server) = attach(&client, &store, watch())?;
    let (mut loading, _) = client.observe(SCOPE, watch())?;
    let (pending, late) = open(&store, &store, CAPS, loading.id(), watch())?;
    store.set(page(4, "好的"))?;
    view.change(next(&mut server, &store)?)?;
    store.set(page(5, "好的。"))?;
    let held = next(&mut server, &store)?;
    store.grant.set(Access::Unconfirmed);
    assert_eq!(server.poll(&store), Err(Error::Unconfirmed));
    assert_eq!(view.page(), Some(&page(4, "好的")));
    store.grant.set(Access::Denied);
    let Some(Notice::Invalidated(event)) = server.poll(&store)? else {
        return Err(Error::Gap);
    };
    view.invalidate(event);
    loading.invalidate(event);
    drop(pending);
    assert_eq!(view.change(held), Err(Error::Closed));
    assert_eq!(loading.receive(late), Err(Error::Closed));
    assert!(view.page().is_none() && loading.page().is_none());
    assert!(view.acknowledge().is_none());
    assert_eq!(server.poll(&store), Err(Error::Closed));
    assert_eq!(Rc::strong_count(&store.local), 1);
    Ok(())
}

#[test]
fn disconnect_retains_only_a_permitted_local_view_and_never_renews() -> Result<(), Error> {
    let c = Connection::new(CAPS);
    let store = Fixture::new();
    let disconnect = |policy| -> Result<_, Error> {
        let (mut v, _) = attach(&c, &store, watch())?;
        Ok(v.disconnect(policy))
    };
    let mut folder = disconnect(Retention::LocalFolder)?;
    assert_eq!(
        folder.display(u64::MAX),
        (Some(&page(3, "好")), DraftAction::Keep)
    );
    let mut local = disconnect(Retention::LocalCloud {
        confirmed_ms: 20,
        expires_ms: 700000,
    })?;
    assert_eq!(local.deadline(), Some(300020));
    assert!(local.display(300019).0.is_some());
    assert_eq!(local.display(300020), (None, DraftAction::Mask));
    assert_eq!(local.display(0), (None, DraftAction::Mask));
    local.invalidate(Invalidation { scope_id: SCOPE });
    assert_eq!(local.display(300021), (None, DraftAction::Clear));
    let mut earlier = disconnect(Retention::LocalCloud {
        confirmed_ms: 20,
        expires_ms: 21,
    })?;
    assert_eq!(earlier.display(21), (None, DraftAction::Mask));
    let mut remote = disconnect(Retention::RemoteOrUnverified)?;
    assert_eq!(remote.display(1), (None, DraftAction::Clear));
    Ok(())
}

#[test]
fn authorization_is_rechecked_at_the_local_read_cut_and_old_scope_cannot_resume() {
    struct Switch(Cell<Access>);
    impl Authority for Switch {
        fn check(&self, _: &Query) -> Access {
            self.0.replace(Access::Allowed(ScopeId(8)))
        }
    }
    let store = Fixture::new();
    let access = Switch(Cell::new(Access::Allowed(SCOPE)));
    let result = open(&access, &store, CAPS, WatchId(1), watch());
    assert!(matches!(result, Err(Error::Unauthorized)));
    assert_eq!(Rc::strong_count(&store.local), 1);
    let (_, reply) = open(&access, &store, CAPS, WatchId(2), watch()).expect("fresh grant");
    assert_eq!(reply.result.scope_id, ScopeId(8));
}

#[test]
fn bad_sequences_offsets_and_bases_close_only_the_affected_observation() -> Result<(), Error> {
    let store = Fixture::new();
    let c = Connection::new(CAPS);
    for fault in 0..4 {
        store.set(page(3, "好"))?;
        let (mut a, mut server) = attach(&c, &store, watch())?;
        let (mut b, mut peer) = attach(&c, &store, watch())?;
        store.set(page(4, "好🙂"))?;
        let mut changed = next(&mut server, &store)?;
        let Change::Patch { patch, .. } = &mut changed.change else {
            return Err(Error::Gap);
        };
        match fault {
            0 => changed.seq += 1,
            1 => patch.append_text.offset = 1,
            2 => patch.base = Revision(8),
            _ => patch.append_text.id = TurnId("another".into()),
        }
        assert_eq!(a.change(changed), Err(Error::Gap));
        assert!(a.page().is_none() && a.acknowledge().is_none());
        assert_eq!(
            a.disconnect(Retention::LocalFolder).display(0),
            (None, DraftAction::Keep)
        );
        let valid = next(&mut peer, &store)?;
        assert_eq!(b.change(valid.clone())?, Update::Applied);
        assert_eq!(b.change(valid)?, Update::Duplicate);
        assert_eq!(b.page(), Some(&page(4, "好🙂")));
        assert_eq!(b.acknowledge().ok_or(Error::Gap)?.seen_seq, 1);
    }
    Ok(())
}

#[test]
fn a_failed_local_read_does_not_poison_the_next_watch_or_retain_a_lease() -> Result<(), Error> {
    let c = Connection::new(CAPS);
    let store = Fixture::new();
    let occupied = store.local.borrow_mut();
    assert!(matches!(attach(&c, &store, watch()), Err(Error::Busy)));
    drop(occupied);
    let mut small = watch();
    small.window.bytes = 24;
    assert!(matches!(
        attach(&c, &store, small),
        Err(Error::BudgetTooSmall)
    ));
    assert_eq!(Rc::strong_count(&store.local), 1);
    let (view, _) = attach(&c, &store, watch())?;
    assert_eq!(view.page(), Some(&page(3, "好")));
    Ok(())
}

#[test]
fn an_unnegotiated_delta_or_an_escaped_oversize_payload_never_bypasses_limits() -> Result<(), Error>
{
    let store = Fixture::new();
    let caps = Capabilities {
        view_delta: None,
        ..CAPS
    };
    let c = Connection::new(caps);
    let (mut v, call) = c.observe(SCOPE, watch())?;
    let (mut server, first) = open(&store, &store, caps, WatchId(call.id), watch())?;
    assert_eq!(first.result.push, None);
    v.receive(first)?;
    store.set(page(4, "好!"))?;
    let hint = next(&mut server, &store)?;
    assert_eq!(hint.change, Change::Dirty);
    assert_eq!(v.change(hint)?, Update::Refresh);
    let first = Reply {
        id: 1,
        result: Snapshot {
            scope_id: SCOPE,
            push: None,
            page: page(9, "\"\n"),
        },
    };
    let bytes = encode(&first, MESSAGE_BYTES)?;
    let len = u32::try_from(bytes.len()).map_err(|_| Error::BudgetTooSmall)?;
    assert_eq!(encode(&first, len)?, bytes);
    assert_eq!(encode(&first, len - 1), Err(Error::BudgetTooSmall));
    assert_eq!(
        decode::<Reply<Snapshot>>(&bytes, len - 1),
        Err(Error::BudgetTooSmall)
    );
    assert_eq!(
        decode::<Call>(
            br#"{"id":2,"method":"client/execute","params":{}}"#,
            MESSAGE_BYTES
        ),
        Err(Error::InvalidRequest)
    );
    Ok(())
}

#[test]
fn transient_refresh_contention_keeps_one_hint_and_exhaustion_is_local() -> Result<(), Error> {
    let c = Connection::new(CAPS);
    let store = Fixture::new();
    let (mut view, mut server) = attach(&c, &store, watch())?;
    let mut dirty_page = page(7, "改");
    dirty_page.items.push(Message {
        id: TurnId("a8".into()),
        version: Revision(7),
        body: "新行".into(),
        detail: None,
    });
    store.set(dirty_page.clone())?;
    assert_eq!(view.change(next(&mut server, &store)?)?, Update::Refresh);
    let first = view.refresh()?;
    let Request::Read(Read::Refresh(original)) = first.request else {
        return Err(Error::Gap);
    };
    let lock = store.local.borrow_mut();
    assert_eq!(
        server.refresh(&store, first.id, original),
        Err(RefreshError::Failed(Error::Busy))
    );
    assert_eq!(view.read_failed(first.id, Error::Busy)?, Retry::Backoff(1));
    assert_eq!(view.refresh(), Err(Error::Stale));
    drop(lock);
    let retry = view.retry_refresh(first.id)?;
    assert_ne!(retry.id, first.id);
    assert_eq!(retry.request, Request::Read(Read::Refresh(original)));
    assert_eq!(view.retry_refresh(first.id), Err(Error::Stale));
    view.receive(
        server
            .refresh(&store, retry.id, original)
            .expect("lock released"),
    )?;
    assert_eq!(view.page(), Some(&dirty_page));

    store.set(page(8, "另一行"))?;
    assert_eq!(view.change(next(&mut server, &store)?)?, Update::Refresh);
    let mut call = view.refresh()?;
    for n in 1..=2 {
        assert_eq!(view.read_failed(call.id, Error::Busy)?, Retry::Backoff(n));
        call = view.retry_refresh(call.id)?;
    }
    assert_eq!(view.read_failed(call.id, Error::Busy), Err(Error::Busy));
    assert_eq!(view.retry_refresh(call.id), Err(Error::Stale));
    assert!(view.page().is_none());
    assert_eq!(
        view.disconnect(Retention::LocalFolder).display(0),
        (None, DraftAction::Keep)
    );
    let (fresh, _) = attach(&c, &store, watch())?;
    assert_eq!(fresh.page(), Some(&page(8, "另一行")));
    Ok(())
}

#[test]
fn invalid_role_does_not_open_history_or_consume_ui_capacity() -> Result<(), Error> {
    let store = Fixture::new();
    for role in [ClientRole::AgentRunner, ClientRole::DesktopHost] {
        let other = Capabilities { role, ..CAPS };
        assert!(matches!(
            open(&store, &store, other, WatchId(1), watch()),
            Err(Error::Unauthorized)
        ));
    }
    assert_eq!(Rc::strong_count(&store.local), 1);
    let c = Connection::new(CAPS);
    let (current, _) = attach(&c, &store, watch())?;
    assert_eq!(current.page(), Some(&page(3, "好")));
    Ok(())
}

#[test]
fn refresh_requires_fresh_evidence_and_never_rearms_from_a_late_timer() -> Result<(), Error> {
    let store = Fixture::new();
    let client = Connection::new(CAPS);
    let (mut view, mut server) = attach(&client, &store, watch())?;
    let mut dirty = page(4, "重写");
    dirty.items.push(Message {
        id: TurnId("a8".into()),
        version: Revision(4),
        body: "追加".into(),
        detail: None,
    });
    store.set(dirty)?;
    view.change(next(&mut server, &store)?)?;
    let call = view.refresh()?;
    let Request::Read(Read::Refresh(params)) = call.request else {
        return Err(Error::Gap);
    };
    store.grant.set(Access::Unconfirmed);
    assert_eq!(
        server.refresh(&store, call.id, params),
        Err(RefreshError::Failed(Error::Unconfirmed))
    );
    assert_eq!(
        view.read_failed(call.id + 1, Error::Unauthorized),
        Err(Error::Stale)
    );
    assert_eq!(
        view.read_failed(call.id, Error::Unconfirmed)?,
        Retry::AwaitAccess(SCOPE)
    );
    assert_eq!(view.retry_refresh(call.id), Err(Error::Stale));
    assert_eq!(
        view.access_confirmed(call.id, ScopeId(77)),
        Err(Error::Stale)
    );
    assert_eq!(view.page(), Some(&page(3, "好")));
    store.set(page(5, "后来"))?;
    server.changed();
    store.grant.set(Access::Allowed(SCOPE));
    let retry = view.access_confirmed(call.id, SCOPE)?;
    assert_eq!(retry.request, Request::Read(Read::Refresh(params)));
    assert_eq!(view.access_confirmed(call.id, SCOPE), Err(Error::Stale));
    view.receive(
        server
            .refresh(&store, retry.id, params)
            .expect("grant restored"),
    )?;
    assert_eq!(view.page(), Some(&page(5, "后来")));
    assert_eq!(server.poll(&store)?, None);
    store.set(page(6, "后来！"))?;
    assert_eq!(view.change(next(&mut server, &store)?)?, Update::Applied);
    Ok(())
}

#[test]
fn denial_at_the_refresh_cut_clears_peers_even_if_the_local_read_is_busy() -> Result<(), Error> {
    struct DenyAtCut(Cell<Access>);
    impl Authority for DenyAtCut {
        fn check(&self, _: &Query) -> Access {
            self.0.replace(Access::Denied)
        }
    }
    let store = Fixture::new();
    let client = Connection::new(CAPS);
    let (mut view, mut server) = attach(&client, &store, watch())?;
    let (mut peer, _) = attach(&client, &store, watch())?;
    let mut dirty = page(4, "变更");
    dirty.items.push(Message {
        id: TurnId("a8".into()),
        version: Revision(4),
        body: "追加".into(),
        detail: None,
    });
    store.set(dirty)?;
    view.change(next(&mut server, &store)?)?;
    let call = view.refresh()?;
    let Request::Read(Read::Refresh(params)) = call.request else {
        return Err(Error::Gap);
    };
    let authority = DenyAtCut(Cell::new(Access::Allowed(SCOPE)));
    let lock = store.local.borrow_mut();
    let Err(RefreshError::Invalidated(scope)) = server.refresh(&authority, call.id, params) else {
        return Err(Error::Gap);
    };
    drop(lock);
    assert_eq!(scope.scope_id, SCOPE);
    assert_eq!(server.poll(&store), Err(Error::Closed));
    assert_eq!(Rc::strong_count(&store.local), 1);
    // Both delivery orders (error first or independent control first) clear.
    assert_eq!(
        view.read_failed(call.id, Error::Unauthorized),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        view.disconnect(Retention::LocalFolder).display(0),
        (None, DraftAction::Clear)
    );
    view.invalidate(scope);
    peer.close();
    peer.invalidate(scope);
    peer.close();
    assert_eq!(
        peer.disconnect(Retention::LocalFolder).display(0),
        (None, DraftAction::Clear)
    );
    assert_eq!(view.access_confirmed(call.id, SCOPE), Err(Error::Stale));
    assert!(view.page().is_none() && peer.page().is_none());
    Ok(())
}

#[test]
fn last_page_never_needs_a_length_or_the_unread_prefix() -> Result<(), Error> {
    // A reverse index can seek to its last key. The rest of the index is
    // unavailable until sync catches up. Reading even one earlier row fails.
    struct TailOnly(u64);
    impl LocalWindow for TailOnly {
        fn snapshot(&self, read: &LocalRead<'_>) -> Result<Page, Error> {
            assert!(read.reverse());
            let rows = (0..).map(|i| {
                if i >= 30 {
                    return Err(Error::Busy);
                }
                let id = self.0 - i;
                Ok(IndexedMessage {
                    message: Message {
                        id: TurnId(id.to_string()),
                        version: Revision(1),
                        body: "行".into(),
                        detail: None,
                    },
                    before: Some(format!("older:{id}")),
                    after: (i > 0).then(|| format!("newer:{id}")),
                })
            });
            let info = PageInfo {
                coverage: Coverage::Partial,
                ..page(1, "").info
            };
            read.page(Revision(1), info, rows)
        }
    }
    let grant = Fixture::new();
    let request = PageRequest {
        query: watch().query,
        window: Window::tail(30, 32768),
    };
    for end in [10_000, 1_000_000_000] {
        let result = read(&grant, &TailOnly(end), CAPS, 1, &request)?.result.page;
        assert_eq!(result.items.len(), 30);
        for (row, id) in result.items.iter().zip(end - 29..=end) {
            assert_eq!(row.id.0, id.to_string());
        }
        assert_eq!(result.info.before, Some(format!("older:{}", end - 29)));
        assert_eq!(result.info.after, None);
        assert_eq!(result.info.coverage, Coverage::Partial);
        assert_eq!(result.info.sync, Sync::CatchingUp);
    }
    Ok(())
}

#[test]
fn tail_watch_moves_while_single_reads_keep_their_own_cut() -> Result<(), Error> {
    let client = Connection::new(CAPS);
    let store = Fixture::new();
    store.set(messages(100))?;
    let request = Watch {
        window: Window::tail(30, 32768),
        ..watch()
    };
    let (mut view, mut server) = attach(&client, &store, request.clone())?;
    let tail = view.page().ok_or(Error::Gap)?;
    assert_eq!(tail.items, messages(100).items[70..]);
    let token = tail.info.before.clone().ok_or(Error::Gap)?;
    let mut older = PageRequest {
        query: request.query,
        window: request.window,
    };
    older.window.at = Position::Before(token.clone());
    let first = read(&store, &store, CAPS, 2, &older)?.result;
    assert_eq!(first.page.items, messages(70).items[40..]);
    assert_eq!(read(&store, &store, CAPS, 3, &older)?.result, first);
    assert_eq!(first.push, None);
    let mut wrong = older.clone();
    wrong.window.at = Position::After(token);
    assert_eq!(read(&store, &store, CAPS, 4, &wrong), Err(Error::Stale));
    wrong = older.clone();
    wrong.window.rows -= 1;
    assert_eq!(read(&store, &store, CAPS, 5, &wrong), Err(Error::Stale));
    let mut updated = messages(101);
    updated.revision = Revision(2);
    store.set(updated)?;
    assert_eq!(read(&store, &store, CAPS, 6, &older), Err(Error::Stale));
    assert_eq!(view.change(next(&mut server, &store)?)?, Update::Refresh);
    let call = view.refresh()?;
    let Request::Read(Read::Refresh(refresh)) = call.request else {
        return Err(Error::Gap);
    };
    view.receive(
        server
            .refresh(&store, call.id, refresh)
            .map_err(|_| Error::Gap)?,
    )?;
    let current = view.page().ok_or(Error::Gap)?;
    assert_eq!(current.items, messages(101).items[71..]);
    assert_eq!(current.revision, Revision(2));
    assert_eq!(first.page.revision, Revision(1));
    assert_eq!(Rc::strong_count(&store.local), 2);
    Ok(())
}

#[test]
fn one_shot_read_isolates_revocation_busy_cuts_and_scope_switches() -> Result<(), Error> {
    struct Switch(Cell<Access>, Access);
    impl Authority for Switch {
        fn check(&self, _: &Query) -> Access {
            self.0.replace(self.1)
        }
    }
    let store = Fixture::new();
    store.set(messages(2))?;
    let client = Connection::new(CAPS);
    let req = PageRequest {
        query: watch().query,
        window: Window::tail(1, 32768),
    };
    let next_scope = ScopeId(8);
    let (mut revoked, revoked_call) = client.read(SCOPE, req.clone())?;
    let Request::Read(Read::Page(params)) = revoked_call.request else {
        return Err(Error::InvalidRequest);
    };
    // Capture an authorized in-flight reply before revocation reaches the SDK.
    let inflight = read(&store, &store, CAPS, revoked_call.id, &params)?;

    // Both denial and scope switch at the local read cut must beat Error::Busy.
    let lock = store.local.borrow_mut();
    let deny = Switch(Cell::new(Access::Allowed(SCOPE)), Access::Denied);
    assert_eq!(
        read(&deny, &store, CAPS, revoked_call.id, &params),
        Err(Error::Unauthorized)
    );
    let switch = Switch(
        Cell::new(Access::Allowed(SCOPE)),
        Access::Allowed(next_scope),
    );
    assert_eq!(
        read(&switch, &store, CAPS, revoked_call.id, &params),
        Err(Error::Unauthorized)
    );
    drop(lock);

    let old_boundary = inflight.result.page.info.before.clone().ok_or(Error::Gap)?;
    revoked.invalidate(Invalidation { scope_id: SCOPE });
    assert_eq!(revoked.receive(inflight), Err(Error::Closed));

    // Old-scope pending read rejects a switched-scope reply, and an old-scope
    // cursor token fails as stale under the new scope.
    let (old_token, old_call) = client.read(SCOPE, req.clone())?;
    let stale_reply = read(&switch, &store, CAPS, old_call.id, &params)?;
    assert_eq!(stale_reply.result.scope_id, next_scope);
    assert_eq!(old_token.receive(stale_reply), Err(Error::Unauthorized));

    let mut older_req = req.clone();
    older_req.window.at = Position::Before(old_boundary);
    assert_eq!(
        read(&switch, &store, CAPS, old_call.id + 1, &older_req),
        Err(Error::Stale)
    );

    // An independent read under the new scope remains usable.
    let (fresh, fresh_call) = client.read(next_scope, req)?;
    let fresh_reply = read(&switch, &store, CAPS, fresh_call.id, &params)?;
    assert_eq!(fresh_reply.result.scope_id, next_scope);
    assert_eq!(fresh.receive(fresh_reply)?.items, messages(2).items[1..]);
    assert_eq!(Rc::strong_count(&store.local), 1);
    Ok(())
}

#[test]
fn escaped_json_bytes_shorten_pages_without_gaps_or_oversized_frames() -> Result<(), Error> {
    let body = "\u{0000}\u{0007}\"\n\t\\中文".repeat(28);
    let mut db = messages(5);
    for m in &mut db.items {
        m.body.clone_from(&body);
    }
    let items = db.items.clone();
    let store = Fixture::new();
    store.set(db)?;
    // An escaped body is larger than its source. Leave enough room for
    // two rows and response metadata, but never three escaped bodies.
    let msg_bytes = encoded_len(&items[0], MESSAGE_BYTES)?;
    assert!(msg_bytes as usize > body.len());
    let budget = msg_bytes * 3 - 1;
    let client = Connection::new(CAPS);
    let fetch = |at, bytes| store.fetch(&client, Window { at, rows: 5, bytes });
    let (mut pages, mut at) = (Vec::new(), Position::Tail);
    loop {
        assert!(pages.len() < items.len());
        let p = fetch(at, budget)?;
        assert!((1..=2).contains(&p.items.len()));
        let next = p.info.before.clone();
        pages.push(p);
        let Some(cursor) = next else { break };
        at = Position::Before(cursor);
    }
    assert_eq!(
        pages.iter().map(|p| p.items.len()).collect::<Vec<_>>(),
        [2, 2, 1]
    );
    assert!(pages[0].info.after.is_none());
    let backward: Vec<_> = pages.iter().rev().flat_map(|p| p.items.clone()).collect();
    assert_eq!(backward, items);
    let oldest = pages.last().ok_or(Error::Gap)?;
    let (mut forward, mut after) = (oldest.items.clone(), oldest.info.after.clone());
    while let Some(cursor) = after {
        assert!(forward.len() < items.len());
        let p = fetch(Position::After(cursor), budget)?;
        assert!((1..=2).contains(&p.items.len()));
        after = p.info.after.clone();
        forward.extend(p.items);
    }
    assert_eq!(forward, items);
    assert_eq!(fetch(Position::Tail, msg_bytes), Err(Error::BudgetTooSmall));
    Ok(())
}

#[test]
fn page_and_refresh_cannot_be_confused_and_a_missing_edge_is_not_eof() -> Result<(), Error> {
    let query = watch().query;
    let params = serde_json::json!({
        "query":query, "window":{"at":"tail","rows":30,"bytes":32768}
    });
    let request = |params: serde_json::Value| {
        let value = serde_json::json!({"id":1,"method":"view/read","params":params});
        decode::<Call>(&encode(&value, MESSAGE_BYTES)?, MESSAGE_BYTES)
    };
    let call = request(params.clone())?;
    assert_eq!(
        call.request,
        Request::Read(Read::Page(PageRequest {
            query,
            window: Window::tail(30, 32768),
        }))
    );
    let mut ambiguous = params;
    ambiguous["watchId"] = 7.into();
    ambiguous["seenSeq"] = 8.into();
    ambiguous["ifRevision"] = 2.into();
    assert_eq!(request(ambiguous), Err(Error::InvalidRequest));
    let mut response = serde_json::json!(page(4, "older"));
    response.as_object_mut().ok_or(Error::Gap)?.remove("before");
    assert_eq!(
        decode::<Page>(&encode(&response, MESSAGE_BYTES)?, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
    Ok(())
}

#[test]
fn empty_local_tail_can_wake_once_even_when_the_first_message_exceeds_budget() -> Result<(), Error>
{
    let client = Connection::new(CAPS);
    let store = Fixture::new();
    store.set(messages(0))?;
    let request = Watch {
        window: Window::tail(2, 512),
        ..watch()
    };
    let (mut view, mut server) = attach(&client, &store, request)?;
    let initial = view.page().ok_or(Error::Gap)?;
    assert!(initial.items.is_empty());
    assert_eq!(initial.info.sync, Sync::CatchingUp);
    store.set(page(2, &"界".repeat(512)))?;
    assert_eq!(view.change(next(&mut server, &store)?)?, Update::Refresh);
    assert_eq!(server.poll(&store)?, None);
    let call = view.refresh()?;
    let Request::Read(Read::Refresh(params)) = call.request else {
        return Err(Error::Gap);
    };
    assert_eq!(
        server.refresh(&store, call.id, params),
        Err(RefreshError::Failed(Error::BudgetTooSmall))
    );
    assert_eq!(
        view.read_failed(call.id, Error::BudgetTooSmall),
        Err(Error::BudgetTooSmall)
    );
    assert!(view.page().is_none());
    let (other, _lease) = attach(&client, &store, watch())?;
    assert_eq!(other.page().ok_or(Error::Gap)?.items.len(), 1);
    Ok(())
}

#[test]
fn sessions_query_and_row_detail_round_trip_and_reject_invalid_inputs() -> Result<(), Error> {
    let base_filter = SessionFilter {
        search: String::new(),
        archived: false,
        project_id: None,
        machine_id: None,
        status: None,
        unread_only: false,
    };
    let sessions_req = |filter: SessionFilter, sort, group| PageRequest {
        query: Query::Sessions {
            workspace_id: WorkspaceId("lw_fixture".into()),
            filter,
            sort,
            group,
        },
        window: Window::tail(30, 32_768),
    };

    for (sort, group) in [
        (SessionSort::Updated, SessionGroup::None),
        (SessionSort::Created, SessionGroup::Project),
        (SessionSort::Title, SessionGroup::Status),
    ] {
        let req = sessions_req(base_filter.clone(), sort, group);
        req.validate(CAPS)?;
        let bytes = encode(&req, MESSAGE_BYTES)?;
        assert_eq!(decode::<PageRequest>(&bytes, MESSAGE_BYTES)?, req);
    }

    let full_query = Query::Sessions {
        workspace_id: WorkspaceId("lw_fixture".into()),
        filter: SessionFilter {
            search: "alpha".into(),
            archived: true,
            project_id: Some("p1".into()),
            machine_id: Some("m1".into()),
            status: Some("focus".into()),
            unread_only: false,
        },
        sort: SessionSort::Title,
        group: SessionGroup::Project,
    };
    let encoded_query: serde_json::Value =
        decode(&encode(&full_query, MESSAGE_BYTES)?, MESSAGE_BYTES)?;
    assert_eq!(encoded_query["kind"], "sessions");
    assert_eq!(encoded_query["filter"]["projectId"], "p1");
    assert_eq!(encoded_query["filter"]["machineId"], "m1");
    assert!(encoded_query["filter"].get("unreadOnly").is_none());
    assert_eq!(encoded_query["sort"], "title");
    assert_eq!(encoded_query["group"], "project");

    let unread_req = sessions_req(
        SessionFilter {
            archived: true,
            unread_only: true,
            ..base_filter.clone()
        },
        SessionSort::Updated,
        SessionGroup::None,
    );
    unread_req.validate(CAPS)?;
    let unread_bytes = encode(&unread_req, MESSAGE_BYTES)?;
    assert_eq!(
        decode::<PageRequest>(&unread_bytes, MESSAGE_BYTES)?,
        unread_req
    );
    let mut unread_json: serde_json::Value = decode(&unread_bytes, MESSAGE_BYTES)?;
    assert_eq!(unread_json["query"]["filter"]["unreadOnly"], true);
    assert_eq!(unread_json["query"]["filter"]["archived"], true);

    for invalid in [
        serde_json::Value::Null,
        serde_json::json!("true"),
        serde_json::json!(1),
    ] {
        unread_json["query"]["filter"]["unreadOnly"] = invalid;
        assert!(serde_json::from_value::<PageRequest>(unread_json.clone()).is_err());
    }

    // Required keys and deny_unknown_fields fail closed for Sessions and RowDetail.
    let missing_search = serde_json::json!({
        "kind": "sessions",
        "workspaceId": "lw_fixture",
        "filter": {"archived": false},
        "sort": "updated",
        "group": "none"
    });
    assert_eq!(
        decode::<Query>(&encode(&missing_search, MESSAGE_BYTES)?, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
    let mut missing_archived = missing_search;
    missing_archived["filter"] = serde_json::json!({"search": ""});
    assert_eq!(
        decode::<Query>(&encode(&missing_archived, MESSAGE_BYTES)?, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );
    let extra_filter_field = serde_json::json!({
        "kind": "sessions",
        "workspaceId": "lw_fixture",
        "filter": {"search": "", "archived": false, "extra": true},
        "sort": "updated",
        "group": "none"
    });
    assert_eq!(
        decode::<Query>(&encode(&extra_filter_field, MESSAGE_BYTES)?, MESSAGE_BYTES),
        Err(Error::InvalidRequest)
    );

    // Invalid empty/whitespace query fields and unauthorized role are rejected.
    let mut blank_ws = sessions_req(
        base_filter.clone(),
        SessionSort::Updated,
        SessionGroup::None,
    );
    blank_ws.query = Query::Sessions {
        workspace_id: WorkspaceId("   ".into()),
        filter: base_filter.clone(),
        sort: SessionSort::Updated,
        group: SessionGroup::None,
    };
    assert_eq!(blank_ws.validate(CAPS), Err(Error::InvalidRequest));
    let mut blank_hist = PageRequest {
        query: Query::History {
            workspace_id: WorkspaceId("lw_fixture".into()),
            session_id: SessionId("  ".into()),
            projection: Projection::Messages,
        },
        window: Window::tail(10, 4096),
    };
    assert_eq!(blank_hist.validate(CAPS), Err(Error::InvalidRequest));
    blank_hist.query = Query::History {
        workspace_id: WorkspaceId(" ".into()),
        session_id: SessionId("s1".into()),
        projection: Projection::Messages,
    };
    assert_eq!(blank_hist.validate(CAPS), Err(Error::InvalidRequest));

    for bad_filter in [
        SessionFilter {
            project_id: Some(" ".into()),
            ..base_filter.clone()
        },
        SessionFilter {
            machine_id: Some("".into()),
            ..base_filter.clone()
        },
        SessionFilter {
            status: Some("\t".into()),
            ..base_filter.clone()
        },
    ] {
        let req = sessions_req(bad_filter, SessionSort::Updated, SessionGroup::None);
        assert_eq!(req.validate(CAPS), Err(Error::InvalidRequest));
    }
    let valid_sessions = sessions_req(base_filter, SessionSort::Updated, SessionGroup::None);
    assert_eq!(
        valid_sessions.validate(Capabilities {
            role: ClientRole::AgentRunner,
            ..CAPS
        }),
        Err(Error::Unauthorized)
    );

    // Message omits absent detail on the wire and round-trips all RowDetail variants.
    let plain = Message {
        id: TurnId("m1".into()),
        version: Revision(1),
        body: "hi".into(),
        detail: None,
    };
    let plain_json: serde_json::Value = decode(&encode(&plain, MESSAGE_BYTES)?, MESSAGE_BYTES)?;
    assert!(plain_json.get("detail").is_none());
    assert_eq!(
        decode::<Message>(&encode(&plain, MESSAGE_BYTES)?, MESSAGE_BYTES)?,
        plain
    );

    for detail in [
        RowDetail::Unavailable {},
        RowDetail::Session {
            machine_id: "m1".into(),
            project_id: Some("p1".into()),
            project_name: Some("Lody".into()),
            updated_at: 20,
            created_at: 10,
            status: "focus".into(),
            archived: false,
            active_turn_id: Some("t9".into()),
            is_pinned: false,
            unread: false,
            failed_user_msg_id: None,
            read_only: false,
        },
        RowDetail::Message {
            role: "assistant".into(),
            turn_id: None,
            truncated: true,
        },
    ] {
        let row = Message {
            detail: Some(detail),
            ..plain.clone()
        };
        let bytes = encode(&row, MESSAGE_BYTES)?;
        assert_eq!(decode::<Message>(&bytes, MESSAGE_BYTES)?, row);
        let mut unknown: serde_json::Value = decode(&bytes, MESSAGE_BYTES)?;
        unknown["detail"]["unexpected"] = true.into();
        assert_eq!(
            decode::<Message>(&encode(&unknown, MESSAGE_BYTES)?, MESSAGE_BYTES),
            Err(Error::InvalidRequest)
        );
    }
    Ok(())
}

#[test]
fn detail_change_forces_refresh_instead_of_append_patch() -> Result<(), Error> {
    let store = Fixture::new();
    let client = Connection::new(CAPS);
    let with_detail = |version: u32, text: &str, truncated: bool| {
        let mut p = page(version, text);
        p.items[0].detail = Some(RowDetail::Message {
            role: "assistant".into(),
            turn_id: Some("t1".into()),
            truncated,
        });
        p
    };
    store.set(with_detail(3, "好", false))?;
    let (mut view, mut server) = attach(&client, &store, watch())?;

    // Unchanged detail keeps the append fast path.
    let appended = with_detail(4, "好的", false);
    store.set(appended.clone())?;
    let patch = next(&mut server, &store)?;
    assert!(matches!(patch.change, Change::Patch { .. }));
    assert_eq!(view.change(patch)?, Update::Applied);
    assert_eq!(view.page(), Some(&appended));

    // Changing detail on the same suffix append emits ReplaceRow rather than append Patch.
    let updated = with_detail(5, "好的。", true);
    store.set(updated.clone())?;
    let row_update = next(&mut server, &store)?;
    assert_eq!(
        row_update.change,
        Change::ReplaceRow {
            base: Revision(4),
            revision: Revision(5),
            id: TurnId("a7".into()),
            item: Box::new(updated.items[0].clone()),
            info: updated.info.clone(),
        }
    );
    assert_eq!(view.change(row_update)?, Update::Applied);
    assert_eq!(view.page(), Some(&updated));
    Ok(())
}

fn replace_watch(frames: u16, bytes: u32, replace: bool) -> Watch {
    Watch {
        push: Some(Push {
            frames,
            bytes,
            replace,
        }),
        ..watch()
    }
}

#[test]
fn replace_negotiates_prefers_patch_and_falls_back_when_disabled_or_no_push() -> Result<(), Error> {
    let store = Fixture::new();
    let client = Connection::new(CAPS);
    let req = replace_watch(2, 1024, true);
    let (mut view, mut server) = attach(&client, &store, req.clone())?;

    // Suffix append still prefers Patch over Replace.
    let appended = page(4, "好的");
    store.set(appended.clone())?;
    let patch_frame = next(&mut server, &store)?;
    assert!(matches!(patch_frame.change, Change::Patch { .. }));
    assert_eq!(view.change(patch_frame)?, Update::Applied);
    assert_eq!(view.page(), Some(&appended));
    let ack = view.acknowledge().ok_or(Error::Gap)?;
    assert!(server.acknowledge(ack));

    // Non-append single-row rewrite emits ReplaceRow with matching base and round-trips wire JSON.
    let rewritten = page(5, "整页重写");
    store.set(rewritten.clone())?;
    let replace_frame = next(&mut server, &store)?;
    let Notice::Changed(decoded) = decode::<Notice>(
        &encode(&Notice::Changed(replace_frame.clone()), 1024)?,
        1024,
    )?
    else {
        return Err(Error::Gap);
    };
    assert_eq!(decoded, replace_frame);
    assert_eq!(
        replace_frame.change,
        Change::ReplaceRow {
            base: Revision(4),
            revision: Revision(5),
            id: TurnId("a7".into()),
            item: Box::new(rewritten.items[0].clone()),
            info: rewritten.info.clone(),
        }
    );
    assert_eq!(view.change(replace_frame)?, Update::Applied);
    assert_eq!(view.page(), Some(&rewritten));
    assert!(server.acknowledge(view.acknowledge().ok_or(Error::Gap)?));

    // Whole-window change (new row added) emits Replace when opted in.
    let mut expanded = rewritten.clone();
    expanded.revision = Revision(6);
    expanded.items.push(Message {
        id: TurnId("a8".into()),
        version: Revision(6),
        body: "新增".into(),
        detail: None,
    });
    store.set(expanded.clone())?;
    let whole_replace = next(&mut server, &store)?;
    assert_eq!(
        whole_replace.change,
        Change::Replace {
            base: Revision(5),
            page: expanded.clone(),
        }
    );
    assert_eq!(view.change(whole_replace)?, Update::Applied);
    assert_eq!(view.page(), Some(&expanded));
    assert!(server.acknowledge(view.acknowledge().ok_or(Error::Gap)?));

    // Same-revision mutation must not emit ReplaceRow or Replace; fall back to Dirty.
    store.set(page(6, "同版本变动"))?;
    let same_rev = next(&mut server, &store)?;
    assert_eq!(same_rev.change, Change::Dirty);

    // Explicit replace: false still allows single-row ReplaceRow, while
    // whole-window membership changes fall back to Dirty.
    store.set(page(6, "基线"))?;
    let (mut legacy_view, mut legacy_server) =
        attach(&client, &store, replace_watch(2, 1024, false))?;
    let single_edit = page(7, "改写");
    store.set(single_edit.clone())?;
    let single_notice = next(&mut legacy_server, &store)?;
    assert!(matches!(single_notice.change, Change::ReplaceRow { .. }));
    assert_eq!(legacy_view.change(single_notice)?, Update::Applied);
    assert!(legacy_server.acknowledge(legacy_view.acknowledge().ok_or(Error::Gap)?));

    let mut legacy_added = single_edit;
    legacy_added.revision = Revision(8);
    legacy_added.items.push(Message {
        id: TurnId("a8".into()),
        version: Revision(8),
        body: "新增".into(),
        detail: None,
    });
    store.set(legacy_added)?;
    let legacy_hint = next(&mut legacy_server, &store)?;
    assert_eq!(legacy_hint.change, Change::Dirty);
    assert_eq!(legacy_view.change(legacy_hint)?, Update::Refresh);

    // No push or unnegotiated view_delta never emits Replace.
    let no_push = Watch {
        push: None,
        ..watch()
    };
    let (_, mut no_push_server) = attach(&client, &store, no_push)?;
    store.set(page(8, "无推送"))?;
    assert_eq!(next(&mut no_push_server, &store)?.change, Change::Dirty);

    let no_delta_caps = Capabilities {
        view_delta: None,
        ..CAPS
    };
    let no_delta_client = Connection::new(no_delta_caps);
    let (mut no_delta_view, call) = no_delta_client.observe(SCOPE, req.clone())?;
    let (mut no_delta_server, first) = open(&store, &store, no_delta_caps, WatchId(call.id), req)?;
    assert_eq!(first.result.push, None);
    no_delta_view.receive(first)?;
    store.set(page(9, "未协商"))?;
    assert_eq!(next(&mut no_delta_server, &store)?.change, Change::Dirty);
    Ok(())
}

#[test]
fn replace_respects_credit_bytes_failure_recovery_and_revocation() -> Result<(), Error> {
    let store = Fixture::new();
    let client = Connection::new(CAPS);
    let (mut view, mut server) = attach(&client, &store, replace_watch(2, 512, true))?;

    // Fill in-flight frame budget with two ReplaceRow frames.
    for (rev, text) in [(4, "甲"), (5, "乙")] {
        store.set(page(rev, text))?;
        let frame = next(&mut server, &store)?;
        assert!(matches!(frame.change, Change::ReplaceRow { .. }));
        assert_eq!(view.change(frame)?, Update::Applied);
    }
    store.set(page(6, "丙"))?;
    server.changed();
    assert_eq!(server.poll(&store)?, None);

    // Wrong revision ack is ignored; valid ack frees credit and coalesces latest ReplaceRow.
    let ack = view.acknowledge().ok_or(Error::Gap)?;
    assert!(!server.acknowledge(Ack {
        revision: Revision(99),
        ..ack
    }));
    assert!(server.acknowledge(ack));
    let Some(Notice::Changed(coalesced)) = server.poll(&store)? else {
        return Err(Error::Gap);
    };
    assert_eq!(
        coalesced.change,
        Change::ReplaceRow {
            base: Revision(5),
            revision: Revision(6),
            id: TurnId("a7".into()),
            item: Box::new(page(6, "丙").items[0].clone()),
            info: page(6, "丙").info,
        }
    );
    assert_eq!(view.change(coalesced)?, Update::Applied);
    assert!(server.acknowledge(view.acknowledge().ok_or(Error::Gap)?));

    // Oversized Replace relative to push.bytes falls back to Dirty and recovers via refresh.
    let big = page(7, &"字".repeat(300));
    store.set(big.clone())?;
    let hint = next(&mut server, &store)?;
    assert_eq!(hint.change, Change::Dirty);
    assert_eq!(view.change(hint)?, Update::Refresh);
    let call = view.refresh()?;
    let Request::Read(Read::Refresh(req)) = call.request else {
        return Err(Error::Gap);
    };
    let lock = store.local.borrow_mut();
    assert_eq!(
        server.refresh(&store, call.id, req),
        Err(RefreshError::Failed(Error::Busy))
    );
    drop(lock);
    view.receive(
        server
            .refresh(&store, call.id, req)
            .map_err(|_| Error::Gap)?,
    )?;
    assert_eq!(view.page(), Some(&big));

    // Unconfirmed stalls without dropping; Denied invalidates immediately and closes lease.
    store.set(page(8, "撤权前"))?;
    store.grant.set(Access::Unconfirmed);
    assert_eq!(server.poll(&store), Err(Error::Unconfirmed));
    store.grant.set(Access::Denied);
    let Some(Notice::Invalidated(event)) = server.poll(&store)? else {
        return Err(Error::Gap);
    };
    view.invalidate(event);
    assert!(view.page().is_none());
    assert_eq!(server.poll(&store), Err(Error::Closed));
    assert_eq!(Rc::strong_count(&store.local), 1);
    Ok(())
}

#[test]
fn anchor_read_locates_target_last_stays_reversible_and_rejects_stale() -> Result<(), Error> {
    let store = Fixture::new();
    let db = messages(5);
    store.set(db.clone())?;
    let client = Connection::new(CAPS);
    let fetch = |at, rows| {
        store.fetch(
            &client,
            Window {
                at,
                rows,
                bytes: MESSAGE_BYTES,
            },
        )
    };

    let anchored = fetch(Position::Anchor(TurnId("m4".into())), 2)?;
    assert_eq!(anchored.items, db.items[2..4]);
    let older = fetch(
        Position::Before(anchored.info.before.clone().ok_or(Error::Gap)?),
        2,
    )?;
    assert_eq!(older.items, db.items[0..2]);
    assert!(older.info.before.is_none());
    let newer = fetch(
        Position::After(anchored.info.after.clone().ok_or(Error::Gap)?),
        2,
    )?;
    assert_eq!(newer.items, db.items[4..5]);
    assert!(newer.info.after.is_none());

    let mut reassembled = older.items;
    reassembled.extend(anchored.items);
    reassembled.extend(newer.items);
    assert_eq!(reassembled, db.items);

    assert_eq!(
        fetch(Position::Anchor(TurnId("missing".into())), 2),
        Err(Error::Stale)
    );

    // SDK rejects a reply whose last item does not match the requested anchor.
    let (pending, call) = client.read(
        SCOPE,
        PageRequest {
            query: watch().query,
            window: Window {
                at: Position::Anchor(TurnId("m4".into())),
                rows: 2,
                bytes: MESSAGE_BYTES,
            },
        },
    )?;
    let mismatched = Reply {
        id: call.id,
        result: Snapshot {
            scope_id: SCOPE,
            push: None,
            page: Page {
                revision: db.revision,
                items: db.items[1..3].to_vec(),
                info: db.info,
            },
        },
    };
    assert_eq!(pending.receive(mismatched), Err(Error::Stale));
    Ok(())
}

#[test]
fn terminate_refresh_unchanged_replace_window_and_range_reads_behave_per_spec() -> Result<(), Error>
{
    use lody_app_service::{LocalRange, read_range, slice_utf8_range};

    let store = Fixture::new();
    let db = messages(5);
    store.set(db.clone())?;
    let client = Connection::new(CAPS);
    let (mut view, mut server) = attach(&client, &store, watch())?;

    // refresh_result returns Unchanged when page is identical to baseline.
    let big = page(9, &"字".repeat(400));
    store.set(big.clone())?;
    let hint = next(&mut server, &store)?;
    assert_eq!(hint.change, Change::Dirty);
    assert_eq!(view.change(hint)?, Update::Refresh);
    let call = view.refresh()?;
    let Request::Read(Read::Refresh(req)) = call.request else {
        return Err(Error::Gap);
    };
    store.set(db.clone())?;
    let unchanged = server
        .refresh_result(&store, call.id, req)
        .map_err(|_| Error::Gap)?;
    assert!(matches!(
        unchanged.result,
        RefreshResult::Unchanged {
            scope_id: SCOPE,
            revision: Revision(1),
        }
    ));
    assert!(!view.receive_refresh(unchanged)?);
    assert_eq!(view.page(), Some(&db));

    // replace_window preserves old watch on definite failure, then atomically swaps to Head.
    assert_eq!(
        server.replace_window(
            &store,
            &store,
            CAPS,
            WatchId(99),
            Window {
                at: Position::Before("bad".into()),
                rows: 2,
                bytes: 4096,
            },
        ),
        Err(Error::InvalidRequest)
    );
    let moved = server.replace_window(
        &store,
        &store,
        CAPS,
        WatchId(99),
        Window {
            at: Position::Head,
            rows: 2,
            bytes: 4096,
        },
    )?;
    assert_eq!(moved.id, 99);
    assert_eq!(moved.result.page.items, db.items[0..2]);
    assert!(moved.result.page.info.before.is_none());

    // terminate emits Change::Closed within CONTROL_BYTES and closes the lease.
    let closed = server.terminate()?;
    assert_eq!(closed.watch_id, WatchId(99));
    assert_eq!(closed.change, Change::Closed);
    assert_eq!(server.terminate(), Err(Error::Closed));
    assert_eq!(Rc::strong_count(&store.local), 1);

    // slice_utf8_range + read_range split multi-byte UTF-8 on char boundaries and guard scope/version.
    struct StringRange(&'static str);
    impl LocalRange for StringRange {
        fn slice(&self, read: &RangeRead, scope_id: ScopeId) -> Result<RangeResult, Error> {
            let RangeStart::Offset(offset) = read.range.start else {
                return Err(Error::InvalidRequest);
            };
            slice_utf8_range(
                scope_id,
                read.query.id.clone(),
                read.query.version,
                self.0,
                offset,
                read.range.bytes,
            )
        }
    }
    let req = RangeRead {
        query: RangeQuery {
            workspace_id: WorkspaceId("lw_fixture".into()),
            session_id: SessionId("s1".into()),
            id: TurnId("m1".into()),
            version: Revision(1),
            field: FieldTarget::Body,
        },
        range: RangeWindow {
            start: RangeStart::Offset(0),
            bytes: 200,
            rows: None,
        },
    };
    let (pending, range_call) = client.read_range(SCOPE, req.clone())?;
    let reply = read_range(&store, &StringRange("你好世界"), CAPS, range_call.id, &req)?;
    let res = pending.receive(reply)?;
    assert_eq!(res.data, "你好世界");
    assert_eq!(res.next, None);

    let tiny = slice_utf8_range(SCOPE, TurnId("m1".into()), Revision(1), "你好", 0, 2);
    assert_eq!(tiny, Err(Error::BudgetTooSmall));
    let part1 = slice_utf8_range(SCOPE, TurnId("m1".into()), Revision(1), "你好", 0, 4)?;
    assert_eq!(part1.data, "你");
    assert_eq!(part1.next, Some(RangeStart::Offset(3)));
    let part2 = slice_utf8_range(SCOPE, TurnId("m1".into()), Revision(1), "你好", 3, 4)?;
    assert_eq!(part2.data, "好");
    assert_eq!(part2.next, None);
    Ok(())
}
