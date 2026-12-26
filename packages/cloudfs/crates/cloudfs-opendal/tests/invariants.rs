#![forbid(unsafe_code)]

use bytes::Bytes;
use cloudfs_core::{
    ByteStream, CloudFsError as Error, FileKind, FindQuery, FsStore, MigrationOptions, Revision,
    SearchQuery, VolumeMigrator, VolumePath, WriteOptions,
};
use cloudfs_local::{LocalFsStore, LocalFsStoreConfig};
use cloudfs_opendal::OpenDalFsStore;
use futures_util::stream;
use opendal::{Operator, services};
use std::sync::Arc;
use tempfile::tempdir;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn path(s: &str) -> VolumePath {
    VolumePath::parse_prefix(s).unwrap()
}

fn payload() -> ByteStream {
    Box::pin(stream::iter([
        Ok(Bytes::from("One\n")),
        Ok(Bytes::from("Two")),
    ]))
}

#[tokio::test]
async fn memory_volume() -> TestResult {
    contract(Operator::new(services::Memory::default())?).await
}

#[tokio::test]
async fn filesystem_volume() -> TestResult {
    let root = tempdir()?;
    let staging = tempdir()?;
    let op = Operator::new(
        services::Fs::default()
            .root(root.path().to_str().unwrap())
            .atomic_write_dir(staging.path().to_str().unwrap()),
    )?;
    contract(op.clone()).await?;

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(staging.path(), root.path().join("link"))?;
        let store = OpenDalFsStore::new(op, path("link"));
        assert!(matches!(
            store
                .write(&path("escape"), Bytes::new(), Default::default())
                .await,
            Err(Error::InvalidPath { .. })
        ));
        assert!(!staging.path().join("escape").exists());
    }
    Ok(())
}

async fn contract(op: Operator) -> TestResult {
    let store = OpenDalFsStore::new(op.clone(), path("tenant/a"));
    let root = path("");
    let dir = path("docs");
    let file = path("docs/sub/a.txt");
    let copy = path("docs/b.txt");
    op.write("tenant/ab/other", "keep").await?;
    assert!(matches!(
        store.stat(&root).await,
        Err(Error::NotFound { .. })
    ));
    assert!(matches!(
        store.list(&dir).await,
        Err(Error::NotFound { .. })
    ));
    assert!(matches!(
        store.delete(&root, None).await,
        Err(Error::InvalidPath { .. })
    ));
    store.mkdir(&root).await?;
    store.mkdir(&path("empty")).await?;
    assert!(store.list(&path("empty")).await?.is_empty());
    assert!(store.delete(&path("empty"), None).await?);

    let written = store
        .write_stream(&file, payload(), 7, WriteOptions::create_only())
        .await?;
    assert_eq!((written.size_bytes, written.revision), (7, None));
    assert_eq!(store.stat(&root).await?.kind, FileKind::Directory);
    assert_eq!(
        op.read("tenant/a/docs/sub/a.txt").await?.to_bytes(),
        "One\nTwo"
    );
    assert!(matches!(
        store
            .write(&file, Bytes::new(), WriteOptions::create_only())
            .await,
        Err(Error::RevisionConflict { .. })
    ));
    for opts in [
        WriteOptions::if_etag("\"old\""),
        WriteOptions::if_revision(Revision::INITIAL),
    ] {
        assert!(matches!(
            store.write(&file, Bytes::new(), opts).await,
            Err(Error::Unsupported { .. })
        ));
    }
    for size in [6, 8] {
        assert!(matches!(
            store
                .write_stream(&file, payload(), size, Default::default())
                .await,
            Err(Error::InvalidArgument { .. })
        ));
    }
    assert!(matches!(
        store.delete(&file, Some(Revision::INITIAL)).await,
        Err(Error::Unsupported { .. })
    ));
    assert!(matches!(
        store.mkdir(&file.join_segment("child")?).await,
        Err(Error::AlreadyExists { .. })
    ));
    let content = store.read(&file).await?;
    assert_eq!(content.bytes, "One\nTwo");
    assert_eq!(content.stat.path, file);
    store.copy(&file, &copy).await?;
    let stream = store.read_stream(&copy).await?;
    assert_eq!(
        cloudfs_core::collect_sized_stream(stream, 7, &copy).await?,
        content.bytes
    );
    let entries = store.list(&dir).await?;
    assert_eq!(entries.len(), 2);
    assert_eq!((&entries[0].path, entries[0].size_bytes), (&copy, 7));
    assert_eq!(entries[1].path, path("docs/sub"));
    assert_eq!(entries[1].kind, FileKind::Directory);
    assert!(matches!(
        store.delete(&dir, None).await,
        Err(Error::AlreadyExists { .. })
    ));

    let hits = store
        .search(SearchQuery {
            query: "two".into(),
            prefix: dir.clone(),
            limit: Some(1),
        })
        .await?;
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, copy);
    assert_eq!(hits[0].snippet.as_deref(), Some("Two"));
    let found = store
        .find(FindQuery {
            name_glob: Some("**/a.*".into()),
            min_size_bytes: Some(7),
            ..Default::default()
        })
        .await?;
    assert_eq!(found.len(), 1);
    assert_eq!(found[0].path, file);

    assert!(matches!(
        store.rename(&file, &copy, false).await,
        Err(Error::AlreadyExists { .. })
    ));
    if op.info().scheme() == "fs" {
        store.write(&copy, "old".into(), Default::default()).await?;
        store.rename(&file, &copy, true).await?;
        assert_eq!(store.read(&copy).await?.bytes, content.bytes);
        assert!(!store.delete(&file, None).await?);
    } else {
        assert!(matches!(
            store.rename(&file, &copy, true).await,
            Err(Error::Unsupported { .. })
        ));
        assert!(store.delete(&file, None).await?);
    }
    store.remove_all(&dir).await?;
    assert!(!store.delete(&copy, None).await?);
    store.write(&file, Bytes::new(), Default::default()).await?;
    store.remove_all(&root).await?;
    assert!(store.list(&root).await?.is_empty());
    assert_eq!(op.read("tenant/ab/other").await?.to_bytes(), "keep");
    Ok(())
}

#[tokio::test]
async fn verified_local_round_trip_preserves_tags_and_bytes() -> TestResult {
    let src = tempdir()?;
    let dst = tempdir()?;
    let source = Arc::new(LocalFsStore::open(LocalFsStoreConfig::new(src.path()))?);
    let target = Arc::new(LocalFsStore::open(LocalFsStoreConfig::new(dst.path()))?);
    let op = Operator::new(services::Memory::default())?;
    let remote = Arc::new(OpenDalFsStore::new(op, path("bucket")));
    let opts = MigrationOptions {
        verify_checksum: true,
        ..Default::default()
    };
    let file = path("nested/data");
    let data = Bytes::from(vec![0xfd; 160_000]);
    source
        .write(
            &file,
            data.clone(),
            WriteOptions::create_only()
                .with_tag("Case", "☁")
                .with_description("binary"),
        )
        .await?;
    source
        .write(&path("empty"), Bytes::new(), Default::default())
        .await?;
    assert!(matches!(
        source
            .write(&file, Bytes::new(), WriteOptions::if_etag("fake"))
            .await,
        Err(Error::Unsupported { .. })
    ));
    let up = VolumeMigrator::execute(source, remote.clone(), &opts, |_| {}).await?;
    assert!(up.verified);
    let tagged = remote
        .find(FindQuery {
            tag: Some(("Case".into(), "☁".into())),
            ..Default::default()
        })
        .await?;
    assert_eq!(tagged.len(), 1);
    assert_eq!(tagged[0].path, file);
    let down = VolumeMigrator::execute(remote, target.clone(), &opts, |_| {}).await?;
    assert!(down.verified);
    assert_eq!(down.transferred_files, 2);
    let restored = target.read(&file).await?;
    assert_eq!(restored.bytes, data);
    assert_eq!(restored.stat.description.as_deref(), Some("binary"));
    assert_eq!(restored.stat.tags["Case"], "☁");
    Ok(())
}

#[cfg(feature = "services-s3")]
#[tokio::test]
async fn etag_round_trip_and_failed_precondition() -> TestResult {
    use http::{Request, Response};
    use opendal::{Buffer, HttpBody, HttpTransport, HttpTransporter, OperationContext};

    #[derive(Clone)]
    struct Bucket;

    impl HttpTransport for Bucket {
        async fn fetch(&self, req: Request<Buffer>) -> opendal::Result<Response<HttpBody>> {
            let (status, body) = match req.method().as_str() {
                "HEAD" => (200, ""),
                "PUT" => match req.headers()["if-match"].to_str().unwrap() {
                    "\"abc\"" => (200, ""),
                    "\"stale\"" => (
                        412,
                        "<Error><Code>PreconditionFailed</Code><Message>private</Message></Error>",
                    ),
                    _ => panic!("unexpected ETag"),
                },
                _ => panic!("unexpected request"),
            };
            Ok(Response::builder()
                .status(status)
                .header(
                    "etag",
                    if req.method() == "HEAD" {
                        "\"abc\""
                    } else {
                        "\"new\""
                    },
                )
                .header("content-length", body.len())
                .body(HttpBody::new(
                    stream::iter([Ok(Buffer::from(body))]),
                    Some(body.len() as u64),
                ))
                .unwrap())
        }
    }

    let op = Operator::new(
        services::S3::default()
            .bucket("test-bucket")
            .region("us-east-1")
            .skip_signature()
            .disable_config_load()
            .disable_ec2_metadata(),
    )?
    .with_context(OperationContext::new().with_http_transport(HttpTransporter::new(Bucket)));
    let store = OpenDalFsStore::new(op, path(""));
    let key = path("object");
    let tag = store.stat(&key).await?.etag.unwrap();
    let result = store
        .write(&key, "data".into(), WriteOptions::if_etag(tag))
        .await?;
    assert_eq!(result.etag.as_deref(), Some("\"new\""));
    let error = store
        .write(&key, "data".into(), WriteOptions::if_etag("\"stale\""))
        .await
        .unwrap_err();
    assert!(matches!(error, Error::RevisionConflict { .. }));
    assert!(!format!("{error:?}").contains("private"));
    Ok(())
}
