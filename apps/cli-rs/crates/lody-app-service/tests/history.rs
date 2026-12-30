#![forbid(unsafe_code)]
//! Follow-up requests are the oracle for containment. No wall-clock scheduling.
mod support;
use lody_app_protocol::next::*;
use lody_app_service::{Access, Authority, Observation, RefreshError, open};
use lody_client_sdk::{Connection, DraftAction, Retention, Retry, Update, View};
use std::{cell::Cell, rc::Rc};
use support::{CAPS, Fixture, Lease, SCOPE, page, watch};

fn attach<'a>(
    client: &'a Connection,
    store: &Fixture,
    request: Watch,
) -> Result<(View<'a>, Observation<Lease>), Error> {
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
    let Request::Refresh(req) = call.request else {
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
    store.set(page(7, "改"))?;
    assert_eq!(view.change(next(&mut server, &store)?)?, Update::Refresh);
    let first = view.refresh()?;
    let Request::Refresh(original) = first.request else {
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
    assert_eq!(retry.request, Request::Refresh(original));
    assert_eq!(view.retry_refresh(first.id), Err(Error::Stale));
    view.receive(
        server
            .refresh(&store, retry.id, original)
            .expect("lock released"),
    )?;
    assert_eq!(view.page(), Some(&page(7, "改")));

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
    store.set(page(4, "重写"))?;
    view.change(next(&mut server, &store)?)?;
    let call = view.refresh()?;
    let Request::Refresh(params) = call.request else {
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
    assert_eq!(retry.request, Request::Refresh(params));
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
    store.set(page(4, "变更"))?;
    view.change(next(&mut server, &store)?)?;
    let call = view.refresh()?;
    let Request::Refresh(params) = call.request else {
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
