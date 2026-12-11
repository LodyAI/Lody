use flock::{ChangeReport, CompactDeltaError, Flock};
use rusqlite::{Connection, OptionalExtension, params};
use std::fs;
use std::path::Path;

const REPAIR_COMPACT_DELTA_LIMIT: usize = 512 << 20;
const CANDIDATE_OPLOG_MIN_BYTES: i64 = 64 * 1024;
const REMOTE_MUTATION_ORIGIN: i32 = 2;

pub(crate) fn repair_oversized_flock_oplogs(loro_root: &Path, machine_id: &str) -> usize {
    let ns_dir = loro_root.join("namespaces");
    let Ok(entries) = fs::read_dir(&ns_dir) else {
        return 0;
    };
    let mut repaired_total = 0usize;
    for entry in entries.flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !name.starts_with("ns_") || !name.ends_with(".sqlite3") {
            continue;
        }
        match repair_namespace_db(&path, machine_id) {
            Ok(count) => {
                repaired_total += count;
            }
            Err(err) => {
                lody_telemetry::tracing::warn!(
                    path = %path.display(),
                    error = %err,
                    "flock oplog startup repair failed"
                );
            }
        }
    }
    repaired_total
}

fn repair_namespace_db(db_path: &Path, machine_id: &str) -> Result<usize, String> {
    let mut conn = Connection::open(db_path).map_err(|e| format!("open db: {e}"))?;
    let has_oplog_table: bool = conn
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'v2_room_oplog'",
            [],
            |_| Ok(()),
        )
        .optional()
        .map_err(|e| format!("query schema: {e}"))?
        .is_some();
    if !has_oplog_table {
        return Ok(0);
    }

    let candidates: Vec<(i32, String)> = {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT room_kind, room_id
                 FROM v2_room_oplog
                 WHERE room_kind IN (2, 3) AND length(payload) >= ?1",
            )
            .map_err(|e| format!("prepare candidate query: {e}"))?;
        let rows = stmt
            .query_map(params![CANDIDATE_OPLOG_MIN_BYTES], |row| {
                Ok((row.get::<_, i32>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("query candidates: {e}"))?;
        rows.filter_map(Result::ok).collect()
    };

    let mut repaired = 0usize;
    for (room_kind, room_id) in candidates {
        if repair_room_if_needed(&mut conn, room_kind, &room_id, machine_id)? {
            repaired += 1;
            lody_telemetry::tracing::info!(
                db = %db_path.display(),
                room_kind = room_kind,
                room_id = %room_id,
                "compacted oversized flock oplog into native v2 snapshot"
            );
        }
    }
    Ok(repaired)
}

fn repair_room_if_needed(
    conn: &mut Connection,
    room_kind: i32,
    room_id: &str,
    machine_id: &str,
) -> Result<bool, String> {
    let oplog_rows: Vec<(i64, i32, Vec<u8>)> = {
        let mut stmt = conn
            .prepare(
                "SELECT tx_id, origin, payload
                 FROM v2_room_oplog
                 WHERE room_kind = ?1 AND room_id = ?2
                 ORDER BY tx_id ASC",
            )
            .map_err(|e| format!("prepare oplog query: {e}"))?;
        let rows = stmt
            .query_map(params![room_kind, room_id], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i32>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                ))
            })
            .map_err(|e| format!("query oplog: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("read oplog rows: {e}"))?
    };

    if oplog_rows.is_empty() {
        return Ok(false);
    }

    let needs_repair = oplog_rows.iter().any(|(_, _, payload)| {
        !payload.is_empty()
            && matches!(
                ChangeReport::from_compact_delta(payload),
                Err(CompactDeltaError::TooLarge { .. })
            )
    });
    if !needs_repair {
        return Ok(false);
    }

    let existing_snapshot: Option<Vec<u8>> = conn
        .query_row(
            "SELECT snapshot FROM v2_room_snapshots WHERE room_kind = ?1 AND room_id = ?2",
            params![room_kind, room_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("read snapshot: {e}"))?;

    let mut flock = match existing_snapshot.as_deref().filter(|b| !b.is_empty()) {
        Some(bytes) => Flock::strict_from_file(bytes.to_vec().into(), machine_id.to_string())
            .map_err(|e| format!("open existing snapshot: {e}"))?,
        None => Flock::create_v2_native(machine_id.to_string())
            .map_err(|e| format!("create flock: {e}"))?,
    };

    let mut max_tx_id = 0i64;
    let mut has_local = 0i32;
    for (tx_id, origin, payload) in &oplog_rows {
        if *tx_id > max_tx_id {
            max_tx_id = *tx_id;
        }
        if *origin != REMOTE_MUTATION_ORIGIN {
            has_local = 1;
        }
        if payload.is_empty() {
            continue;
        }
        flock
            .import_compact_delta_with_limit(payload, REPAIR_COMPACT_DELTA_LIMIT)
            .map_err(|e| format!("replay flock oplog {tx_id} with expanded limit: {e}"))?;
    }

    let compacted_bytes = flock
        .export_file_bytes()
        .map_err(|e| format!("export compacted flock snapshot: {e}"))?;

    let tx = conn
        .transaction()
        .map_err(|e| format!("begin repair transaction: {e}"))?;
    tx.execute(
        "INSERT INTO v2_room_snapshots (room_kind, room_id, tx_id, snapshot, writer, has_local)
         VALUES (?1, ?2, ?3, ?4, NULL, ?5)
         ON CONFLICT(room_kind, room_id) DO UPDATE
         SET tx_id = excluded.tx_id,
             snapshot = excluded.snapshot,
             writer = COALESCE(excluded.writer, v2_room_snapshots.writer),
             has_local = MAX(v2_room_snapshots.has_local, excluded.has_local)",
        params![room_kind, room_id, max_tx_id, compacted_bytes, has_local],
    )
    .map_err(|e| format!("upsert compacted snapshot: {e}"))?;
    tx.execute(
        "UPDATE v2_rooms
         SET compacted_through_tx = MAX(compacted_through_tx, ?3)
         WHERE room_kind = ?1 AND room_id = ?2",
        params![room_kind, room_id, max_tx_id],
    )
    .map_err(|e| format!("update compacted_through_tx: {e}"))?;
    tx.execute(
        "DELETE FROM v2_room_oplog
         WHERE room_kind = ?1 AND room_id = ?2 AND tx_id <= ?3",
        params![room_kind, room_id, max_tx_id],
    )
    .map_err(|e| format!("prune repaired oplog: {e}"))?;
    tx.commit()
        .map_err(|e| format!("commit repair transaction: {e}"))?;

    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::LoroEngineHub;
    use lody_ports::{DataPlaneDelta, DataPlaneRoom, DataPlaneSyncPort, MachineId, WorkspaceId};
    use serde_json::json;

    #[test]
    fn large_flock_import_compacts_oplog_and_reopens_cleanly() {
        let temp = tempfile::tempdir().expect("tempdir");
        let ws = WorkspaceId("ws-compact-test".to_string());
        let mid = MachineId("m-compact-test".to_string());

        let mut source = Flock::create_v2_native("remote-peer".to_string()).expect("flock");
        for i in 0..48 {
            source
                .put(
                    vec![json!("s"), json!(format!("sess-{i}")), json!("title")],
                    json!(format!(
                        "Session title {i} with payload {}",
                        "x".repeat(512)
                    )),
                    None,
                )
                .expect("put");
        }
        let bundle = serde_json::to_value(source.export_json(None, None, None)).expect("bundle");

        {
            let hub = LoroEngineHub::open_dir(temp.path(), mid.clone()).expect("open hub");
            hub.import_room_delta(
                &ws,
                &DataPlaneRoom::Meta,
                DataPlaneDelta::FlockJson { bundle },
            )
            .expect("import large flock");
        }

        let ns_dir = temp.path().join("loro").join("namespaces");
        let db_path = fs::read_dir(&ns_dir)
            .expect("read namespaces")
            .flatten()
            .map(|e| e.path())
            .find(|p| p.extension().and_then(|e| e.to_str()) == Some("sqlite3"))
            .expect("sqlite db");

        let conn = Connection::open(&db_path).expect("open sqlite");
        let oplog_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM v2_room_oplog WHERE room_kind = 3 AND room_id = 'meta'",
                [],
                |row| row.get(0),
            )
            .expect("count oplog");
        let snap_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM v2_room_snapshots WHERE room_kind = 3 AND room_id = 'meta'",
                [],
                |row| row.get(0),
            )
            .expect("count snap");
        assert_eq!(oplog_count, 0, "large flock import must compact oplog to 0");
        assert_eq!(
            snap_count, 1,
            "large flock import must persist native v2 snapshot"
        );
        drop(conn);

        let reopened = LoroEngineHub::open_dir(temp.path(), mid).expect("reopen hub");
        let exported = reopened
            .export_room_delta(&ws, &DataPlaneRoom::Meta, None)
            .expect("export reopened meta");
        assert!(exported.payload.is_some());
    }
}
