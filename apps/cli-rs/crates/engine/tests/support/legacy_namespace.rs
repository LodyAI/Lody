//! Reproduce a pre-upgrade database with the original writer, only in test directories.

use loro_repo_engine::{AtRestKey, ClientRequest, OpenDirOptions, RepoEngine};
use std::path::Path;
use std::sync::Arc;

pub fn schema(root: &Path, namespace: &str) -> u32 {
    let file = root
        .join("namespaces")
        .join(format!("ns_{}.sqlite3", hex::encode(namespace)));
    let db =
        rusqlite::Connection::open_with_flags(file, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    db.query_row(
        "SELECT CAST(v AS INTEGER) FROM v2_meta WHERE k = 'schema_version'",
        [],
        |row| row.get(0),
    )
    .unwrap()
}

pub fn seal_legacy(root: &Path, namespace: &str, key: AtRestKey) {
    assert_eq!(schema(root, namespace), 1);
    let target = namespace.to_owned();
    let writer = RepoEngine::open_dir_with_at_rest_keys(
        root,
        OpenDirOptions {
            lock_directory: true,
            ..Default::default()
        },
        Arc::new(move |ns: &str| Ok((ns == target).then(|| key.clone()))),
    )
    .unwrap();
    // A status read opens storage without changing the workspace's rooms or remotes.
    drop(
        writer
            .execute(ClientRequest::GetRemoteStatus {
                namespace: namespace.into(),
                remote_id: None,
            })
            .unwrap(),
    );
    drop(writer);
    assert_eq!(schema(root, namespace), 2);
}
