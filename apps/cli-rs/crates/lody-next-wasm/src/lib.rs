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

use lody_app_protocol::next::{
    CONTROL_BYTES, Call, Capabilities, ClientRole, Error, MESSAGE_BYTES, Notice, Page, PageInfo,
    Revision, ScopeId, decode, encode,
};
use lody_client_sdk::transport::{
    DisconnectReason, NetworkHint, Phase, Transport, TransportState, TransportSubscription,
};
use lody_client_sdk::window::{Completion, Delivery, Effect, WindowClient};
use lody_client_sdk::{DraftAction, Retention};
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::{JsValue, wasm_bindgen};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppendRow<'a> {
    id: &'a str,
    version: Revision,
    offset: u32,
    text: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AppendOutcome<'a> {
    base: Revision,
    revision: Revision,
    info: &'a PageInfo,
    rows: Vec<AppendRow<'a>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct NoticeOutcome<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    watch_id: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    page: Option<&'a Page>,
    #[serde(skip_serializing_if = "Option::is_none")]
    append: Option<AppendOutcome<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    ack: Option<Notice>,
    #[serde(skip_serializing_if = "Option::is_none")]
    refresh: Option<Call>,
    #[serde(skip_serializing_if = "Option::is_none")]
    invalidated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    closed: Option<bool>,
}

impl NoticeOutcome<'_> {
    fn empty() -> Self {
        Self {
            watch_id: None,
            page: None,
            append: None,
            ack: None,
            refresh: None,
            invalidated: None,
            closed: None,
        }
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum RetentionInput {
    LocalFolder,
    LocalCloud { confirmed_ms: u64, expires_ms: u64 },
    RemoteOrUnverified,
}

impl From<RetentionInput> for Retention {
    fn from(value: RetentionInput) -> Self {
        match value {
            RetentionInput::LocalFolder => Self::LocalFolder,
            RetentionInput::LocalCloud {
                confirmed_ms,
                expires_ms,
            } => Self::LocalCloud {
                confirmed_ms,
                expires_ms,
            },
            RetentionInput::RemoteOrUnverified => Self::RemoteOrUnverified,
        }
    }
}

fn draft_action_name(action: DraftAction) -> &'static str {
    match action {
        DraftAction::Keep => "keep",
        DraftAction::Mask => "mask",
        DraftAction::Clear => "clear",
    }
}

struct Client(WindowClient);

impl Client {
    fn new(scope: ScopeId, caps: Capabilities) -> Self {
        Self(WindowClient::new(scope, caps))
    }

    fn watch(&mut self, json: &str) -> Result<String, Error> {
        encode_json(&self.0.watch(json.as_bytes())?)
    }

    fn read(&mut self, json: &str) -> Result<String, Error> {
        encode_json(&self.0.read(json.as_bytes())?)
    }

    fn submit(&mut self, json: &str) -> Result<String, Error> {
        encode_json(&self.0.submit(json.as_bytes())?)
    }

    fn lookup(&mut self, json: &str) -> Result<String, Error> {
        encode_json(&self.0.lookup(json.as_bytes())?)
    }

    fn stop(&mut self, json: &str) -> Result<String, Error> {
        encode_json(&self.0.stop(json.as_bytes())?)
    }

    fn watch_close(&mut self, watch_id: u32) -> Result<String, Error> {
        encode_json(&self.0.close_call(watch_id)?)
    }

    fn call_cancel(&mut self, id: u32) -> Result<String, Error> {
        encode_json(&self.0.cancel_call(id)?)
    }

    fn read_range(&mut self, json: &str) -> Result<String, Error> {
        encode_json(&self.0.read_range(json.as_bytes())?)
    }

    fn receive_range(&mut self, json: &str) -> Result<String, Error> {
        encode_json(&self.0.receive_range(None, json.as_bytes())?)
    }

    fn receive_refresh(&mut self, json: &str) -> Result<String, Error> {
        match self.0.receive_refresh(None, json.as_bytes())? {
            Some(page) => encode_json(&page),
            None => Ok("null".to_string()),
        }
    }

    fn disconnect(&mut self, retention_json: &str) -> Result<&'static str, Error> {
        let retention: RetentionInput = decode(retention_json.as_bytes(), CONTROL_BYTES)?;
        Ok(draft_action_name(self.0.disconnect(retention.into())))
    }

    fn check_retention(&mut self, now_ms: u64) -> &'static str {
        draft_action_name(self.0.expire(now_ms))
    }

    fn finish(&mut self, id: u32, json: &str) -> Result<String, Error> {
        match self.0.finish(id, json.as_bytes())? {
            Completion::Receipt(receipt) => encode_json(&receipt),
            Completion::Stop(result) => encode_json(&result),
        }
    }

    fn receive(&mut self, json: &str) -> Result<String, Error> {
        encode_json(&self.0.receive(None, json.as_bytes())?)
    }

    fn notice(&mut self, json: &str) -> Result<String, Error> {
        let mut watch_id = None;
        let result = (|| -> Result<String, Error> {
            let mut outcome = NoticeOutcome::empty();
            let taken = match self.0.notice(json.as_bytes())? {
                Effect::Duplicate => None,
                Effect::Invalidated(matched) => {
                    outcome.invalidated = Some(matched);
                    None
                }
                Effect::Closed(id) => {
                    watch_id = Some(id.0);
                    outcome.watch_id = Some(id.0);
                    outcome.closed = Some(true);
                    None
                }
                Effect::Refresh { watch_id: id, call } => {
                    watch_id = Some(id.0);
                    outcome.watch_id = Some(id.0);
                    outcome.refresh = Some(*call);
                    None
                }
                Effect::Applied { ack, .. } => {
                    watch_id = Some(ack.watch_id.0);
                    outcome.watch_id = Some(ack.watch_id.0);
                    let taken = self.0.take(ack.watch_id.0)?;
                    outcome.ack = Some(Notice::Ack(ack));
                    taken
                }
            };
            match taken.as_ref() {
                Some(Delivery::Replace(page)) => outcome.page = Some(page),
                Some(Delivery::Append {
                    base,
                    revision,
                    info,
                    rows,
                }) => {
                    outcome.append = Some(AppendOutcome {
                        base: *base,
                        revision: *revision,
                        info,
                        rows: rows
                            .iter()
                            .map(|row| AppendRow {
                                id: &row.id.0,
                                version: row.version,
                                offset: row.offset,
                                text: &row.text,
                            })
                            .collect(),
                    });
                }
                None => {}
            }
            encode_json(&outcome)
        })();
        if result.is_err()
            && let Some(id) = watch_id
        {
            self.0.close(id);
        }
        result
    }

    fn close(&mut self, watch_id: u32) {
        self.0.close(watch_id);
    }

    fn fail(&mut self, id: u32) {
        let _released = self.0.cancel(id);
    }
}

fn encode_json(value: &impl Serialize) -> Result<String, Error> {
    String::from_utf8(encode(value, MESSAGE_BYTES)?).map_err(|_| Error::InvalidRequest)
}

fn error_code(err: Error) -> &'static str {
    err.wire_code()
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

    pub fn watch_close(&mut self, watch_id: u32) -> Result<String, JsValue> {
        self.0.watch_close(watch_id).map_err(to_js)
    }

    pub fn call_cancel(&mut self, id: u32) -> Result<String, JsValue> {
        self.0.call_cancel(id).map_err(to_js)
    }

    pub fn read_range(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.read_range(json).map_err(to_js)
    }

    pub fn receive_range(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.receive_range(json).map_err(to_js)
    }

    pub fn receive_refresh(&mut self, json: &str) -> Result<String, JsValue> {
        self.0.receive_refresh(json).map_err(to_js)
    }

    pub fn disconnect(&mut self, retention_json: &str) -> Result<String, JsValue> {
        self.0
            .disconnect(retention_json)
            .map(str::to_string)
            .map_err(to_js)
    }

    pub fn check_retention(&mut self, now_ms: u64) -> String {
        self.0.check_retention(now_ms).to_string()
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

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TransportSnapshot {
    generation: u32,
    phase: &'static str,
    reason: Option<&'static str>,
    network_hint: &'static str,
}

fn phase_name(phase: Phase) -> &'static str {
    match phase {
        Phase::Connecting => "connecting",
        Phase::Connected => "connected",
        Phase::Disconnected => "disconnected",
    }
}

fn reason_name(reason: DisconnectReason) -> &'static str {
    match reason {
        DisconnectReason::Lost => "lost",
        DisconnectReason::Revoked => "revoked",
        DisconnectReason::Failed => "failed",
    }
}

fn network_hint_name(hint: NetworkHint) -> &'static str {
    match hint {
        NetworkHint::Online => "online",
        NetworkHint::Offline => "offline",
        NetworkHint::Unknown => "unknown",
    }
}

fn parse_network_hint(hint: &str) -> Result<NetworkHint, Error> {
    match hint {
        "online" => Ok(NetworkHint::Online),
        "offline" => Ok(NetworkHint::Offline),
        "unknown" => Ok(NetworkHint::Unknown),
        _ => Err(Error::InvalidRequest),
    }
}

fn parse_reason(reason: &str) -> Result<DisconnectReason, Error> {
    match reason {
        "lost" => Ok(DisconnectReason::Lost),
        "revoked" => Ok(DisconnectReason::Revoked),
        "failed" => Ok(DisconnectReason::Failed),
        _ => Err(Error::InvalidRequest),
    }
}

fn snapshot_json(state: TransportState) -> Result<String, Error> {
    encode_json(&TransportSnapshot {
        generation: state.generation,
        phase: phase_name(state.phase),
        reason: state.reason.map(reason_name),
        network_hint: network_hint_name(state.network_hint),
    })
}

#[wasm_bindgen]
extern "C" {
    pub type TransportCallback;

    #[wasm_bindgen(catch, method, js_name = call)]
    fn invoke(
        this: &TransportCallback,
        this_arg: &JsValue,
        state_json: &str,
    ) -> Result<JsValue, JsValue>;
}

/// Idempotent unsubscribe handle returned by `NextTransport.watch`.
#[wasm_bindgen]
pub struct NextTransportWatch(Option<TransportSubscription>);

#[wasm_bindgen]
impl NextTransportWatch {
    pub fn close(&mut self) {
        if let Some(mut sub) = self.0.take() {
            sub.close();
        }
    }
}

/// Portable connection lifecycle state for one renderer window.
#[wasm_bindgen]
pub struct NextTransport(Transport);

impl Default for NextTransport {
    fn default() -> Self {
        Self::new()
    }
}

#[wasm_bindgen]
impl NextTransport {
    #[wasm_bindgen(constructor)]
    pub fn new() -> NextTransport {
        Self(Transport::new())
    }

    pub fn state(&self) -> Result<String, JsValue> {
        snapshot_json(self.0.state()).map_err(to_js)
    }

    pub fn set_network_hint(&mut self, hint: &str) -> Result<bool, JsValue> {
        let hint = parse_network_hint(hint).map_err(to_js)?;
        Ok(self.0.set_network_hint(hint))
    }

    pub fn watch(&mut self, callback: TransportCallback) -> NextTransportWatch {
        #[cfg(target_arch = "wasm32")]
        let sub = self.0.watch(move |state| {
            if let Ok(json) = snapshot_json(state) {
                drop(callback.invoke(&JsValue::UNDEFINED, &json));
            }
        });
        #[cfg(not(target_arch = "wasm32"))]
        let sub = {
            drop(callback);
            self.0.watch(|_| {})
        };
        NextTransportWatch(Some(sub))
    }

    pub fn reconnect(&mut self) -> Option<u32> {
        self.0.reconnect()
    }

    pub fn connected(&mut self, generation: u32) -> bool {
        self.0.connected(generation)
    }

    pub fn disconnect(&mut self, generation: u32, reason: &str) -> Result<bool, JsValue> {
        let reason = parse_reason(reason).map_err(to_js)?;
        Ok(self.0.disconnect(generation, reason))
    }

    pub fn is_current(&self, generation: u32) -> bool {
        self.0.is_current(generation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_app_protocol::next::{
        AppendText, Change, Changed, Consistency, Coverage, Field, InputId, Invalidation,
        MachineId, Message, Meta, PageInfo, PageRequest, Patch, Position, Projection, Push, Query,
        Read, Reply, Request, Revision, SendMode, SessionId, Snapshot, Submit, Sync, Target,
        TurnId, Watch, WatchId, Window, WorkspaceId,
    };
    use lody_client_sdk::window::{MAX_PENDING, MAX_WATCHES};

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
            replace: None,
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
                coverage_reason: None,
                anchor: None,
                sync_detail: None,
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
        assert!(applied.get("page").is_none());
        assert_eq!(
            applied["append"],
            serde_json::json!({
                "base": 1,
                "revision": 2,
                "info": page(2, "好的").info,
                "rows": [{ "id": "m1", "version": 2, "offset": 3, "text": "的" }],
            })
        );
        assert_eq!(applied["ack"]["method"], "view/ack");
        assert_eq!(applied["ack"]["params"]["seenSeq"], 1);

        // Duplicate notice yields an empty object without extra ack or refresh.
        assert_eq!(client.notice(&patch).unwrap(), "{}");

        // Second multi-byte append carries only the new suffix at UTF-8 byte offset 6.
        let patch2 = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(watch_id),
            seq: 2,
            change: Change::Patch {
                revision: Revision(3),
                patch: Patch {
                    base: Revision(2),
                    append_text: AppendText {
                        id: TurnId("m1".into()),
                        field: Field::Body,
                        offset: 6,
                        text: "呀".into(),
                    },
                    meta: Meta {
                        row_version: Revision(3),
                        info: page(3, "好的呀").info,
                    },
                },
            },
        }))
        .unwrap();
        let applied2: serde_json::Value =
            serde_json::from_str(&client.notice(&patch2).unwrap()).unwrap();
        assert!(applied2.get("page").is_none());
        assert_eq!(
            applied2["append"]["rows"],
            serde_json::json!([{ "id": "m1", "version": 3, "offset": 6, "text": "呀" }])
        );
        assert_eq!(applied2["ack"]["params"]["seenSeq"], 2);

        // Dirty triggers a single refresh request whose ID is tracked independently.
        let dirty = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(watch_id),
            seq: 3,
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

        // First patch after refresh still emits append (receive cleared unread).
        let after_refresh = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(watch_id),
            seq: 4,
            change: Change::Patch {
                revision: Revision(4),
                patch: Patch {
                    base: Revision(3),
                    append_text: AppendText {
                        id: TurnId("m1".into()),
                        field: Field::Body,
                        offset: 3,
                        text: "!".into(),
                    },
                    meta: Meta {
                        row_version: Revision(4),
                        info: page(4, "新!").info,
                    },
                },
            },
        }))
        .unwrap();
        let appended: serde_json::Value =
            serde_json::from_str(&client.notice(&after_refresh).unwrap()).unwrap();
        assert!(appended.get("page").is_none());
        assert_eq!(
            appended["append"]["rows"],
            serde_json::json!([{ "id": "m1", "version": 4, "offset": 3, "text": "!" }])
        );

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
            prompt: None,
            attachments: Vec::new(),
            quotes: Vec::new(),
            run_config: None,
            create_session: None,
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
        for _ in MAX_WATCHES..MAX_PENDING {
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
        assert_eq!(client.0.take_page(call.id), Err(Error::Stale));
        assert_eq!(
            client.receive(&snapshot_reply(call.id, SCOPE, None, 1, "late")),
            Err(Error::Stale)
        );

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
        assert_eq!(client.0.take_page(call2.id), Err(Error::Stale));
        assert_eq!(client.notice(&gap), Err(Error::Stale));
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
            replace: None,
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
        assert!(applied.get("append").is_none());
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
        assert_eq!(client.0.take_page(legacy_call.id), Err(Error::Stale));
    }

    #[test]
    fn transport_serializes_state_coalesces_reconnect_and_rejects_bad_reason() {
        let mut transport = Transport::new();
        let initial = snapshot_json(transport.state()).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&initial).unwrap(),
            serde_json::json!({
                "generation": 0,
                "phase": "disconnected",
                "reason": null,
                "networkHint": "unknown"
            })
        );
        assert!(!transport.disconnect(0, parse_reason("lost").unwrap()));
        for bad in ["", "Lost", " lost", "other"] {
            assert_eq!(parse_reason(bad), Err(Error::InvalidRequest));
            assert_eq!(parse_network_hint(bad), Err(Error::InvalidRequest));
        }
        assert!(transport.set_network_hint(parse_network_hint("online").unwrap()));
        assert!(!transport.set_network_hint(NetworkHint::Online));

        let g1 = transport.reconnect().unwrap();
        assert_eq!(transport.reconnect(), None);
        assert!(transport.connected(g1));
        assert_eq!(phase_name(transport.state().phase), "connected");
        assert!(transport.is_current(g1));
        assert!(transport.disconnect(g1, parse_reason("failed").unwrap()));
        assert_eq!(transport.state().reason.map(reason_name), Some("failed"));

        let g2 = transport.reconnect().unwrap();
        assert_ne!(g1, g2);
        assert!(!transport.disconnect(g1, DisconnectReason::Revoked));
        assert!(transport.is_current(g2));
        let encoded = snapshot_json(transport.state()).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&encoded).unwrap(),
            serde_json::json!({
                "generation": g2,
                "phase": "connecting",
                "reason": null,
                "networkHint": "online"
            })
        );
        assert_eq!(error_code(Error::CatchingUp), "catchingUp");
        assert_eq!(error_code(Error::Cancelled), "cancelled");
        assert_eq!(error_code(Error::NotFound), "notFound");
    }

    #[test]
    fn wasm_client_handles_control_range_refresh_closed_and_retention() {
        let mut client = Client::new(SCOPE, CAPS);
        let call: Call = serde_json::from_str(&client.watch(&watch_json("s1")).unwrap()).unwrap();
        let push = Some(Push {
            frames: 2,
            bytes: 1_024,
            replace: false,
        });
        client
            .receive(&snapshot_reply(call.id, SCOPE, push, 1, "one"))
            .unwrap();

        let dirty = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(call.id),
            seq: 1,
            change: Change::Dirty,
        }))
        .unwrap();
        let outcome: serde_json::Value =
            serde_json::from_str(&client.notice(&dirty).unwrap()).unwrap();
        let refresh: Call = serde_json::from_value(outcome["refresh"].clone()).unwrap();
        let unchanged = serde_json::json!({
            "id": refresh.id,
            "result": { "state": "unchanged", "scopeId": SCOPE, "revision": 1 }
        })
        .to_string();
        assert_eq!(client.receive_refresh(&unchanged).unwrap(), "null");

        let range_req = serde_json::json!({
            "query": {
                "workspaceId": "lw_test",
                "sessionId": "s1",
                "id": "m1",
                "version": 1,
                "field": { "kind": "body" }
            },
            "range": { "start": { "offset": 0 }, "bytes": 128 }
        })
        .to_string();
        let range_call: Call =
            serde_json::from_str(&client.read_range(&range_req).unwrap()).unwrap();
        let cancel: Call =
            serde_json::from_str(&client.call_cancel(range_call.id).unwrap()).unwrap();
        assert!(matches!(cancel.request, Request::CallCancel(_)));
        let range_reply = serde_json::json!({
            "id": range_call.id,
            "result": {
                "scopeId": SCOPE,
                "id": "m1",
                "version": 1,
                "start": 0,
                "data": "one",
                "next": null
            }
        })
        .to_string();
        let range_res: serde_json::Value =
            serde_json::from_str(&client.receive_range(&range_reply).unwrap()).unwrap();
        assert_eq!(range_res["data"], "one");

        let closed = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(call.id),
            seq: 2,
            change: Change::Closed,
        }))
        .unwrap();
        let closed_outcome: serde_json::Value =
            serde_json::from_str(&client.notice(&closed).unwrap()).unwrap();
        assert_eq!(closed_outcome["watchId"], call.id);
        assert_eq!(closed_outcome["closed"], true);

        let w2: Call = serde_json::from_str(&client.watch(&watch_json("s2")).unwrap()).unwrap();
        let close_call: Call = serde_json::from_str(&client.watch_close(w2.id).unwrap()).unwrap();
        assert!(matches!(close_call.request, Request::WatchClose(_)));

        assert_eq!(
            client
                .disconnect(r#"{"kind":"localCloud","confirmedMs":10,"expiresMs":500000}"#)
                .unwrap(),
            "keep"
        );
        assert_eq!(client.check_retention(300_009), "keep");
        assert_eq!(client.check_retention(300_010), "mask");
    }

    #[test]
    fn navigation_watch_read_and_details_round_trip_through_wasm_client() {
        use lody_app_protocol::next::{
            NavCountKind, NavGroupDetail, NavGroupKind, NavLocateDetail, NavSessionDetail,
            NavSidebarItemKind, NavigationGroupBy, NavigationList, NavigationPart, NavigationScope,
            RowDetail,
        };

        let nav_list = || {
            Box::new(NavigationList::Active {
                scope: NavigationScope::Mine,
                owners: None,
                machines: None,
                projects: None,
                group_by: NavigationGroupBy::Status,
                zone: "UTC".into(),
                search: None,
            })
        };
        let nav_page = |rev: u32, id: &str, detail: RowDetail| Page {
            revision: Revision(rev),
            items: vec![Message {
                id: TurnId(id.into()),
                version: Revision(rev),
                body: String::new(),
                detail: Some(detail),
            }],
            info: PageInfo {
                before: None,
                after: None,
                consistency: Consistency::Snapshot,
                coverage: Coverage::Complete,
                sync: Sync::Local,
                coverage_reason: None,
                anchor: None,
                sync_detail: None,
            },
        };
        let nav_reply = |id: u32, push: Option<Push>, page: Page| {
            serde_json::to_string(&Reply {
                id,
                result: Snapshot {
                    scope_id: SCOPE,
                    push,
                    page,
                },
            })
            .unwrap()
        };
        let group_detail = |count: u32| {
            RowDetail::NavGroup(Box::new(NavGroupDetail {
                key: "focus".into(),
                kind: NavGroupKind::Focus,
                label: "Focus".into(),
                count,
                count_kind: NavCountKind::Exact,
                collapsed_by_default: Some(false),
                machine_id: None,
                local_project_id: None,
                repo_full_name: None,
                pin_section_id: None,
                order_key: None,
                has_waiting_permission: Some(false),
                has_unread: Some(true),
                can_manage: Some(true),
            }))
        };
        let session_detail = |id: &str| {
            RowDetail::NavSession(Box::new(NavSessionDetail {
                id: id.into(),
                kind: NavSidebarItemKind::Chat,
                title: "Nav session".into(),
                group_key: "focus".into(),
                section_label: Some("Focus".into()),
                subtitle: None,
                repo_full_name: None,
                repo_provider: None,
                branch_name: None,
                machine_id: Some("m1".into()),
                machine_name: None,
                local_project_id: None,
                history_backend: None,
                latest_message_at: 1_760_000_000_000,
                opened_by_session_id: None,
                opener_root_session_id: None,
                opened_by_row_session_id: None,
                has_children: false,
                child_count: None,
                child_count_kind: None,
                is_pinned: Some(false),
                follows_parent: Some(false),
                placeholder_for_id: None,
                placeholder_parent_row_id: None,
                order_key: None,
                snoozed_until: None,
                settled_at: None,
                focus_restored_at: None,
                last_read_at: None,
                is_working: Some(false),
                has_unread_messages: Some(true),
                is_offline: Some(false),
                is_waiting_permission: Some(false),
                has_failed_turn: Some(false),
                delivery_stalled: Some(false),
                woken: Some(false),
                idle: Some(false),
                tab_summary: None,
                folded_activity: None,
                pr: None,
                diff_stats: None,
                owner: None,
                is_worktree: Some(false),
                external_history_provider: None,
                sharing: None,
                project_group: Some(false),
                can_manage: Some(true),
                can_prefer: Some(true),
                read_only: Some(false),
            }))
        };
        let locate_detail = RowDetail::NavLocate(Box::new(NavLocateDetail {
            session_id: "s-child".into(),
            group_key: "focus".into(),
            parent_id: Some("s-root".into()),
            layout_revision: 2,
            is_placeholder: None,
        }));

        let mut client = Client::new(SCOPE, CAPS);
        let push = Some(Push {
            frames: 2,
            bytes: 4_096,
            replace: true,
        });

        // Watch Groups + receive NavGroup + live Change::Replace with bumped layout_revision.
        let watch_groups = serde_json::to_string(&Watch {
            query: Query::Navigation {
                workspace_id: WorkspaceId("lw_test".into()),
                list: nav_list(),
                part: Box::new(NavigationPart::Groups {}),
            },
            window: Window {
                at: Position::Head,
                rows: 16,
                bytes: 32_768,
            },
            push,
            replace: None,
        })
        .unwrap();
        let w_call: Call = serde_json::from_str(&client.watch(&watch_groups).unwrap()).unwrap();
        let groups_val: serde_json::Value = serde_json::from_str(
            &client
                .receive(&nav_reply(
                    w_call.id,
                    push,
                    nav_page(1, "focus", group_detail(1)),
                ))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(groups_val["revision"], 1);
        assert_eq!(groups_val["items"][0]["detail"]["kind"], "navGroup");
        assert_eq!(groups_val["items"][0]["detail"]["group"]["kind"], "focus");

        let replace = serde_json::to_string(&Notice::Changed(Changed {
            watch_id: WatchId(w_call.id),
            seq: 1,
            change: Change::Replace {
                base: Revision(1),
                page: nav_page(2, "focus", group_detail(2)),
            },
        }))
        .unwrap();
        let replaced: serde_json::Value =
            serde_json::from_str(&client.notice(&replace).unwrap()).unwrap();
        assert_eq!(replaced["page"]["revision"], 2);
        assert_eq!(replaced["page"]["items"][0]["detail"]["group"]["count"], 2);
        assert_eq!(replaced["ack"]["params"]["revision"], 2);

        // Read Roots (NavSession).
        let read_roots = serde_json::to_string(&PageRequest {
            query: Query::Navigation {
                workspace_id: WorkspaceId("lw_test".into()),
                list: nav_list(),
                part: Box::new(NavigationPart::Roots {
                    group: "focus".into(),
                    layout: 2,
                }),
            },
            window: Window {
                at: Position::Head,
                rows: 16,
                bytes: 32_768,
            },
        })
        .unwrap();
        let r_call: Call = serde_json::from_str(&client.read(&read_roots).unwrap()).unwrap();
        let roots_val: serde_json::Value = serde_json::from_str(
            &client
                .receive(&nav_reply(
                    r_call.id,
                    None,
                    nav_page(2, "s-root", session_detail("s-root")),
                ))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(roots_val["items"][0]["detail"]["kind"], "navSession");
        assert_eq!(roots_val["items"][0]["detail"]["session"]["kind"], "chat");
        assert_eq!(roots_val["items"][0]["detail"]["session"]["id"], "s-root");

        // Read Locate (NavLocate).
        let read_locate = serde_json::to_string(&PageRequest {
            query: Query::Navigation {
                workspace_id: WorkspaceId("lw_test".into()),
                list: nav_list(),
                part: Box::new(NavigationPart::Locate {
                    session_id: "s-child".into(),
                    layout: Some(2),
                }),
            },
            window: Window::tail(1, 32_768),
        })
        .unwrap();
        let l_call: Call = serde_json::from_str(&client.read(&read_locate).unwrap()).unwrap();
        let locate_val: serde_json::Value = serde_json::from_str(
            &client
                .receive(&nav_reply(
                    l_call.id,
                    None,
                    nav_page(2, "s-child", locate_detail),
                ))
                .unwrap(),
        )
        .unwrap();
        assert_eq!(locate_val["items"][0]["detail"]["kind"], "navLocate");
        assert_eq!(
            locate_val["items"][0]["detail"]["locate"]["groupKey"],
            "focus"
        );
        assert_eq!(
            locate_val["items"][0]["detail"]["locate"]["parentId"],
            "s-root"
        );
        assert_eq!(
            locate_val["items"][0]["detail"]["locate"]["layoutRevision"],
            2
        );
    }
}
