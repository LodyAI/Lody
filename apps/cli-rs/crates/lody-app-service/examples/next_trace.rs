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

    // A single-row rewrite emits ReplaceRow when viewDelta is active.
    let refreshed = page(6, "已更正");
    store.set(refreshed.clone())?;
    server.changed();
    let Some(Notice::Changed(rewrite)) = server.poll(&store)? else {
        return Err(Error::Gap);
    };
    if !matches!(
        &rewrite.change,
        Change::ReplaceRow {
            base: Revision(5),
            revision: Revision(6),
            ..
        }
    ) || view.change(rewrite)? != Update::Applied
        || view.page() != Some(&refreshed)
    {
        return Err(Error::Gap);
    }
    let ack = view.acknowledge().ok_or(Error::Gap)?;
    if !server.acknowledge(ack) {
        return Err(Error::Gap);
    }
    // An oversized rewrite still falls back to Dirty and refreshes the window.
    let oversized_refreshed = page(7, &"大".repeat(400));
    store.set(oversized_refreshed.clone())?;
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
        || view.page() != Some(&refreshed)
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
    if view.page() != Some(&oversized_refreshed) {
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
        prompt: None,
        attachments: Vec::new(),
        quotes: Vec::new(),
        run_config: None,
        create_session: None,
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

    store.set(page(8, &"再".repeat(400)))?;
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
    result.push(replace_trace()?);
    result.push(submit_modes()?);
    Ok(result)
}

fn watch_with_replace(replace: bool) -> Watch {
    let mut w = watch();
    w.push = Some(Push {
        frames: 2,
        bytes: 2048,
        replace,
    });
    w
}

fn multi_page(revision: u32, items: Vec<(&str, u32, &str)>) -> Page {
    Page {
        revision: Revision(revision),
        items: items
            .into_iter()
            .map(|(id, version, body)| Message {
                id: TurnId(id.into()),
                version: Revision(version),
                body: body.into(),
                detail: None,
            })
            .collect(),
        info: PageInfo {
            before: None,
            after: None,
            consistency: Consistency::Snapshot,
            coverage: Coverage::Complete,
            sync: Sync::CatchingUp,
            coverage_reason: None,
            anchor: None,
            sync_detail: None,
        },
    }
}

fn replace_trace() -> Result<Value, Error> {
    let store = Fixture::new();
    let initial = multi_page(10, vec![("m1", 10, "首条"), ("m2", 10, "末条")]);
    store.set(initial.clone())?;
    let connection = Connection::new(CAPS);
    let (mut view, call) = connection.observe(SCOPE, watch_with_replace(true))?;
    let Call {
        id,
        request: Request::Watch(params),
    } = decode(&encode(&call, MESSAGE_BYTES)?, MESSAGE_BYTES)?
    else {
        return Err(Error::InvalidRequest);
    };
    let (mut server, reply) = open(&store, &store, CAPS, WatchId(id), params)?;
    let decoded_reply: Reply<Snapshot> = decode(&encode(&reply, MESSAGE_BYTES)?, MESSAGE_BYTES)?;
    if !decoded_reply.result.push.is_some_and(|p| p.replace) {
        return Err(Error::Unsupported);
    }
    view.receive(decoded_reply)?;
    if view.page() != Some(&initial) {
        return Err(Error::Gap);
    }

    // 1. Non-tail single-row edit uses Change::ReplaceRow.
    let edited = multi_page(11, vec![("m1", 11, "首条已更正"), ("m2", 10, "末条")]);
    store.set(edited.clone())?;
    server.changed();
    let edit_frame = server.poll(&store)?.ok_or(Error::Gap)?;
    let Notice::Changed(edit_update) = decode(&encode(&edit_frame, 2048)?, 2048)? else {
        return Err(Error::Gap);
    };
    if edit_update.seq != 1
        || !matches!(
            &edit_update.change,
            Change::ReplaceRow {
                base: Revision(10),
                revision: Revision(11),
                id: TurnId(id),
                ..
            } if id == "m1"
        )
        || view.change(edit_update)? != Update::Applied
        || view.page() != Some(&edited)
    {
        return Err(Error::Gap);
    }

    // 2. Appending a new row uses Change::Replace and consumes the second credit.
    let appended = multi_page(
        12,
        vec![
            ("m1", 11, "首条已更正"),
            ("m2", 10, "末条"),
            ("m3", 12, "新回复"),
        ],
    );
    store.set(appended.clone())?;
    server.changed();
    let append_frame = server.poll(&store)?.ok_or(Error::Gap)?;
    let Notice::Changed(append_update) = decode(&encode(&append_frame, 2048)?, 2048)? else {
        return Err(Error::Gap);
    };
    if append_update.seq != 2
        || !matches!(
            &append_update.change,
            Change::Replace {
                base: Revision(11),
                page,
            } if page == &appended
        )
        || view.change(append_update)? != Update::Applied
        || view.page() != Some(&appended)
    {
        return Err(Error::Gap);
    }

    // 3. No third push leaves until ack; after ack, suffix append still prefers Patch.
    let continued = multi_page(
        13,
        vec![
            ("m1", 11, "首条已更正"),
            ("m2", 10, "末条"),
            ("m3", 13, "新回复。"),
        ],
    );
    store.set(continued.clone())?;
    server.changed();
    if server.poll(&store)?.is_some() {
        return Err(Error::Busy);
    }
    let ack = view.acknowledge().ok_or(Error::Gap)?;
    let Notice::Ack(received_ack) =
        decode(&encode(&Notice::Ack(ack), CONTROL_BYTES)?, CONTROL_BYTES)?
    else {
        return Err(Error::Gap);
    };
    if received_ack.seen_seq != 2
        || received_ack.revision != Revision(12)
        || !server.acknowledge(received_ack)
    {
        return Err(Error::Gap);
    }
    let patch_frame = server.poll(&store)?.ok_or(Error::Gap)?;
    let Notice::Changed(patch_update) = decode(&encode(&patch_frame, 2048)?, 2048)? else {
        return Err(Error::Gap);
    };
    if patch_update.seq != 3
        || !matches!(
            &patch_update.change,
            Change::Patch {
                revision: Revision(13),
                ..
            }
        )
        || view.change(patch_update)? != Update::Applied
        || view.page() != Some(&continued)
    {
        return Err(Error::Gap);
    }

    // 4. An oversized replacement still falls back to Dirty within CONTROL_BYTES.
    let oversized_body = "长".repeat(900);
    let oversized = multi_page(
        14,
        vec![
            ("m1", 14, &oversized_body),
            ("m2", 10, "末条"),
            ("m3", 13, "新回复。"),
        ],
    );
    store.set(oversized)?;
    server.changed();
    let dirty_frame = server.poll(&store)?.ok_or(Error::Gap)?;
    let Notice::Changed(dirty_update) =
        decode(&encode(&dirty_frame, CONTROL_BYTES)?, CONTROL_BYTES)?
    else {
        return Err(Error::Gap);
    };
    if dirty_update.seq != 4
        || !matches!(dirty_update.change, Change::Dirty)
        || view.change(dirty_update)? != Update::Refresh
    {
        return Err(Error::Gap);
    }

    // 5. Without negotiating replace, adding a row falls back to Dirty.
    let fallback_store = Fixture::new();
    fallback_store.set(initial.clone())?;
    let fallback_conn = Connection::new(CAPS);
    let (mut fallback_view, fallback_call) =
        fallback_conn.observe(SCOPE, watch_with_replace(false))?;
    let Call {
        id: fallback_id,
        request: Request::Watch(fallback_params),
    } = decode(&encode(&fallback_call, MESSAGE_BYTES)?, MESSAGE_BYTES)?
    else {
        return Err(Error::InvalidRequest);
    };
    let (mut fallback_server, fallback_reply) = open(
        &fallback_store,
        &fallback_store,
        CAPS,
        WatchId(fallback_id),
        fallback_params,
    )?;
    let decoded_fallback: Reply<Snapshot> =
        decode(&encode(&fallback_reply, MESSAGE_BYTES)?, MESSAGE_BYTES)?;
    if decoded_fallback.result.push.is_some_and(|p| p.replace) {
        return Err(Error::InvalidRequest);
    }
    fallback_view.receive(decoded_fallback)?;
    fallback_store.set(appended)?;
    fallback_server.changed();
    let fallback_frame = fallback_server.poll(&fallback_store)?.ok_or(Error::Gap)?;
    let Notice::Changed(fallback_update) =
        decode(&encode(&fallback_frame, CONTROL_BYTES)?, CONTROL_BYTES)?
    else {
        return Err(Error::Gap);
    };
    if fallback_update.seq != 1
        || !matches!(fallback_update.change, Change::Dirty)
        || fallback_view.change(fallback_update)? != Update::Refresh
    {
        return Err(Error::Gap);
    }

    Ok(json!({
        "replace": {
            "edit": edit_frame,
            "append": append_frame,
            "ack": ack,
            "patch": patch_frame,
            "oversized": dirty_frame,
            "unnegotiated": fallback_frame,
        }
    }))
}

fn submit_modes() -> Result<Value, Error> {
    let connection = Connection::new(CAPS);
    let target = Target {
        workspace_id: WorkspaceId("lw_fixture".into()),
        session_id: SessionId("s1".into()),
        machine_id: MachineId("machine".into()),
    };
    let mut frozen = Vec::new();
    for (input_id, text, mode) in [
        (
            "i8",
            "打断并发送",
            SendMode::InterruptAndSend {
                expected_turn_id: TurnId("t1".into()),
            },
        ),
        ("i9", "排队", SendMode::Queue {}),
    ] {
        let submit = Submit {
            target: target.clone(),
            input_id: InputId(input_id.into()),
            text: text.into(),
            prompt: None,
            attachments: Vec::new(),
            quotes: Vec::new(),
            run_config: None,
            create_session: None,
            mode: mode.clone(),
        };
        let call = connection.submit(submit)?;
        let Call {
            request: Request::Submit(input),
            ..
        } = decode(&encode(&call, MESSAGE_BYTES)?, MESSAGE_BYTES)?
        else {
            return Err(Error::InvalidRequest);
        };
        input.validate(CAPS)?;
        if input.mode != mode {
            return Err(Error::InvalidRequest);
        }
        let mut delivery = Delivery::offered(input.clone(), 1);
        let attempt = delivery.begin_recovery().ok_or(Error::Busy)?;
        if !matches!(
            delivery.after_lookup(attempt, Lookup::UnobservedAtomic(&input)),
            Recovery::ReconcileOnly
        ) || delivery.receipt() != Receipt::Unknown
            || delivery.order_released()
        {
            return Err(Error::Gap);
        }
        frozen.push(json!({
            "input": input,
            "receipt": delivery.receipt(),
        }));
    }
    let invalid_interrupt = Submit {
        target,
        input_id: InputId("i10".into()),
        text: "空目标".into(),
        prompt: None,
        attachments: Vec::new(),
        quotes: Vec::new(),
        run_config: None,
        create_session: None,
        mode: SendMode::InterruptAndSend {
            expected_turn_id: TurnId(String::new()),
        },
    };
    if connection.submit(invalid_interrupt) != Err(Error::InvalidRequest) {
        return Err(Error::InvalidRequest);
    }
    Ok(json!({ "submitModes": frozen }))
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
    let anchor = fetch(Position::Anchor(TurnId("m3".into())))?;
    let anchor_before = anchor.info.before.clone().ok_or(Error::Gap)?;
    let anchor_after = anchor.info.after.clone().ok_or(Error::Gap)?;
    if ids(&anchor) != ["m2", "m3"] {
        return Err(Error::Gap);
    }
    if ids(&fetch(Position::Before(anchor_before))?) != ["m1"]
        || ids(&fetch(Position::After(anchor_after))?) != ["m4"]
        || fetch(Position::Anchor(TurnId("missing".into()))) != Err(Error::Stale)
    {
        return Err(Error::Gap);
    }
    Ok(json!({"paging":{"tail":tail,"older":older,"newer":newer,"anchor":anchor}}))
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
