#![forbid(unsafe_code)]

use async_trait::async_trait;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use bytes::Bytes;
use cloudfs_core::{
    AccessMode, BatchStore, BatchWriteItem, CloudFsError, CloudFsResult, CredentialProvider,
    FindQuery, FsCredential, FsStore, SearchQuery, SecretString, StaticCredentialProvider,
    VolumePath, VolumeTarget, WriteOptions,
};
use cloudfs_tidbfs::{TiDbFsConfig, TiDbFsStore};
use futures_util::stream;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use tokio::net::TcpListener;
use url::Url;

struct CountingRefreshProvider {
    refreshes: AtomicUsize,
    fresh_token: String,
}

#[async_trait]
impl CredentialProvider for CountingRefreshProvider {
    async fn get_token(
        &self,
        _target: &VolumeTarget,
        _access: AccessMode,
    ) -> CloudFsResult<FsCredential> {
        Ok(FsCredential {
            token: SecretString::new("expired-token"),
            expires_at_ms: None,
        })
    }

    async fn refresh_token(
        &self,
        _target: &VolumeTarget,
        _access: AccessMode,
    ) -> CloudFsResult<FsCredential> {
        self.refreshes.fetch_add(1, Ordering::SeqCst);
        Ok(FsCredential {
            token: SecretString::new(self.fresh_token.clone()),
            expires_at_ms: None,
        })
    }
}

async fn spawn_test_server(router: Router) -> Url {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind loopback");
    let addr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        drop(axum::serve(listener, router).await);
    });
    Url::parse(&format!("http://{addr}")).expect("loopback url")
}

#[tokio::test]
async fn auth_refreshes_at_most_once_on_401_and_never_loops() {
    let router = Router::new().route(
        "/v1/fs/{*path}",
        get(|headers: HeaderMap| async move {
            let auth = headers
                .get("authorization")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if auth == "Bearer valid-refreshed-token" {
                (StatusCode::OK, Bytes::from_static(b"ok"))
            } else {
                (StatusCode::UNAUTHORIZED, Bytes::from_static(b"expired"))
            }
        }),
    );
    let endpoint = spawn_test_server(router).await;

    // Case 1: first token is expired, refreshed token succeeds -> exactly 1 refresh.
    let provider_ok = Arc::new(CountingRefreshProvider {
        refreshes: AtomicUsize::new(0),
        fresh_token: "valid-refreshed-token".to_owned(),
    });
    let cfg = TiDbFsConfig::from_regional("local-test", endpoint.clone(), VolumePath::root())
        .expect("config");
    let store = TiDbFsStore::new(cfg, Arc::clone(&provider_ok) as Arc<dyn CredentialProvider>)
        .expect("store");
    let content = store
        .read(&VolumePath::parse("note.md").expect("path"))
        .await
        .expect("should succeed after single refresh");
    assert_eq!(content.bytes, Bytes::from_static(b"ok"));
    assert_eq!(provider_ok.refreshes.load(Ordering::SeqCst), 1);

    // Case 2: refreshed token is still rejected -> fails closed with TokenExpired, still <= 1 refresh.
    let provider_bad = Arc::new(CountingRefreshProvider {
        refreshes: AtomicUsize::new(0),
        fresh_token: "still-invalid-token".to_owned(),
    });
    let cfg2 =
        TiDbFsConfig::from_regional("local-test", endpoint, VolumePath::root()).expect("config");
    let store2 = TiDbFsStore::new(
        cfg2,
        Arc::clone(&provider_bad) as Arc<dyn CredentialProvider>,
    )
    .expect("store");
    let err = store2
        .read(&VolumePath::parse("note.md").expect("path"))
        .await
        .expect_err("must fail closed after one refresh");
    assert!(matches!(err, CloudFsError::TokenExpired { .. }));
    assert_eq!(provider_bad.refreshes.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn prefix_containment_and_error_classification() {
    let observed_path = Arc::new(tokio::sync::Mutex::new(String::new()));
    let observed_clone = Arc::clone(&observed_path);

    let router = Router::new().route(
        "/v1/fs/{*path}",
        put(
            move |axum::extract::Path(path): axum::extract::Path<String>| {
                let observed = Arc::clone(&observed_clone);
                async move {
                    *observed.lock().await = path.clone();
                    if path.ends_with("quota.md") {
                        (
                            StatusCode::INSUFFICIENT_STORAGE,
                            Json(json!({ "error": "storage quota exceeded" })),
                        )
                    } else if path.ends_with("denied.md") {
                        (
                            StatusCode::FORBIDDEN,
                            Json(json!({ "error": "path outside token scope" })),
                        )
                    } else {
                        (
                            StatusCode::CONFLICT,
                            Json(json!({ "error": "revision mismatch", "server_revision": 7 })),
                        )
                    }
                }
            },
        ),
    );
    let endpoint = spawn_test_server(router).await;
    let prefix = VolumePath::parse("memories/bot-1").expect("prefix");
    let cfg = TiDbFsConfig::from_regional("local-test", endpoint, prefix).expect("config");
    let store =
        TiDbFsStore::new(cfg, Arc::new(StaticCredentialProvider::new("tok"))).expect("store");

    let err_quota = store
        .write(
            &VolumePath::parse("quota.md").expect("path"),
            Bytes::from_static(b"x"),
            WriteOptions::unconditional(),
        )
        .await
        .expect_err("quota");
    assert!(matches!(err_quota, CloudFsError::QuotaExceeded { .. }));
    assert_eq!(*observed_path.lock().await, "memories/bot-1/quota.md");

    let err_scope = store
        .write(
            &VolumePath::parse("denied.md").expect("path"),
            Bytes::from_static(b"x"),
            WriteOptions::unconditional(),
        )
        .await
        .expect_err("scope");
    assert!(matches!(err_scope, CloudFsError::ScopeDenied { .. }));

    let err_cas = store
        .write(
            &VolumePath::parse("cas.md").expect("path"),
            Bytes::from_static(b"x"),
            WriteOptions::if_revision(3),
        )
        .await
        .expect_err("cas");
    assert!(matches!(
        err_cas,
        CloudFsError::RevisionConflict {
            actual: Some(7),
            ..
        }
    ));
}

#[derive(Clone)]
struct UploadAbortState {
    aborted: Arc<AtomicBool>,
    part_put_url: Arc<tokio::sync::RwLock<String>>,
}

#[tokio::test]
async fn large_stream_upload_aborts_server_upload_on_part_failure() {
    let state = UploadAbortState {
        aborted: Arc::new(AtomicBool::new(false)),
        part_put_url: Arc::new(tokio::sync::RwLock::new(String::new())),
    };

    let router = Router::new()
        .route(
            "/v2/uploads/initiate",
            post(|| async {
                Json(json!({
                    "upload_id": "up_123",
                    "part_size": 10,
                    "total_parts": 1
                }))
            }),
        )
        .route(
            "/v2/uploads/up_123/presign-batch",
            post(|State(st): State<UploadAbortState>| async move {
                let url = st.part_put_url.read().await.clone();
                Json(json!({
                    "parts": [{ "number": 1, "url": url, "size": 10 }]
                }))
            }),
        )
        .route(
            "/mock-s3/part-1",
            put(|| async { (StatusCode::INTERNAL_SERVER_ERROR, "s3 transient failure") }),
        )
        .route(
            "/v2/uploads/up_123/abort",
            post(|State(st): State<UploadAbortState>| async move {
                st.aborted.store(true, Ordering::SeqCst);
                StatusCode::OK
            }),
        )
        .with_state(state.clone());

    let endpoint = spawn_test_server(router).await;
    *state.part_put_url.write().await = format!("{endpoint}mock-s3/part-1");

    let cfg = TiDbFsConfig::from_regional("local-test", endpoint, VolumePath::root())
        .expect("config")
        .with_inline_threshold_bytes(4);
    let store =
        TiDbFsStore::new(cfg, Arc::new(StaticCredentialProvider::new("tok"))).expect("store");

    let body = Bytes::from_static(b"0123456789");
    let byte_stream = Box::pin(stream::once(async move { Ok(body) }));
    let err = store
        .write_stream(
            &VolumePath::parse("big.bin").expect("path"),
            byte_stream,
            10,
            WriteOptions::unconditional(),
        )
        .await
        .expect_err("part upload failure must surface error");
    assert!(matches!(err, CloudFsError::Unavailable { .. }));
    assert!(
        state.aborted.load(Ordering::SeqCst),
        "failed multipart upload must invoke server abort to avoid leaked reservations"
    );
}

#[derive(Clone, Default)]
struct WireParityState {
    saw_rename_query: Arc<AtomicBool>,
    saw_copy_query: Arc<AtomicBool>,
    saw_find_size_params: Arc<AtomicBool>,
    saw_batch_write_data_field: Arc<AtomicBool>,
    saw_v2_initiate_description: Arc<AtomicBool>,
}

#[tokio::test]
async fn tidbfs_wire_protocol_and_presigned_url_redaction() {
    let state = WireParityState::default();

    let router = Router::new()
        .route(
            "/v1/fs:batch-stat",
            post(|| async {
                Json(json!({
                    "results": [
                        { "path": "/a.md", "status": 200, "size": 5, "revision": 3 },
                        { "path": "/missing.md", "status": 404, "error": "not found" }
                    ]
                }))
            }),
        )
        .route(
            "/v1/fs:batch-read-small",
            post(|| async {
                Json(json!({
                    "results": [
                        { "path": "/a.md", "status": 200, "data": "aGVsbG8=", "size": 5, "revision": 2 },
                        { "path": "/empty.md", "status": 200, "size": 0, "revision": 1 }
                    ]
                }))
            }),
        )
        .route(
            "/v1/fs:batch-write",
            post(|State(st): State<WireParityState>, Json(body): Json<Value>| async move {
                let first = &body["items"][0];
                if first.get("data").and_then(Value::as_str) == Some("aGVsbG8=")
                    && first.get("content_base64").is_none()
                {
                    st.saw_batch_write_data_field.store(true, Ordering::SeqCst);
                }
                Json(json!({
                    "results": [
                        { "path": "/a.md", "status": 200, "revision": 4 }
                    ]
                }))
            }),
        )
        .route(
            "/v1/fs/",
            get(
                |State(st): State<WireParityState>, Query(params): Query<HashMap<String, String>>| async move {
                    if params.contains_key("find") {
                        if params.get("minsize").map(String::as_str) == Some("10")
                            && params.get("maxsize").map(String::as_str) == Some("99")
                        {
                            st.saw_find_size_params.store(true, Ordering::SeqCst);
                        }
                        return Json(json!([
                            { "path": "/found.md", "size_bytes": 42 }
                        ]));
                    }
                    // Drive9 grep returns a raw JSON array, not an object wrapper.
                    Json(json!([
                        { "path": "/hit.md", "size_bytes": 12, "snippet": "matched line" }
                    ]))
                },
            ),
        )
        .route(
            "/v1/fs/{*path}",
            get(|| async { (StatusCode::OK, Bytes::from_static(b"plain")) }).post(
                |State(st): State<WireParityState>, Query(params): Query<HashMap<String, String>>| async move {
                    if params.contains_key("rename") {
                        st.saw_rename_query.store(true, Ordering::SeqCst);
                    }
                    if params.contains_key("copy") {
                        st.saw_copy_query.store(true, Ordering::SeqCst);
                    }
                    StatusCode::OK
                },
            ),
        )
        .route(
            "/v2/uploads/initiate",
            post(|State(st): State<WireParityState>, Json(body): Json<Value>| async move {
                if body.get("description").and_then(Value::as_str) == Some("artifact desc") {
                    st.saw_v2_initiate_description.store(true, Ordering::SeqCst);
                }
                Json(json!({
                    "upload_id": "up_redact",
                    "part_size": 4,
                    "total_parts": 1
                }))
            }),
        )
        .route(
            "/v2/uploads/up_redact/presign-batch",
            post(|| async {
                // Closed loopback port with synthetic S3 signature parameters to force transport failure.
                Json(json!({
                    "parts": [{
                        "number": 1,
                        "url": "http://127.0.0.1:1/bucket/obj?X-Amz-Signature=SECRET_SIG_999",
                        "size": 4
                    }]
                }))
            }),
        )
        .route("/v2/uploads/up_redact/abort", post(|| async { StatusCode::OK }))
        .with_state(state.clone());

    let endpoint = spawn_test_server(router).await;
    let cfg = TiDbFsConfig::from_regional("local-test", endpoint, VolumePath::root())
        .expect("config")
        .with_inline_threshold_bytes(4);
    let store =
        TiDbFsStore::new(cfg, Arc::new(StaticCredentialProvider::new("tok"))).expect("store");

    // 1. BatchStore upstream wire fields (`status` and `data`, including 0-byte omitted `data`).
    let a = VolumePath::parse("a.md").expect("valid");
    let missing = VolumePath::parse("missing.md").expect("valid");
    let empty = VolumePath::parse("empty.md").expect("valid");

    let stats = store
        .batch_stat(&[a.clone(), missing])
        .await
        .expect("batch_stat");
    assert_eq!(stats[0].status, 200);
    assert_eq!(stats[0].stat.as_ref().and_then(|s| s.revision), Some(3));
    assert_eq!(stats[1].status, 404);
    assert!(stats[1].stat.is_none());

    let reads = store
        .batch_read_small(&[a.clone(), empty], None)
        .await
        .expect("batch_read_small");
    assert_eq!(reads[0].bytes, Some(Bytes::from_static(b"hello")));
    assert_eq!(reads[1].bytes, Some(Bytes::new()));

    let writes = store
        .batch_write(&[BatchWriteItem {
            path: a.clone(),
            data: Bytes::from_static(b"hello"),
            expected_revision: None,
        }])
        .await
        .expect("batch_write");
    assert_eq!(writes[0].status, 200);
    assert!(state.saw_batch_write_data_field.load(Ordering::SeqCst));

    // 2. Search/Find raw JSON array + minsize/maxsize params.
    let hits = store
        .search(SearchQuery {
            query: "matched".to_owned(),
            prefix: VolumePath::root(),
            limit: None,
        })
        .await
        .expect("search");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path.as_str(), "hit.md");

    let found = store
        .find(FindQuery {
            min_size_bytes: Some(10),
            max_size_bytes: Some(99),
            ..FindQuery::default()
        })
        .await
        .expect("find");
    assert_eq!(found.len(), 1);
    assert!(state.saw_find_size_params.load(Ordering::SeqCst));

    // 3. Rename/copy query flags & GET missing X-Dat9-Revision -> None (never 0).
    store
        .rename(&a, &VolumePath::parse("b.md").expect("valid"), true)
        .await
        .expect("rename");
    store
        .copy(&a, &VolumePath::parse("c.md").expect("valid"))
        .await
        .expect("copy");
    assert!(state.saw_rename_query.load(Ordering::SeqCst));
    assert!(state.saw_copy_query.load(Ordering::SeqCst));

    let read_no_rev = store.read(&a).await.expect("read");
    assert_eq!(read_no_rev.stat.revision, None);

    // 4. `write()` at the exact threshold (`size == inline_threshold_bytes == 4`) routes to
    //    /v2/uploads/initiate (matching Drive9 `IsLargeFile`), sends `description`, and redacts
    //    presigned URL credentials on transport error.
    let mut opts = WriteOptions::unconditional();
    opts.description = Some("artifact desc".to_owned());
    let err = store
        .write(
            &VolumePath::parse("exact-threshold.bin").expect("valid"),
            Bytes::from_static(b"0123"),
            opts,
        )
        .await
        .expect_err("presigned PUT to closed port must fail");
    assert!(state.saw_v2_initiate_description.load(Ordering::SeqCst));
    let rendered = format!("{err}");
    assert!(
        !rendered.contains("SECRET_SIG_999") && !rendered.contains("X-Amz-Signature"),
        "presigned URL credentials leaked in error: {rendered}"
    );
}
