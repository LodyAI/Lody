//! The mobile display cache is never an input to a write or a CAS precondition.
//! A path notification describes a changed container, not the new value.
//! Stage local reads at one room version before publishing any part of a batch.
use super::*;
use lody_mobile_projection::SessionProjectionTracker;
use lody_mobile_projection::session::{
    HISTORY_PAGE_TURNS, build_item_detail_from_row, detail_entry_index, page_start,
    resolve_loro_window_start,
};
use loro_repo_client::DocHandle;
use serde_json::json;
use std::collections::BTreeSet;

#[derive(Default)]
pub(super) struct DisplayCache {
    pub(super) room: Option<TxId>,
    generation: u64,
    // Rows before this index contain only data needed by cross-window projections.
    first_loaded: usize,
    pub(super) indexed: bool,
    pub(super) clipped: bool,
}

fn rows(doc: &Value) -> &[Value] {
    doc.get("history")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default()
}

// DataRuntime.receiveSession and LocalStore both limit a session string to
// 12 MiB. Preserve complete turns and let the shell retain its existing
// overflow handling if even the newest turn alone does not fit.
const SESSION_BYTES: usize = 12 * 1024 * 1024;
const HISTORY_READ_ATTEMPTS: usize = 3;

pub(super) fn render_window(
    tracker: &mut SessionProjectionTracker,
    display: &DisplayCache,
    mut input: SessionProjectionInput<'_>,
) -> Result<(SessionProjectionOutput, String, bool), serde_json::Error> {
    if !display.indexed {
        let output = project_session_snapshot(tracker, input);
        let serialized = serde_json::to_string(&output.envelope)?;
        return Ok((output, serialized, false));
    }
    let history = input.doc.map_or(&[][..], rows);
    let mut narrowed = false;
    loop {
        let mut output = project_session_snapshot(tracker, input.clone());
        if narrowed || display.clipped {
            output.envelope.history_has_more = Some(false);
        }
        let serialized = serde_json::to_string(&output.envelope)?;
        if serialized.len() <= SESSION_BYTES {
            return Ok((output, serialized, narrowed));
        }
        let start = output.history_start.unwrap_or_default() as usize;
        // One jump for an expanded page, then at most six user boundaries.
        let latest = page_start(history, history.len(), HISTORY_PAGE_TURNS);
        let next = history
            .iter()
            .enumerate()
            .skip(latest.max(start + 1))
            .find_map(|(idx, row)| {
                if row.get("role")?.as_str()? != "user" {
                    return None;
                }
                Some((idx, row.get("id")?.as_str()?))
            });
        let Some((idx, id)) = next.filter(|(_, id)| !id.is_empty()) else {
            return Ok((output, serialized, narrowed));
        };
        input.history_start = Some(idx as u64);
        input.history_anchor_id = Some(id);
        narrowed = true;
    }
}

fn compact_row(row: &mut Value) {
    let Some(row) = row.as_object_mut() else {
        return;
    };
    row.retain(|k, _| {
        matches!(
            k.as_str(),
            "id" | "role"
                | "status"
                | "userTurnId"
                | "acpTurnId"
                | "finished"
                | "endedAt"
                | "inputConfig"
                | "items"
        )
    });
    if let Some(cfg) = row.get_mut("inputConfig").and_then(Value::as_object_mut) {
        cfg.retain(|k, _| {
            matches!(
                k.as_str(),
                "agentConfigId"
                    | "agentRoleId"
                    | "mcpServerIds"
                    | "modeId"
                    | "modelId"
                    | "configOptionValues"
                    | "_lodyDeliveryKind"
                    | "_lodySteerTarget"
            )
        });
    }
    // Keep execution blockers and the last compaction state, without their payloads.
    if let Some(items) = row.get_mut("items").and_then(Value::as_array_mut) {
        items.retain_mut(|item| {
            if item.get("name").and_then(Value::as_str) == Some("chat_failed") {
                *item = json!({"name":"chat_failed"});
            } else if item.get("permissionRequest").and_then(Value::as_object)
                .is_some_and(|p| p.get("outcome").is_none_or(Value::is_null))
                || (item.get("type").and_then(Value::as_str) == Some("permission_request")
                    && item.get("outcome").is_none_or(Value::is_null)) {
                *item = json!({"type":"permission_request"});
            } else if item.get("type").and_then(Value::as_str) == Some("tool_call")
                && item.get("activityKind").and_then(Value::as_str) == Some("context_compaction") {
                *item = json!({"type":"tool_call","activityKind":"context_compaction","status":item.get("status")});
            } else {
                return false;
            }
            true
        });
        items.shrink_to_fit();
    }
}

impl TrackedSession {
    pub(super) fn has_loro_history(&self) -> bool {
        self.doc_value.as_ref().is_some_and(|d| !rows(d).is_empty())
    }

    pub(super) fn release_older_rows(&mut self) {
        let Some(history) = self
            .doc_value
            .as_mut()
            .and_then(|d| d.get_mut("history"))
            .and_then(Value::as_array_mut)
        else {
            return;
        };
        let end = (self.history_start.unwrap_or_default() as usize).min(history.len());
        if self.display.first_loaded >= end {
            return;
        }
        let Some(slice) = history.get_mut(self.display.first_loaded..end) else {
            return;
        };
        for row in slice {
            compact_row(row);
        }
        self.tracker.release_loro_tools_before(end);
        self.display.first_loaded = end;
        self.display.generation = self.display.generation.wrapping_add(1);
    }

    pub(super) fn install_display(&mut self, mut doc: Value, room: Option<TxId>) {
        let mut first_loaded = 0;
        let mut indexed = self.roost_has_more.is_none()
            && self.roost_turns.is_empty()
            && doc.is_object()
            && doc.get("history").is_none();
        self.tracker.clear_loro_tools();
        if self.roost_has_more.is_none()
            && self.roost_turns.is_empty()
            && let Some(history) = doc.get_mut("history").and_then(Value::as_array_mut)
            && history
                .iter()
                .all(|r| r.get("role").and_then(Value::as_str).is_some())
        {
            first_loaded = resolve_loro_window_start(
                history,
                self.history_start,
                self.history_anchor_id.as_deref(),
            );
            indexed = true;
            for (i, row) in history.iter_mut().enumerate() {
                if i < first_loaded {
                    compact_row(row);
                } else {
                    self.tracker.prepare_loro_row(i, row);
                }
            }
        }
        self.display = DisplayCache {
            room,
            first_loaded,
            indexed,
            clipped: self.display.clipped && indexed,
            generation: self.display.generation.wrapping_add(1),
        };
        self.doc_value = Some(doc);
    }
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Target {
    Root(String),
    Row(usize),
    Field(usize, String),
    Item(usize, usize),
}

impl Target {
    fn path(&self) -> Vec<Value> {
        match self {
            Self::Root(key) => vec![json!(key)],
            Self::Row(i) => vec![json!("history"), json!(i)],
            Self::Field(i, field) => vec![json!("history"), json!(i), json!(field)],
            Self::Item(i, j) => vec![json!("history"), json!(i), json!("items"), json!(j)],
        }
    }
}

#[derive(Default)]
struct Batch {
    targets: BTreeSet<Target>,
    urgent: bool,
    rebuild: bool,
    room: Option<TxId>,
    history_len: usize,
    item_lens: BTreeMap<usize, usize>,
}

fn index(v: &Value) -> Option<usize> {
    usize::try_from(v.as_u64()?).ok()
}

// The list delta omits retained suffixes. Only a retain of the entire current
// list followed by inserts is append-only. A splice invalidates positional keys.
fn append_count(change: &Value, len: usize) -> Option<usize> {
    let mut ops = change.get("ops")?.as_array()?.as_slice();
    if let Some(retain) = ops.first()?.get("retain") {
        if index(retain)? != len {
            return None;
        }
        ops = ops.get(1..)?;
    } else if len != 0 {
        return None;
    }
    let count = ops
        .iter()
        .try_fold(0usize, |acc, op| acc.checked_add(index(op.get("insert")?)?))?;
    (1..=256).contains(&count).then_some(count)
}

fn is_body_field(k: &str) -> bool {
    matches!(
        k,
        "text" | "rawInput" | "rawOutput" | "content" | "copyText" | "references"
    )
}

impl Batch {
    fn row(&mut self, i: usize) {
        self.targets
            .retain(|t| !matches!(t, Target::Item(r, _) | Target::Field(r, _) if *r == i));
        self.targets.insert(Target::Row(i));
    }

    fn record(&mut self, changes: &Value, doc: &Value, first_loaded: usize) -> Option<()> {
        let changes = changes.as_array()?;
        if !doc.is_object() || changes.is_empty() {
            return None;
        }
        for change in changes {
            let path = change.get("path")?.as_array()?;
            let root = path.first()?.as_str()?;
            if root != "history" {
                self.urgent |= matches!(
                    root,
                    "mq" | "control"
                        | "humanInputReceipts"
                        | "cancelRequest"
                        | "inputQueue"
                        | "inputQueueHeads"
                        | "inputQueueOffers"
                        | "inputQueueClaims"
                        | "inputQueueReceipts"
                );
                self.targets.insert(Target::Root(root.to_owned()));
                continue;
            }
            if path.len() == 1 {
                self.urgent = true;
                let n = append_count(change, self.history_len)?;
                let end = self.history_len.checked_add(n)?;
                for i in self.history_len..end {
                    self.targets.insert(Target::Row(i));
                }
                self.history_len = end;
                continue;
            }
            let i = index(path.get(1)?)?;
            if i >= self.history_len {
                return None;
            }
            if self.targets.contains(&Target::Row(i)) {
                continue;
            }
            if !rows(doc).get(i)?.is_object() {
                return None;
            }
            if i < first_loaded {
                // Text, images and tool output in an unloaded row cannot
                // change the cross-window fields. Paging will read fresh data.
                if path.get(2).and_then(Value::as_str) == Some("items")
                    && (path
                        .get(4)
                        .and_then(Value::as_str)
                        .is_some_and(is_body_field)
                        || (path.len() == 4
                            && change
                                .get("keys")
                                .and_then(Value::as_array)
                                .is_some_and(|keys| {
                                    !keys.is_empty()
                                        && keys
                                            .iter()
                                            .all(|k| k.as_str().is_some_and(is_body_field))
                                })))
                {
                    continue;
                }
                if path.len() == 2
                    && change
                        .get("keys")
                        .and_then(Value::as_array)
                        .is_some_and(|keys| keys.iter().any(|k| k == "id" || k == "role"))
                {
                    return None;
                }
                // Other changes may affect permission or compaction state.
                self.row(i);
                continue;
            }
            if path.len() == 2 {
                for key in change.get("keys")?.as_array()? {
                    let key = key.as_str()?;
                    self.urgent |= matches!(key, "status" | "finished" | "endedAt" | "role" | "id");
                    if matches!(key, "id" | "role") {
                        return None;
                    }
                    if key == "items" {
                        self.row(i);
                        break;
                    }
                    self.targets.insert(Target::Field(i, key.to_owned()));
                }
                continue;
            }
            let field = path.get(2)?.as_str()?;
            if field != "items" {
                self.targets.insert(Target::Field(i, field.into()));
                continue;
            }
            let len = self.item_lens.entry(i).or_insert_with(|| {
                rows(doc)
                    .get(i)
                    .and_then(|r| r.get("items"))
                    .and_then(Value::as_array)
                    .map_or(0, Vec::len)
            });
            if path.len() == 3 {
                self.urgent = true;
                if let Some(n) = append_count(change, *len)
                    && let Some(end) = len.checked_add(n)
                {
                    for j in *len..end {
                        self.targets.insert(Target::Item(i, j));
                    }
                    *len = end;
                } else {
                    self.row(i);
                }
            } else {
                let j = index(path.get(3)?)?;
                if j >= *len {
                    self.row(i);
                } else {
                    self.urgent |= path
                        .iter()
                        .skip(4)
                        .any(|p| p == "permissionRequest" || p == "outcome")
                        || change
                            .get("keys")
                            .and_then(Value::as_array)
                            .is_some_and(|keys| {
                                keys.iter().any(|k| {
                                    k == "permissionRequest" || k == "outcome" || k == "status"
                                })
                            });
                    self.targets.insert(Target::Item(i, j));
                }
            }
        }
        (self.targets.len() <= 256).then_some(())
    }
}

enum ReadResult {
    Baseline(TxId, Value),
    Patch(TxId, BTreeMap<Target, Value>),
    Ahead,
    Missing,
}

async fn read_batch(handle: &DocHandle, batch: &Batch) -> Result<ReadResult, RoostReadError> {
    if !batch.rebuild
        && let Some(room) = batch.room
    {
        let mut staged = BTreeMap::new();
        let mut complete = true;
        for target in &batch.targets {
            if let Target::Field(i, _) | Target::Item(i, _) = target
                && staged.contains_key(&Target::Row(*i))
            {
                continue;
            }
            let mut key = target.clone();
            let path = wire_path_from_segments(&key.path())?.0;
            let mut result = handle.read(path, ReadMode::LocalOnly).await;
            // A deleted map key has no snapshot or version of its own.
            // Reconcile the parent row at the target version.
            if let Target::Field(i, _) = target
                && result
                    .as_ref()
                    .is_err_and(crate::rooms::is_path_not_found_client_error)
            {
                key = Target::Row(*i);
                result = handle
                    .read(wire_path_from_segments(&key.path())?.0, ReadMode::LocalOnly)
                    .await;
            }
            match result {
                Ok(snap) if snap.room_tx_id == room => {
                    let value = json_from_wire_value(WireValue(snap.value))?;
                    // Legacy rows expand during normalization. Positional
                    // summaries cannot be reused across that transition.
                    if matches!(key, Target::Row(_))
                        && value.get("role").and_then(Value::as_str).is_none()
                    {
                        complete = false;
                        break;
                    }
                    staged.insert(key, value);
                }
                Ok(snap) if snap.room_tx_id > room => return Ok(ReadResult::Ahead),
                Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                    return Err(RoostReadError::ReceiveHalted);
                }
                // Lost the baseline. Reconcile once at a coherent version.
                _ => {
                    complete = false;
                    break;
                }
            }
        }
        if complete {
            return Ok(ReadResult::Patch(room, staged));
        }
    }
    match read_baseline(handle).await? {
        Some((room, doc)) => Ok(ReadResult::Baseline(room, doc)),
        None => Ok(ReadResult::Missing),
    }
}

pub(super) async fn read_baseline(
    handle: &DocHandle,
) -> Result<Option<(TxId, Value)>, RoostReadError> {
    match handle
        .read(wire_path_from_segments(&[])?.0, ReadMode::LocalOnly)
        .await
    {
        Ok(snap) => Ok(Some((
            snap.room_tx_id,
            decode_baseline(WireValue(snap.value))?,
        ))),
        Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
            Err(RoostReadError::ReceiveHalted)
        }
        Err(err) => {
            let err = map_client_err(err);
            if err.kind == PortErrorKind::NotFound {
                Ok(None)
            } else {
                Err(RoostReadError::Port(err))
            }
        }
    }
}

// WireValue's serde adapter builds an intermediate JSON tree. Drain each
// row as we convert it, so that tree only holds one row's payload at a time.
fn decode_baseline(mut wire: WireValue) -> PortResult<Value> {
    let Some(history) = wire
        .0
        .as_object_mut()
        .and_then(|obj| obj.get_mut("history"))
        .and_then(|h| h.as_array_mut())
        .map(std::mem::take)
    else {
        return json_from_wire_value(wire);
    };
    let mut doc = json_from_wire_value(wire)?;
    let rows = history
        .into_iter()
        .map(|row| json_from_wire_value(WireValue(row)))
        .collect::<PortResult<Vec<_>>>()?;
    let Some(obj) = doc.as_object_mut() else {
        return Err(PortError::new(
            PortErrorKind::Internal,
            "session doc root must be a JSON object",
        ));
    };
    obj.insert("history".to_owned(), Value::Array(rows));
    Ok(doc)
}

fn apply_patch(
    doc: &mut Value,
    first_loaded: usize,
    patch: BTreeMap<Target, Value>,
    mut tracker: Option<&mut SessionProjectionTracker>,
) {
    // record() checked indexes against this exact generation. BTreeMap orders
    // appends by numeric index, with complete rows before their descendants.
    for (key, mut value) in patch {
        match key {
            Target::Root(name) => {
                if let Some(obj) = doc.as_object_mut() {
                    obj.insert(name, value);
                } else {
                    lody_telemetry::tracing::error!(
                        "session doc root is not an object in apply_patch"
                    );
                }
            }
            Target::Row(i) => {
                if i < first_loaded {
                    compact_row(&mut value);
                } else if let Some(t) = tracker.as_deref_mut() {
                    t.prepare_loro_row(i, &mut value);
                }
                let Some(root_obj) = doc.as_object_mut() else {
                    lody_telemetry::tracing::error!(
                        "session doc root is not an object in apply_patch row"
                    );
                    continue;
                };
                let history_val = root_obj
                    .entry("history".to_owned())
                    .or_insert_with(|| Value::Array(Vec::new()));
                if !history_val.is_array() {
                    *history_val = Value::Array(Vec::new());
                }
                if let Some(history) = history_val.as_array_mut() {
                    if let Some(slot) = history.get_mut(i) {
                        *slot = value;
                    } else if i == history.len() {
                        history.push(value);
                    } else {
                        lody_telemetry::tracing::error!(
                            index = i,
                            len = history.len(),
                            "session history patch row index out of bounds"
                        );
                    }
                }
            }
            Target::Field(i, key) => {
                if let Some(row_obj) = doc
                    .get_mut("history")
                    .and_then(Value::as_array_mut)
                    .and_then(|h| h.get_mut(i))
                    .and_then(Value::as_object_mut)
                {
                    row_obj.insert(key, value);
                } else {
                    lody_telemetry::tracing::error!(
                        index = i,
                        "session history patch field target missing"
                    );
                }
            }
            Target::Item(i, j) => {
                let Some(row_val) = doc
                    .get_mut("history")
                    .and_then(Value::as_array_mut)
                    .and_then(|h| h.get_mut(i))
                else {
                    lody_telemetry::tracing::error!(
                        index = i,
                        "session history patch item row missing"
                    );
                    continue;
                };
                if let Some(row_obj) = row_val.as_object_mut() {
                    let items_val = row_obj
                        .entry("items".to_owned())
                        .or_insert_with(|| Value::Array(Vec::new()));
                    if !items_val.is_array() {
                        *items_val = Value::Array(Vec::new());
                    }
                    if let Some(items) = items_val.as_array_mut() {
                        if let Some(slot) = items.get_mut(j) {
                            *slot = value;
                        } else if j == items.len() {
                            items.push(value);
                        } else {
                            lody_telemetry::tracing::error!(
                                row = i,
                                item = j,
                                len = items.len(),
                                "session history patch item index out of bounds"
                            );
                        }
                    }
                }
                if let Some(t) = tracker.as_deref_mut() {
                    t.prepare_loro_item(i, row_val, j);
                }
            }
        }
    }
}

#[derive(PartialEq, Eq, Clone, Copy)]
struct Guard {
    workspace: u64,
    halt: u64,
    generation: u64,
    order: u64,
}

impl Guard {
    // Stream updates may advance the display generation while a user reads
    // history. Reopening, changing namespace or losing access invalidates it.
    fn same_session(self, current: Self) -> bool {
        self.workspace == current.workspace
            && self.halt == current.halt
            && self.order == current.order
    }
}

impl WorkspaceSessionCoordinator {
    fn display_guard(&self, st: &TrackedSession) -> Guard {
        Guard {
            workspace: self.workspace_halt_gen.load(Ordering::Acquire),
            halt: st.halt_gen,
            generation: st.display.generation,
            order: st.order_seq,
        }
    }

    pub(super) async fn observe_display(
        self: Arc<Self>,
        sid: SessionId,
        cancel: CancellationToken,
    ) {
        let mut backoff_ms = OBS_RETRY_BASE_MS;
        let mut conn_rx = self.subscribe_connection_state();
        let mut last_tx = TxId::ZERO;
        let mut pending = Batch::default();
        let mut guard = None;
        let timer = |ms| Box::pin(tokio::time::sleep(Duration::from_millis(ms)));
        let mut deadline: Option<std::pin::Pin<Box<tokio::time::Sleep>>> = None;
        let mut retry_baseline = false;

        'resubscribe: loop {
            if cancel.is_cancelled()
                || is_conn_closed(conn_rx.as_ref())
                || !self.session_observer_active(&sid)
            {
                return;
            }
            let ns = self.namespace();
            let handle = session_doc(&ns, &sid);
            let mut events = handle.observe_paths();
            match wait_obs_ready(&events, &cancel, conn_rx.as_mut()).await {
                ObsReadyOutcome::Ready => {}
                ObsReadyOutcome::Stop => return,
                ObsReadyOutcome::Retry => {
                    pending.rebuild = true;
                    last_tx = TxId::ZERO;
                    if !wait_obs_retry_backoff(&cancel, conn_rx.as_mut(), &mut backoff_ms).await {
                        return;
                    }
                    continue 'resubscribe;
                }
            }
            loop {
                let event = tokio::select! {
                    biased;
                    () = cancel.cancelled() => return,
                    () = async { if let Some(delay) = &mut deadline { delay.await; } }, if deadline.is_some() => None,
                    next = events.next() => match next {
                        Some(ev) => {
                            backoff_ms = OBS_RETRY_BASE_MS;
                            Some(ev)
                        }
                        None => break,
                    },
                };
                let captured = {
                    let store = self.store.lock();
                    let Some(st) = store.sessions.get(&sid) else {
                        return;
                    };
                    if store.workspace_e2ee_halt.is_some()
                        || st.e2ee_halted
                        || cancel.is_cancelled()
                    {
                        return;
                    }
                    let now = self.display_guard(st);
                    if pending.room.is_some() && guard.is_some_and(|saved| saved != now) {
                        // A concurrent refresh, paging operation or local write won.
                        if pending.room.is_some_and(|r| st.display.room >= Some(r)) {
                            pending = Batch::default();
                            deadline = None;
                        } else {
                            pending.rebuild = true;
                        }
                    }
                    if pending.room.is_none() {
                        pending.history_len = st.doc_value.as_ref().map_or(0, |d| rows(d).len());
                    }
                    guard = Some(now);
                    match event {
                        Some(Observed::Snapshot(tx)) => {
                            if tx <= last_tx && !retry_baseline {
                                continue;
                            }
                            last_tx = tx;
                            pending.rebuild = true;
                        }
                        Some(Observed::Invalidated) => {
                            // The following subscription snapshot closes the gap.
                            pending.rebuild = true;
                            last_tx = TxId::ZERO;
                        }
                        Some(Observed::Delta(delta)) => {
                            if delta.tx_id <= last_tx {
                                continue;
                            }
                            last_tx = delta.tx_id;
                            if st.display.room >= Some(delta.room_tx_id) {
                                continue;
                            }
                            if retry_baseline && !pending.rebuild {
                                // The read raced a later transaction. Retry the accumulated
                                // targets against that delta, without a root read.
                                deadline = None;
                                retry_baseline = false;
                            }
                            pending.room = Some(delta.room_tx_id);
                            if !pending.rebuild {
                                pending.rebuild = match (
                                    st.display.room,
                                    st.doc_value.as_ref(),
                                    json_from_wire_value(WireValue(delta.changes)),
                                ) {
                                    (Some(_), Some(doc), Ok(changes)) => pending
                                        .record(&changes, doc, st.display.first_loaded)
                                        .is_none(),
                                    // An undecodable notification has no safe incremental interpretation.
                                    _ => true,
                                };
                            }
                            if !pending.rebuild && !pending.urgent {
                                let ms = if store.current.as_ref() == Some(&sid) {
                                    STREAM_COALESCE_MS
                                } else {
                                    BACKGROUND_COALESCE_MS
                                };
                                deadline.get_or_insert_with(|| timer(ms));
                                continue;
                            }
                        }
                        None => {
                            if pending.room.is_none() && !pending.rebuild {
                                continue;
                            }
                            pending.rebuild |= retry_baseline;
                        }
                    }
                    now
                };
                deadline = None;
                let read = tokio::select! {
                    () = cancel.cancelled() => return,
                    result = read_batch(&handle, &pending) => result,
                };
                enum ReadyRead {
                    Baseline(TxId, Value),
                    Patch(TxId, BTreeMap<Target, Value>),
                }
                let result = match read {
                    Ok(ReadResult::Ahead) => {
                        // Let queued notifications catch up. Never publish future list
                        // indexes or spin on the same room version.
                        deadline = Some(timer(BACKGROUND_COALESCE_MS));
                        retry_baseline = true;
                        continue;
                    }
                    Err(RoostReadError::ReceiveHalted) => {
                        drop(self.handle_receive_halted(&sid, true).await);
                        return;
                    }
                    Err(RoostReadError::Port(_)) | Ok(ReadResult::Missing) => {
                        pending.rebuild = true;
                        if !retry_baseline {
                            deadline = Some(timer(BACKGROUND_COALESCE_MS));
                        }
                        retry_baseline = true;
                        continue;
                    }
                    Ok(ReadResult::Baseline(tx, doc)) => ReadyRead::Baseline(tx, doc),
                    Ok(ReadResult::Patch(tx, patch)) => ReadyRead::Patch(tx, patch),
                };
                let immediate = !pending.urgent && !pending.rebuild;
                let silent = matches!(&result, ReadyRead::Patch(_, patch) if patch.is_empty());
                let edge = {
                    let mut store = self.store.lock();
                    if store.workspace_e2ee_halt.is_some() || cancel.is_cancelled() {
                        return;
                    }
                    let Some(st) = store.sessions.get_mut(&sid) else {
                        return;
                    };
                    let current = self.display_guard(st);
                    if st.e2ee_halted
                        || current.workspace != captured.workspace
                        || current.halt != captured.halt
                    {
                        return;
                    }
                    let room = match &result {
                        ReadyRead::Baseline(tx, _) | ReadyRead::Patch(tx, _) => *tx,
                    };
                    if current != captured && st.display.room < Some(room) {
                        pending.rebuild = true;
                        deadline = Some(timer(0));
                        continue;
                    }
                    guard = None;
                    pending = Batch::default();
                    retry_baseline = false;
                    if st.display.room >= Some(room) {
                        continue;
                    }
                    match result {
                        ReadyRead::Baseline(_, doc) => st.install_display(doc, Some(room)),
                        ReadyRead::Patch(_, patch) => {
                            let Some(doc) = st.doc_value.as_mut() else {
                                continue;
                            };
                            apply_patch(
                                doc,
                                st.display.first_loaded,
                                patch,
                                st.display.indexed.then_some(&mut st.tracker),
                            );
                            st.display.room = Some(room);
                            st.display.generation = st.display.generation.wrapping_add(1);
                        }
                    }
                    st.is_working
                        && !doc_or_roost_is_working_quick(
                            st.doc_value.as_ref(),
                            &st.roost_turns,
                            &self.roost_projection_options_for_state(st),
                        )
                };
                if !silent {
                    self.schedule_session_emit(&sid, immediate || edge);
                }
            }
            pending.rebuild = true;
            last_tx = TxId::ZERO;
            if !self.session_observer_active(&sid)
                || !wait_obs_retry_backoff(&cancel, conn_rx.as_mut(), &mut backoff_ms).await
            {
                return;
            }
        }
    }
}

impl WorkspaceSessionCoordinator {
    pub(crate) async fn item_detail(
        self: &Arc<Self>,
        params: &ItemDetailParams,
    ) -> PortResult<ItemDetailResult> {
        let sid = SessionId(params.session_id.clone());
        let conflict = || PortError::new(PortErrorKind::Conflict, "session_not_ready");
        let missing = || PortError::new(PortErrorKind::NotFound, "item_not_found");
        let cancel = self.current_namespace_cancel();
        let (guard, index, entry_id) = {
            let store = self.store.lock();
            let st = store.sessions.get(&sid).ok_or_else(conflict)?;
            if !st.synced || store.workspace_e2ee_halt.is_some() || st.e2ee_halted {
                return Err(conflict());
            }
            if !st.display.indexed {
                return build_item_detail_with_options(
                    st.doc_value.as_ref(),
                    &st.roost_turns,
                    &self.roost_projection_options_for_state(st),
                    &st.tracker,
                    params,
                )
                .ok_or_else(missing);
            }
            let history = st.doc_value.as_ref().map_or(&[][..], rows);
            let index = detail_entry_index(history, &params.entry_id).ok_or_else(missing)?;
            let row = history.get(index).ok_or_else(missing)?;
            if index >= st.display.first_loaded && !st.tracker.has_loro_tools(index) {
                return build_item_detail_from_row(row, index, &st.tracker, params)
                    .ok_or_else(missing);
            }
            (self.display_guard(st), index, row.get("id").cloned())
        };
        let handle = session_doc(&self.namespace(), &sid);
        for _ in 0..HISTORY_READ_ATTEMPTS {
            let (tx, row) = self.load_local_row(&handle, &sid, index).await?;
            let store = self.store.lock();
            let st = store.sessions.get(&sid).ok_or_else(conflict)?;
            if cancel.is_cancelled()
                || store.workspace_e2ee_halt.is_some()
                || st.e2ee_halted
                || !guard.same_session(self.display_guard(st))
                || !st.synced
                || !st.display.indexed
                || row.get("id") != entry_id.as_ref()
                || st
                    .doc_value
                    .as_ref()
                    .and_then(|d| rows(d).get(index))
                    .and_then(|r| r.get("id"))
                    != row.get("id")
            {
                return Err(conflict());
            }
            if st.display.room > Some(tx) {
                continue;
            }
            return build_item_detail_from_row(&row, index, &st.tracker, params)
                .ok_or_else(missing);
        }
        Err(conflict())
    }

    async fn load_local_row(
        self: &Arc<Self>,
        handle: &DocHandle,
        sid: &SessionId,
        index: usize,
    ) -> PortResult<(TxId, Value)> {
        let path = wire_path_from_segments(&Target::Row(index).path())?.0;
        match handle.read(path, ReadMode::LocalOnly).await {
            Ok(snap) => Ok((
                snap.room_tx_id,
                json_from_wire_value(WireValue(snap.value))?,
            )),
            Err(ClientError::Rpc(RepoError::ReceiveHalted { .. })) => {
                Err(self.handle_receive_halted(sid, true).await)
            }
            Err(err) => Err(map_client_err(err)),
        }
    }

    pub(super) async fn load_display_window(
        self: &Arc<Self>,
        sid: &SessionId,
        start: Option<u64>,
        anchor: Option<String>,
    ) -> PortResult<()> {
        let conflict = || PortError::new(PortErrorKind::Conflict, "session_not_ready");
        let cancel = self.current_namespace_cancel();
        let handle = session_doc(&self.namespace(), sid);
        let (guard, range) = {
            let mut store = self.store.lock();
            if store.workspace_e2ee_halt.is_some() {
                return Err(conflict());
            }
            let st = store.sessions.get_mut(sid).ok_or_else(conflict)?;
            if st.e2ee_halted {
                return Err(conflict());
            }
            let history = st.doc_value.as_ref().map_or(&[][..], rows);
            let next = resolve_loro_window_start(history, start, anchor.as_deref());
            if next >= st.display.first_loaded {
                st.history_start = start;
                st.history_anchor_id = anchor;
                return Ok(());
            }
            (self.display_guard(st), next..st.display.first_loaded)
        };
        // Older entries are addressed by identity. Writes to the streaming
        // tail may advance the room between any two reads. Keep the observer's
        // watermark unchanged so it still delivers every intervening edit.
        for _ in 0..HISTORY_READ_ATTEMPTS {
            let mut loaded = Vec::with_capacity(range.len());
            let mut oldest = None;
            for i in range.clone() {
                if cancel.is_cancelled() {
                    return Err(conflict());
                }
                let (tx, row) = self.load_local_row(&handle, sid, i).await?;
                oldest = Some(oldest.map_or(tx, |v: TxId| v.min(tx)));
                loaded.push(row);
            }
            let mut store = self.store.lock();
            if store.workspace_e2ee_halt.is_some() || cancel.is_cancelled() {
                return Err(conflict());
            }
            let st = store.sessions.get_mut(sid).ok_or_else(conflict)?;
            if !guard.same_session(self.display_guard(st))
                || st.e2ee_halted
                || !st.synced
                || !st.display.indexed
                || st.display.first_loaded != range.end
            {
                return Err(conflict());
            }
            if st.display.room > oldest {
                // A newer observation could already have applied a change to a
                // compact row. Retry the page without publishing stale content.
                continue;
            }
            let history = st
                .doc_value
                .as_mut()
                .and_then(|doc| doc.get_mut("history"))
                .and_then(Value::as_array_mut)
                .and_then(|h| h.get_mut(range.clone()))
                .ok_or_else(conflict)?;
            if history
                .iter()
                .zip(&loaded)
                .any(|(a, b)| a.get("id") != b.get("id") || a.get("role") != b.get("role"))
            {
                return Err(conflict());
            }
            for (i, (row, mut full)) in range.clone().zip(history.iter_mut().zip(loaded)) {
                st.tracker.prepare_loro_row(i, &mut full);
                *row = full;
            }
            st.display.first_loaded = range.start;
            st.display.generation = st.display.generation.wrapping_add(1);
            st.history_start = start;
            st.history_anchor_id = anchor;
            return Ok(());
        }
        Err(conflict())
    }
}

#[cfg(test)]
#[path = "session_sync_history_tests.rs"]
mod tests;
