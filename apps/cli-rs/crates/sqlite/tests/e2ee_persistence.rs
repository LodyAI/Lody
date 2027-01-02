#![forbid(unsafe_code)]

use lody_ports::{PortErrorKind, WorkspaceId};
use lody_sqlite::{
    DEFAULT_MEMBER_DERIVATION_CAP, E2eeWipeFenceStore, MemberDerivationQuotaReservation,
    MemberDerivationScope, REALTIME_JOURNAL_SCHEMA_VERSION, RealtimeJournalClaimOutcome,
    RealtimeJournalClaimRequest, RealtimeJournalEntryState, RealtimeJournalKey, RemovedTombstone,
    SqliteDataLayout, SqliteMemberDerivationQuotaStore, SqliteRealtimeJournalStore, sha256_hex,
};
use rusqlite::{Connection, params};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Barrier};
use std::thread;
use tempfile::TempDir;

fn sample_journal_key(workspace_id: &str, request_id: &str) -> RealtimeJournalKey {
    RealtimeJournalKey::from_genesis_bytes(
        WorkspaceId(workspace_id.to_string()),
        &[0x42; 32],
        "mach-target-1",
        request_id,
    )
}

fn sample_claim_request(
    workspace_id: &str,
    request_id: &str,
    sealed_request_bytes: Vec<u8>,
    expires_at_ms: u64,
) -> RealtimeJournalClaimRequest {
    RealtimeJournalClaimRequest {
        key: sample_journal_key(workspace_id, request_id),
        requester_device_id: hex::encode([0x11; 32]),
        sealed_request_bytes,
        created_at_ms: 1_760_000_000_000,
        expires_at_ms,
    }
}

fn sample_quota_scope(workspace_id: &str, turn_id: &str) -> MemberDerivationScope {
    MemberDerivationScope::from_genesis_bytes(
        WorkspaceId(workspace_id.to_string()),
        &[0x55; 32],
        turn_id,
        "member-user-1",
    )
}

#[cfg(unix)]
fn assert_private_sqlite_permissions(db_path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;

    let parent_mode = fs::metadata(db_path.parent().expect("db parent"))
        .expect("parent metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(parent_mode, 0o700, "db parent dir must be 0o700");

    let db_mode = fs::metadata(db_path)
        .expect("db metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(db_mode, 0o600, "db file must be 0o600");

    for suffix in ["-wal", "-shm"] {
        let mut s = db_path.as_os_str().to_os_string();
        s.push(suffix);
        let sidecar = PathBuf::from(s);
        if sidecar.exists() {
            let mode = fs::metadata(&sidecar)
                .expect("sidecar metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "sidecar {sidecar:?} must be 0o600");
        }
    }
}

#[test]
fn realtime_journal_claim_complete_replay_crash_safety_and_conflict() {
    let dir = TempDir::new().expect("tempdir");
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach-test");
    let db_path = layout.e2ee_realtime_journal_db();

    let sealed_req = vec![0xA1, 0xB2, 0xC3, 0xD4];
    let sealed_resp = vec![0xE5, 0xF6, 0x07, 0x08];
    let req = sample_claim_request("ws-alpha", "req-1", sealed_req.clone(), 0);
    let pending_req = sample_claim_request("ws-alpha", "req-pending", vec![0x99, 0x88], 0);

    {
        let store = SqliteRealtimeJournalStore::open(&db_path).expect("open journal");

        // 1. Fresh claim succeeds and transitions to Pending.
        let outcome = store
            .claim_or_load(&req, 1_760_000_000_100)
            .expect("initial claim");
        match outcome {
            RealtimeJournalClaimOutcome::Claimed(entry) => {
                assert_eq!(entry.state, RealtimeJournalEntryState::Pending);
                assert_eq!(entry.sealed_request_bytes, sealed_req);
                assert!(entry.claim_id.is_some());
                assert!(entry.sealed_response_bytes.is_none());
            }
            other => panic!("expected Claimed, got {other:?}"),
        }

        // 2. Concurrent/duplicate claim while Pending returns Pending (no re-dispatch).
        let second = store
            .claim_or_load(&req, 1_760_000_000_200)
            .expect("retry while pending");
        assert!(matches!(second, RealtimeJournalClaimOutcome::Pending(_)));

        // 3. Complete persists immutable encrypted response bytes.
        let completed = store
            .complete(&req.key, &sealed_resp)
            .expect("complete request");
        assert_eq!(completed.state, RealtimeJournalEntryState::Completed);
        assert_eq!(
            completed.sealed_response_bytes.as_deref(),
            Some(sealed_resp.as_slice())
        );

        // 4. Repeating complete with identical bytes is idempotent; different bytes -> Conflict.
        let idempotent = store
            .complete(&req.key, &sealed_resp)
            .expect("idempotent complete");
        assert_eq!(idempotent, completed);
        let conflict = store
            .complete(&req.key, &[0x01, 0x02])
            .expect_err("mutating completed outcome must conflict");
        assert_eq!(conflict.kind, PortErrorKind::Conflict);

        // 5. delete_pending refuses to remove a completed entry.
        let del_completed = store
            .delete_pending(&req.key)
            .expect_err("cannot delete completed entry");
        assert_eq!(del_completed.kind, PortErrorKind::Conflict);

        // 6. Leave a second request in Pending state across restart.
        let pending_claim = store
            .claim_or_load(&pending_req, 1_760_000_000_300)
            .expect("claim second request");
        assert!(matches!(
            pending_claim,
            RealtimeJournalClaimOutcome::Claimed(_)
        ));
    }

    // Reopen DB (simulating process restart / crash recovery).
    let reopened = SqliteRealtimeJournalStore::open(&db_path).expect("reopen journal");

    // Completed request continues deduplicating and returns exact sealed response bytes.
    match reopened
        .claim_or_load(&req, 1_760_000_005_000)
        .expect("replay completed after reopen")
    {
        RealtimeJournalClaimOutcome::Completed(entry) => {
            assert_eq!(
                entry.sealed_response_bytes.as_deref(),
                Some(sealed_resp.as_slice())
            );
        }
        other => panic!("expected Completed after reopen, got {other:?}"),
    }

    // Pending request after restart STILL returns Pending (never re-claims/re-dispatches).
    match reopened
        .claim_or_load(&pending_req, 1_760_000_005_000)
        .expect("pending stays pending after reopen")
    {
        RealtimeJournalClaimOutcome::Pending(entry) => {
            assert_eq!(entry.state, RealtimeJournalEntryState::Pending);
        }
        other => panic!("expected Pending after reopen, got {other:?}"),
    }

    // Request tampering under the same key -> PortErrorKind::Conflict.
    let mut tampered_bytes = req.clone();
    tampered_bytes.sealed_request_bytes = vec![0xDE, 0xAD, 0xBE, 0xEF];
    let err_bytes = reopened
        .claim_or_load(&tampered_bytes, 1_760_000_005_000)
        .expect_err("tampered request bytes must conflict");
    assert_eq!(err_bytes.kind, PortErrorKind::Conflict);

    let mut tampered_device = req.clone();
    tampered_device.requester_device_id = hex::encode([0x22; 32]);
    let err_dev = reopened
        .claim_or_load(&tampered_device, 1_760_000_005_000)
        .expect_err("tampered requester_device_id must conflict");
    assert_eq!(err_dev.kind, PortErrorKind::Conflict);

    // Explicit delete_pending removes unfinished Pending row.
    assert!(
        reopened
            .delete_pending(&pending_req.key)
            .expect("delete pending row")
    );
    assert!(
        reopened
            .load(&pending_req.key)
            .expect("load deleted pending")
            .is_none()
    );

    // Two-step receive + claim_received + complete_with_claim parity.
    let two_step = sample_claim_request("ws-alpha", "req-two-step", vec![0x77, 0x66], 0);
    let received = reopened.receive(&two_step).expect("receive");
    assert_eq!(received.state, RealtimeJournalEntryState::Received);
    let claim_outcome = reopened
        .claim_received(&two_step.key, "claim-xyz", 1_760_000_006_000, None)
        .expect("claim received");
    assert!(matches!(
        claim_outcome,
        RealtimeJournalClaimOutcome::Claimed(_)
    ));
    let wrong_claim = reopened
        .complete_with_claim(&two_step.key, "wrong-claim", &[0x01])
        .expect_err("wrong claim_id must conflict");
    assert_eq!(wrong_claim.kind, PortErrorKind::Conflict);
    let finished = reopened
        .complete_with_claim(&two_step.key, "claim-xyz", &[0x02, 0x03])
        .expect("matching claim_id completes");
    assert_eq!(finished.state, RealtimeJournalEntryState::Completed);

    #[cfg(unix)]
    assert_private_sqlite_permissions(&db_path);
}

#[test]
fn realtime_journal_reopen_legacy_db_missing_terminal_fails_closed() {
    let dir = TempDir::new().expect("tempdir");
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach-legacy-journal");
    let db_path = layout.e2ee_realtime_journal_db();
    let ws_id = "ws-legacy-journal";
    let genesis_hex = hex::encode([0x42; 32]);
    let target_machine = "mach-target-1";
    let requester_device = hex::encode([0x11; 32]);
    let digest_hex = |bytes: &[u8]| hex::encode(Sha256::digest(bytes));

    let received_req = sample_claim_request(ws_id, "req-legacy-received", vec![0x10, 0x11], 0);
    let pending_req = sample_claim_request(ws_id, "req-legacy-pending", vec![0x20, 0x21], 0);
    let missing_terminal_req =
        sample_claim_request(ws_id, "req-legacy-missing-terminal", vec![0x40, 0x41], 0);

    // Initialize the real v3 table, then drop its CHECK constraint via a temp table copy to
    // synthesize a legacy v2 DB carrying a completed row whose terminal response bytes were lost.
    {
        drop(SqliteRealtimeJournalStore::open(&db_path).expect("init journal db"));
        let conn = Connection::open(&db_path).expect("open legacy journal db");
        conn.execute_batch(
            "CREATE TABLE e2ee_realtime_journal_legacy AS SELECT * FROM e2ee_realtime_journal WHERE 0;
             DROP TABLE e2ee_realtime_journal;
             ALTER TABLE e2ee_realtime_journal_legacy RENAME TO e2ee_realtime_journal;
             PRAGMA user_version = 2;",
        )
        .expect("prepare legacy table without v3 check");
        for (req, state, claim_id) in [
            (&received_req, "received", None),
            (&pending_req, "pending", Some("claim-legacy-pending")),
            (
                &missing_terminal_req,
                "completed",
                Some("claim-legacy-missing"),
            ),
        ] {
            conn.execute(
                "INSERT INTO e2ee_realtime_journal (
                   workspace_id, genesis_hex, target_machine_id, request_id,
                   state, requester_device_id, sealed_request_bytes, request_digest,
                   claim_id, sealed_response_bytes, response_digest, created_at_ms, expires_at_ms
                 ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, NULL, NULL, ?10, ?11)",
                params![
                    ws_id,
                    &genesis_hex,
                    target_machine,
                    &req.key.request_id,
                    state,
                    &requester_device,
                    &req.sealed_request_bytes,
                    digest_hex(&req.sealed_request_bytes),
                    claim_id,
                    req.created_at_ms as i64,
                    req.expires_at_ms as i64,
                ],
            )
            .expect("insert legacy journal row");
        }
    }

    let reopened = SqliteRealtimeJournalStore::open(&db_path).expect("reopen legacy journal");
    let raw_check = Connection::open(&db_path).expect("check upgraded schema version");
    let version: i64 = raw_check
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .expect("read user_version");
    assert_eq!(version, REALTIME_JOURNAL_SCHEMA_VERSION);

    // Accepted-only (received) row cannot jump directly to completed or accept tampered bytes.
    let mut received_tampered = received_req.clone();
    received_tampered.sealed_request_bytes = vec![0x99, 0x99];
    assert_eq!(
        reopened
            .complete(&received_req.key, b"premature")
            .expect_err("unclaimed received row cannot complete")
            .kind,
        PortErrorKind::Conflict
    );
    assert_eq!(
        reopened
            .claim_or_load(&received_tampered, 1_760_000_005_000)
            .expect_err("received bytes conflict")
            .kind,
        PortErrorKind::Conflict
    );
    let received_after = reopened
        .load(&received_req.key)
        .expect("reload received")
        .expect("received row preserved");
    assert_eq!(received_after.state, RealtimeJournalEntryState::Received);
    assert!(received_after.claim_id.is_none());

    // Unreturned pending row conflicts on tampered bytes or metadata without re-claiming.
    let mut pending_tampered_bytes = pending_req.clone();
    pending_tampered_bytes.sealed_request_bytes = vec![0xAA, 0xBB];
    assert_eq!(
        reopened
            .claim_or_load(&pending_tampered_bytes, 1_760_000_005_000)
            .expect_err("pending bytes conflict")
            .kind,
        PortErrorKind::Conflict
    );
    let mut pending_tampered_expiry = pending_req.clone();
    pending_tampered_expiry.expires_at_ms = 1_760_000_999_000;
    assert_eq!(
        reopened
            .claim_or_load(&pending_tampered_expiry, 1_760_000_005_000)
            .expect_err("pending expiry conflict")
            .kind,
        PortErrorKind::Conflict
    );

    // Legacy completed row with missing terminal response/digest fails closed on every path.
    assert_eq!(
        reopened
            .load(&missing_terminal_req.key)
            .expect_err("missing terminal load must fail closed")
            .kind,
        PortErrorKind::Conflict
    );
    assert_eq!(
        reopened
            .claim_or_load(&missing_terminal_req, 1_760_000_005_000)
            .expect_err("missing terminal claim must fail closed")
            .kind,
        PortErrorKind::Conflict
    );
    assert_eq!(
        reopened
            .delete_pending(&missing_terminal_req.key)
            .expect_err("missing terminal cannot be deleted as pending")
            .kind,
        PortErrorKind::Conflict
    );
}

#[test]
fn realtime_journal_expiry_prune_workspace_purge_and_zero_plaintext() {
    let dir = TempDir::new().expect("tempdir");
    let db_path = dir.path().join("e2ee").join("journal.sqlite3");
    let store = SqliteRealtimeJournalStore::open(&db_path).expect("open journal");

    // Expired at claim time -> Expired without persisting.
    let already_expired = sample_claim_request("ws-1", "req-expired", vec![0x01, 0x02], 1_000);
    assert!(matches!(
        store
            .claim_or_load(&already_expired, 1_000)
            .expect("expired check"),
        RealtimeJournalClaimOutcome::Expired(_)
    ));
    assert!(
        store
            .load(&already_expired.key)
            .expect("expired request not stored")
            .is_none()
    );

    // Clock skew > 10 minutes ahead of authenticated_now_ms -> Conflict.
    let skew_req = sample_claim_request("ws-1", "req-skew", vec![0x03, 0x04], 900_000);
    let skew_err = store
        .claim_or_load_with_clock(&skew_req, 601_000, Some(0))
        .expect_err("clock skew must be rejected");
    assert_eq!(skew_err.kind, PortErrorKind::Conflict);

    // Insert 3 requests: exp=2000 (completed), exp=5000 (completed), exp=0 (durable).
    let req_short = sample_claim_request("ws-1", "req-short", vec![0x10, 0x20], 2_000);
    let req_long = sample_claim_request("ws-1", "req-long", vec![0x30, 0x40], 5_000);
    let req_durable = sample_claim_request("ws-1", "req-durable", vec![0x50, 0x60], 0);
    let req_other_ws = sample_claim_request("ws-2", "req-other", vec![0x70, 0x80], 0);

    for (r, resp) in [
        (&req_short, b"sealed-resp-short".as_slice()),
        (&req_long, b"sealed-resp-long".as_slice()),
        (&req_durable, b"sealed-resp-durable".as_slice()),
        (&req_other_ws, b"sealed-resp-other".as_slice()),
    ] {
        assert!(matches!(
            store.claim_or_load(r, 1_000).expect("claim"),
            RealtimeJournalClaimOutcome::Claimed(_)
        ));
        store.complete(&r.key, resp).expect("complete");
    }

    // Prune at 2_500 removes only req_short, keeping req_long, req_durable, req_other_ws.
    assert_eq!(store.prune_expired(2_500).expect("prune expired"), 1);
    assert!(store.load(&req_short.key).expect("load short").is_none());
    assert!(store.load(&req_long.key).expect("load long").is_some());
    assert!(
        store
            .load(&req_durable.key)
            .expect("load durable")
            .is_some()
    );

    // Purge ws-1 leaves ws-2 intact.
    assert_eq!(
        store
            .purge_workspace(&WorkspaceId("ws-1".to_string()))
            .expect("purge ws-1"),
        2
    );
    assert!(store.load(&req_long.key).expect("load long").is_none());
    assert!(
        store
            .load(&req_durable.key)
            .expect("load durable")
            .is_none()
    );
    assert!(store.load(&req_other_ws.key).expect("load ws-2").is_some());

    // Zero-plaintext verification: verify raw SQLite files only store opaque ciphertext blobs
    // and never any unsealed RPC plaintext fields.
    drop(store);
    let db_bytes = fs::read(&db_path).expect("read sqlite file");
    let wal_path = PathBuf::from(format!("{}-wal", db_path.display()));
    let wal_bytes = fs::read(&wal_path).unwrap_or_default();
    let combined: Vec<u8> = db_bytes.into_iter().chain(wal_bytes).collect();
    assert!(
        combined
            .windows(b"sealed-resp-other".len())
            .any(|w| w == b"sealed-resp-other")
    );
    assert!(
        !combined
            .windows(b"plaintext".len())
            .any(|w| w == b"plaintext")
    );

    // Check WAL mode and schema table structure.
    let raw_conn = Connection::open(&db_path).expect("raw sqlite open");
    let mode: String = raw_conn
        .query_row("PRAGMA journal_mode", [], |r| r.get(0))
        .expect("journal mode");
    assert_eq!(mode.to_ascii_lowercase(), "wal");

    // Corrupting sealed_request_bytes directly in SQLite fails closed on load.
    raw_conn
        .execute(
            "UPDATE e2ee_realtime_journal SET sealed_request_bytes = ?1 WHERE workspace_id = 'ws-2'",
            params![vec![0xFFu8, 0xFFu8]],
        )
        .expect("tamper sqlite blob");
    drop(raw_conn);
    let reopened = SqliteRealtimeJournalStore::open(&db_path).expect("reopen");
    let corrupt_err = reopened
        .load(&req_other_ws.key)
        .expect_err("tampered blob must fail digest verification");
    assert_eq!(corrupt_err.kind, PortErrorKind::Conflict);
}

#[test]
fn member_derivation_quota_enforces_20_cap_reopen_persistence_concurrency_and_purge() {
    let dir = TempDir::new().expect("tempdir");
    let layout = SqliteDataLayout::with_machine_id(dir.path(), "mach-quota");
    let db_path = layout.e2ee_derivation_quota_db();
    let scope = sample_quota_scope("ws-quota-1", "root-turn-1");
    let other_ws_scope = sample_quota_scope("ws-quota-2", "root-turn-1");

    {
        let store = SqliteMemberDerivationQuotaStore::open(&db_path).expect("open quota store");

        // Reserve 20 distinct IDs.
        for idx in 0..DEFAULT_MEMBER_DERIVATION_CAP {
            let res = MemberDerivationQuotaReservation::new(
                scope.clone(),
                format!("res-{idx}"),
                1_760_000_000_000 + idx as u64,
            )
            .with_root_session_id("sess-root")
            .with_target_machine_id("mach-quota");
            store.reserve_default(&res).expect("reserve within cap");
        }
        assert_eq!(store.count(&scope).expect("count"), 20);

        // Idempotent retry on existing reservation_id succeeds even at cap.
        let retry = MemberDerivationQuotaReservation::new(scope.clone(), "res-0", 999)
            .with_root_session_id("sess-root")
            .with_target_machine_id("mach-quota");
        store.reserve_default(&retry).expect("idempotent retry");

        // Conflicting machine on same reservation_id returns Conflict.
        let conflict = MemberDerivationQuotaReservation::new(scope.clone(), "res-0", 999)
            .with_root_session_id("sess-root")
            .with_target_machine_id("mach-other");
        let conflict_err = store
            .reserve_default(&conflict)
            .expect_err("different machine on same reservation_id conflicts");
        assert_eq!(conflict_err.kind, PortErrorKind::Conflict);

        // 21st distinct reservation_id is denied with Forbidden.
        let res_21 = MemberDerivationQuotaReservation::new(scope.clone(), "res-20", 1_760_000_001)
            .with_root_session_id("sess-root")
            .with_target_machine_id("mach-quota");
        let err_21 = store
            .reserve_default(&res_21)
            .expect_err("21st reservation must be rejected");
        assert_eq!(err_21.kind, PortErrorKind::Forbidden);
        assert!(err_21.message.contains("e2ee_derivation_quota_exceeded"));

        // Reserve one slot in another workspace to verify workspace-scoped purge.
        let other_res =
            MemberDerivationQuotaReservation::new(other_ws_scope.clone(), "other-0", 100);
        store
            .reserve_default(&other_res)
            .expect("reserve other workspace");
    }

    // Reopen DB: 20 reservations persist, and 21st is STILL rejected!
    let reopened = SqliteMemberDerivationQuotaStore::open(&db_path).expect("reopen quota store");
    assert_eq!(reopened.count(&scope).expect("persisted count"), 20);
    let res_21 = MemberDerivationQuotaReservation::new(scope.clone(), "res-20", 1_760_000_002)
        .with_root_session_id("sess-root")
        .with_target_machine_id("mach-quota");
    let err_reopened = reopened
        .reserve_default(&res_21)
        .expect_err("21st reservation must remain rejected after DB reopen");
    assert_eq!(err_reopened.kind, PortErrorKind::Forbidden);

    // Atomic batch reserve_many rolls back completely if it would exceed cap.
    let batch_scope = sample_quota_scope("ws-quota-1", "root-turn-batch");
    let batch: Vec<_> = (0..21)
        .map(|i| MemberDerivationQuotaReservation::new(batch_scope.clone(), format!("b-{i}"), i))
        .collect();
    let batch_err = reopened
        .reserve_many(&batch, DEFAULT_MEMBER_DERIVATION_CAP)
        .expect_err("oversized batch fails atomically");
    assert_eq!(batch_err.kind, PortErrorKind::Forbidden);
    assert_eq!(
        reopened.count(&batch_scope).expect("rolled back count"),
        0,
        "failed batch must not leave partial reservations"
    );

    // Release 1 slot and re-borrow it.
    assert!(
        reopened
            .release(&scope, "res-0")
            .expect("release existing reservation")
    );
    reopened
        .reserve_default(&res_21)
        .expect("released slot can be reused");
    assert_eq!(reopened.count(&scope).expect("count after reuse"), 20);

    // Concurrent threads racing against the same SQLite DB must never exceed 20.
    let race_scope = sample_quota_scope("ws-quota-1", "root-turn-race");
    let thread_count = 28usize;
    let barrier = Arc::new(Barrier::new(thread_count));
    // Only reservations race. A failed open in a worker would strand its peers
    // at the barrier forever, obscuring the actual database error.
    let stores: Vec<_> = (0..thread_count)
        .map(|_| SqliteMemberDerivationQuotaStore::open(&db_path).expect("open racing connection"))
        .collect();
    let mut handles = Vec::with_capacity(thread_count);
    for (idx, s) in stores.into_iter().enumerate() {
        let sc = race_scope.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            b.wait();
            let res = MemberDerivationQuotaReservation::new(sc, format!("race-{idx}"), idx as u64);
            s.reserve_default(&res)
        }));
    }
    let mut ok_count = 0usize;
    let mut forbidden_count = 0usize;
    for handle in handles {
        match handle.join().expect("thread join") {
            Ok(()) => ok_count += 1,
            Err(err) => {
                assert_eq!(err.kind, PortErrorKind::Forbidden);
                forbidden_count += 1;
            }
        }
    }
    assert_eq!(ok_count, DEFAULT_MEMBER_DERIVATION_CAP);
    assert_eq!(
        forbidden_count,
        thread_count - DEFAULT_MEMBER_DERIVATION_CAP
    );
    assert_eq!(
        reopened.count(&race_scope).expect("race count"),
        DEFAULT_MEMBER_DERIVATION_CAP
    );

    // purge_workspace clears ws-quota-1 without harming ws-quota-2.
    assert_eq!(
        reopened
            .purge_workspace(&WorkspaceId("ws-quota-1".to_string()))
            .expect("purge ws-quota-1"),
        40
    );
    assert_eq!(reopened.count(&scope).expect("ws-1 cleared"), 0);
    assert_eq!(reopened.count(&race_scope).expect("ws-1 race cleared"), 0);
    assert_eq!(reopened.count(&other_ws_scope).expect("ws-2 preserved"), 1);

    #[cfg(unix)]
    assert_private_sqlite_permissions(&db_path);
}

#[test]
fn wipe_fence_lifecycle_recovery_path_traversal_and_symlink_rejection() {
    let dir = TempDir::new().expect("tempdir");
    let fence = E2eeWipeFenceStore::new(dir.path());
    let account = "acct_primary_123";
    let other_account = "acct_secondary_456";
    let ws = WorkspaceId("ws_target-01".to_string());
    let other_ws = WorkspaceId("ws_other-02".to_string());

    // 1. Mark pending wipe and verify exact path layout & permissions.
    let pending = fence
        .mark_pending_wipe_with_identity(
            account,
            &ws,
            "member_removed",
            Some("a".repeat(64)),
            Some("b".repeat(64)),
            Some("c".repeat(32)),
            1_760_000_010_000,
        )
        .expect("mark pending wipe");
    assert_eq!(pending.account_hash, sha256_hex(account));
    assert_eq!(pending.workspace_id, ws);

    let expected_ws_dir = dir
        .path()
        .join("e2ee")
        .join(sha256_hex(account))
        .join(&ws.0);
    assert_eq!(
        fence.workspace_dir(account, &ws).expect("ws dir"),
        expected_ws_dir
    );
    assert!(expected_ws_dir.join("pending_wipe.json").is_file());
    assert!(!expected_ws_dir.join("removed.json").exists());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for d in [
            dir.path().join("e2ee"),
            dir.path().join("e2ee").join(sha256_hex(account)),
            expected_ws_dir.clone(),
        ] {
            let mode = fs::metadata(&d).expect("dir meta").permissions().mode() & 0o777;
            assert_eq!(mode, 0o700, "dir {d:?} must be 0o700");
        }
        let pending_mode = fs::metadata(expected_ws_dir.join("pending_wipe.json"))
            .expect("pending meta")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(pending_mode, 0o600);
    }

    // 2. Simulate daemon restart / SIGKILL recovery before finalize_removed_tombstone.
    let restarted = E2eeWipeFenceStore::new(dir.path());
    assert!(restarted.is_pending_wipe(account, &ws).expect("is pending"));
    assert!(!restarted.is_removed(account, &ws).expect("not removed yet"));
    assert!(
        !restarted
            .is_pending_wipe(account, &other_ws)
            .expect("other ws unaffected")
    );
    assert!(
        !restarted
            .is_pending_wipe(other_account, &ws)
            .expect("other account unaffected")
    );

    let discovered = restarted.list_pending_wipes().expect("list pending wipes");
    assert_eq!(discovered, vec![Ok(pending.clone())]);
    assert_eq!(
        restarted
            .list_pending_wipes_for_account(account)
            .expect("list for account"),
        vec![Ok(pending)]
    );
    assert!(
        restarted
            .list_pending_wipes_for_account(other_account)
            .expect("list other account")
            .is_empty()
    );

    // clear_removed_for_repair must refuse while pending_wipe.json is still present.
    let repair_blocked = restarted
        .clear_removed_for_repair(account, &ws)
        .expect_err("cannot clear while pending_wipe is active");
    assert_eq!(repair_blocked.kind, PortErrorKind::Conflict);

    // 3. Finalize tombstone -> writes removed.json (TS-compatible fields) and deletes pending_wipe.json.
    let tombstone = RemovedTombstone::new("a".repeat(64), "b".repeat(64), Some("c".repeat(32)));
    restarted
        .finalize_removed_tombstone(account, &ws, &tombstone)
        .expect("finalize removed tombstone");

    assert!(!expected_ws_dir.join("pending_wipe.json").exists());
    assert!(expected_ws_dir.join("removed.json").is_file());
    assert!(!restarted.is_pending_wipe(account, &ws).expect("cleared"));
    assert!(restarted.is_removed(account, &ws).expect("removed"));
    assert!(
        restarted
            .list_pending_wipes()
            .expect("empty pending")
            .is_empty()
    );
    assert_eq!(
        restarted.read_removed(account, &ws).expect("read removed"),
        Some(tombstone)
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let removed_mode = fs::metadata(expected_ws_dir.join("removed.json"))
            .expect("removed meta")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(removed_mode, 0o600);
    }

    // 4. Explicit repair clears removed.json and leaves other workspaces untouched.
    assert!(
        restarted
            .clear_removed_for_repair(account, &ws)
            .expect("clear removed for repair")
    );
    assert!(!restarted.is_removed(account, &ws).expect("cleared"));
    assert!(
        !restarted
            .clear_removed_for_repair(account, &ws)
            .expect("idempotent clear")
    );

    // 5. Path traversal and invalid workspace_id rejection.
    for bad_ws in [
        "",
        ".",
        "..",
        "../escape",
        "ws/sub",
        r"ws\sub",
        "ws with space",
        "ws\0null",
        &"x".repeat(129),
    ] {
        let bad = WorkspaceId(bad_ws.to_string());
        let err = restarted
            .mark_pending_wipe(account, &bad, "revoked", 100)
            .expect_err("invalid workspace_id must be rejected");
        assert_eq!(err.kind, PortErrorKind::InvalidInput);
    }
    let bad_acct = restarted
        .mark_pending_wipe("   ", &ws, "revoked", 100)
        .expect_err("empty account_id must be rejected");
    assert_eq!(bad_acct.kind, PortErrorKind::InvalidInput);

    // 6. Symlink rejection on Unix.
    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;

        let sym_dir = TempDir::new().expect("sym tempdir");
        let sym_fence = E2eeWipeFenceStore::new(sym_dir.path());
        let decoy = TempDir::new().expect("decoy");

        // Symlink at `<data_dir>/e2ee` is rejected.
        symlink(decoy.path(), sym_dir.path().join("e2ee")).expect("create e2ee symlink");
        let err = sym_fence
            .mark_pending_wipe(account, &ws, "revoked", 1)
            .expect_err("symlink e2ee dir must be rejected");
        assert_eq!(err.kind, PortErrorKind::Conflict);
        let list_err = sym_fence
            .list_pending_wipes()
            .expect_err("list must reject symlink e2ee dir");
        assert_eq!(list_err.kind, PortErrorKind::Conflict);

        // Symlink at `pending_wipe.json` or `removed.json` is rejected.
        let file_sym_dir = TempDir::new().expect("file sym tempdir");
        let file_fence = E2eeWipeFenceStore::new(file_sym_dir.path());
        let ws_dir = file_fence.workspace_dir(account, &ws).expect("ws dir");
        fs::create_dir_all(&ws_dir).expect("create ws dir");
        let decoy_file = decoy.path().join("decoy.json");
        fs::write(&decoy_file, b"{}").expect("write decoy");
        symlink(&decoy_file, ws_dir.join("pending_wipe.json")).expect("create file symlink");

        let read_err = file_fence
            .is_pending_wipe(account, &ws)
            .expect_err("symlink pending_wipe.json must be rejected");
        assert_eq!(read_err.kind, PortErrorKind::Conflict);
        let scan = file_fence
            .list_pending_wipes()
            .expect("scan must report symlink pending_wipe.json per workspace");
        assert!(scan.iter().any(|entry| matches!(
            entry,
            Err(bad) if bad.workspace_id.as_deref() == Some(ws.0.as_str())
        )));

        // Corrupt pending_wipe.json is isolated as Err while healthy sibling returns Ok.
        let corrupt_dir = TempDir::new().expect("corrupt tempdir");
        let corrupt_fence = E2eeWipeFenceStore::new(corrupt_dir.path());
        let bad_ws = WorkspaceId("ws-corrupt".to_string());
        let good_ws = WorkspaceId("ws-healthy".to_string());
        let bad_ws_dir = corrupt_fence
            .workspace_dir(account, &bad_ws)
            .expect("bad ws dir");
        fs::create_dir_all(&bad_ws_dir).expect("create bad ws dir");
        fs::write(bad_ws_dir.join("pending_wipe.json"), b"{not valid json")
            .expect("write corrupt pending_wipe.json");
        let good_pending = corrupt_fence
            .mark_pending_wipe(account, &good_ws, "revoked", 200)
            .expect("mark healthy pending wipe");
        let mixed_scan = corrupt_fence
            .list_pending_wipes()
            .expect("mixed scan succeeds");
        assert!(mixed_scan.iter().any(|entry| matches!(
            entry,
            Err(bad) if bad.workspace_id.as_deref() == Some("ws-corrupt")
        )));
        assert!(mixed_scan.iter().any(|entry| matches!(
            entry,
            Ok(rec) if rec == &good_pending
        )));
    }
}
