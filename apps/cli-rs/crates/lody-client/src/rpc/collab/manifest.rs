//! Compatibility reader for hosts advertising `codeCollabDiffBlobs` v1.
//! The host authorizes each manifest and blob independently. A cursor never grants blob access.

use std::collections::HashSet;
use std::io::Read;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use flate2::bufread::GzDecoder;
use lody_ports::{
    CODE_COLLAB_DIFF_MANIFEST_PATHS, CODE_COLLAB_DIFF_MAX_RAW_BYTES, CodeCollabDiffBlob,
    CodeCollabDiffEntryStatus as Status, CodeCollabDiffManifestEntry as Entry,
    CodeCollabOpenDiffManifestResponse as Manifest, CodeCollabReadBlobOk, PortResult,
    code_collab::is_valid_v3_root_id, is_valid_v3_diff_rel_path,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha1::{Digest as _, Sha1};
use sha2::{Digest, Sha256};

use super::{
    MobileDiff, check_response, decode_cursor, encode_cursor, forward_file_rpc, invalid, root_path,
    stale,
};

const PAGE_BYTES: usize = 64 * 1024;
// v1 authenticates a complete side, unlike v3's independently verifiable blocks.
const MAX_SIDE_BYTES: usize = 1024 * 1024;
const MAX_SIDE_PAGES: usize = 32;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListCursor {
    host: String,
    base: String,
    limited: bool,
}

fn parse_manifest(raw: Value, limit: usize, turn_id: Option<&str>) -> PortResult<Manifest> {
    if raw.get("status").unwrap_or(&serde_json::Value::Null) == "error" {
        check_response(&raw)?;
    }
    if raw.get("status").unwrap_or(&serde_json::Value::Null) == "ok" {
        // The optional base is the only v1 evidence of a Turn's identity in the reply.
        if let Some(base) = raw.get("base").and_then(serde_json::Value::as_str)
            && base.strip_prefix("turn:") != turn_id
        {
            return Err(stale());
        }
        let entries = raw
            .get("entries")
            .and_then(serde_json::Value::as_array)
            .ok_or_else(invalid)?;
        // Serde would otherwise treat an omitted side as a legitimate deletion.
        if raw.get("nextCursor").is_none()
            || entries.len() > limit
            || entries
                .iter()
                .any(|e| e.get("base").is_none() || e.get("head").is_none())
        {
            return Err(invalid());
        }
    }
    serde_json::from_value(raw).map_err(|_| invalid())
}

pub(super) async fn load(req: &MobileDiff<'_>) -> PortResult<Value> {
    let cursor: Option<ListCursor> = req.cursor.map(decode_cursor).transpose()?;
    let mut params = json!({
        "ownerSessionId": req.target.owner_session_id,
        "sessionId": req.session_id,
    });
    let limit = if let Some(path) = req.path {
        if cursor.is_some() {
            return Err(stale());
        }
        let (root, relative) = req.target.mounts.resolve(path, false);
        if root != "main" {
            crate::util::json_set(&mut params, "rootId", json!(root))?;
        }
        crate::util::json_set(&mut params, "path", json!(relative))?;
        1
    } else {
        if let Some(cursor) = &cursor {
            crate::util::json_set(&mut params, "cursor", json!(cursor.host))?;
        }
        (req.limit as usize).min(CODE_COLLAB_DIFF_MANIFEST_PATHS)
    };
    crate::util::json_set(&mut params, "limit", json!(limit))?;
    if let Some(turn_id) = req.turn_id {
        crate::util::json_set(&mut params, "turnId", json!(turn_id))?;
    } else if let Some(scope) = req.scope {
        crate::util::json_set(&mut params, "scope", json!(scope))?;
    }
    let raw = forward_file_rpc(
        req.runtime,
        req.target,
        "code-collab/open-diff-manifest",
        params,
    )
    .await?;
    match parse_manifest(raw, limit, req.turn_id)? {
        Manifest::Unavailable { reason } => {
            let mut reply = json!({"status":"unavailable","reason":reason});
            if let Some(path) = req.path {
                crate::util::json_set(&mut reply, "path", json!(path))?;
                crate::util::json_set(&mut reply, "base", json!(diff_base(req.turn_id)))?;
            }
            Ok(reply)
        }
        Manifest::Ok {
            base,
            entries,
            next_cursor,
        } => {
            if let Some(path) = req.path {
                let [entry] = entries.as_slice() else {
                    return Err(invalid());
                };
                if next_cursor.is_some() || req.target.mounts.resolve(path, false).1 != entry.path {
                    return Err(invalid());
                }
                detail(req, path, entry).await
            } else {
                changes(
                    base.unwrap_or_else(|| "HEAD".to_owned()),
                    entries,
                    next_cursor,
                    cursor,
                )
            }
        }
    }
}

fn diff_base(turn: Option<&str>) -> &'static str {
    if turn.is_some() { "turn" } else { "current" }
}

// TS combines project roots in a list using encodeSessionFilePath. Never pass that
// NUL-prefixed storage key to a native view or to read-blob as a filesystem path.
pub(super) fn display_path(path: &str) -> Option<String> {
    if let Some(key) = path.strip_prefix("\0lody-root:") {
        let (root, relative) = key.split_once('/')?;
        return (root != "main"
            && is_valid_v3_root_id(root)
            && is_valid_v3_diff_rel_path(relative))
        .then(|| format!("@{root}/{relative}"));
    }
    (root_path(path) == ("main", path) && is_valid_v3_diff_rel_path(path)).then(|| path.to_owned())
}

fn changes(
    base: String,
    entries: Vec<Entry>,
    next: Option<String>,
    previous: Option<ListCursor>,
) -> PortResult<Value> {
    if previous
        .as_ref()
        .is_some_and(|p| p.base != base || next.as_ref() == Some(&p.host))
    {
        return Err(stale());
    }
    if base.trim().is_empty()
        || base.len() > 4096
        || base.chars().any(char::is_control)
        || next
            .as_ref()
            .is_some_and(|n| n.is_empty() || n.len() > 256 || entries.is_empty())
    {
        return Err(invalid());
    }
    let mut limited = previous.is_some_and(|p| p.limited);
    let mut paths = HashSet::new();
    let mut files = Vec::with_capacity(entries.len());
    for entry in entries {
        let Some(path) = display_path(&entry.path) else {
            limited = true;
            continue;
        };
        if !paths.insert(path.clone()) {
            return Err(invalid());
        }
        let mut file = json!({"path":path});
        if let Some(add) = entry.add {
            crate::util::json_set(&mut file, "add", json!(add))?;
        }
        if let Some(del) = entry.del {
            crate::util::json_set(&mut file, "del", json!(del))?;
        }
        if entry.status == Status::Ok {
            let kind = match (entry.base, entry.head) {
                (None, Some(_)) => "added",
                (Some(_), None) => "deleted",
                (Some(_), Some(_)) => "modified",
                (None, None) => return Err(invalid()),
            };
            crate::util::json_set(&mut file, "kind", json!(kind))?;
        } else if entry.status == Status::Unavailable {
            limited = true;
            continue;
        }
        files.push(file);
    }
    let coverage = if limited {
        "limited"
    } else if next.is_some() {
        "partial"
    } else {
        "complete"
    };
    let mut reply = json!({"status":"ok","base":base,"files":files,"coverage":coverage});
    if let Some(host) = next {
        crate::util::json_set(
            &mut reply,
            "nextCursor",
            json!(encode_cursor(&ListCursor {
                host,
                base,
                limited
            })?),
        )?;
    }
    Ok(reply)
}

async fn detail(req: &MobileDiff<'_>, path: &str, entry: &Entry) -> PortResult<Value> {
    let base = diff_base(req.turn_id);
    let mut reply = json!({"status":"ok","path":path,"base":base,"coverage":"complete"});
    if let Some(add) = entry.add {
        crate::util::json_set(&mut reply, "add", json!(add))?;
    }
    if let Some(del) = entry.del {
        crate::util::json_set(&mut reply, "del", json!(del))?;
    }
    let placeholder = match entry.status {
        Status::Binary => Some("binary"),
        Status::TooLarge => Some("too_large"),
        Status::Ok => {
            if entry.base.is_none() && entry.head.is_none() {
                return Err(invalid());
            }
            let mut large = false;
            for blob in entry.base.iter().chain(entry.head.iter()) {
                validate_blob(blob)?;
                large |= blob.raw_bytes > MAX_SIDE_BYTES;
            }
            large.then_some("too_large")
        }
        _ => {
            let reason = entry
                .error
                .as_ref()
                .map(|e| json!(e.code))
                .unwrap_or_else(|| json!(entry.status));
            return Ok(json!({"status":"unavailable","base":base,"path":path,"reason":reason}));
        }
    };
    if let Some(kind) = placeholder {
        crate::util::json_set(&mut reply, "old", json!({"kind":kind}))?;
        crate::util::json_set(&mut reply, "new", json!({"kind":kind}))?;
        crate::util::json_set(&mut reply, "coverage", json!("limited"))?;
    } else {
        let (root, _) = req.target.mounts.resolve(path, false);
        crate::util::json_set(
            &mut reply,
            "old",
            side(req, root, entry.base.as_ref()).await?,
        )?;
        crate::util::json_set(
            &mut reply,
            "new",
            side(req, root, entry.head.as_ref()).await?,
        )?;
    }
    Ok(reply)
}

fn validate_blob(blob: &CodeCollabDiffBlob) -> PortResult<()> {
    let (kind, hash) = blob.key.split_once(':').ok_or_else(invalid)?;
    if !matches!((kind, hash.len()), ("git", 40 | 64) | ("sha256", 64))
        || !hash
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        || blob.raw_bytes > CODE_COLLAB_DIFF_MAX_RAW_BYTES
        || blob.format.encoding != "utf8"
    {
        return Err(invalid());
    }
    Ok(())
}

async fn side(
    req: &MobileDiff<'_>,
    root: &str,
    blob: Option<&CodeCollabDiffBlob>,
) -> PortResult<Value> {
    let Some(blob) = blob else {
        return Ok(json!({"kind":"missing"}));
    };
    let mut bytes = Vec::with_capacity(blob.raw_bytes);
    for _ in 0..MAX_SIDE_PAGES {
        if bytes.len() == blob.raw_bytes {
            break;
        }
        let length = PAGE_BYTES.min(blob.raw_bytes - bytes.len());
        let mut params = json!({
            "ownerSessionId":req.target.owner_session_id,
            "sessionId":req.session_id,
            "key":blob.key,
            "offset":bytes.len(),
            "length":length
        });
        if root != "main" {
            crate::util::json_set(&mut params, "rootId", json!(root))?;
        }
        let raw =
            forward_file_rpc(req.runtime, req.target, "code-collab/read-blob", params).await?;
        if raw.get("status").unwrap_or(&serde_json::Value::Null) == "error" {
            check_response(&raw)?;
        }
        let page = serde_json::from_value(raw).map_err(|_| invalid())?;
        append_page(&mut bytes, blob.raw_bytes, page)?;
    }
    let text = verified_text(blob, bytes)?;
    Ok(json!({"kind":"text","text":text}))
}

fn append_page(bytes: &mut Vec<u8>, total: usize, page: CodeCollabReadBlobOk) -> PortResult<()> {
    if page.offset != bytes.len()
        || page.total_bytes != total
        || page.length == 0
        || page.length > PAGE_BYTES.min(total.saturating_sub(bytes.len()))
        || page.encoding != "gzip-base64"
        || page.data.len() > 96 * 1024
    {
        return Err(invalid());
    }
    let compressed = STANDARD.decode(page.data).map_err(|_| invalid())?;
    let mut decoder = GzDecoder::new(compressed.as_slice());
    let len = decoder
        .by_ref()
        .take((page.length + 1) as u64)
        .read_to_end(bytes)
        .map_err(|_| invalid())?;
    if len != page.length || !decoder.into_inner().is_empty() {
        return Err(invalid());
    }
    Ok(())
}

fn verified_text(blob: &CodeCollabDiffBlob, bytes: Vec<u8>) -> PortResult<String> {
    if bytes.len() != blob.raw_bytes {
        return Err(invalid());
    }
    let matches = if let Some(oid) = blob.key.strip_prefix("git:") {
        let header = format!("blob {}\0", bytes.len());
        if oid.len() == 40 {
            hex::encode(
                Sha1::new()
                    .chain_update(header)
                    .chain_update(&bytes)
                    .finalize(),
            ) == oid
        } else {
            hex::encode(
                Sha256::new()
                    .chain_update(header)
                    .chain_update(&bytes)
                    .finalize(),
            ) == oid
        }
    } else {
        blob.key
            .strip_prefix("sha256:")
            .is_some_and(|hash| hex::encode(Sha256::digest(&bytes)) == hash)
    };
    if !matches {
        return Err(stale());
    }
    String::from_utf8(bytes).map_err(|_| invalid())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use std::io::Write;

    fn page(offset: usize, data: &[u8], total_bytes: usize) -> CodeCollabReadBlobOk {
        let mut writer = GzEncoder::new(Vec::new(), Compression::fast());
        writer.write_all(data).unwrap();
        CodeCollabReadBlobOk {
            offset,
            length: data.len(),
            total_bytes,
            encoding: "gzip-base64".to_owned(),
            data: STANDARD.encode(writer.finish().unwrap()),
        }
    }

    fn descriptor(key: &str, length: usize) -> CodeCollabDiffBlob {
        serde_json::from_value(json!({
            "key":key, "rawBytes":length, "format":{"encoding":"utf8"}
        }))
        .unwrap()
    }

    #[test]
    fn diff_checks_git_object_identity_and_raw_digests_after_short_reads() {
        for key in [
            "git:f2ba8f84ab5c1bce84a7b441cb1959cfc7093b7f",
            "git:c1cf6e465077930e88dc5136641d402f72a229ddd996f627d60e9639eaba35a6",
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        ] {
            let blob = descriptor(key, 3);
            let mut bytes = Vec::new();
            append_page(&mut bytes, 3, page(0, b"a", 3)).unwrap();
            assert!(append_page(&mut bytes, 3, page(0, b"ab", 3)).is_err());
            assert!(append_page(&mut bytes, 3, page(1, b"bc", 4)).is_err());
            assert!(append_page(&mut bytes, 3, page(1, b"", 3)).is_err());
            append_page(&mut bytes, 3, page(1, b"bc", 3)).unwrap();
            assert_eq!(verified_text(&blob, bytes).unwrap(), "abc");
            assert!(verified_text(&blob, b"abd".to_vec()).is_err());
        }
        let utf8 = "\u{feff}文件\r\n".as_bytes();
        let blob = descriptor(
            &format!("sha256:{}", hex::encode(Sha256::digest(utf8))),
            utf8.len(),
        );
        let mut bytes = Vec::new();
        append_page(&mut bytes, utf8.len(), page(0, &utf8[..4], utf8.len())).unwrap();
        append_page(&mut bytes, utf8.len(), page(4, &utf8[4..], utf8.len())).unwrap();
        assert_eq!(verified_text(&blob, bytes).unwrap().as_bytes(), utf8);
    }

    #[test]
    fn invalid_or_oversized_gzip_never_becomes_a_mobile_diff() {
        let mut overrun = page(0, &[0; 1024], 1);
        overrun.length = 1;
        let mut bytes = Vec::new();
        assert!(append_page(&mut bytes, 1, overrun).is_err());
        assert!(bytes.len() <= 2);
        let mut concatenated = page(0, b"abc", 3);
        let mut compressed = STANDARD.decode(&concatenated.data).unwrap();
        compressed.extend_from_within(..);
        concatenated.data = STANDARD.encode(compressed);
        assert!(append_page(&mut Vec::new(), 3, concatenated).is_err());
        let missing_side = json!({"status":"ok", "entries":[{"path":"a","status":"ok","base":null}], "nextCursor":null});
        assert!(parse_manifest(missing_side, 1, None).is_err());
    }

    #[test]
    fn member_paths_are_round_trippable_and_partial_failures_survive_paging() {
        let key = "sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let raw = json!({"status":"ok", "base":"project","entries":[
            {"path":"\0lody-root:member:backend/src/lib.rs","status":"ok","head":descriptor(key, 0),"base":null},
            {"path":"private","status":"unavailable","head":null,"base":null}
        ],"nextCursor":"id:2"});
        assert!(parse_manifest(raw.clone(), 2, Some("turn-1")).is_err());
        let Manifest::Ok {
            base,
            entries,
            next_cursor,
        } = parse_manifest(raw, 2, None).unwrap()
        else {
            panic!()
        };
        let reply = changes(base.unwrap(), entries, next_cursor, None).unwrap();
        assert_eq!(
            reply["files"],
            json!([{"path":"@member:backend/src/lib.rs","kind":"added"}])
        );
        assert_eq!(
            root_path(reply["files"][0]["path"].as_str().unwrap()),
            ("member:backend", "src/lib.rs")
        );
        assert_eq!(reply["coverage"], "limited");
        let cursor = reply["nextCursor"].as_str().unwrap();
        let prior = || Some(decode_cursor::<ListCursor>(cursor).unwrap());
        assert!(changes("other".to_owned(), vec![], None, prior()).is_err());
        assert!(
            changes(
                "project".to_owned(),
                vec![],
                Some("id:2".to_owned()),
                prior()
            )
            .is_err()
        );
        let last = changes("project".to_owned(), vec![], None, prior()).unwrap();
        assert_eq!(last["coverage"], "limited");
        assert!(last.get("nextCursor").is_none());
    }
}
