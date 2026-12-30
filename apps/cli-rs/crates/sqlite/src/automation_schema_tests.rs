use super::*;

#[test]
fn opens_existing_v5_and_migrates_v4_waits_slot_columns() {
    let mut conn = Connection::open_in_memory().expect("open memory db");
    conn.execute_batch(
            "CREATE TABLE waits (
              id TEXT PRIMARY KEY,
              state TEXT NOT NULL,
              next_check_at INTEGER NOT NULL,
              payload TEXT NOT NULL,
              session_id TEXT,
              owner_user_id TEXT,
              invocation_id TEXT,
              created_at INTEGER,
              due_at INTEGER,
              run_pending INTEGER NOT NULL DEFAULT 0
            );
            INSERT INTO waits (id, state, next_check_at, payload, session_id, owner_user_id, created_at, due_at, run_pending)
            VALUES (
              'w1',
              'waiting',
              2000,
              '{\"id\":\"w1\",\"sessionId\":\"s1\",\"ownerUserId\":\"u1\",\"key\":\"slot-a\",\"createdAt\":1000,\"updatedAt\":1500,\"nextCheckAt\":2000}',
              's1',
              'u1',
              1000,
              2000,
              0
            );
            PRAGMA user_version = 4;",
        )
        .expect("seed v4");

    migrate_if_needed(&mut conn).expect("migrate v4 to v5");
    let ver: i32 = conn
        .query_row("PRAGMA user_version;", [], |r| r.get(0))
        .expect("read user_version");
    assert_eq!(ver, 5);
    let (slot_key, updated_at): (Option<String>, Option<i64>) = conn
        .query_row(
            "SELECT slot_key, updated_at FROM waits WHERE id = 'w1'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .expect("read backfilled columns");
    assert_eq!(slot_key.as_deref(), Some("slot-a"));
    assert_eq!(updated_at, Some(1500));

    migrate_if_needed(&mut conn).expect("reopen existing v5");
}
