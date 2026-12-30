//! Brings in the local workspaces a Node daemon left in the same data directory.
//! Reads the old databases without changing them; importing the same data again adds nothing.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use crate::hub::wire_to_value;
use lody_ports::{LocalWorkspacesPort as _, is_local_workspace_id};
use loro_repo_types::RoostQuery;
use loro_roost::storage::{SqliteStorage, Storage};
use loro_roost::{
    IndexKey, OwnerId, Store, StoreOptions, StreamHandle, SystemClock, TurnHeaderResult, TurnId,
};
use rusqlite::{Connection, OpenFlags};

use super::*;

const PROGRESS_FILE: &str = "node-import.json";
const ROOST_FILE: &str = "roost-history.sqlite3";
const ROOST_PAGE_TURNS: usize = 256;
const ROOST_PAGE_UPDATES: u64 = 4096;

fn failed(err: impl std::fmt::Display) -> PortError {
    PortError::new(PortErrorKind::Internal, err.to_string())
}

fn open_read_only(path: &Path) -> PortResult<Connection> {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(failed)
}

/// Changes whenever the Node daemon has written to the database.
fn version_of(database: &Path) -> String {
    let mut wal = database.as_os_str().to_owned();
    wal.push("-wal");
    let stamp = |path: &Path| {
        let meta = fs::metadata(path).ok().filter(|meta| meta.len() > 0)?;
        let modified = meta.modified().ok()?.duration_since(UNIX_EPOCH).ok()?;
        Some(format!("{}@{}", meta.len(), modified.as_nanos()))
    };
    format!("{:?} {:?}", stamp(database), stamp(Path::new(&wal)))
}

struct TempCopy(PathBuf);

impl Drop for TempCopy {
    fn drop(&mut self) {
        remove_database(&self.0);
    }
}

/// The old Roost database holds every workspace. Opening it as a store may write, so this
/// works on a copy; `store` drops before `_copy` removes the file.
struct OldRoost {
    store: Store,
    sessions: Vec<String>,
    _copy: TempCopy,
}

struct ActiveStream {
    stream: StreamHandle,
    ancestors: Vec<StreamHandle>,
}

#[derive(Clone, Copy)]
struct ExistingTurn {
    id: TurnId,
    next_seq: u64,
    sealed: bool,
}

fn parse_roost_space_session(name: &str, prefix: &str) -> Option<String> {
    let (length, rest) = name.split_once(':')?;
    let len: usize = length.parse().ok()?;
    if rest.as_bytes().get(len) != Some(&b':') {
        return None;
    }
    let session = rest.get(..len)?.strip_prefix(prefix)?;
    (!session.is_empty() && !session.contains(':')).then(|| session.to_string())
}

impl OldRoost {
    fn open(database: &Path, scratch: &Path, workspace: &WorkspaceId) -> PortResult<Option<Self>> {
        if !database.exists() {
            return Ok(None);
        }
        let source = open_read_only(database)?;
        let prefix = format!("{}:sh:", workspace.0);
        // Spaces are named `<length of the stream id>:<stream id>:<table>`.
        let sessions: BTreeSet<String> = source
            .prepare("SELECT name FROM roost_spaces")
            .and_then(|mut rows| {
                rows.query_map([], |row| row.get::<_, String>(0))?
                    .collect::<Result<Vec<_>, _>>()
            })
            .map_err(failed)?
            .iter()
            .filter_map(|name| parse_roost_space_session(name, &prefix))
            .collect();
        if sessions.is_empty() {
            return Ok(None);
        }
        let copy = TempCopy(scratch.join("node-roost-import.sqlite3"));
        remove_database(&copy.0);
        source
            .execute("VACUUM INTO ?1", [copy.0.to_string_lossy()])
            .map_err(failed)?;
        // Read `retain_outbox` through Roost's own storage layer so packed KV encoding stays internal.
        let storage = Arc::new(SqliteStorage::open(&copy.0).map_err(failed)?);
        let options = StoreOptions {
            retain_outbox: retains_outbox(&storage)?,
            ..StoreOptions::default()
        };
        let store = Store::open_with_options(
            storage,
            Arc::new(|_: &str, _: &OwnerId| true),
            Arc::new(SystemClock),
            4,
            options,
        )
        .map_err(failed)?;
        Ok(Some(Self {
            store,
            sessions: sessions.into_iter().collect(),
            _copy: copy,
        }))
    }

    /// Follows a conversation rewritten as a whole to its active stream, returning retired
    /// ancestor streams alongside it. Every activation turn must be sealed and verified.
    fn active_stream(&self, root: &str) -> PortResult<ActiveStream> {
        let mut current = root.to_string();
        let mut seen = BTreeSet::new();
        let mut ancestors = Vec::new();
        let next_prefix = format!("{root}:generation:");
        loop {
            if !seen.insert(current.clone()) {
                return Err(failed("the rewritten conversation has a generation cycle"));
            }
            let stream = self.store.stream(&current).map_err(failed)?;
            let next_key = IndexKey {
                table: "lody_history_generation_v1".into(),
                key: b"next".to_vec(),
            };
            let pointer = stream.read_index(&[next_key]).map_err(failed)?.remove(0);
            let Some(pointer) = pointer else {
                return Ok(ActiveStream { stream, ancestors });
            };
            let turn_id = TurnId::from_slice(&pointer).map_err(failed)?;
            let loro_roost::TurnReadResult::Found(turn) =
                stream.read_turn(turn_id).map_err(failed)?
            else {
                return Err(failed("the rewritten conversation is incomplete"));
            };
            if turn.sealed.is_none() || !turn.body_verified || !turn.hash_verified {
                return Err(failed(
                    "the rewritten conversation activation is unverified",
                ));
            }
            if turn.content["version"].as_u64() != Some(1)
                || turn.content["previous"].as_str() != Some(current.as_str())
            {
                return Err(failed("the rewritten conversation activation is invalid"));
            }
            let Some(next) = turn.content["next"]
                .as_str()
                .filter(|next| next.starts_with(&next_prefix))
            else {
                return Err(failed("the rewritten conversation cannot be found"));
            };
            ancestors.push(stream);
            current = next.to_string();
        }
    }
}

/// A store must be opened with the setting it was created with.
fn retains_outbox(storage: &Arc<SqliteStorage>) -> PortResult<bool> {
    let mut retain = StoreOptions::default().retain_outbox;
    storage
        .transact(false, &mut |tx| {
            match tx.get("roost_store_config", b"retain_outbox")? {
                Some(value) if value == [0] => retain = false,
                Some(value) if value == [1] => retain = true,
                Some(_) => {
                    return Err(loro_roost::Error::Storage(
                        "corrupt outbox retention configuration".into(),
                    ));
                }
                None => {}
            }
            Ok(())
        })
        .map_err(failed)?;
    Ok(retain)
}

fn remove_database(path: &Path) {
    for suffix in ["", "-wal", "-shm"] {
        let mut file = path.as_os_str().to_owned();
        file.push(suffix);
        match fs::remove_file(&file) {
            Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                lody_telemetry::tracing::warn!(error = %err, "temporary copy was not deleted");
            }
            _ => {}
        }
    }
}

fn write_progress(path: &Path, progress: &BTreeMap<String, String>) -> PortResult<()> {
    let bytes = serde_json::to_vec(progress).map_err(failed)?;
    let temp = path.with_extension("json.tmp");
    fs::write(&temp, bytes).map_err(failed)?;
    fs::rename(&temp, path).map_err(failed)
}

fn code_collab_session_id<'a>(workspace: &WorkspaceId, flock_doc_id: &'a str) -> Option<&'a str> {
    let mut parts = flock_doc_id.split(':');
    let ws = parts.next()?;
    let seg = parts.next()?;
    let sid = parts.next()?;
    (parts.next().is_none() && ws == workspace.0 && !sid.is_empty() && matches!(seg, "fi" | "fis"))
        .then_some(sid)
}

fn is_meta_deleted(meta: Option<&mut Flock>, table: &str, id: &str) -> bool {
    meta.is_some_and(|flock| {
        flock.get(vec![
            Value::String(table.to_string()),
            Value::String(id.to_string()),
        ]) == Some(Value::Bool(false))
    })
}

/// Node needs an explicit backend to display the standalone actor's Roost turns.
/// In Rust that field also selects the Loro runner. Re-importing this read hint
/// must not silently change who executes the next chat, cancel or steer.
/// A new Node session, an explicitly set backend, or an ownership change is not
/// such a round trip. Only the matching installation's standalone row is pinned.
fn preserve_standalone_actor(
    bundle: &mut ExportBundle,
    existing: &mut Flock,
    incoming: &mut Flock,
    machine: &str,
) -> PortResult<()> {
    let mut hints = Vec::new();
    for (key, record) in &bundle.entries {
        if record
            .m
            .as_ref()
            .and_then(|m| m.get("lodyLocalHistoryHint"))
            != Some(&Value::Bool(true))
            || record.d.as_ref().and_then(Value::as_str) != Some("roost")
        {
            continue;
        }
        let parts: Vec<Value> = serde_json::from_str(key).map_err(failed)?;
        let [table, Value::String(room), field] = parts.as_slice() else {
            continue;
        };
        let Some(sid) = room.strip_prefix("session-") else {
            continue;
        };
        if table != "m"
            || field != "historyBackend"
            || sid.is_empty()
            || flock_meta_field_value(existing, room, "historyBackend").is_some()
        {
            continue;
        }
        let same_session = |meta: &mut Flock| {
            meta.get(vec![json!("e"), json!(room)]) == Some(Value::Bool(true))
                && flock_meta_field_str(meta, room, "id").as_deref() == Some(sid)
                && flock_meta_field_str(meta, room, "machineId").as_deref() == Some(machine)
        };
        if same_session(existing)
            && same_session(incoming)
            && let Some(owner) = flock_meta_field_str(existing, room, "userId")
            && owner.starts_with("local:")
            && flock_meta_field_str(incoming, room, "userId") == Some(owner)
        {
            hints.push(key.clone());
        }
    }
    for key in hints {
        bundle.entries.remove(&key);
    }
    Ok(())
}

fn filter_meta_bundle(
    bundle: ExportBundle,
    failed_meta_ids: &BTreeSet<String>,
    roost_open_failed: bool,
    imported_docs: &BTreeSet<String>,
    mut effective_meta: Option<&mut Flock>,
) -> PortResult<ExportBundle> {
    if failed_meta_ids.is_empty() && !roost_open_failed {
        return Ok(bundle);
    }
    let mut entries = BTreeMap::new();
    for (encoded, record) in bundle.entries {
        let key: Vec<Value> = serde_json::from_str(&encoded).map_err(failed)?;
        let withhold = meta_row_doc_id(&key).is_some_and(|doc_id| {
            if failed_meta_ids.contains(doc_id) {
                return true;
            }
            roost_open_failed
                && doc_id.starts_with("session-")
                && !is_meta_deleted(effective_meta.as_deref_mut(), "e", doc_id)
                && (!imported_docs.contains(doc_id)
                    || effective_meta.as_deref_mut().is_some_and(|meta| {
                        flock_meta_field_str(meta, doc_id, "historyBackend").as_deref()
                            == Some("roost")
                    }))
        });
        if !withhold {
            entries.insert(encoded, record);
        }
    }
    Ok(ExportBundle {
        version: bundle.version,
        entries,
    })
}

fn parse_existing_turn(item: &Value) -> PortResult<ExistingTurn> {
    let status = item.get("status").and_then(Value::as_str);
    let Some(header) = item.get("header").filter(|h| h.is_object()) else {
        return Err(failed(format!(
            "cannot inspect existing conversation turn ({})",
            status.unwrap_or("missing header")
        )));
    };
    let raw_id = header
        .get("turn_id")
        .and_then(Value::as_str)
        .ok_or_else(|| failed("existing conversation turn is missing turn_id"))?;
    let id_bytes = hex::decode(raw_id).map_err(failed)?;
    let id = TurnId::from_slice(&id_bytes).map_err(failed)?;
    let next_seq = header
        .get("next_seq")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_str().and_then(|s| s.parse::<u64>().ok()))
        })
        .ok_or_else(|| failed("existing conversation turn is missing next_seq"))?;
    let sealed = header
        .get("sealed")
        .and_then(Value::as_bool)
        .ok_or_else(|| failed("existing conversation turn is missing sealed"))?;
    Ok(ExistingTurn {
        id,
        next_seq,
        sealed,
    })
}

fn load_node_flock(peer_id: &str, blobs: Vec<Vec<u8>>) -> PortResult<Option<Flock>> {
    if blobs.is_empty() {
        return Ok(None);
    }
    let mut flock = Flock::create(FormatConfig::v1(), peer_id).map_err(failed)?;
    for blob in blobs {
        if blob.starts_with(b"FLK2") || blob.starts_with(b"FLOK") {
            flock.import_file(blob.into()).map_err(failed)?;
        } else {
            let bundle: ExportBundle = serde_json::from_slice(&blob).map_err(failed)?;
            flock.import_json(bundle).map_err(failed)?;
        }
    }
    Ok(Some(flock))
}

fn read_meta_blobs(db: &Connection) -> PortResult<Vec<Vec<u8>>> {
    db.prepare(
        "SELECT snapshot FROM (SELECT 0 AS part, id, snapshot FROM meta_snapshot
         UNION ALL SELECT 1, id, update_data FROM meta_updates) ORDER BY part, id",
    )
    .and_then(|mut rows| {
        rows.query_map([], |row| row.get::<_, Vec<u8>>(0))?
            .collect::<Result<Vec<_>, _>>()
    })
    .map_err(failed)
}

impl LoroEngineHub {
    /// Imports what changed in the old databases since the last start. A room that cannot be
    /// read is reported and tried again at the next start; the others are imported.
    pub(crate) fn import_node_workspaces(&self, data_dir: &Path) {
        let root = data_dir.join("loro");
        let progress_path = root.join(PROGRESS_FILE);
        let mut progress: BTreeMap<String, String> = fs::read(&progress_path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let Ok(folders) = fs::read_dir(data_dir.join("loro-repo")) else {
            return;
        };
        for folder in folders.flatten() {
            let database = folder.path().join("repo.sqlite3");
            let workspace = WorkspaceId(folder.file_name().to_string_lossy().into_owned());
            // An attached folder owns its own storage. Never seed it from an
            // old data-directory replica carrying the same workspace ID.
            if !is_local_workspace_id(&workspace.0)
                || self.directory(&workspace).is_some()
                || !folder.file_type().is_ok_and(|kind| kind.is_dir())
                || !database.symlink_metadata().is_ok_and(|meta| meta.is_file())
            {
                continue;
            }
            let roost = data_dir.join(ROOST_FILE);
            let version = format!("{} {}", version_of(&database), version_of(&roost));
            if progress.get(&workspace.0) == Some(&version) {
                continue;
            }
            let result = self
                .import_node_workspace(&workspace, &database, &roost, &root)
                .and_then(|()| {
                    progress.insert(workspace.0.clone(), version);
                    write_progress(&progress_path, &progress)
                });
            if let Err(err) = result {
                lody_telemetry::tracing::error!(
                    workspace_id = %workspace.0,
                    error = %err,
                    "conversations of the previous version could not all be imported"
                );
            }
        }
    }

    fn import_node_workspace(
        &self,
        workspace: &WorkspaceId,
        database: &Path,
        roost: &Path,
        scratch: &Path,
    ) -> PortResult<()> {
        let source = open_read_only(database)?;
        let peer = &self.machine_id().0;
        let mut effective_meta = if self.has_namespace_loaded_or_on_disk(workspace) {
            self.export_raw_bytes_if_exists(workspace, &RoomKey::meta(), true)?
                .map(|bytes| open_flock_from_bytes(Some(&bytes), peer))
                .transpose()?
        } else {
            None
        };
        let source_meta = read_meta_blobs(&source)
            .and_then(|blobs| load_node_flock(peer, blobs))
            .and_then(|source| {
                let Some(mut source) = source else {
                    return Ok(None);
                };
                let mut bundle = source.export_json(None, None, None);
                if let Some(existing) = effective_meta.as_mut() {
                    preserve_standalone_actor(&mut bundle, existing, &mut source, peer)?;
                    source
                        .import_file(export_flock_file_bytes(existing)?.into())
                        .map_err(failed)?;
                }
                effective_meta = Some(source);
                Ok(Some(bundle))
            });

        let mut failure = None;
        let mut failed_meta_ids = BTreeSet::new();
        let mut imported_docs = BTreeSet::new();
        let mut roost_open_failed = false;
        let mut note = |room: &str, result: PortResult<()>| {
            if let Err(err) = result {
                failure.get_or_insert_with(|| failed(format!("{room}: {err}")));
                return false;
            }
            true
        };
        for id in room_ids(&source, "doc_id", "docs", "doc_updates")? {
            if is_meta_deleted(effective_meta.as_mut(), "e", &id) {
                continue;
            }
            let bytes = read_document(&source, &id);
            if note(
                &id,
                bytes.and_then(|bytes| self.import_node_document(workspace, &id, &bytes)),
            ) {
                imported_docs.insert(id);
            } else {
                failed_meta_ids.insert(id);
            }
        }
        match OldRoost::open(roost, scratch, workspace) {
            Ok(Some(old)) => {
                for session in &old.sessions {
                    let doc_id = format!("session-{session}");
                    if is_meta_deleted(effective_meta.as_mut(), "e", &doc_id) {
                        continue;
                    }
                    if !note(session, self.import_node_roost(workspace, &old, session)) {
                        failed_meta_ids.insert(doc_id);
                    }
                }
            }
            Ok(None) => {}
            Err(err) => {
                roost_open_failed = true;
                note("roost", Err(err));
            }
        }
        for id in room_ids(&source, "flock_doc_id", "flock_docs", "flock_doc_updates")? {
            let deleted_session = code_collab_session_id(workspace, &id).is_some_and(|sid| {
                is_meta_deleted(effective_meta.as_mut(), "e", &format!("session-{sid}"))
            });
            if is_meta_deleted(effective_meta.as_mut(), "ef", &id) || deleted_session {
                continue;
            }
            let blobs = read_blobs(
                &source,
                "flock_doc_id",
                "flock_docs",
                "flock_doc_updates",
                &id,
            );
            if !note(
                &id,
                blobs.and_then(|b| self.import_node_flock(workspace, &RoomKey::flock(&*id), b)),
            ) {
                failed_meta_ids.insert(id.clone());
                if let Some(sid) = code_collab_session_id(workspace, &id) {
                    failed_meta_ids.insert(format!("session-{sid}"));
                }
            }
        }
        // Meta lists the conversations, so it goes last and omits activation rows for failed rooms.
        let meta_result = source_meta.and_then(|bundle| match bundle {
            Some(bundle) => {
                let filtered = filter_meta_bundle(
                    bundle,
                    &failed_meta_ids,
                    roost_open_failed,
                    &imported_docs,
                    effective_meta.as_mut(),
                )?;
                self.apply_flock_bundle(workspace, &RoomKey::meta(), filtered, false)
            }
            None => Ok(()),
        });
        note("meta", meta_result);
        failure.map_or(Ok(()), Err)
    }

    fn import_node_document(
        &self,
        workspace: &WorkspaceId,
        id: &str,
        bytes: &[u8],
    ) -> PortResult<()> {
        let room = RoomKey::doc(id);
        self.ensure_room(workspace, &room, BTreeMap::new())?;
        drop(self.execute(ClientRequest::ImportRoomState {
            namespace: workspace.0.clone(),
            room,
            snapshot_b64: None,
            updates_b64: vec![STANDARD.encode(bytes)],
            enqueue_outbox: false,
            writer: None,
        })?);
        Ok(())
    }

    fn import_node_flock(
        &self,
        workspace: &WorkspaceId,
        room: &RoomKey,
        blobs: Vec<Vec<u8>>,
    ) -> PortResult<()> {
        let Some(mut flock) = load_node_flock(&self.machine_id().0, blobs)? else {
            return Ok(());
        };
        let bundle = flock.export_json(None, None, None);
        self.apply_flock_bundle(workspace, room, bundle, false)
    }

    // Compare each page with the original frames, including conflicted/resealed turns
    // that happen to have the same ID and length. Never collect a transcript here.
    fn stream_covers_turn(
        &self,
        workspace: &WorkspaceId,
        room: &RoomKey,
        stream: &StreamHandle,
        turn: ExistingTurn,
    ) -> PortResult<bool> {
        let TurnHeaderResult::Found(header) = stream.read_turn_header(turn.id).map_err(failed)?
        else {
            return Ok(false);
        };
        if header.next_seq < turn.next_seq || (turn.sealed && header.sealed.is_none()) {
            return Ok(false);
        }
        let mut from = 0;
        while from < turn.next_seq {
            let limit = (turn.next_seq - from).min(ROOST_PAGE_UPDATES) as usize;
            let RpcResult::DocSnapshot { value, .. } = self
                .engine()
                .execute(ClientRequest::RoostRead {
                    namespace: workspace.0.clone(),
                    room: room.clone(),
                    query: RoostQuery::ExportUpdates {
                        turn_id: hex::encode(turn.id.as_bytes()),
                        from: from.to_string(),
                        limit,
                    },
                })
                .map_err(map_v2_err)?
            else {
                return Err(failed("unexpected Roost update reply"));
            };
            let decoded = wire_to_value(&value)?;
            let batch = decoded.get("data").unwrap_or(&decoded)["batch_b64"]
                .as_str()
                .ok_or_else(|| failed("malformed Roost update reply"))?;
            let original = stream
                .export_updates(turn.id, from, limit)
                .map_err(failed)?;
            if original.0 != STANDARD.decode(batch).map_err(failed)? {
                return Ok(false);
            }
            from += limit as u64;
        }
        Ok(true)
    }

    /// Node keeps immutable retired generations, Rust materializes only the active
    /// stream. Replace a stale copy only if every frame can be recovered from Node.
    /// Losing the progress file or crashing during the import will replay the source.
    fn reconcile_rotated_roost_room(
        &self,
        workspace: &WorkspaceId,
        room: &RoomKey,
        active: &ActiveStream,
    ) -> PortResult<()> {
        if active.ancestors.is_empty() || !self.has_namespace_loaded_or_on_disk(workspace) {
            return Ok(());
        }
        let mut before = None;
        let mut stale = false;
        let mut diverged = false;
        loop {
            let value = match self.engine().execute(ClientRequest::RoostRead {
                namespace: workspace.0.clone(),
                room: room.clone(),
                query: RoostQuery::Headers {
                    before: before.clone(),
                    after: None,
                    limit: ROOST_PAGE_TURNS,
                },
            }) {
                Ok(RpcResult::DocSnapshot { value, .. }) => value,
                Ok(_) => return Err(failed("unexpected Roost headers reply")),
                Err(RepoError::RoomNotFound(_)) => return Ok(()),
                Err(err) => return Err(map_v2_err(err)),
            };
            let decoded = wire_to_value(&value)?;
            let headers = decoded.get("data").unwrap_or(&decoded)["headers"]
                .as_array()
                .ok_or_else(|| failed("malformed Roost headers reply"))?;
            let previous = before.clone();
            for item in headers {
                let turn = parse_existing_turn(item)?;
                before = Some(hex::encode(turn.id.as_bytes()));
                if self.stream_covers_turn(workspace, room, &active.stream, turn)? {
                    continue;
                }
                let mut retired = false;
                for ancestor in &active.ancestors {
                    if self.stream_covers_turn(workspace, room, ancestor, turn)? {
                        retired = true;
                        break;
                    }
                }
                stale |= retired;
                diverged |= !retired;
                if stale && diverged {
                    return Err(failed(
                        "local turns diverged from the replaced Node history",
                    ));
                }
            }
            if headers.len() < ROOST_PAGE_TURNS {
                break;
            }
            if previous == before {
                return Err(failed("Roost headers cursor did not advance"));
            }
        }
        if stale {
            self.delete_room(workspace, room)?;
        }
        Ok(())
    }

    fn import_node_roost(
        &self,
        workspace: &WorkspaceId,
        old: &OldRoost,
        session: &str,
    ) -> PortResult<()> {
        let room = RoomKey::new(
            loro_repo_engine::RoomKind::RoostStream,
            format!("{}:sh:{session}", workspace.0),
        );
        let active = old.active_stream(&room.id)?;
        self.reconcile_rotated_roost_room(workspace, &room, &active)?;
        self.ensure_room(workspace, &room, BTreeMap::new())?;
        let mut after = None;
        loop {
            let page = active
                .stream
                .turn_headers_after(after, ROOST_PAGE_TURNS)
                .map_err(failed)?;
            let Some(last) = page.last() else {
                return Ok(());
            };
            after = Some(match last {
                TurnHeaderResult::Found(header) => header.id,
                TurnHeaderResult::NotFound(id) | TurnHeaderResult::Incomplete { id, .. } => *id,
            });
            for turn in page {
                let (TurnHeaderResult::Found(header)
                | TurnHeaderResult::Incomplete {
                    prefix: Some(header),
                    ..
                }) = turn
                else {
                    continue;
                };
                let mut from = 0;
                while from < header.next_seq {
                    let updates = active
                        .stream
                        .export_updates(header.id, from, ROOST_PAGE_UPDATES as usize)
                        .map_err(failed)?;
                    drop(self.execute(ClientRequest::ImportRoomState {
                        namespace: workspace.0.clone(),
                        room: room.clone(),
                        snapshot_b64: None,
                        updates_b64: vec![STANDARD.encode(&updates.0)],
                        enqueue_outbox: false,
                        writer: None,
                    })?);
                    from += ROOST_PAGE_UPDATES;
                }
            }
        }
    }
}

fn room_ids(db: &Connection, key: &str, rooms: &str, updates: &str) -> PortResult<Vec<String>> {
    db.prepare(&format!(
        "SELECT {key} FROM {rooms} UNION SELECT {key} FROM {updates}"
    ))
    .and_then(|mut rows| {
        rows.query_map([], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()
    })
    .map_err(failed)
}

/// The snapshot of a room, if there is one, and the updates since then.
fn read_blobs(
    db: &Connection,
    key: &str,
    rooms: &str,
    updates: &str,
    id: &str,
) -> PortResult<Vec<Vec<u8>>> {
    db.prepare_cached(&format!(
        "SELECT bytes FROM (SELECT 0 AS part, 0 AS id, snapshot AS bytes FROM {rooms} WHERE {key} = ?1
         UNION ALL SELECT 1, id, update_data FROM {updates} WHERE {key} = ?1) ORDER BY part, id"
    ))
    .and_then(|mut rows| {
        rows.query_map([id], |row| row.get::<_, Vec<u8>>(0))?
            .collect::<Result<Vec<_>, _>>()
    })
    .map_err(failed)
}

fn read_document(db: &Connection, id: &str) -> PortResult<Vec<u8>> {
    let mut blobs = read_blobs(db, "doc_id", "docs", "doc_updates", id)?;
    // A successful import may still be waiting for dependencies. A snapshot
    // omits pending updates, so publishing it would silently certify a partial room.
    let doc = LoroDoc::new();
    let status = doc.import_batch(&blobs).map_err(failed)?;
    if status.pending.is_some() {
        return Err(failed("incomplete Node document"));
    }
    if blobs.len() == 1 {
        return Ok(blobs.remove(0));
    }
    doc.export(loro::ExportMode::Snapshot).map_err(failed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::MachineId;
    use loro::ExportMode;
    use loro_repo_engine::RoomKind;
    use loro_repo_types::RemoteConfig;
    use loro_roost::{Identity, IndexEntry};
    use tempfile::TempDir;

    const NODE_REPO_DDL: &str = "
        CREATE TABLE docs (
            doc_id TEXT PRIMARY KEY,
            snapshot BLOB NOT NULL,
            updated_at INTEGER NOT NULL,
            snapshot_digest TEXT
        );
        CREATE TABLE doc_updates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            doc_id TEXT NOT NULL,
            update_data BLOB NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE flock_docs (
            flock_doc_id TEXT PRIMARY KEY,
            snapshot BLOB NOT NULL,
            updated_at INTEGER NOT NULL,
            snapshot_digest TEXT
        );
        CREATE TABLE flock_doc_updates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            flock_doc_id TEXT NOT NULL,
            update_data BLOB NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE meta_snapshot (
            id INTEGER PRIMARY KEY,
            snapshot BLOB NOT NULL,
            updated_at INTEGER NOT NULL,
            snapshot_digest TEXT
        );
        CREATE TABLE meta_updates (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            update_data BLOB NOT NULL,
            created_at INTEGER NOT NULL
        );
    ";

    fn open_node_repo(data_dir: &Path, ws: &WorkspaceId) -> (PathBuf, Connection) {
        let path = data_dir.join("loro-repo").join(&ws.0).join("repo.sqlite3");
        fs::create_dir_all(path.parent().expect("repo parent")).expect("mkdir repo");
        let conn = Connection::open(&path).expect("create repo.sqlite3");
        conn.execute_batch(NODE_REPO_DDL).expect("init repo ddl");
        (path, conn)
    }

    fn doc_snapshot(title: &str) -> Vec<u8> {
        let doc = LoroDoc::new();
        doc.get_map("meta").insert("title", title).expect("title");
        doc.commit();
        doc.export(ExportMode::Snapshot).expect("snapshot")
    }

    fn doc_snapshot_and_update(title: &str, note: &str) -> (Vec<u8>, Vec<u8>) {
        let doc = LoroDoc::new();
        let meta = doc.get_map("meta");
        meta.insert("title", title).expect("title");
        doc.commit();
        let snap = doc.export(ExportMode::Snapshot).expect("snapshot");
        let before = doc.oplog_vv();
        meta.insert("note", note).expect("note");
        doc.commit();
        let upd = doc.export(ExportMode::updates(&before)).expect("update");
        (snap, upd)
    }

    fn flock_bytes(entries: &[(&[&str], Value)], ts: i64, as_json: bool) -> Vec<u8> {
        let mut flock = Flock::create(FormatConfig::v1(), "node-peer").expect("flock");
        for (key, value) in entries {
            let key = key
                .iter()
                .map(|part| Value::String((*part).into()))
                .collect();
            flock.put(key, value.clone(), Some(ts)).expect("flock put");
        }
        if as_json {
            serde_json::to_vec(&flock.export_json(None, None, None)).expect("export json")
        } else {
            export_flock_file_bytes(&mut flock).expect("export flock")
        }
    }

    fn write_roost_turn(store: &Store, stream_id: &str, content: Value, seal: bool) -> TurnId {
        let stream = store.stream(stream_id).expect("open stream");
        let writer = stream.writer(Identity::generate()).expect("writer");
        let commit = writer.create(Vec::new(), content).expect("create turn");
        let turn_id = commit.updates[0].turn_id;
        if seal {
            writer.seal(turn_id, 1).expect("seal turn");
        }
        turn_id
    }

    fn set_roost_next_pointer(store: &Store, stream_id: &str, turn_id: TurnId) {
        let stream = store.stream(stream_id).expect("open stream");
        let wrote = stream
            .compare_and_write_index(
                &[IndexEntry {
                    table: "lody_history_generation_v1".into(),
                    key: b"next".to_vec(),
                    value: None,
                }],
                &[IndexEntry {
                    table: "lody_history_generation_v1".into(),
                    key: b"next".to_vec(),
                    value: Some(turn_id.as_bytes().to_vec()),
                }],
            )
            .expect("write generation pointer");
        assert!(wrote, "expected generation pointer CAS to succeed");
    }

    /// SQLite `OPEN_READ_ONLY` on a WAL DB may create an empty 0-byte `-wal` sidecar without
    /// changing any database page or WAL frame; normalize absent and 0-byte `-wal` as equal.
    fn logical_db_bytes(path: &Path) -> (Option<Vec<u8>>, Option<Vec<u8>>) {
        let mut wal = path.as_os_str().to_owned();
        wal.push("-wal");
        (
            fs::read(path).ok(),
            fs::read(Path::new(&wal))
                .ok()
                .filter(|bytes| !bytes.is_empty()),
        )
    }

    fn assert_no_temp_roost_copy(data_dir: &Path) {
        let base = data_dir.join("loro").join("node-roost-import.sqlite3");
        for suffix in ["", "-wal", "-shm"] {
            let mut path = base.as_os_str().to_owned();
            path.push(suffix);
            assert!(
                !Path::new(&path).exists(),
                "temporary roost copy leaked: {}",
                Path::new(&path).display()
            );
        }
    }

    fn read_progress(data_dir: &Path) -> BTreeMap<String, String> {
        let path = data_dir.join("loro").join(PROGRESS_FILE);
        fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default()
    }

    fn read_doc_json(hub: &LoroEngineHub, ws: &WorkspaceId, id: &str) -> Value {
        let bytes = hub
            .export_raw_bytes_if_exists(ws, &RoomKey::doc(id), false)
            .expect("export doc")
            .expect("doc exists");
        let doc = LoroDoc::new();
        doc.import(&bytes).expect("import doc");
        loro_to_json(&doc.get_deep_value())
    }

    fn roost_room_exists(hub: &LoroEngineHub, ws: &WorkspaceId, session: &str) -> bool {
        let room = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{session}", ws.0));
        hub.engine()
            .execute(ClientRequest::RoostRead {
                namespace: ws.0.clone(),
                room,
                query: RoostQuery::Headers {
                    before: None,
                    after: None,
                    limit: 1,
                },
            })
            .is_ok()
    }

    fn read_roost_contents(hub: &LoroEngineHub, ws: &WorkspaceId, session: &str) -> Vec<Value> {
        let room = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{session}", ws.0));
        let RpcResult::DocSnapshot { value, .. } = hub
            .engine()
            .execute(ClientRequest::RoostRead {
                namespace: ws.0.clone(),
                room: room.clone(),
                query: RoostQuery::Headers {
                    before: None,
                    after: None,
                    limit: 100,
                },
            })
            .expect("read roost headers")
        else {
            panic!("expected DocSnapshot");
        };
        let decoded = wire_to_value(&value).expect("decode headers");
        let data = decoded.get("data").unwrap_or(&decoded);
        let turn_ids: Vec<String> = data["headers"]
            .as_array()
            .expect("headers array")
            .iter()
            .filter_map(|item| item.pointer("/header/turn_id").and_then(Value::as_str))
            .map(ToOwned::to_owned)
            .collect();
        if turn_ids.is_empty() {
            return Vec::new();
        }
        let RpcResult::DocSnapshot { value, .. } = hub
            .engine()
            .execute(ClientRequest::RoostRead {
                namespace: ws.0.clone(),
                room,
                query: RoostQuery::Turns { turn_ids },
            })
            .expect("read roost turns")
        else {
            panic!("expected DocSnapshot");
        };
        let decoded = wire_to_value(&value).expect("decode turns");
        let data = decoded.get("data").unwrap_or(&decoded);
        data["turns"]
            .as_array()
            .expect("turns array")
            .iter()
            .map(|item| {
                let raw = item
                    .pointer("/turn/content_json")
                    .and_then(Value::as_str)
                    .expect("content_json");
                serde_json::from_str::<Value>(raw).expect("parse turn content")
            })
            .collect()
    }

    fn turn_ids_set(contents: Vec<Value>) -> BTreeSet<String> {
        contents
            .into_iter()
            .map(|item| item["id"].as_str().expect("turn id string").to_string())
            .collect()
    }

    fn append_rust_roost_turn(
        hub: &LoroEngineHub,
        ws: &WorkspaceId,
        session: &str,
        content: Value,
    ) {
        let room = RoomKey::new(RoomKind::RoostStream, format!("{}:sh:{session}", ws.0));
        hub.ensure_room(ws, &room, BTreeMap::new())
            .expect("ensure roost room");
        let result = hub
            .execute(ClientRequest::RoostCreateTurn {
                namespace: ws.0.clone(),
                room,
                owner_b64: hub.roost_owner_b64().to_string(),
                create_key_b64: None,
                content: crate::hub::value_to_wire(&content).expect("wire content"),
                writer: None,
            })
            .expect("create rust turn");
        assert!(matches!(result, RpcResult::RoostTurn { .. }));
    }

    fn outbox_row_count(data_dir: &Path, ws: &WorkspaceId) -> i64 {
        let db_path = data_dir
            .join("loro")
            .join("namespaces")
            .join(format!("ns_{}.sqlite3", hex::encode(ws.0.as_bytes())));
        let conn = Connection::open_with_flags(db_path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .expect("open namespace db ro");
        conn.query_row("SELECT COUNT(*) FROM v2_sync_outbox", [], |row| row.get(0))
            .expect("count outbox")
    }

    #[test]
    fn import_preserves_old_dbs_skips_outbox_and_isolates_failures() {
        let dir = TempDir::new().expect("tempdir");
        let data_dir = dir.path();
        let ws = WorkspaceId("lw_node_import".into());
        let (repo_path, repo) = open_node_repo(data_dir, &ws);

        let (doc_snap, doc_upd) = doc_snapshot_and_update("first", "second");
        repo.execute(
            "INSERT INTO docs(doc_id, snapshot, updated_at) VALUES ('session-good', ?1, 1000)",
            [&doc_snap],
        )
        .expect("insert doc");
        repo.execute(
            "INSERT INTO doc_updates(doc_id, update_data, created_at) VALUES ('session-good', ?1, 1100)",
            [&doc_upd],
        )
        .expect("insert doc update");
        repo.execute(
            "INSERT INTO docs(doc_id, snapshot, updated_at) VALUES ('session-bad', ?1, 1000)",
            [b"corrupt-loro-bytes".as_slice()],
        )
        .expect("insert bad doc");

        let fi_good = format!("{}:fi:good", ws.0);
        let fi_bad = format!("{}:fi:bad", ws.0);
        repo.execute(
            "INSERT INTO flock_docs(flock_doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
            rusqlite::params![
                &fi_good,
                flock_bytes(&[(&["f", "a"], json!("v1"))], 1_000, false)
            ],
        )
        .expect("insert flock");
        repo.execute(
            "INSERT INTO flock_doc_updates(flock_doc_id, update_data, created_at) VALUES (?1, ?2, 1100)",
            rusqlite::params![&fi_good, flock_bytes(&[(&["f", "b"], json!("v2"))], 1_100, true)],
        )
        .expect("insert flock update");
        repo.execute(
            "INSERT INTO flock_docs(flock_doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
            rusqlite::params![&fi_bad, b"{not valid flock json".as_slice()],
        )
        .expect("insert bad flock");

        repo.execute(
            "INSERT INTO meta_snapshot(id, snapshot, updated_at) VALUES (1, ?1, 1000)",
            [flock_bytes(
                &[
                    (&["e", "session-good"], json!(true)),
                    (&["e", "session-bad"], json!(true)),
                    (&["e", "session-cycle"], json!(true)),
                    (&["e", "session-unsealed"], json!(true)),
                    (&["ef", &fi_good], json!(true)),
                    (&["ef", &fi_bad], json!(true)),
                ],
                1_000,
                false,
            )],
        )
        .expect("insert meta");
        drop(repo);

        let roost_path = data_dir.join(ROOST_FILE);
        let store = Store::open_sqlite(&roost_path, Arc::new(|_: &str, _: &OwnerId| true))
            .expect("open roost");
        write_roost_turn(
            &store,
            &format!("{}:sh:good", ws.0),
            json!({ "id": "t1", "text": "hello" }),
            true,
        );
        let root_cycle = format!("{}:sh:cycle", ws.0);
        let gen_a = format!("{root_cycle}:generation:a");
        let act_root = write_roost_turn(
            &store,
            &root_cycle,
            json!({ "version": 1, "previous": root_cycle, "next": gen_a }),
            true,
        );
        set_roost_next_pointer(&store, &root_cycle, act_root);
        let act_self = write_roost_turn(
            &store,
            &gen_a,
            json!({ "version": 1, "previous": gen_a, "next": gen_a }),
            true,
        );
        set_roost_next_pointer(&store, &gen_a, act_self);

        let root_unsealed = format!("{}:sh:unsealed", ws.0);
        let gen_u = format!("{root_unsealed}:generation:u");
        write_roost_turn(&store, &gen_u, json!({ "id": "u1", "text": "skip" }), true);
        let unsealed_act = write_roost_turn(
            &store,
            &root_unsealed,
            json!({ "version": 1, "previous": root_unsealed, "next": gen_u }),
            false,
        );
        set_roost_next_pointer(&store, &root_unsealed, unsealed_act);
        drop(store);

        // Malformed length prefix: byte index 20 of `lw_node_import:sh:s123:turns` is '2', not ':'.
        let conn = Connection::open(&roost_path).expect("reopen roost sqlite");
        conn.execute(
            "INSERT INTO roost_spaces(id, name) VALUES (999, ?1)",
            [format!("20:{}:sh:s123:turns", ws.0)],
        )
        .expect("insert malformed space");
        drop(conn);

        let repo_before = logical_db_bytes(&repo_path);
        let roost_before = logical_db_bytes(&roost_path);

        let hub =
            LoroEngineHub::open_dir(data_dir, MachineId("m-node-import".into())).expect("open hub");
        assert_eq!(logical_db_bytes(&repo_path), repo_before);
        assert_eq!(logical_db_bytes(&roost_path), roost_before);
        assert_no_temp_roost_copy(data_dir);
        assert!(
            !read_progress(data_dir).contains_key(&ws.0),
            "partial failures must keep the workspace retryable"
        );

        let doc = read_doc_json(&hub, &ws, "session-good");
        assert_eq!(doc.pointer("/meta/title"), Some(&json!("first")));
        assert_eq!(doc.pointer("/meta/note"), Some(&json!("second")));
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::flock(&fi_good), &["f", "a"])
                .expect("flock a"),
            Some(json!("v1"))
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::flock(&fi_good), &["f", "b"])
                .expect("flock b"),
            Some(json!("v2"))
        );
        assert_eq!(
            read_roost_contents(&hub, &ws, "good"),
            vec![json!({ "id": "t1", "text": "hello" })]
        );
        assert!(!roost_room_exists(&hub, &ws, "cycle"));
        assert!(!roost_room_exists(&hub, &ws, "unsealed"));
        assert!(!roost_room_exists(&hub, &ws, "s1"));

        // Healthy activation rows publish; failed rooms must not publish activation fields.
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "session-good"])
                .expect("good meta"),
            Some(json!(true))
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["ef", &fi_good])
                .expect("good flock meta"),
            Some(json!(true))
        );
        for failed_id in ["session-bad", "session-cycle", "session-unsealed"] {
            assert_eq!(
                hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", failed_id])
                    .expect("failed meta withheld"),
                None,
                "failed room {failed_id} must not publish activation in Meta"
            );
        }
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["ef", &fi_bad])
                .expect("failed flock meta withheld"),
            None
        );

        hub.execute(ClientRequest::ConfigureRemote {
            namespace: ws.0.clone(),
            remote: RemoteConfig {
                remote_id: "r_test".into(),
                base_url: "https://streams.invalid".into(),
                encrypted: false,
                bucket: None,
                space: None,
                snapshot_zstd: false,
                paused: true,
                auth_token: None,
                routes: Vec::new(),
                shard_urls: None,
                aad_domain: None,
            },
        })
        .expect("configure remote");
        hub.import_node_document(&ws, "session-new-doc", &doc_snapshot("new-doc"))
            .expect("import new doc with remote");
        hub.import_node_flock(
            &ws,
            &RoomKey::flock(format!("{}:fi:new-flock", ws.0)),
            vec![flock_bytes(&[(&["f", "n"], json!("vn"))], 1_200, false)],
        )
        .expect("import new flock with remote");
        assert_eq!(outbox_row_count(data_dir, &ws), 0);
    }

    #[test]
    fn stale_node_data_does_not_seed_a_registered_workspace_folder() {
        let dir = TempDir::new().expect("installation");
        let folder = TempDir::new().expect("external workspace");
        let ws = WorkspaceId("lw_folder".into());
        let open =
            || LoroEngineHub::open_dir(dir.path(), MachineId("local-reader".into())).expect("open");
        let hub = open();
        hub.create(&ws, folder.path(), "Notes")
            .expect("register folder");
        drop(hub);

        let (_, repo) = open_node_repo(dir.path(), &ws);
        repo.execute(
            "INSERT INTO docs(doc_id, snapshot, updated_at) VALUES ('session-stale', ?1, 1)",
            [doc_snapshot("from stale replica")],
        )
        .expect("old data directory");
        drop(repo);
        let hub = open();
        assert_eq!(hub.directory(&ws).as_deref(), Some(folder.path()));
        assert!(
            hub.export_raw_bytes_if_exists(&ws, &RoomKey::doc("session-stale"), false)
                .expect("probe folder")
                .is_none()
        );
        assert!(!read_progress(dir.path()).contains_key(&ws.0));
    }

    #[test]
    fn missing_node_dependencies_withhold_only_that_session_until_repaired() {
        let dir = TempDir::new().expect("data dir");
        let ws = WorkspaceId("lw_pending".into());
        let (_, repo) = open_node_repo(dir.path(), &ws);
        let (base, delta) = doc_snapshot_and_update("restored", "waiting");
        repo.execute(
            "INSERT INTO doc_updates(doc_id, update_data, created_at) VALUES ('session-pending', ?1, 1)",
            [delta],
        ).expect("update without base");
        repo.execute(
            "INSERT INTO docs(doc_id, snapshot, updated_at) VALUES ('session-ok', ?1, 1)",
            [doc_snapshot("independent")],
        )
        .expect("complete sibling");
        repo.execute(
            "INSERT INTO meta_snapshot(id, snapshot, updated_at) VALUES (1, ?1, 1)",
            [flock_bytes(
                &[
                    (&["e", "session-pending"], json!(true)),
                    (&["e", "session-ok"], json!(true)),
                ],
                1000,
                false,
            )],
        )
        .expect("meta");
        let open =
            || LoroEngineHub::open_dir(dir.path(), MachineId("local-reader".into())).expect("open");
        let hub = open();
        assert_eq!(
            read_doc_json(&hub, &ws, "session-ok")["meta"]["title"],
            "independent"
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "session-pending"])
                .expect("meta"),
            None
        );
        assert!(!read_progress(dir.path()).contains_key(&ws.0));
        drop(hub);
        repo.execute(
            "INSERT INTO docs(doc_id, snapshot, updated_at) VALUES ('session-pending', ?1, 2)",
            [base],
        )
        .expect("supply missing dependency");
        drop(repo);
        let hub = open();
        let body = read_doc_json(&hub, &ws, "session-pending");
        assert_eq!(body["meta"]["title"], "restored");
        assert_eq!(body["meta"]["note"], "waiting");
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "session-pending"])
                .expect("meta"),
            Some(json!(true))
        );
        assert!(read_progress(dir.path()).contains_key(&ws.0));
    }

    #[test]
    fn reentry_does_not_resurrect_deleted_sessions_or_drained_queue() {
        let dir = TempDir::new().expect("tempdir");
        let data_dir = dir.path();
        let ws = WorkspaceId("lw_node_reentry".into());
        let (_repo_path, repo) = open_node_repo(data_dir, &ws);

        for (id, title) in [
            ("session-live", "live"),
            ("session-del", "deleted"),
            ("session-node-del", "node-deleted"),
        ] {
            repo.execute(
                "INSERT INTO docs(doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
                rusqlite::params![id, doc_snapshot(title)],
            )
            .expect("insert doc");
        }
        let fi_live = format!("{}:fi:live", ws.0);
        let fi_del = format!("{}:fi:del", ws.0);
        let fi_node_del = format!("{}:fi:node-del", ws.0);
        let sched_id = format!("{}:schedule-registry", ws.0);
        for (id, val) in [
            (
                &fi_live,
                flock_bytes(&[(&["entry"], json!("live"))], 1_000, false),
            ),
            (
                &fi_del,
                flock_bytes(&[(&["entry"], json!("del"))], 1_000, false),
            ),
            (
                &fi_node_del,
                flock_bytes(&[(&["entry"], json!("node-del"))], 1_000, false),
            ),
            (
                &sched_id,
                flock_bytes(
                    &[(&["schedule", "sch1"], json!({ "enabled": true }))],
                    1_000,
                    false,
                ),
            ),
        ] {
            repo.execute(
                "INSERT INTO flock_docs(flock_doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
                rusqlite::params![id, val],
            )
            .expect("insert flock");
        }
        repo.execute(
            "INSERT INTO meta_snapshot(id, snapshot, updated_at) VALUES (1, ?1, 1000)",
            [flock_bytes(
                &[
                    (&["e", "session-live"], json!(true)),
                    (&["m", "session-live", "pendingQueue"], json!(["stale"])),
                    (&["e", "session-del"], json!(true)),
                    (&["e", "session-node-del"], json!(false)),
                    (&["ef", &fi_live], json!(true)),
                    (&["ef", &fi_del], json!(true)),
                    (&["ef", &fi_node_del], json!(true)),
                    (&["ef", &sched_id], json!(true)),
                ],
                1_000,
                false,
            )],
        )
        .expect("insert meta");
        drop(repo);

        let roost_path = data_dir.join(ROOST_FILE);
        let store = Store::open_sqlite(&roost_path, Arc::new(|_: &str, _: &OwnerId| true))
            .expect("open roost");
        for (sid, text) in [("live", "keep"), ("del", "gone"), ("node-del", "never")] {
            write_roost_turn(
                &store,
                &format!("{}:sh:{sid}", ws.0),
                json!({ "id": format!("{sid}-1"), "text": text }),
                true,
            );
        }
        drop(store);

        let hub =
            LoroEngineHub::open_dir(data_dir, MachineId("m-node-reentry".into())).expect("hub");
        assert!(roost_room_exists(&hub, &ws, "live"));
        assert!(roost_room_exists(&hub, &ws, "del"));
        assert!(!roost_room_exists(&hub, &ws, "node-del"));
        assert!(
            hub.export_raw_bytes_if_exists(&ws, &RoomKey::doc("session-node-del"), false)
                .expect("doc check")
                .is_none()
        );
        assert!(
            hub.export_raw_bytes_if_exists(&ws, &RoomKey::flock(&fi_node_del), true)
                .expect("flock check")
                .is_none()
        );

        hub.flock_put(&ws, &RoomKey::meta(), &["e", "session-del"], &json!(false))
            .expect("mark deleted");
        hub.delete_room(&ws, &RoomKey::doc("session-del"))
            .expect("delete doc");
        hub.delete_room(
            &ws,
            &RoomKey::new(RoomKind::RoostStream, format!("{}:sh:del", ws.0)),
        )
        .expect("delete roost");
        hub.delete_room(&ws, &RoomKey::flock(&fi_del))
            .expect("delete flock");
        hub.flock_delete(
            &ws,
            &RoomKey::meta(),
            &["m", "session-live", "pendingQueue"],
        )
        .expect("drain pendingQueue");
        let sched_room = RoomKey::flock(&sched_id);
        hub.flock_delete(&ws, &sched_room, &["schedule", "sch1"])
            .expect("delete schedule");
        hub.flock_put(
            &ws,
            &sched_room,
            &["tombstone", "sch1"],
            &json!({ "deletedAt": 2_000 }),
        )
        .expect("tombstone schedule");

        fs::remove_file(data_dir.join("loro").join(PROGRESS_FILE)).expect("remove progress");
        drop(hub);
        let hub =
            LoroEngineHub::open_dir(data_dir, MachineId("m-node-reentry".into())).expect("reopen");

        assert!(
            hub.export_raw_bytes_if_exists(&ws, &RoomKey::doc("session-del"), false)
                .expect("doc check")
                .is_none()
        );
        assert!(!roost_room_exists(&hub, &ws, "del"));
        assert!(
            hub.export_raw_bytes_if_exists(&ws, &RoomKey::flock(&fi_del), true)
                .expect("flock check")
                .is_none()
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "session-del"])
                .expect("meta deleted"),
            Some(json!(false))
        );
        assert_eq!(
            hub.flock_get_optional(
                &ws,
                &RoomKey::meta(),
                &["m", "session-live", "pendingQueue"]
            )
            .expect("pendingQueue"),
            None
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &sched_room, &["schedule", "sch1"])
                .expect("schedule deleted"),
            None
        );
        assert!(
            hub.flock_get_optional(&ws, &sched_room, &["tombstone", "sch1"])
                .expect("schedule tombstone")
                .is_some()
        );
        assert_eq!(
            read_doc_json(&hub, &ws, "session-live").pointer("/meta/title"),
            Some(&json!("live"))
        );
        assert_eq!(
            read_roost_contents(&hub, &ws, "live"),
            vec![json!({ "id": "live-1", "text": "keep" })]
        );
    }

    #[test]
    fn corrupt_roost_database_preserves_healthy_docs_flocks_and_meta() {
        let dir = TempDir::new().expect("tempdir");
        let data_dir = dir.path();
        let ws = WorkspaceId("lw_node_bad_roost".into());
        let (_repo_path, repo) = open_node_repo(data_dir, &ws);

        repo.execute(
            "INSERT INTO docs(doc_id, snapshot, updated_at) VALUES ('session-doc', ?1, 1000)",
            [&doc_snapshot("doc-ok")],
        )
        .expect("insert doc");
        let fi_good = format!("{}:fi:good", ws.0);
        repo.execute(
            "INSERT INTO flock_docs(flock_doc_id, snapshot, updated_at) VALUES (?1, ?2, 1000)",
            rusqlite::params![
                &fi_good,
                flock_bytes(&[(&["ok"], json!(true))], 1_000, false)
            ],
        )
        .expect("insert flock");
        repo.execute(
            "INSERT INTO meta_snapshot(id, snapshot, updated_at) VALUES (1, ?1, 1000)",
            [flock_bytes(
                &[
                    (&["e", "session-doc"], json!(true)),
                    (&["e", "session-roost"], json!(true)),
                    (&["m", "session-roost", "historyBackend"], json!("roost")),
                    (&["ef", &fi_good], json!(true)),
                ],
                1_000,
                false,
            )],
        )
        .expect("insert meta");
        drop(repo);

        fs::write(data_dir.join(ROOST_FILE), b"not a sqlite database").expect("write bad roost");

        let hub =
            LoroEngineHub::open_dir(data_dir, MachineId("m-node-bad-roost".into())).expect("hub");
        assert_eq!(
            read_doc_json(&hub, &ws, "session-doc").pointer("/meta/title"),
            Some(&json!("doc-ok"))
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::flock(&fi_good), &["ok"])
                .expect("good flock"),
            Some(json!(true))
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "session-doc"])
                .expect("doc meta"),
            Some(json!(true))
        );
        assert_eq!(
            hub.flock_get_optional(&ws, &RoomKey::meta(), &["e", "session-roost"])
                .expect("roost meta withheld"),
            None
        );
        assert!(!read_progress(data_dir).contains_key(&ws.0));
        assert_no_temp_roost_copy(data_dir);
    }

    #[test]
    fn node_generation_rewrite_replaces_stale_rust_turns_before_append_c() {
        let dir = TempDir::new().expect("tempdir");
        let data_dir = dir.path();
        let ws = WorkspaceId("lw_node_gen_replace".into());
        let (_repo_path, repo) = open_node_repo(data_dir, &ws);
        repo.execute(
            "INSERT INTO meta_snapshot(id, snapshot, updated_at) VALUES (1, ?1, 1000)",
            [flock_bytes(
                &[(&["e", "session-s1"], json!(true))],
                1_000,
                false,
            )],
        )
        .expect("insert meta");
        drop(repo);

        let roost_path = data_dir.join(ROOST_FILE);
        let root = format!("{}:sh:s1", ws.0);
        let store = Store::open_sqlite(&roost_path, Arc::new(|_: &str, _: &OwnerId| true))
            .expect("open roost");
        write_roost_turn(&store, &root, json!({ "id": "A", "text": "a" }), true);
        write_roost_turn(&store, &root, json!({ "id": "B", "text": "b-old" }), true);
        drop(store);

        let hub =
            LoroEngineHub::open_dir(data_dir, MachineId("m-gen-replace".into())).expect("hub");
        assert_eq!(
            turn_ids_set(read_roost_contents(&hub, &ws, "s1")),
            BTreeSet::from(["A".to_string(), "B".to_string()])
        );
        drop(hub);

        let gen1 = format!("{root}:generation:g1");
        let store = Store::open_sqlite(&roost_path, Arc::new(|_: &str, _: &OwnerId| true))
            .expect("reopen roost");
        write_roost_turn(&store, &gen1, json!({ "id": "A", "text": "a" }), true);
        write_roost_turn(
            &store,
            &gen1,
            json!({ "id": "B_prime", "text": "b-new" }),
            true,
        );
        let act = write_roost_turn(
            &store,
            &root,
            json!({ "version": 1, "previous": root, "next": gen1 }),
            true,
        );
        set_roost_next_pointer(&store, &root, act);
        drop(store);

        let hub = LoroEngineHub::open_dir(data_dir, MachineId("m-gen-replace".into()))
            .expect("reopen hub");
        assert_eq!(
            turn_ids_set(read_roost_contents(&hub, &ws, "s1")),
            BTreeSet::from(["A".to_string(), "B_prime".to_string()])
        );
        append_rust_roost_turn(&hub, &ws, "s1", json!({ "id": "C", "text": "c" }));
        fs::remove_file(data_dir.join("loro").join(PROGRESS_FILE)).expect("remove progress");
        drop(hub);

        let hub = LoroEngineHub::open_dir(data_dir, MachineId("m-gen-replace".into()))
            .expect("reopen hub after C");
        assert_eq!(
            turn_ids_set(read_roost_contents(&hub, &ws, "s1")),
            BTreeSet::from(["A".to_string(), "B_prime".to_string(), "C".to_string()])
        );
    }

    #[test]
    fn diverged_rust_turn_with_replaced_node_generation_fails_closed() {
        let dir = TempDir::new().expect("tempdir");
        let data_dir = dir.path();
        let ws = WorkspaceId("lw_node_gen_diverge".into());
        let (_repo_path, repo) = open_node_repo(data_dir, &ws);
        repo.execute(
            "INSERT INTO meta_snapshot(id, snapshot, updated_at) VALUES (1, ?1, 1000)",
            [flock_bytes(
                &[(&["e", "session-s1"], json!(true))],
                1_000,
                false,
            )],
        )
        .expect("insert meta");
        drop(repo);

        let roost_path = data_dir.join(ROOST_FILE);
        let root = format!("{}:sh:s1", ws.0);
        let store = Store::open_sqlite(&roost_path, Arc::new(|_: &str, _: &OwnerId| true))
            .expect("open roost");
        write_roost_turn(&store, &root, json!({ "id": "A", "text": "a" }), true);
        write_roost_turn(&store, &root, json!({ "id": "B", "text": "b-old" }), true);
        drop(store);

        let hub =
            LoroEngineHub::open_dir(data_dir, MachineId("m-gen-diverge".into())).expect("hub");
        append_rust_roost_turn(&hub, &ws, "s1", json!({ "id": "X", "text": "rust-local" }));
        drop(hub);

        let previous = read_progress(data_dir);
        assert!(previous.contains_key(&ws.0));
        let gen1 = format!("{root}:generation:g1");
        let store = Store::open_sqlite(&roost_path, Arc::new(|_: &str, _: &OwnerId| true))
            .expect("reopen roost");
        write_roost_turn(&store, &gen1, json!({ "id": "A", "text": "a" }), true);
        write_roost_turn(
            &store,
            &gen1,
            json!({ "id": "B_prime", "text": "b-new" }),
            true,
        );
        let act = write_roost_turn(
            &store,
            &root,
            json!({ "version": 1, "previous": root, "next": gen1 }),
            true,
        );
        set_roost_next_pointer(&store, &root, act);
        drop(store);

        let hub = LoroEngineHub::open_dir(data_dir, MachineId("m-gen-diverge".into()))
            .expect("reopen hub");
        assert_eq!(
            turn_ids_set(read_roost_contents(&hub, &ws, "s1")),
            BTreeSet::from(["A".to_string(), "B".to_string(), "X".to_string()])
        );
        assert_eq!(
            read_progress(data_dir),
            previous,
            "must not advance the import receipt"
        );
    }
}
