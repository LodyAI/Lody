//! Ephemeral in-memory `thought` and `bot_message` supplemental cache for
//! plaintext Roost in-session search (keeps on-disk SQLite strictly Spec C1).

use super::*;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct SupplementalEntry {
    pub(super) message_id: String,
    pub(super) time_ms: u64,
    pub(super) folded_text: String,
}

#[derive(Debug, Clone)]
pub(super) struct SessionSupplementalCache {
    pub(super) session_id: String,
    pub(super) event_cursor: u64,
    entries_by_msg: HashMap<String, SupplementalEntry>,
    turn_to_msgs: HashMap<String, HashSet<String>>,
    msg_to_turns: HashMap<String, HashSet<String>>,
    total_bytes: usize,
    pub(super) truncated: bool,
}

impl SessionSupplementalCache {
    fn new(session_id: String, event_cursor: u64, truncated: bool) -> Self {
        Self {
            session_id,
            event_cursor,
            entries_by_msg: HashMap::new(),
            turn_to_msgs: HashMap::new(),
            msg_to_turns: HashMap::new(),
            total_bytes: 0,
            truncated,
        }
    }

    pub(super) fn from_entries(
        session_id: String,
        event_cursor: u64,
        entries: Vec<SupplementalEntry>,
        links: &[TurnLinkRow],
        truncated: bool,
    ) -> Self {
        let mut cache = Self::new(session_id, event_cursor, truncated);
        for item in entries {
            cache.insert_entry(item);
        }
        cache.insert_links(links);
        cache
    }

    fn remove_message(&mut self, msg_id: &str) {
        if let Some(old) = self.entries_by_msg.remove(msg_id) {
            self.total_bytes = self.total_bytes.saturating_sub(old.folded_text.len());
        }
        if let Some(turns) = self.msg_to_turns.remove(msg_id) {
            for tid in turns {
                if let Some(msgs) = self.turn_to_msgs.get_mut(&tid) {
                    msgs.remove(msg_id);
                    if msgs.is_empty() {
                        self.turn_to_msgs.remove(&tid);
                    }
                }
            }
        }
    }

    fn remove_turn(&mut self, turn_id: &str) {
        let Some(msgs) = self.turn_to_msgs.remove(turn_id) else {
            return;
        };
        for msg_id in msgs {
            self.remove_message(&msg_id);
        }
    }

    fn insert_entry(&mut self, item: SupplementalEntry) {
        if let Some(old) = self.entries_by_msg.remove(&item.message_id) {
            self.total_bytes = self.total_bytes.saturating_sub(old.folded_text.len());
        }
        let next_bytes = self.total_bytes.saturating_add(item.folded_text.len());
        if next_bytes > MAX_SUPPLEMENTAL_BYTES {
            self.truncated = true;
            return;
        }
        self.total_bytes = next_bytes;
        self.entries_by_msg.insert(item.message_id.clone(), item);
    }

    fn insert_links(&mut self, links: &[TurnLinkRow]) {
        for link in links {
            if !self.entries_by_msg.contains_key(&link.message_id) {
                continue;
            }
            self.turn_to_msgs
                .entry(link.turn_id.clone())
                .or_default()
                .insert(link.message_id.clone());
            self.msg_to_turns
                .entry(link.message_id.clone())
                .or_default()
                .insert(link.turn_id.clone());
        }
    }

    pub(super) fn linked_turn_ids(&self, seed_turn_ids: &HashSet<String>) -> Vec<String> {
        let mut msg_ids = HashSet::new();
        for tid in seed_turn_ids {
            if let Some(msgs) = self.turn_to_msgs.get(tid) {
                for mid in msgs {
                    msg_ids.insert(mid.clone());
                }
            }
        }
        let mut extra = HashSet::new();
        for mid in msg_ids {
            if let Some(turns) = self.msg_to_turns.get(&mid) {
                for tid in turns {
                    if !seed_turn_ids.contains(tid) {
                        extra.insert(tid.clone());
                    }
                }
            }
        }
        extra.into_iter().collect()
    }

    pub(super) fn apply_delta(
        &mut self,
        new_cursor: u64,
        remove_message_ids: &[String],
        remove_turn_ids: &[String],
        entries: &[SupplementalEntry],
        links: &[TurnLinkRow],
    ) {
        for msg_id in remove_message_ids {
            self.remove_message(msg_id);
        }
        for turn_id in remove_turn_ids {
            self.remove_turn(turn_id);
        }
        for item in entries {
            self.insert_entry(item.clone());
        }
        self.insert_links(links);
        self.event_cursor = new_cursor;
    }
}

#[derive(Debug)]
pub(super) enum IncrementalSuppUpdate {
    Full(SessionSupplementalCache),
    Delta {
        prev_cursor: u64,
        new_cursor: u64,
        remove_message_ids: Vec<String>,
        remove_turn_ids: Vec<String>,
        entries: Vec<SupplementalEntry>,
        links: Vec<TurnLinkRow>,
    },
    NoChange {
        prev_cursor: u64,
        new_cursor: u64,
    },
}

/// Extracts ephemeral in-session-only `thought` and `bot_message` text so
/// in-session search matches Stable while keeping the on-disk SQLite index
/// strictly Spec C1 (no reasoning stored on disk, global search unchanged).
pub(super) fn extract_supplemental_entries(entry: &Value) -> Vec<SupplementalEntry> {
    let Some(message_id) = entry
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    let time_ms = parse_entry_time_ms(entry);
    let mut parts: Vec<&str> = Vec::new();
    if let Some(items) = entry.get("items").and_then(Value::as_array) {
        for item in items {
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or("");
            let text = match item_type {
                "thought" => item.get("text").and_then(Value::as_str),
                "bot_message" => item.get("body").and_then(Value::as_str),
                _ => None,
            };
            if let Some(t) = text
                && !t.trim().is_empty()
            {
                parts.push(t);
            }
        }
    }
    if parts.is_empty() {
        return Vec::new();
    }
    let joined = parts.join("\n");
    let folded = fold_for_search(&joined);
    if folded.trim().is_empty() {
        return Vec::new();
    }
    vec![SupplementalEntry {
        message_id: message_id.to_owned(),
        time_ms,
        folded_text: folded,
    }]
}

pub(super) fn match_supplemental_entries(
    cache: &SessionSupplementalCache,
    terms: &[String],
    max_matches: usize,
) -> (Vec<RoostSessionSearchHit>, bool) {
    if terms.is_empty() {
        return (Vec::new(), cache.truncated);
    }
    let mut matched: Vec<RoostSessionSearchHit> = cache
        .entries_by_msg
        .values()
        .filter(|entry| terms.iter().all(|term| entry.folded_text.contains(term)))
        .map(|entry| RoostSessionSearchHit {
            message_id: entry.message_id.clone(),
            time_ms: entry.time_ms,
        })
        .collect();
    matched.sort_by(|a, b| {
        a.time_ms
            .cmp(&b.time_ms)
            .then_with(|| a.message_id.cmp(&b.message_id))
    });
    let mut truncated = cache.truncated;
    if matched.len() > max_matches {
        truncated = true;
        matched.truncate(max_matches);
    }
    (matched, truncated)
}

#[cfg(feature = "sqlite-store")]
pub(super) fn build_session_supplemental_from_projected(
    sid: &str,
    stream_cursor: u64,
    projected: &[lody_mobile_projection::roost_history::ProjectedRoostEntry],
    links: &[TurnLinkRow],
    initial_truncated: bool,
) -> SessionSupplementalCache {
    let mut entries = Vec::new();
    for p in projected {
        entries.extend(extract_supplemental_entries(&p.entry));
    }
    SessionSupplementalCache::from_entries(
        sid.to_owned(),
        stream_cursor,
        entries,
        links,
        initial_truncated,
    )
}

#[cfg(feature = "sqlite-store")]
pub(super) async fn incremental_update_supplemental_strict(
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    sid: &str,
    prev_cursor: u64,
    target_cursor: u64,
    local_owner_hex: Option<String>,
    seed_lookup: &impl Fn(&HashSet<String>) -> Vec<String>,
) -> Option<Result<IncrementalSuppUpdate, ()>> {
    let parsed_sid = SessionId(sid.to_owned());
    let room_id = session_roost_id(workspace_id, &parsed_sid);
    let roost = ns.roost(&room_id);
    match read_events_since(&roost, prev_cursor, target_cursor).await {
        EventsStep::CursorAheadOfStream => Some(Err(())),
        EventsStep::RetryLater => None,
        EventsStep::Advanced {
            new_cursor,
            changed_turn_ids,
        } => {
            if changed_turn_ids.is_empty() {
                return Some(Ok(IncrementalSuppUpdate::NoChange {
                    prev_cursor,
                    new_cursor,
                }));
            }
            let mut fetched = match fetch_turns_strict(&roost, &changed_turn_ids).await {
                FetchTurnsOutcome::Complete(map) => map,
                FetchTurnsOutcome::MissingLocal | FetchTurnsOutcome::ReadError => return None,
            };
            let mut ref_ids: HashSet<String> = changed_turn_ids.iter().cloned().collect();
            for raw in fetched.values() {
                for r in referenced_turn_ids_from_envelope(raw) {
                    if crate::rpc::roost_write::is_hex_bytes(&r, 16) {
                        ref_ids.insert(r);
                    }
                }
            }
            let mut extra_fetch = seed_lookup(&ref_ids);
            for rid in &ref_ids {
                if !fetched.contains_key(rid) {
                    extra_fetch.push(rid.clone());
                }
            }
            if !extra_fetch.is_empty() {
                extra_fetch.sort();
                extra_fetch.dedup();
                let extra = match fetch_turns_strict(&roost, &extra_fetch).await {
                    FetchTurnsOutcome::Complete(map) => map,
                    FetchTurnsOutcome::MissingLocal | FetchTurnsOutcome::ReadError => return None,
                };
                fetched.extend(extra);
            }
            let all_ids: Vec<String> = fetched.keys().cloned().collect();
            let suppressed = next_suppressed(&roost, &all_ids).await.ok()?;
            let mut raw_turns: Vec<RawRoostTurn> = fetched.into_values().collect();
            raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
            let opts = RoostProjectionOptions {
                encrypted: false,
                local_owner_hex,
                suppressed_turn_ids: suppressed,
                authoritative_primary_by_business_id: None,
            };
            let (projected, superseded_ids) =
                reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
            let mut remove_turn_ids: Vec<String> = ref_ids.into_iter().collect();
            for tid in &extra_fetch {
                remove_turn_ids.push(tid.clone());
            }
            for sup in superseded_ids {
                remove_turn_ids.push(sup.to_ascii_lowercase());
            }
            let mut entries = Vec::new();
            for p in &projected {
                entries.extend(extract_supplemental_entries(&p.entry));
            }
            let links = collect_turn_links(&projected);
            Some(Ok(IncrementalSuppUpdate::Delta {
                prev_cursor,
                new_cursor,
                remove_message_ids: Vec::new(),
                remove_turn_ids,
                entries,
                links,
            }))
        }
    }
}

#[cfg(feature = "sqlite-store")]
pub(super) async fn build_session_supplemental_strict(
    repo_client: &RepoClient,
    ns: &Namespace,
    workspace_id: &WorkspaceId,
    sid: &str,
    local_owner_hex: Option<String>,
) -> Option<SessionSupplementalCache> {
    let parsed_sid = SessionId(sid.to_owned());
    let room_id = session_roost_id(workspace_id, &parsed_sid);
    let stream_cursor = read_roost_event_cursor_if_exists(repo_client, workspace_id, &room_id)
        .await
        .ok()
        .flatten()?;
    if stream_cursor == 0 {
        return Some(SessionSupplementalCache::new(sid.to_owned(), 0, false));
    }
    let roost = ns.roost(&room_id);
    let mut turn_ids = Vec::new();
    let mut seen = HashSet::new();
    let mut before: Option<String> = None;
    let mut truncated = false;
    while turn_ids.len() < MAX_LOCAL_HEADERS_PER_SESSION {
        let snap = roost
            .read(
                RoostQuery::Headers {
                    before: before.clone(),
                    after: None,
                    limit: HEADER_BATCH_LIMIT,
                },
                ReadMode::LocalOnly,
            )
            .await
            .ok()?;
        let parsed = json_from_wire_value(WireValue(snap)).ok()?;
        let root = parsed.get("data").unwrap_or(&parsed);
        let headers = root.get("headers").and_then(Value::as_array)?;
        if headers.is_empty() {
            break;
        }
        let mut last_tid: Option<String> = None;
        let mut added = 0usize;
        for h in headers {
            let raw_tid = h
                .pointer("/header/turn_id")
                .or_else(|| h.get("turn_id"))
                .and_then(Value::as_str)?;
            let tid = raw_tid.to_ascii_lowercase();
            last_tid = Some(tid.clone());
            if seen.insert(tid.clone()) {
                turn_ids.push(tid);
                added += 1;
            }
        }
        let has_more = root
            .get("has_more")
            .and_then(Value::as_bool)
            .unwrap_or(headers.len() >= HEADER_BATCH_LIMIT);
        if !has_more || added == 0 {
            break;
        }
        if turn_ids.len() >= MAX_LOCAL_HEADERS_PER_SESSION {
            truncated = true;
            break;
        }
        before = last_tid;
    }
    let suppressed = next_suppressed(&roost, &turn_ids).await.ok()?;
    let fetched_map = match fetch_turns_strict(&roost, &turn_ids).await {
        FetchTurnsOutcome::Complete(map) => map,
        FetchTurnsOutcome::MissingLocal | FetchTurnsOutcome::ReadError => return None,
    };
    let mut raw_turns: Vec<RawRoostTurn> = fetched_map.into_values().collect();
    raw_turns.sort_by(|a, b| a.turn_id.cmp(&b.turn_id));
    let opts = RoostProjectionOptions {
        encrypted: false,
        local_owner_hex,
        suppressed_turn_ids: suppressed,
        authoritative_primary_by_business_id: None,
    };
    let (projected, _) = reconstruct_roost_entries_detailed_with_options(&raw_turns, &opts);
    let links = collect_turn_links(&projected);
    Some(build_session_supplemental_from_projected(
        sid,
        stream_cursor,
        &projected,
        &links,
        truncated,
    ))
}

#[cfg(feature = "sqlite-store")]
pub(super) struct SingleSessionInflightGuard {
    pub(super) state: Arc<WorkspaceIndexState>,
    pub(super) session_id: String,
}

#[cfg(feature = "sqlite-store")]
impl Drop for SingleSessionInflightGuard {
    fn drop(&mut self) {
        self.state
            .single_session_inflight
            .lock()
            .remove(&self.session_id);
    }
}
