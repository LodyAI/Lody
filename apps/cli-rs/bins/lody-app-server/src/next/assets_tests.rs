use super::*;
use serde_json::json;

struct TestStore {
    root: PathBuf,
    machine_id: String,
}

impl LocalAssetStore for TestStore {
    fn session_files_dir(&self, _workspace_id: &WorkspaceId) -> PathBuf {
        self.root.join("session-files")
    }

    fn machine_id(&self) -> &str {
        &self.machine_id
    }
}

fn ws() -> WorkspaceId {
    WorkspaceId("lw_local".to_owned())
}

fn sid(raw: &str) -> SessionId {
    SessionId(raw.to_owned())
}

fn msg_version(entry: &Value, id: &str) -> Revision {
    message::project(entry)
        .into_iter()
        .find(|row| row.id.0 == id)
        .expect("projected message")
        .version
}

fn png_with_dims(width: u32, height: u32, extra: usize) -> Vec<u8> {
    let mut out = vec![
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // signature
        0x00, 0x00, 0x00, 0x0d, // IHDR length = 13
        b'I', b'H', b'D', b'R',
    ];
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&[8, 2, 0, 0, 0]); // bit depth, color type, compression, filter, interlace
    out.extend_from_slice(&[0, 0, 0, 0]); // dummy CRC (header parser reads dimensions only)
    out.extend(std::iter::repeat_n(0x42u8, extra));
    out
}

fn png_bytes(extra: usize) -> Vec<u8> {
    png_with_dims(16, 16, extra)
}

fn gif_with_dims(width: u16, height: u16) -> Vec<u8> {
    let mut out = b"GIF89a".to_vec();
    out.extend_from_slice(&width.to_le_bytes());
    out.extend_from_slice(&height.to_le_bytes());
    out.extend_from_slice(&[0, 0, 0]);
    out
}

fn jpeg_with_dims(width: u16, height: u16) -> Vec<u8> {
    let mut out = vec![
        0xff, 0xd8, // SOI
        0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, // APP0 segment
        0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0, len=11, precision=8
    ];
    out.extend_from_slice(&height.to_be_bytes());
    out.extend_from_slice(&width.to_be_bytes());
    out.extend_from_slice(&[1, 1, 0x11, 0x00]); // 1 component
    out.extend_from_slice(&[0xff, 0xd9]); // EOI
    out
}

fn webp_vp8x_with_dims(width: u32, height: u32) -> Vec<u8> {
    let w = width - 1;
    let h = height - 1;
    let mut out = vec![
        b'R', b'I', b'F', b'F', 22, 0, 0, 0, // size
        b'W', b'E', b'B', b'P', b'V', b'P', b'8', b'X', 10, 0, 0, 0, // VP8X len=10
        0, 0, 0, 0, // flags
    ];
    out.extend_from_slice(&[
        (w & 0xff) as u8,
        ((w >> 8) & 0xff) as u8,
        ((w >> 16) & 0xff) as u8,
    ]);
    out.extend_from_slice(&[
        (h & 0xff) as u8,
        ((h >> 8) & 0xff) as u8,
        ((h >> 16) & 0xff) as u8,
    ]);
    out
}

fn write_asset(root: &Path, session: &str, subdir: &str, file_name: &str, bytes: &[u8]) -> PathBuf {
    let dir = root.join("session-files").join(session).join(subdir);
    fs::create_dir_all(&dir).expect("create dir");
    let path = dir.join(file_name);
    fs::write(&path, bytes).expect("write asset");
    path
}

fn read_all_chunks(
    store: &dyn LocalAssetStore,
    session: &SessionId,
    turn_id: &str,
    version: Revision,
    entry: &Value,
    item: &AssetItem,
    chunk_len: usize,
) -> Vec<u8> {
    let mut out = Vec::new();
    let mut offset = 0u64;
    loop {
        let resp = read_asset_chunk_with(
            store,
            &ws(),
            session,
            entry,
            ChunkParams {
                turn_id,
                version,
                asset_id: &item.asset_id,
                index: item.index,
                offset,
                length: chunk_len,
            },
        )
        .expect("chunk ok");
        let decoded = STANDARD.decode(&resp.base64).expect("valid base64");
        assert_eq!(decoded.len(), resp.length);
        out.extend_from_slice(&decoded);
        offset += resp.length as u64;
        if !resp.more {
            assert_eq!(offset, resp.total_bytes);
            break;
        }
    }
    out
}

#[test]
fn lists_and_chunks_verified_local_image_and_plain_text_without_leaking_internals() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store = TestStore {
        root: tmp.path().to_path_buf(),
        machine_id: "m-local".to_owned(),
    };
    let s = sid("sess-a");
    let img = png_bytes(1024);
    write_asset(tmp.path(), "sess-a", "images", "img-1.png", &img);

    let txt = "hello 中文 line 1\nline 2\n".repeat(400);
    let txt_sha = hex::encode(Sha256::digest(txt.as_bytes()));
    write_asset(tmp.path(), "sess-a", "files", "file-1", txt.as_bytes());

    let att_text = "local attachment text\n";
    let att_path = write_asset(
        tmp.path(),
        "sess-a",
        "attachments",
        "uuid-1.data",
        att_text.as_bytes(),
    );

    let entry = json!({
        "id": "u-1",
        "role": "user",
        "items": [
            {
                "type": "image_group",
                "images": [{
                    "localImageId": "img-1",
                    "imageId": "img-1",
                    "transport": "local",
                    "machineId": "m-local",
                    "storageSessionId": "sess-a",
                    "name": "../../dir/shot.png",
                    "mimeType": "image/jpeg"
                }]
            },
            {
                "type": "file",
                "fileId": "file-1",
                "fileName": "notes.md",
                "transport": "local",
                "machineId": "m-local",
                "mimeType": "text/markdown",
                "sha256": txt_sha
            },
            {
                "type": "local_attachment",
                "kind": "file",
                "machineId": "m-local",
                "path": att_path.to_string_lossy(),
                "fileName": "draft.txt",
                "mimeType": "text/plain"
            }
        ]
    });

    let ver = msg_version(&entry, "u-1");
    let list = list_assets_with(&store, &ws(), &s, "u-1", ver, &entry).expect("list ok");
    assert_eq!(list.items.len(), 3);

    // Image uses sniffed MIME (`image/png`), never the mismatched declared `image/jpeg`.
    let img_item = &list.items[0];
    assert!(img_item.readable);
    assert_eq!(img_item.kind, "image");
    assert_eq!(img_item.mime_type.as_deref(), Some("image/png"));
    assert_eq!(img_item.name.as_deref(), Some("shot.png"));
    assert_eq!(img_item.size_bytes, Some(img.len() as u64));

    let txt_item = &list.items[1];
    assert!(txt_item.readable);
    assert_eq!(txt_item.kind, "text");
    assert_eq!(txt_item.mime_type.as_deref(), Some("text/markdown"));

    let att_item = &list.items[2];
    assert!(att_item.readable);
    assert_eq!(att_item.kind, "text");

    // Ensure serialized metadata leaks no internal paths, storage IDs, machine IDs, or hashes.
    let serialized = serde_json::to_string(&list).expect("serialize");
    for secret in [
        "img-1",
        "file-1",
        "uuid-1.data",
        "m-local",
        "session-files",
        &txt_sha,
    ] {
        assert!(!serialized.contains(secret), "leaked {secret}");
    }

    // Multi-chunk roundtrip.
    assert_eq!(
        read_all_chunks(&store, &s, "u-1", ver, &entry, img_item, 300),
        img
    );
    assert_eq!(
        read_all_chunks(&store, &s, "u-1", ver, &entry, txt_item, 2048),
        txt.as_bytes()
    );
    assert_eq!(
        read_all_chunks(&store, &s, "u-1", ver, &entry, att_item, 64),
        att_text.as_bytes()
    );

    // Stale version or mismatched assetId fails closed.
    assert!(matches!(
        read_asset_chunk_with(
            &store,
            &ws(),
            &s,
            &entry,
            ChunkParams {
                turn_id: "u-1",
                version: ver,
                asset_id: "a1:0000000000000000",
                index: 0,
                offset: 0,
                length: 64,
            }
        ),
        Err(Error::Stale)
    ));
    assert!(matches!(
        list_assets_with(
            &store,
            &ws(),
            &s,
            "u-1",
            Revision(ver.0.wrapping_add(1)),
            &entry
        ),
        Err(Error::Stale)
    ));
}

#[test]
fn rejects_remote_cross_session_traversal_foreign_machine_and_unsafe_types() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store = TestStore {
        root: tmp.path().to_path_buf(),
        machine_id: "m-local".to_owned(),
    };
    let s = sid("sess-a");
    write_asset(tmp.path(), "sess-b", "images", "secret.png", &png_bytes(16));
    let other_att = write_asset(tmp.path(), "sess-b", "attachments", "b.data", b"secret");
    write_asset(
        tmp.path(),
        "sess-a",
        "images",
        "svg.png",
        b"<svg onload=alert(1)>",
    );
    write_asset(tmp.path(), "sess-a", "files", "bin.txt", b"abc\x00def");
    write_asset(tmp.path(), "sess-a", "files", "page.html", b"<h1>hi</h1>");
    let bad_sha_text = b"tampered";
    write_asset(tmp.path(), "sess-a", "files", "sha.txt", bad_sha_text);

    let entry = json!({
        "id": "u-sec",
        "role": "user",
        "items": [
            { "type": "image", "url": "https://example.com/a.png", "name": "remote.png" },
            { "type": "image", "localImageId": "secret", "transport": "local", "machineId": "m-local", "storageSessionId": "sess-b" },
            { "type": "local_attachment", "kind": "file", "machineId": "m-local", "path": other_att.to_string_lossy(), "mimeType": "text/plain" },
            { "type": "local_attachment", "kind": "file", "machineId": "m-local", "path": "/etc/passwd", "mimeType": "text/plain" },
            { "type": "image", "localImageId": "secret", "transport": "local", "machineId": "m-other" },
            { "type": "image", "localImageId": "svg", "transport": "local", "machineId": "m-local" },
            { "type": "file", "fileId": "bin.txt", "transport": "local", "machineId": "m-local", "mimeType": "text/plain" },
            { "type": "file", "fileId": "page.html", "transport": "local", "machineId": "m-local", "mimeType": "text/html" },
            { "type": "file", "fileId": "sha.txt", "transport": "local", "machineId": "m-local", "mimeType": "text/plain", "sha256": "0".repeat(64) }
        ]
    });
    let ver = msg_version(&entry, "u-sec");
    let list = list_assets_with(&store, &ws(), &s, "u-sec", ver, &entry).expect("list ok");
    let reasons: Vec<Option<&str>> = list.items.iter().map(|i| i.reason.as_deref()).collect();
    assert_eq!(
        reasons,
        vec![
            Some("unsupported_remote"),
            Some("cross_session"),
            Some("cross_session"),
            Some("unauthorized_source"),
            Some("unauthorized_source"),
            Some("unsupported_type"),
            Some("unsupported_type"),
            Some("unsupported_type"),
            None, // sha256 is verified on full chunk read
        ]
    );
    assert!(
        list.items
            .iter()
            .take(8)
            .all(|i| !i.readable && i.size_bytes.is_none() && i.mime_type.is_none())
    );

    // Tampered sha256 fails closed on chunk read.
    let sha_item = &list.items[8];
    assert!(matches!(
        read_asset_chunk_with(
            &store,
            &ws(),
            &s,
            &entry,
            ChunkParams {
                turn_id: "u-sec",
                version: ver,
                asset_id: &sha_item.asset_id,
                index: sha_item.index,
                offset: 0,
                length: 64,
            }
        ),
        Err(Error::Unconfirmed)
    ));
}

#[cfg(unix)]
#[test]
fn rejects_symlink_file_and_symlink_directory() {
    use std::os::unix::fs::symlink;

    let tmp = tempfile::tempdir().expect("tempdir");
    let store = TestStore {
        root: tmp.path().to_path_buf(),
        machine_id: "m-local".to_owned(),
    };
    let s = sid("sess-sym");
    let outside = tmp.path().join("outside.png");
    fs::write(&outside, png_bytes(32)).expect("outside");

    // 1. Symlink file inside images/.
    let img_dir = tmp
        .path()
        .join("session-files")
        .join("sess-sym")
        .join("images");
    fs::create_dir_all(&img_dir).expect("img_dir");
    symlink(&outside, img_dir.join("link.png")).expect("file symlink");

    // 2. Symlink files/ directory.
    let outside_dir = tmp.path().join("outside-files");
    fs::create_dir_all(&outside_dir).expect("outside_dir");
    fs::write(outside_dir.join("f.txt"), b"secret").expect("secret txt");
    let files_link = tmp
        .path()
        .join("session-files")
        .join("sess-sym")
        .join("files");
    symlink(&outside_dir, &files_link).expect("dir symlink");

    let entry = json!({
        "id": "u-sym",
        "role": "user",
        "items": [
            { "type": "image", "localImageId": "link", "transport": "local", "machineId": "m-local" },
            { "type": "file", "fileId": "f.txt", "transport": "local", "machineId": "m-local", "mimeType": "text/plain" }
        ]
    });
    let ver = msg_version(&entry, "u-sym");
    let list = list_assets_with(&store, &ws(), &s, "u-sym", ver, &entry).expect("list ok");
    assert_eq!(list.items[0].reason.as_deref(), Some("symlink_rejected"));
    assert_eq!(list.items[1].reason.as_deref(), Some("symlink_rejected"));
    assert!(!list.items[0].readable && !list.items[1].readable);
}

#[test]
fn enforces_size_bounds_and_concurrency_limit() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store = TestStore {
        root: tmp.path().to_path_buf(),
        machine_id: "m-local".to_owned(),
    };
    let s = sid("sess-big");
    let big_txt = vec![b'a'; (MAX_TEXT_ASSET_BYTES + 1) as usize];
    write_asset(tmp.path(), "sess-big", "files", "big.txt", &big_txt);
    let entry = json!({
        "id": "u-big",
        "role": "user",
        "items": [
            { "type": "file", "fileId": "big.txt", "transport": "local", "machineId": "m-local", "mimeType": "text/plain" }
        ]
    });
    let ver = msg_version(&entry, "u-big");
    let list = list_assets_with(&store, &ws(), &s, "u-big", ver, &entry).expect("list ok");
    assert!(!list.items[0].readable);
    assert_eq!(list.items[0].reason.as_deref(), Some("too_large"));

    let limiter = AssetLimiter::new(1);
    let permit = limiter.try_acquire().expect("first permit");
    assert!(matches!(limiter.try_acquire(), Err(Error::Busy)));
    drop(permit);
    assert!(limiter.try_acquire().is_ok());
}

#[test]
fn rejects_over_pixel_and_malformed_images_before_returning_bytes() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store = TestStore {
        root: tmp.path().to_path_buf(),
        machine_id: "m-local".to_owned(),
    };
    let s = sid("sess-img");
    write_asset(
        tmp.path(),
        "sess-img",
        "images",
        "bomb.png",
        &png_with_dims(5000, 5000, 16),
    );
    write_asset(
        tmp.path(),
        "sess-img",
        "images",
        "bad.png",
        b"\x89PNG\r\n\x1a\ngarbage",
    );
    write_asset(
        tmp.path(),
        "sess-img",
        "images",
        "ok.gif",
        &gif_with_dims(16, 16),
    );
    write_asset(
        tmp.path(),
        "sess-img",
        "images",
        "bomb.gif",
        &gif_with_dims(5000, 5000),
    );
    write_asset(
        tmp.path(),
        "sess-img",
        "images",
        "ok.jpg",
        &jpeg_with_dims(32, 24),
    );
    write_asset(
        tmp.path(),
        "sess-img",
        "images",
        "bomb.jpg",
        &jpeg_with_dims(6000, 4000),
    );
    write_asset(
        tmp.path(),
        "sess-img",
        "images",
        "ok.webp",
        &webp_vp8x_with_dims(64, 32),
    );
    write_asset(
        tmp.path(),
        "sess-img",
        "images",
        "bomb.webp",
        &webp_vp8x_with_dims(5000, 5000),
    );

    let entry_all = json!({
        "id": "u-img-all",
        "role": "user",
        "items": [
            { "type": "image", "localImageId": "bomb", "transport": "local", "machineId": "m-local" },
            { "type": "image", "localImageId": "bad", "transport": "local", "machineId": "m-local" }
        ]
    });
    let ver_all = msg_version(&entry_all, "u-img-all");
    let list_all =
        list_assets_with(&store, &ws(), &s, "u-img-all", ver_all, &entry_all).expect("list");
    assert_eq!(list_all.items[0].reason.as_deref(), Some("too_large"));
    assert_eq!(
        list_all.items[1].reason.as_deref(),
        Some("unsupported_type")
    );
    assert!(matches!(
        read_asset_chunk_with(
            &store,
            &ws(),
            &s,
            &entry_all,
            ChunkParams {
                turn_id: "u-img-all",
                version: ver_all,
                asset_id: &list_all.items[0].asset_id,
                index: 0,
                offset: 0,
                length: 64,
            }
        ),
        Err(Error::Unsupported)
    ));

    // Direct format header checks for GIF, JPEG, and WebP VP8X.
    for (name, mime, bytes, expected) in [
        (
            "ok.gif",
            SessionImageMime::Gif,
            gif_with_dims(16, 16),
            Ok((16, 16)),
        ),
        (
            "bomb.gif",
            SessionImageMime::Gif,
            gif_with_dims(5000, 5000),
            Ok((5000, 5000)),
        ),
        (
            "ok.jpg",
            SessionImageMime::Jpeg,
            jpeg_with_dims(32, 24),
            Ok((32, 24)),
        ),
        (
            "bomb.jpg",
            SessionImageMime::Jpeg,
            jpeg_with_dims(6000, 4000),
            Ok((6000, 4000)),
        ),
        (
            "ok.webp",
            SessionImageMime::Webp,
            webp_vp8x_with_dims(64, 32),
            Ok((64, 32)),
        ),
        (
            "bomb.webp",
            SessionImageMime::Webp,
            webp_vp8x_with_dims(5000, 5000),
            Ok((5000, 5000)),
        ),
    ] {
        let path = tmp
            .path()
            .join("session-files")
            .join("sess-img")
            .join("images")
            .join(name);
        let mut f = File::open(&path).expect("open");
        let got = parse_image_dimensions(&mut f, mime, &bytes);
        assert_eq!(got, expected, "{name}");
        let f2 = File::open(&path).expect("open2");
        let stamp = file_stamp(&f2.metadata().expect("meta"));
        let verified = verify_image_file(f2, stamp);
        if name.starts_with("bomb") {
            assert_eq!(verified.err(), Some("too_large"), "{name}");
        } else {
            assert!(verified.is_ok(), "{name}");
        }
    }
}

#[test]
fn text_lease_reuses_verified_snapshot_isolates_scopes_evicts_on_end_and_handles_split_utf8() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let store = TestStore {
        root: tmp.path().to_path_buf(),
        machine_id: "m-local".to_owned(),
    };
    let s = sid("sess-lease");
    // Place a 3-byte UTF-8 character across the 16 KiB streaming read boundary.
    let mut txt = "a".repeat(READ_BUF_BYTES - 1);
    txt.push('中');
    txt.push_str(&"b".repeat(128));
    let txt_sha = hex::encode(Sha256::digest(txt.as_bytes()));
    let file_path = write_asset(
        tmp.path(),
        "sess-lease",
        "files",
        "split.txt",
        txt.as_bytes(),
    );
    let entry = json!({
        "id": "u-lease",
        "role": "user",
        "items": [{
            "type": "file",
            "fileId": "split.txt",
            "transport": "local",
            "machineId": "m-local",
            "mimeType": "text/plain",
            "sha256": txt_sha
        }]
    });
    let ver = msg_version(&entry, "u-lease");
    let list = list_assets_with(&store, &ws(), &s, "u-lease", ver, &entry).expect("list");
    let item = &list.items[0];
    assert!(item.readable);

    let leases = Mutex::new(VerifiedTextLeases::default());
    let key_a = TextLeaseKey {
        connection_id: "conn-a".to_owned(),
        scope_id: 1,
        workspace_id: ws(),
        session_id: s.clone(),
        turn_id: "u-lease".to_owned(),
        version: ver,
        asset_id: item.asset_id.clone(),
        index: item.index,
    };
    let key_b = TextLeaseKey {
        connection_id: "conn-b".to_owned(),
        ..key_a.clone()
    };

    let c0 = read_asset_chunk_leased_with(
        &store,
        &ws(),
        &s,
        &entry,
        ChunkParams {
            turn_id: "u-lease",
            version: ver,
            asset_id: &item.asset_id,
            index: item.index,
            offset: 0,
            length: 8192,
        },
        Some((&key_a, &leases, 1_000)),
    )
    .expect("chunk 0");
    assert!(c0.more);
    assert_eq!(leases.lock().len(), 1);

    // Different connection cannot hit conn-a's lease; TTL expiry prunes deterministically.
    let stamp = file_stamp(&fs::metadata(&file_path).expect("meta"));
    assert!(leases.lock().get(&key_b, stamp, 1_000).is_none());
    assert!(
        leases
            .lock()
            .get(&key_a, stamp, 1_000 + TEXT_LEASE_TTL_MS - 1)
            .is_some()
    );
    assert!(
        leases
            .lock()
            .get(&key_a, stamp, 1_000 + TEXT_LEASE_TTL_MS * 2)
            .is_none()
    );
    assert_eq!(leases.lock().len(), 0);

    // Re-open at offset 0 and read remaining chunk to completion; lease must be released immediately.
    let c0 = read_asset_chunk_leased_with(
        &store,
        &ws(),
        &s,
        &entry,
        ChunkParams {
            turn_id: "u-lease",
            version: ver,
            asset_id: &item.asset_id,
            index: item.index,
            offset: 0,
            length: 8192,
        },
        Some((&key_a, &leases, 1_000)),
    )
    .expect("chunk 0 reopen");
    let c1 = read_asset_chunk_leased_with(
        &store,
        &ws(),
        &s,
        &entry,
        ChunkParams {
            turn_id: "u-lease",
            version: ver,
            asset_id: &item.asset_id,
            index: item.index,
            offset: 8192,
            length: MAX_CHUNK_BYTES,
        },
        Some((&key_a, &leases, 2_000)),
    )
    .expect("chunk 1");
    assert!(!c1.more);
    assert_eq!(leases.lock().len(), 0);

    let mut reassembled = STANDARD.decode(&c0.base64).expect("b64 0");
    reassembled.extend_from_slice(&STANDARD.decode(&c1.base64).expect("b64 1"));
    assert_eq!(reassembled, txt.as_bytes());

    // Evicting on file deletion after chunk 0 fails closed with Stale and drops the lease.
    let _ = read_asset_chunk_leased_with(
        &store,
        &ws(),
        &s,
        &entry,
        ChunkParams {
            turn_id: "u-lease",
            version: ver,
            asset_id: &item.asset_id,
            index: item.index,
            offset: 0,
            length: 8192,
        },
        Some((&key_a, &leases, 3_000)),
    )
    .expect("reopen chunk 0");
    fs::remove_file(&file_path).expect("remove");
    assert!(matches!(
        read_asset_chunk_leased_with(
            &store,
            &ws(),
            &s,
            &entry,
            ChunkParams {
                turn_id: "u-lease",
                version: ver,
                asset_id: &item.asset_id,
                index: item.index,
                offset: 8192,
                length: 8192,
            },
            Some((&key_a, &leases, 3_500)),
        ),
        Err(Error::Stale)
    ));
    assert_eq!(leases.lock().len(), 0);
}
