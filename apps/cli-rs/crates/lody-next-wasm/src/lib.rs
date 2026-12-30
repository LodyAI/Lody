#![forbid(unsafe_code)]
#![cfg_attr(
    not(test),
    deny(
        clippy::panic,
        clippy::unwrap_used,
        clippy::expect_used,
        clippy::unreachable,
        clippy::indexing_slicing,
        clippy::panic_in_result_fn,
        clippy::exit,
        clippy::mem_forget
    )
)]

//! Browser Wasm bridge over `lody-client-sdk` for the experimental T1 path.

use std::collections::BTreeMap;

use lody_app_protocol::next::{
    Call, Capabilities, ClientRole, Error, InputKey, MESSAGE_BYTES, Notice, Page, PageRequest,
    Reply, ScopeId, Snapshot, StopTurn, Submit, Watch, WatchId, decode,
};
use lody_client_sdk::{Connection, PendingRead, PendingReceipt, PendingStop, Update, View};
use serde::Serialize;
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

const MAX_WATCHES: usize = 16;
const MAX_PENDING: usize = 32;

enum Pending {
    Watch(WatchId),
    Read(PendingRead),
    Receipt(PendingReceipt),
    Stop(PendingStop),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NoticeOutcome<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    watch_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page: Option<&'a Page>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ack: Option<Notice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh: Option<Call>,
    #[serde(skip_serializing_if = "Option::is_none")]
    invalidated: Option<bool>,
}

impl NoticeOutcome<'_> {
    fn empty() -> Self {
        Self {
            watch_id: None,
            page: None,
            ack: None,
            refresh: None,
            invalidated: None,
        }
    }
}

struct Client {
    scope: ScopeId,
    connection: Connection,
    watches: BTreeMap<u32, View>,
    pending: BTreeMap<u32, Pending>,
    revoked: bool,
}

impl Client {
    fn new(scope: ScopeId, caps: Capabilities) -> Self {
        Self {
            scope,
            connection: Connection::new(caps),
            watches: BTreeMap::new(),
            pending: BTreeMap::new(),
            revoked: false,
        }
    }

    fn watch(&mut self, json: &str) -> Result<String, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        if self.watches.len() >= MAX_WATCHES || self.pending.len() >= MAX_PENDING {
            return Err(Error::Busy);
        }
        let watch: Watch = decode(json.as_bytes(), MESSAGE_BYTES)?;
        let (view, call) = self.connection.observe(self.scope, watch)?;
        let encoded = encode_json(&call)?;
        let id = call.id;
        self.watches.insert(id, view);
        self.pending.insert(id, Pending::Watch(WatchId(id)));
        Ok(encoded)
    }

    fn read(&mut self, json: &str) -> Result<String, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        if self.pending.len() >= MAX_PENDING {
            return Err(Error::Busy);
        }
        let request: PageRequest = decode(json.as_bytes(), MESSAGE_BYTES)?;
        let (pending, call) = self.connection.read(self.scope, request)?;
        let encoded = encode_json(&call)?;
        self.pending.insert(call.id, Pending::Read(pending));
        Ok(encoded)
    }

    fn track(&mut self, call: Call, entry: Pending) -> Result<String, Error> {
        // Reserve one control slot even if ordinary requests fill the window.
        let limit = MAX_PENDING + usize::from(matches!(entry, Pending::Stop(_)));
        if self.pending.len() >= limit {
            return Err(Error::Busy);
        }
        let encoded = encode_json(&call)?;
        self.pending.insert(call.id, entry);
        Ok(encoded)
    }

    fn submit(&mut self, json: &str) -> Result<String, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        let input: Submit = decode(json.as_bytes(), MESSAGE_BYTES)?;
        let (pending, call) = self.connection.submit_tracked(self.scope, input)?;
        self.track(call, Pending::Receipt(pending))
    }

    fn lookup(&mut self, json: &str) -> Result<String, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        let key: InputKey = decode(json.as_bytes(), MESSAGE_BYTES)?;
        let (pending, call) = self.connection.input_receipt(self.scope, key)?;
        self.track(call, Pending::Receipt(pending))
    }

    fn stop(&mut self, json: &str) -> Result<String, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        let request: StopTurn = decode(json.as_bytes(), MESSAGE_BYTES)?;
        let (pending, call) = self.connection.stop_turn(self.scope, request)?;
        self.track(call, Pending::Stop(pending))
    }

    fn finish(&mut self, id: u32, json: &str) -> Result<String, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        // The transport selects the original request. A misdirected response
        // must not consume the pending entry named by an untrusted reply ID.
        match self.pending.remove(&id) {
            Some(Pending::Receipt(pending)) => {
                encode_json(&pending.receive(decode(json.as_bytes(), MESSAGE_BYTES)?)?)
            }
            Some(Pending::Stop(pending)) => {
                encode_json(&pending.receive(decode(json.as_bytes(), MESSAGE_BYTES)?)?)
            }
            Some(other) => {
                self.pending.insert(id, other);
                Err(Error::Stale)
            }
            None => Err(Error::Stale),
        }
    }

    fn receive(&mut self, json: &str) -> Result<String, Error> {
        if self.revoked {
            return Err(Error::Closed);
        }
        let reply: Reply<Snapshot> = decode(json.as_bytes(), MESSAGE_BYTES)?;
        let Some(entry) = self.pending.remove(&reply.id) else {
            return Err(Error::Stale);
        };
        match entry {
            other @ (Pending::Receipt(_) | Pending::Stop(_)) => {
                self.pending.insert(reply.id, other);
                Err(Error::Stale)
            }
            Pending::Read(read) => {
                let page = read.receive(reply)?;
                encode_json(&page)
            }
            Pending::Watch(watch_id) => {
                let result = match self.watches.get_mut(&watch_id.0) {
                    Some(view) => view.receive(reply),
                    None => return Err(Error::Stale),
                };
                if let Err(err) = result {
                    self.drop_watch(watch_id.0);
                    return Err(err);
                }
                let Some(page) = self.watches.get(&watch_id.0).and_then(View::page) else {
                    self.drop_watch(watch_id.0);
                    return Err(Error::Closed);
                };
                encode_json(page)
            }
        }
    }

    fn notice(&mut self, json: &str) -> Result<String, Error> {
        let notice: Notice = decode(json.as_bytes(), MESSAGE_BYTES)?;
        match notice {
            Notice::Invalidated(event) => {
                let matched = event.scope_id == self.scope;
                if matched {
                    self.revoked = true;
                    for view in self.watches.values_mut() {
                        view.invalidate(event);
                    }
                    self.watches.clear();
                    for entry in self.pending.values_mut() {
                        match entry {
                            Pending::Read(read) => read.invalidate(event),
                            Pending::Receipt(receipt) => receipt.invalidate(event),
                            Pending::Stop(stop) => stop.invalidate(event),
                            Pending::Watch(_) => {}
                        }
                    }
                    self.pending.clear();
                }
                encode_json(&NoticeOutcome {
                    invalidated: Some(matched),
                    ..NoticeOutcome::empty()
                })
            }
            Notice::Changed(frame) => {
                if self.revoked {
                    return Err(Error::Closed);
                }
                let watch_id = frame.watch_id.0;
                let update = match self.watches.get_mut(&watch_id) {
                    Some(view) => view.change(frame),
                    None => return Err(Error::Stale),
                };
                let update = match update {
                    Ok(update) => update,
                    Err(err) => {
                        self.drop_watch(watch_id);
                        return Err(err);
                    }
                };
                match update {
                    Update::Duplicate => encode_json(&NoticeOutcome::empty()),
                    Update::Applied => {
                        let Some(view) = self.watches.get_mut(&watch_id) else {
                            return Err(Error::Stale);
                        };
                        let ack = view.acknowledge().map(Notice::Ack);
                        let page = view.page();
                        encode_json(&NoticeOutcome {
                            watch_id: Some(watch_id),
                            page,
                            ack,
                            refresh: None,
                            invalidated: None,
                        })
                    }
                    Update::Refresh => {
                        if self.pending.len() >= MAX_PENDING {
                            self.drop_watch(watch_id);
                            return Err(Error::Busy);
                        }
                        let call = match self.watches.get_mut(&watch_id) {
                            Some(view) => view.refresh(),
                            None => return Err(Error::Stale),
                        };
                        let call = match call {
                            Ok(call) => call,
                            Err(err) => {
                                self.drop_watch(watch_id);
                                return Err(err);
                            }
                        };
                        self.pending
                            .insert(call.id, Pending::Watch(WatchId(watch_id)));
                        encode_json(&NoticeOutcome {
                            watch_id: Some(watch_id),
                            page: None,
                            ack: None,
                            refresh: Some(call),
                            invalidated: None,
                        })
                    }
                }
            }
            Notice::Ack(_) => Err(Error::InvalidRequest),
        }
    }

    fn close(&mut self, watch_id: u32) {
        self.drop_watch(watch_id);
    }

    fn fail(&mut self, id: u32) {
        let Some(entry) = self.pending.remove(&id) else {
            return;
        };
        if let Pending::Watch(watch_id) = entry {
            let close = match self.watches.get_mut(&watch_id.0) {
                Some(view) => view.read_failed(id, Error::Closed).is_err(),
                None => false,
            };
            if close {
                self.drop_watch(watch_id.0);
            }
        }
    }

    fn drop_watch(&mut self, watch_id: u32) {
        if let Some(mut view) = self.watches.remove(&watch_id) {
            view.close();
        }
        self.pending
            .retain(|_, entry| !matches!(entry, Pending::Watch(w) if w.0 == watch_id));
    }

    fn clear(&mut self) {
        self.revoked = true;
        for view in self.watches.values_mut() {
            view.close();
        }
        self.watches.clear();
        self.pending.clear();
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.clear();
    }
}

fn encode_json(value: &impl Serialize) -> Result<String, Error> {
    serde_json::to_string(value).map_err(|_| Error::InvalidRequest)
}

fn error_code(err: Error) -> &'static str {
    match err {
        Error::Unauthorized => "unauthorized",
        Error::Unconfirmed => "unconfirmed",
        Error::InvalidRequest => "invalidRequest",
        Error::Unsupported => "unsupported",
        Error::BudgetTooSmall => "budgetTooSmall",
        Error::Busy => "busy",
        Error::Stale => "stale",
        Error::Closed => "closed",
        Error::Gap => "gap",
    }
}

fn to_js(err: Error) -> JsValue {
    JsValue::from_str(error_code(err))
}

/// Wasm handle exposed to the renderer. `wasm-bindgen` generates `.free()`,
/// which runs `Drop` and releases all watches and pending requests.
#[wasm_bindgen]
pub struct NextClient(Client);

#[wasm_bindgen]
impl NextClient {
    #[wasm_bindgen(constructor)]
    pub fn new(
        scope_id: u32,
        input_submit: bool,
        input_receipt: bool,
        turn_stop: bool,
    ) -> NextClient {
        let caps = Capabilities {
            role: ClientRole::UiClient,
            history: true,
            // This binding requires a scoped receipt for each submission.
            submit: input_submit && input_receipt,
            input_receipt,
            turn_stop,
            view_delta: Some(1),
        };
        Self(Client::new(ScopeId(scope_id), caps))
    }

    pub fn watch(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.watch(json).map_err(to_js)
    }

    pub fn read(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.read(json).map_err(to_js)
    }

    pub fn submit(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.submit(json).map_err(to_js)
    }

    pub fn lookup(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.lookup(json).map_err(to_js)
    }

    pub fn stop(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.stop(json).map_err(to_js)
    }

    pub fn finish(&mut self, id: u32, json: &str) -> Result<String, JsValue> {
        self.0.finish(id, json).map_err(to_js)
    }

    pub fn receive(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.receive(json).map_err(to_js)
    }

    pub fn notice(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.notice(json).map_err(to_js)
    }

    pub fn close(&mut self, watch_id: u32) {
        self.0.close(watch_id);
    }

    pub fn fail(&mut self, id: u32) {
        self.0.fail(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::next::{
        AppendText, Change, Changed, Consistency, Coverage, Field, InputId, Invalidation,
        MachineId, Message, Meta, PageInfo, Patch, Position, Projection, Push, Query, Read,
        Request, Revision, SendMode, SessionId, Sync, Target, TurnId, Window, WorkspaceId,
    };

    const SCOPE: ScopeId = ScopeId(7);
    const CAPS: Capabilities = Capabilities {
        role: ClientRole::UiClient,
        history: true,
        submit: true,
        input_receipt: true,
        turn_stop: true,
        view_delta: Some(1),
    };

    fn query(session: &str) -> Query {
        Query::History {
            workspace_id: WorkspaceId("lw_test".into()),
            session_id: SessionId(session.into()),
            projection: Projection::Messages,
        }
    }

    fn watch_json(session: &str) -> String {
        serde_json::to_string(&Watch {
            query: query(session),
            window: Window::tail(24, 32_768),
            push: Some(Push {
                frames: 2,
                bytes: 1_024,
                replace: false,
            }),
        })
        .unwrap()
    }

    fn page(version: u32, text: &str) -> Page {
        Page {
            revision: Revision(version),
            items: vec![Message {
                detail: None,
                id: TurnId("m1".into()),
                version: Revision(version),
                body: text.into(),
            }],
            info: PageInfo {
                before: None,
                after: None,
                consistency: Consistency::Snapshot,
                coverage: Coverage::Complete,
                sync: Sync::Local,
            },
        }
    }

    fn snapshot_reply(
        id: u32,
        scope: ScopeId,
        push: Option<Push>,
        version: u32,
        body: &str,
    ) -> String {
        serde_json::to_string(&Reply {
            id,
            result: Snapshot {
                scope_id: scope,
                push,
                page: page(version, body),
            },
        })
        .unwrap()
    }

    #[test]
    fn watch_patch_ack_refresh_and_stale_handling() {
        let mut client = Client::new(SCOPE, CAPS);
        let push = Some(Push {
            frames: 2,
            bytes: 1_024,
            replace: false,
        });
        let call: Call = serde_json::from_str(&client.watch(&watch_json("s1")).unwrap()).unwrap();
        let watch_id = call.id;

        let received: Page = serde_json::from_str(
            &client
                .receive(&snapshot_reply(watch_id, SCOPE, push, 1, "好"))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(received, page(1, "好"));
        // Duplicate/stale reply is rejected after the pending entry is consumed.
        assert_eq!(
            client.receive(&snapshot_reply(watch_id, SCOPE, push, 2, "dup")),
            Err(Error::Stale)
        );

        let patch = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(watch_id),
            seq: 1,
            change: Change::Patch {
                revision: Revision(2),
                patch: Patch {
                    base: Revision(1),
                    append_text: AppendText {
                        id: TurnId("m1".into()),
                        field: Field::Body,
                        offset: 3,
                        text: "的".into(),
                    },
                    meta: Meta {
                        row_version: Revision(2),
                        info: page(2, "好的").info,
                    },
                },
            },
        }))
        .unwrap();
        let applied: serde_json::Value =
            serde_json::from_str(&client.notice(&patch).unwrap()).unwrap();
        assert_eq!(applied["watchId"], watch_id);
        assert_eq!(applied["page"]["items"][0]["body"], "好的");
        assert_eq!(applied["ack"]["method"], "view/ack");
        assert_eq!(applied["ack"]["params"]["seenSeq"], 1);

        // Duplicate notice yields an empty object without extra ack or refresh.
        assert_eq!(client.notice(&patch).unwrap(), "{}");

        // Dirty triggers a single refresh request whose ID is tracked independently.
        let dirty = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(watch_id),
            seq: 2,
            change: Change::Dirty,
        }))
        .unwrap();
        let outcome: serde_json::Value =
            serde_json::from_str(&client.notice(&dirty).unwrap()).unwrap();
        let refresh: Call = serde_json::from_value(outcome["refresh"].clone()).unwrap();
        assert_ne!(refresh.id, watch_id);
        assert!(matches!(refresh.request, Request::Read(Read::Refresh(_))));

        let refreshed: Page = serde_json::from_str(
            &client
                .receive(&snapshot_reply(refresh.id, SCOPE, push, 3, "新"))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(refreshed, page(3, "新"));

        // Closing removes the watch so subsequent notices fail as Stale.
        client.close(watch_id);
        assert_eq!(client.notice(&dirty), Err(Error::Stale));
    }

    #[test]
    fn read_submit_fail_and_scope_invalidation_release_state() {
        let mut client = Client::new(SCOPE, CAPS);
        let read_json = serde_json::to_string(&PageRequest {
            query: query("s1"),
            window: Window {
                at: Position::Tail,
                rows: 4,
                bytes: 32_768,
            },
        })
        .unwrap();
        let call: Call = serde_json::from_str(&client.read(&read_json).unwrap()).unwrap();
        let p: Page = serde_json::from_str(
            &client
                .receive(&snapshot_reply(call.id, SCOPE, None, 1, "one"))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(p, page(1, "one"));

        // Failed initial watch clears both pending and watch entries.
        let failed_watch: Call =
            serde_json::from_str(&client.watch(&watch_json("s2")).unwrap()).unwrap();
        client.fail(failed_watch.id);
        assert_eq!(
            client.receive(&snapshot_reply(failed_watch.id, SCOPE, None, 1, "late")),
            Err(Error::Stale)
        );

        let submit_json = serde_json::to_string(&Submit {
            target: Target {
                workspace_id: WorkspaceId("lw_test".into()),
                session_id: SessionId("s1".into()),
                machine_id: MachineId("m1".into()),
            },
            input_id: InputId("i1".into()),
            text: "hi".into(),
            attachments: Vec::new(),
            quotes: Vec::new(),
            mode: SendMode::Send {},
        })
        .unwrap();
        let sent: Call = serde_json::from_str(&client.submit(&submit_json).unwrap()).unwrap();
        let Request::Submit(input) = sent.request else {
            panic!("expected submission");
        };
        let key = input.key();
        let reply = |id, result| {
            serde_json::json!({"id":id,"scopeId":SCOPE,"key":key,"result":result}).to_string()
        };
        client.fail(sent.id);
        assert_eq!(
            client.finish(sent.id, &reply(sent.id, "accepted")),
            Err(Error::Stale)
        );
        let lookup_json = serde_json::to_string(&key).unwrap();
        let first: Call = serde_json::from_str(&client.lookup(&lookup_json).unwrap()).unwrap();
        let second: Call = serde_json::from_str(&client.lookup(&lookup_json).unwrap()).unwrap();
        assert!(matches!(first.request, Request::Read(Read::Point(_))));
        assert!(matches!(second.request, Request::Read(Read::Point(_))));
        assert_eq!(
            client.finish(first.id, &reply(second.id, "accepted")),
            Err(Error::Stale)
        );
        assert_eq!(
            client
                .finish(second.id, &reply(second.id, "unknown"))
                .unwrap(),
            r#""unknown""#
        );
        assert_eq!(
            client.finish(second.id, &reply(second.id, "accepted")),
            Err(Error::Stale)
        );
        let confirmed: Call = serde_json::from_str(&client.lookup(&lookup_json).unwrap()).unwrap();

        // Unrelated scope invalidation leaves the client open.
        let other = serde_json::to_string(&Notice::Invalidated(Invalidation {
            scope_id: ScopeId(99),
        }))
        .unwrap();
        assert_eq!(client.notice(&other).unwrap(), r#"{"invalidated":false}"#);
        assert_eq!(
            client
                .finish(confirmed.id, &reply(confirmed.id, "accepted"))
                .unwrap(),
            r#""accepted""#
        );

        // Matching scope invalidation clears active watch & pending read.
        let active: Call = serde_json::from_str(&client.watch(&watch_json("s3")).unwrap()).unwrap();
        let pending_read: Call = serde_json::from_str(&client.read(&read_json).unwrap()).unwrap();
        let pending: Call = serde_json::from_str(&client.lookup(&lookup_json).unwrap()).unwrap();
        let revoke =
            serde_json::to_string(&Notice::Invalidated(Invalidation { scope_id: SCOPE })).unwrap();
        assert_eq!(client.notice(&revoke).unwrap(), r#"{"invalidated":true}"#);
        assert_eq!(
            client.finish(pending.id, &reply(pending.id, "accepted")),
            Err(Error::Closed)
        );
        assert_eq!(client.lookup(&lookup_json), Err(Error::Closed));
        assert_eq!(
            client.receive(&snapshot_reply(active.id, SCOPE, None, 1, "x")),
            Err(Error::Closed)
        );
        assert_eq!(
            client.receive(&snapshot_reply(pending_read.id, SCOPE, None, 1, "x")),
            Err(Error::Closed)
        );
        assert_eq!(client.watch(&watch_json("s4")), Err(Error::Closed));
        assert_eq!(client.read(&read_json), Err(Error::Closed));
        assert_eq!(client.submit(&submit_json), Err(Error::Closed));
    }

    #[test]
    fn enforces_watch_pending_and_message_byte_bounds() {
        let mut client = Client::new(SCOPE, CAPS);
        let oversized = "x".repeat(MESSAGE_BYTES as usize + 1);
        assert_eq!(client.watch(&oversized), Err(Error::BudgetTooSmall));
        assert_eq!(client.read(&oversized), Err(Error::BudgetTooSmall));
        assert_eq!(client.notice(&oversized), Err(Error::BudgetTooSmall));
        assert_eq!(
            client
                .notice(r#"{"method":"view/ack","params":{"watchId":1,"seenSeq":1,"revision":1}}"#),
            Err(Error::InvalidRequest)
        );

        let mut ids = Vec::new();
        for n in 0..MAX_WATCHES {
            let call: Call =
                serde_json::from_str(&client.watch(&watch_json(&format!("s{n}"))).unwrap())
                    .unwrap();
            ids.push(call.id);
        }
        assert_eq!(client.watch(&watch_json("extra")), Err(Error::Busy));

        // Closing one watch immediately frees both its watch and pending slots.
        client.close(ids[0]);
        let replacement: Call =
            serde_json::from_str(&client.watch(&watch_json("replacement")).unwrap()).unwrap();
        assert!(replacement.id > ids[0]);

        let read_json = serde_json::to_string(&PageRequest {
            query: query("s1"),
            window: Window::tail(4, 32_768),
        })
        .unwrap();
        while client.pending.len() < MAX_PENDING {
            client.read(&read_json).unwrap();
        }
        assert_eq!(client.read(&read_json), Err(Error::Busy));
        let key = serde_json::json!({
            "target":{"workspaceId":"lw_test","machineId":"m1","sessionId":"s1"},
            "expectedTurnId":"observed"
        });
        let stop = key.to_string();
        let mut limited = Client::new(
            SCOPE,
            Capabilities {
                turn_stop: false,
                ..CAPS
            },
        );
        assert_eq!(limited.stop(&stop), Err(Error::Unsupported));
        let call: Call = serde_json::from_str(&client.stop(&stop).unwrap()).unwrap();
        assert!(matches!(call.request, Request::StopTurn(_)));
        assert_eq!(client.stop(&stop), Err(Error::Busy));
        let response = serde_json::json!({
            "id":call.id,"scopeId":SCOPE,"key":key,"result":"stale"
        });
        assert_eq!(
            client.finish(call.id, &response.to_string()).unwrap(),
            r#""stale""#
        );
        assert!(client.stop(&stop).is_ok());
    }

    #[test]
    fn wrong_scope_or_gap_releases_watch_and_pending_entries() {
        let mut client = Client::new(SCOPE, CAPS);
        let call: Call = serde_json::from_str(&client.watch(&watch_json("s1")).unwrap()).unwrap();
        assert_eq!(
            client.receive(&snapshot_reply(call.id, ScopeId(999), None, 1, "bad")),
            Err(Error::Unauthorized)
        );
        assert!(client.watches.is_empty());
        assert!(client.pending.is_empty());

        let call2: Call = serde_json::from_str(&client.watch(&watch_json("s2")).unwrap()).unwrap();
        client
            .receive(&snapshot_reply(call2.id, SCOPE, None, 1, "ok"))
            .unwrap();
        let gap = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(call2.id),
            seq: 5,
            change: Change::Dirty,
        }))
        .unwrap();
        assert_eq!(client.notice(&gap), Err(Error::Gap));
        assert!(client.watches.is_empty());
        assert!(client.pending.is_empty());
    }

    #[test]
    fn replace_negotiation_ack_and_default_false_json() {
        let mut client = Client::new(SCOPE, CAPS);
        let push = Some(Push {
            frames: 1,
            bytes: 1_024,
            replace: true,
        });
        let watch = serde_json::to_string(&Watch {
            query: query("s1"),
            window: Window::tail(24, 32_768),
            push,
        })
        .unwrap();
        let call: Call = serde_json::from_str(&client.watch(&watch).unwrap()).unwrap();
        let watch_id = call.id;
        client
            .receive(&snapshot_reply(watch_id, SCOPE, push, 1, "旧"))
            .unwrap();

        let replace = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(watch_id),
            seq: 1,
            change: Change::Replace {
                base: Revision(1),
                page: page(2, "新页"),
            },
        }))
        .unwrap();
        let applied: serde_json::Value =
            serde_json::from_str(&client.notice(&replace).unwrap()).unwrap();
        assert_eq!(applied["watchId"], watch_id);
        assert_eq!(applied["page"]["items"][0]["body"], "新页");
        assert_eq!(applied["ack"]["method"], "view/ack");
        assert_eq!(applied["ack"]["params"]["seenSeq"], 1);
        assert_eq!(applied["ack"]["params"]["revision"], 2);

        // Legacy Watch JSON omitting `replace` defaults to false and rejects Replace.
        let legacy = serde_json::json!({
            "query": query("s2"),
            "window": { "at": "tail", "rows": 24, "bytes": 32_768 },
            "push": { "frames": 1, "bytes": 1_024 }
        })
        .to_string();
        let legacy_call: Call = serde_json::from_str(&client.watch(&legacy).unwrap()).unwrap();
        let escalated = snapshot_reply(legacy_call.id, SCOPE, push, 1, "bad");
        assert_eq!(client.receive(&escalated), Err(Error::InvalidRequest));
        assert!(!client.watches.contains_key(&legacy_call.id));
    }
}
