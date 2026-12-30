#![forbid(unsafe_code)]
//! Exercise the same typed protocol, service, and SDK in a native process and
//! a real browser. All identities and text in this example are synthetic.

#[path = "../tests/support/mod.rs"]
mod support;

use lody_app_protocol::next::*;
use lody_app_service::{
    Access, RefreshError,
    delivery::{Delivery, Lookup, Recovery},
    open,
};
use lody_client_sdk::{Connection, DraftAction, Retention, Retry, Update};
use serde_json::{Value, json};
use support::{CAPS, Fixture, SCOPE, messages, page, watch};

fn scenario() -> Result<Vec<Value>, Error> {
    let store = Fixture::new();
    let connection = Connection::new(CAPS);
    let (mut view, call) = connection.observe(SCOPE, watch())?;
    let request: Call = decode(&encode(&call, MESSAGE_BYTES)?, MESSAGE_BYTES)?;
    let Request::Watch(params) = request.request else {
        return Err(Error::InvalidRequest);
    };
    let mut result = Vec::new();

    store.grant.set(Access::Unconfirmed);
    if !matches!(
        open(&store, &store, CAPS, WatchId(request.id), params.clone()),
        Err(Error::Unconfirmed)
    ) {
        return Err(Error::Unauthorized);
    }
    result.push(json!({"access":"unconfirmed"}));
    store.grant.set(Access::Allowed(SCOPE));
    let (mut server, reply) = open(&store, &store, CAPS, WatchId(request.id), params)?;
    view.receive(decode(&encode(&reply, MESSAGE_BYTES)?, MESSAGE_BYTES)?)?;
    if view.page() != Some(&page(3, "好")) {
        return Err(Error::Gap);
    }
    result.push(json!({"snapshot":view.page(),"scopeId":SCOPE}));

    for (n, body) in [(4, "好的"), (5, "好的。")] {
        let next = page(n, body);
        store.set(next.clone())?;
        server.changed();
        let frame = server.poll(&store)?.ok_or(Error::Gap)?;
        let received: Notice = decode(&encode(&frame, 1024)?, 1024)?;
        let Notice::Changed(update) = received else {
            return Err(Error::Gap);
        };
        if view.change(update)? != Update::Applied || view.page() != Some(&next) {
            return Err(Error::Gap);
        }
        result.push(json!({"frame":frame,"page":view.page()}));
    }

    let ack = view.acknowledge().ok_or(Error::Gap)?;
    let wire = encode(&Notice::Ack(ack), CONTROL_BYTES)?;
    let Notice::Ack(received) = decode(&wire, CONTROL_BYTES)? else {
        return Err(Error::Gap);
    };
    if received.seen_seq != 2 || received.revision != Revision(5) || !server.acknowledge(received) {
        return Err(Error::Gap);
    }
    result.push(json!({"ack":ack}));

    // A rewrite, unlike a suffix append, must refresh the same window.
    let refreshed = page(6, "已更正");
    store.set(refreshed.clone())?;
    server.changed();
    let Some(Notice::Changed(hint)) = server.poll(&store)? else {
        return Err(Error::Gap);
    };
    if view.change(hint)? != Update::Refresh || view.acknowledge().is_some() {
        return Err(Error::Gap);
    }
    let call = view.refresh()?;
    let Request::Read(Read::Refresh(query)) = call.request else {
        return Err(Error::InvalidRequest);
    };
    store.grant.set(Access::Unconfirmed);
    let Err(RefreshError::Failed(reason @ Error::Unconfirmed)) =
        server.refresh(&store, call.id, query)
    else {
        return Err(Error::Gap);
    };
    if view.read_failed(call.id, reason)? != Retry::AwaitAccess(SCOPE)
        || view.page() != Some(&page(5, "好的。"))
        || view.retry_refresh(call.id) != Err(Error::Stale)
    {
        return Err(Error::Gap);
    }
    result.push(json!({"pendingAccess":reason, "page":view.page()}));
    store.grant.set(Access::Allowed(SCOPE));
    let retry = view.access_confirmed(call.id, SCOPE)?;
    if retry.request != Request::Read(Read::Refresh(query)) || retry.id == call.id {
        return Err(Error::Stale);
    }
    let Ok(answer) = server.refresh(&store, retry.id, query) else {
        return Err(Error::Gap);
    };
    view.receive(decode(&encode(&answer, MESSAGE_BYTES)?, MESSAGE_BYTES)?)?;
    if view.page() != Some(&refreshed) {
        return Err(Error::Gap);
    }
    result.push(json!({"refresh":query,"page":view.page()}));

    let call = connection.submit(Submit {
        target: Target {
            workspace_id: WorkspaceId("lw_fixture".into()),
            session_id: SessionId("s1".into()),
            machine_id: MachineId("machine".into()),
        },
        input_id: InputId("i7".into()),
        text: "继续".into(),
        mode: SendMode::Send {},
    })?;
    let Call {
        request: Request::Submit(input),
        ..
    } = decode(&encode(&call, MESSAGE_BYTES)?, MESSAGE_BYTES)?
    else {
        return Err(Error::InvalidRequest);
    };
    input.validate(CAPS)?;
    let mut delivery = Delivery::offered(input, 1);
    let attempt = delivery.begin_recovery().ok_or(Error::Busy)?;
    if !matches!(
        delivery.after_lookup(attempt, Lookup::Observed(Receipt::Unknown)),
        Recovery::ReconcileOnly
    ) || delivery.receipt() != Receipt::Unknown
        || delivery.order_released()
    {
        return Err(Error::Gap);
    }
    result.push(json!({"inputId":delivery.lookup().input_id,"receipt":delivery.receipt()}));

    store.set(page(7, "更新"))?;
    server.changed();
    let Some(Notice::Changed(hint)) = server.poll(&store)? else {
        return Err(Error::Gap);
    };
    if view.change(hint)? != Update::Refresh {
        return Err(Error::Gap);
    }
    let call = view.refresh()?;
    let Request::Read(Read::Refresh(query)) = call.request else {
        return Err(Error::InvalidRequest);
    };
    store.grant.set(Access::Denied);
    let Err(RefreshError::Invalidated(scope)) = server.refresh(&store, call.id, query) else {
        return Err(Error::Unauthorized);
    };
    let invalidated = Notice::Invalidated(scope);
    let wire = encode(&invalidated, CONTROL_BYTES)?;
    let Notice::Invalidated(event) = decode(&wire, CONTROL_BYTES)? else {
        return Err(Error::Gap);
    };
    view.invalidate(event);
    if view.page().is_some()
        || view.acknowledge().is_some()
        || view.disconnect(Retention::LocalFolder).display(0).1 != DraftAction::Clear
    {
        return Err(Error::Unauthorized);
    }
    result.push(json!({"invalidated":event,"visible":view.page()}));

    result.push(paging()?);
    Ok(result)
}

fn paging() -> Result<Value, Error> {
    let connection = Connection::new(CAPS);
    let store = Fixture::new();
    store.set(messages(4))?;
    let fetch = |at| {
        store.fetch(
            &connection,
            Window {
                at,
                rows: 2,
                bytes: MESSAGE_BYTES,
            },
        )
    };
    fn ids(p: &Page) -> Vec<&str> {
        p.items.iter().map(|m| m.id.0.as_str()).collect()
    }

    let tail = fetch(Position::Tail)?;
    let before = tail.info.before.clone().ok_or(Error::Gap)?;
    if ids(&tail) != ["m3", "m4"] || tail.info.after.is_some() {
        return Err(Error::Gap);
    }
    let older = fetch(Position::Before(before))?;
    let after = older.info.after.clone().ok_or(Error::Gap)?;
    if ids(&older) != ["m1", "m2"] || older.info.before.is_some() {
        return Err(Error::Gap);
    }
    let newer = fetch(Position::After(after))?;
    if ids(&newer) != ["m3", "m4"] || newer.info.before.is_none() || newer.info.after.is_some() {
        return Err(Error::Gap);
    }
    Ok(json!({"paging":{"tail":tail,"older":older,"newer":newer}}))
}

/// The native binary prints the identical value returned to the browser.
#[cfg_attr(target_arch = "wasm32", wasm_bindgen::prelude::wasm_bindgen)]
pub fn trace() -> Result<String, String> {
    let steps = scenario().map_err(|reason| format!("conversation: {reason:?}"))?;
    serde_json::to_string(&steps).map_err(|e| e.to_string())
}

#[cfg(not(target_arch = "wasm32"))]
fn main() -> Result<(), String> {
    use std::io::Write;
    writeln!(std::io::stdout().lock(), "{}", trace()?).map_err(|e| e.to_string())
}

#[cfg(target_arch = "wasm32")]
fn main() {}
