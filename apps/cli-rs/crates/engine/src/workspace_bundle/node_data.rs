//! Brings in the local workspaces a Node daemon left in the same data directory.
//! Reads the old databases without changing them; importing the same data again adds nothing.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::UNIX_EPOCH;

use lody_ports::is_local_workspace_id;
use loro_roost::{IndexKey, OwnerId, Store, StoreOptions, StreamHandle, TurnHeaderResult, TurnId};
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

/// The old Roost database holds every workspace. Opening it as a store may write, so this
/// works on a copy, which is deleted afterwards.
struct OldRoost {
    copy: PathBuf,
    sessions: Vec<String>,
    store: Store,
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
            .filter_map(|name| {
                let (length, rest) = name.split_once(':')?;
                let session = rest.get(..length.parse().ok()?)?.strip_prefix(&prefix)?;
                (!session.contains(':')).then(|| session.to_string())
            })
            .collect();
        if sessions.is_empty() {
            return Ok(None);
        }
        let copy = scratch.join("node-roost-import.sqlite3");
        remove_database(&copy);
        source
            .execute("VACUUM INTO ?1", [copy.to_string_lossy()])
            .map_err(failed)?;
        let options = StoreOptions {
            retain_outbox: retains_outbox(&source)?,
            ..StoreOptions::default()
        };
        let store =
            Store::open_sqlite_with_options(&copy, Arc::new(|_: &str, _: &OwnerId| true), options)
                .map_err(failed)?;
        Ok(Some(Self {
            copy,
            sessions: sessions.into_iter().collect(),
            store,
        }))
    }

    /// Follows a conversation that was rewritten as a whole to the stream it continues in.
    fn active_stream(&self, root: &str) -> PortResult<StreamHandle> {
        let mut stream = self.store.stream(root).map_err(failed)?;
        loop {
            let next = IndexKey {
                table: "lody_history_generation_v1".into(),
                key: b"next".to_vec(),
            };
            let pointer = stream.read_index(&[next]).map_err(failed)?.remove(0);
            let Some(pointer) = pointer else {
                return Ok(stream);
            };
            let turn = TurnId::from_slice(&pointer).map_err(failed)?;
            let loro_roost::TurnReadResult::Found(turn) = stream.read_turn(turn).map_err(failed)?
            else {
                return Err(failed("the rewritten conversation is incomplete"));
            };
            let next = turn.content["next"].as_str().unwrap_or_default();
            if !next.starts_with(&format!("{root}:generation:")) {
                return Err(failed("the rewritten conversation cannot be found"));
            }
            stream = self.store.stream(next).map_err(failed)?;
        }
    }
}

impl Drop for OldRoost {
    fn drop(&mut self) {
        remove_database(&self.copy);
    }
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

/// A store must be opened with the setting it was created with.
fn retains_outbox(db: &Connection) -> PortResult<bool> {
    let value = db.query_row(
        "SELECT value FROM roost_kv JOIN roost_spaces ON id = space_id
         WHERE name = 'roost_store_config' AND key = CAST('retain_outbox' AS BLOB)",
        [],
        |row| row.get::<_, Vec<u8>>(0),
    );
    match value {
        Ok(value) => Ok(value == [1]),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(StoreOptions::default().retain_outbox),
        Err(err) => Err(failed(err)),
    }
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
            let id = folder.file_name().to_string_lossy().into_owned();
            if !is_local_workspace_id(&id) || !database.is_file() {
                continue;
            }
            let roost = data_dir.join(ROOST_FILE);
            let version = format!("{} {}", version_of(&database), version_of(&roost));
            if progress.get(&id) == Some(&version) {
                continue;
            }
            let workspace = WorkspaceId(id);
            let result = self
                .import_node_workspace(&workspace, &database, &roost, &root)
                .and_then(|()| {
                    progress.insert(workspace.0.clone(), version);
                    let bytes = serde_json::to_vec(&progress).map_err(failed)?;
                    fs::write(&progress_path, bytes).map_err(failed)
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
        let mut failure = None;
        let mut note = |room: &str, result: PortResult<()>| {
            if let Err(err) = result {
                failure.get_or_insert(failed(format!("{room}: {err}")));
            }
        };
        for id in room_ids(&source, "doc_id", "docs", "doc_updates")? {
            let bytes = read_document(&source, &id);
            note(
                &id,
                bytes.and_then(|bytes| self.import_document(workspace, &id, &bytes)),
            );
        }
        if let Some(old) = OldRoost::open(roost, scratch, workspace)? {
            for session in &old.sessions {
                note(session, self.import_node_roost(workspace, &old, session));
            }
        }
        for id in room_ids(&source, "flock_doc_id", "flock_docs", "flock_doc_updates")? {
            let blobs = read_blobs(
                &source,
                "flock_doc_id",
                "flock_docs",
                "flock_doc_updates",
                &id,
            );
            note(
                &id,
                blobs.and_then(|b| self.import_node_flock(workspace, &RoomKey::flock(&*id), b)),
            );
        }
        // Meta lists the conversations, so it goes last.
        let meta = source
            .prepare(
                "SELECT snapshot FROM (SELECT 0 AS part, id, snapshot FROM meta_snapshot
                 UNION ALL SELECT 1, id, update_data FROM meta_updates) ORDER BY part, id",
            )
            .and_then(|mut rows| rows.query_map([], |row| row.get(0))?.collect())
            .map_err(failed);
        note(
            "meta",
            meta.and_then(|b| self.import_node_flock(workspace, &RoomKey::meta(), b)),
        );
        failure.map_or(Ok(()), Err)
    }

    fn import_node_flock(
        &self,
        workspace: &WorkspaceId,
        room: &RoomKey,
        blobs: Vec<Vec<u8>>,
    ) -> PortResult<()> {
        let mut flock =
            Flock::create(FormatConfig::v1(), self.machine_id().0.clone()).map_err(failed)?;
        for blob in blobs {
            if blob.starts_with(b"FLK2") || blob.starts_with(b"FLOK") {
                flock.import_file(blob.into()).map_err(failed)?;
            } else {
                let bundle: ExportBundle = serde_json::from_slice(&blob).map_err(failed)?;
                flock.import_json(bundle).map_err(failed)?;
            }
        }
        let bundle = flock.export_json(None, None, None);
        self.import_flock_bundle_into_engine(workspace, room, bundle)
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
        let stream = old.active_stream(&room.id)?;
        self.ensure_room(workspace, &room, BTreeMap::new())?;
        let mut after = None;
        loop {
            let page = stream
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
                    let updates = stream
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
    .and_then(|mut rows| rows.query_map([], |row| row.get(0))?.collect())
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
        "SELECT bytes FROM (SELECT 0 AS id, snapshot AS bytes FROM {rooms} WHERE {key} = ?1
         UNION ALL SELECT id, update_data FROM {updates} WHERE {key} = ?1) ORDER BY id"
    ))
    .and_then(|mut rows| rows.query_map([id], |row| row.get(0))?.collect())
    .map_err(failed)
}

fn read_document(db: &Connection, id: &str) -> PortResult<Vec<u8>> {
    let mut blobs = read_blobs(db, "doc_id", "docs", "doc_updates", id)?;
    if blobs.len() == 1 {
        return Ok(blobs.remove(0));
    }
    let doc = LoroDoc::new();
    doc.import_batch(&blobs).map_err(failed)?;
    doc.export(loro::ExportMode::Snapshot).map_err(failed)
}
