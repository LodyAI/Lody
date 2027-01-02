//! Project bounded daemon reads onto native listDir/readFile/readFileChunk calls.
use super::paging::{Binding, page_limit};
use super::{
    LodyClientRuntime, ResolvedFileTarget, V3Context, check_response, decode_cursor,
    decode_v3_block, encode_cursor, forward_file_rpc, invalid, stale,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use lody_mobile_projection::{ListDirParams, ReadFileChunkParams};
use lody_ports::{
    PortResult,
    code_collab::is_valid_v3_opaque_token,
    code_collab_v3_files::{
        CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES, CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES as WINDOW,
        CODE_COLLAB_V3_MAX_FILE_READ_BYTES, CODE_COLLAB_V3_MAX_TEXT_BYTES,
        CodeCollabV3FileDescriptor as File, CodeCollabV3FileKind as Kind,
    },
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

#[derive(Serialize, Deserialize)]
struct DirCursor {
    cursor: String,
    revision: Option<String>,
    limited: bool,
}

pub(super) async fn directory(
    runtime: &LodyClientRuntime,
    target: &ResolvedFileTarget,
    p: &ListDirParams,
    display: &str,
) -> PortResult<Option<Value>> {
    let limit = page_limit(p.limit)?;
    let v3 = target.v3.as_ref().filter(|c| c.browse);
    if v3.is_none() && !target.on_demand {
        return if p.cursor.is_some() {
            Err(stale())
        } else {
            Ok(None)
        };
    }
    let binding = Binding::new(
        runtime,
        target,
        &p.session_id,
        "dir",
        json!([display, limit, v3.is_some()]),
    )?;
    let prev: Option<DirCursor> = p
        .cursor
        .as_deref()
        .map(|c| decode_cursor(&binding.open(c)?))
        .transpose()?;
    let (root, path) = target.mounts.resolve(display, true);
    let mut params = json!({"sessionId":p.session_id,"ownerSessionId":target.owner_session_id,"rootId":root,"path":path,"limit":limit});
    if let Some(c) = &prev {
        crate::util::json_set(&mut params, "cursor", json!(c.cursor))?;
    }
    let method = if let Some(ctx) = v3 {
        crate::util::json_set(&mut params, "hostInstance", json!(ctx.host_instance))?;
        crate::util::json_set(
            &mut params,
            "capabilityGeneration",
            json!(ctx.capability_generation),
        )?;
        crate::util::json_set(&mut params, "kind", json!("dir"))?;
        "code-collab/v3-query"
    } else {
        "code-collab/list-dir"
    };
    let response = forward_file_rpc(runtime, target, method, params).await?;
    check_response(&response)?;
    let result = dir_page(&response, path, limit, v3.is_some(), prev.as_ref())?;
    binding.wrap_page(result, None).map(Some)
}

fn dir_page(
    page: &Value,
    path: &str,
    limit: u32,
    v3: bool,
    prev: Option<&DirCursor>,
) -> PortResult<Value> {
    let entries = page
        .get("entries")
        .unwrap_or(&serde_json::Value::Null)
        .as_array()
        .filter(|v| v.len() <= limit as usize)
        .ok_or_else(invalid)?;
    let next = match page.get("nextCursor").unwrap_or(&serde_json::Value::Null) {
        Value::Null => None,
        Value::String(s) if is_valid_v3_opaque_token(s) && (v3 || s.len() <= 64) => Some(s),
        _ => return Err(invalid()),
    };
    if prev.is_some_and(|p| Some(&p.cursor) == next) {
        return Err(stale());
    }
    let mut limited = prev.is_some_and(|p| p.limited);
    let revision = if v3 {
        let revision = page
            .get("revision")
            .unwrap_or(&serde_json::Value::Null)
            .as_str()
            .filter(|r| is_valid_v3_opaque_token(r))
            .ok_or_else(invalid)?;
        if prev.is_some_and(|p| p.revision.as_deref() != Some(revision)) {
            return Err(stale());
        }
        if page.get("nextCursor").is_none()
            || !matches!(
                page.get("consistency").and_then(serde_json::Value::as_str),
                Some("live" | "snapshot")
            )
            || (page.get("coverage").unwrap_or(&serde_json::Value::Null) == "limited")
                != page.get("limitedReason").is_some()
        {
            return Err(invalid());
        }
        match page.get("coverage").and_then(serde_json::Value::as_str) {
            Some("partial") if next.is_some() => {}
            Some("complete") if next.is_none() => {}
            Some("limited")
                if page
                    .get("limitedReason")
                    .unwrap_or(&serde_json::Value::Null)
                    .as_str()
                    .is_some_and(|r| !r.is_empty()) =>
            {
                limited = true
            }
            _ => return Err(invalid()),
        }
        Some(revision.to_owned())
    } else {
        if page.get("path").and_then(serde_json::Value::as_str) != Some(path)
            || page.get("truncated").and_then(serde_json::Value::as_bool) != Some(next.is_some())
        {
            return Err(invalid());
        }
        None
    };
    let mut projected = Vec::with_capacity(entries.len());
    let mut names = std::collections::HashSet::new();
    for entry in entries {
        if v3
            && entry.get("error").unwrap_or(&serde_json::Value::Null) == "item_too_large"
            && page.get("coverage").unwrap_or(&serde_json::Value::Null) == "limited"
        {
            continue;
        }
        let name = entry
            .get("name")
            .unwrap_or(&serde_json::Value::Null)
            .as_str()
            .filter(|n| {
                !n.is_empty()
                    && n.len() <= 4096
                    && !n.contains(['/', '\\', '\0'])
                    && !matches!(*n, "." | "..")
            })
            .ok_or_else(invalid)?;
        // Native mount names at the root are reserved. Emitting a real folder
        // with that name would later open a different root.
        if path.is_empty()
            && name
                .strip_prefix('@')
                .is_some_and(lody_ports::code_collab::is_valid_v3_root_id)
        {
            limited = true;
            continue;
        }
        if !names.insert(name) {
            return Err(invalid());
        }
        let kind = match entry.get("kind").and_then(serde_json::Value::as_str) {
            Some("file") => "file",
            Some("dir") => "directory",
            Some("symlink" | "special") => {
                limited = true;
                continue;
            }
            _ => return Err(invalid()),
        };
        projected.push(json!({"name":name,"type":kind}));
    }
    let coverage = if limited {
        "limited"
    } else if next.is_some() {
        "partial"
    } else {
        "complete"
    };
    let mut result =
        json!({"entries":projected,"truncated":coverage!="complete","coverage":coverage});
    if let Some(cursor) = next {
        crate::util::json_set(
            &mut result,
            "nextCursor",
            json!(encode_cursor(&DirCursor {
                cursor: cursor.clone(),
                revision,
                limited
            })?),
        )?;
    }
    Ok(result)
}

struct Request<'a> {
    runtime: &'a LodyClientRuntime,
    target: &'a ResolvedFileTarget,
    session: &'a str,
    path: &'a str,
    ctx: &'a V3Context,
}

impl Request<'_> {
    async fn call(&self, method: &str, mut params: Value) -> PortResult<Value> {
        let (root, path) = self.target.mounts.resolve(self.path, false);
        crate::util::json_set(
            &mut params,
            "ownerSessionId",
            json!(self.target.owner_session_id),
        )?;
        crate::util::json_set(&mut params, "sessionId", json!(self.session))?;
        crate::util::json_set(&mut params, "hostInstance", json!(self.ctx.host_instance))?;
        crate::util::json_set(
            &mut params,
            "capabilityGeneration",
            json!(self.ctx.capability_generation),
        )?;
        crate::util::json_set(&mut params, "rootId", json!(root))?;
        crate::util::json_set(&mut params, "acceptEncodings", json!(["raw", "gzip"]))?;
        if method == "code-collab/v3-query" {
            crate::util::json_set(&mut params, "path", json!(path))?;
        }
        forward_file_rpc(self.runtime, self.target, method, params).await
    }
    async fn query(&self, offset: u64, require_digest: Option<bool>) -> PortResult<Value> {
        let mut params = json!({
            "kind":"file","inlineBudgetBytes":98304,"inlineRange":{"offset":offset,"length":WINDOW}
        });
        if let Some(flag) = require_digest {
            crate::util::json_set(&mut params, "requireDigest", json!(flag))?;
        }
        self.call("code-collab/v3-query", params).await
    }
    async fn read(&self, file: &File, offset: u64, inline: Option<&Value>) -> PortResult<Vec<u8>> {
        let end = offset
            .checked_add(WINDOW as u64)
            .ok_or_else(invalid)?
            .min(file.raw_bytes);
        if offset > end {
            return Err(stale());
        }
        let mut bytes = Vec::new();
        if let Some(raw) = inline.filter(|r| r.get("inlineBlocks").is_some()) {
            bytes = window(raw, "inlineBlocks", file, offset, end)?;
        }
        if bytes.is_empty() && offset < end {
            let raw = self
                .call(
                    "code-collab/v3-read",
                    json!({"handle":file.handle,"offset":offset,"length":end-offset}),
                )
                .await?;
            check_response(&raw)?;
            bytes = window(&raw, "blocks", file, offset, end)?;
        }
        if offset == 0
            && bytes.len() as u64 == file.raw_bytes
            && let Some(digest) = &file.digest
            && format!("sha256:{}", hex::encode(Sha256::digest(&bytes))) != *digest
        {
            return Err(invalid());
        }
        Ok(bytes)
    }
}

fn descriptor(raw: &Value, allow_chunked_large_file: bool) -> PortResult<File> {
    let file: File =
        serde_json::from_value(raw.get("file").cloned().unwrap_or(serde_json::Value::Null))
            .map_err(|_| invalid())?;
    let max = match file.kind {
        Kind::Binary if allow_chunked_large_file => CODE_COLLAB_V3_MAX_FILE_READ_BYTES,
        Kind::Binary => CODE_COLLAB_V3_MAX_BINARY_PREVIEW_BYTES,
        Kind::Text => CODE_COLLAB_V3_MAX_TEXT_BYTES,
    };
    if !is_valid_v3_opaque_token(&file.handle)
        || !is_valid_v3_opaque_token(&file.version)
        || file.raw_bytes > max
        || file.block_bytes != WINDOW
    {
        return Err(invalid());
    }
    Ok(file)
}

fn window(raw: &Value, key: &str, file: &File, mut cursor: u64, end: u64) -> PortResult<Vec<u8>> {
    let blocks = raw
        .get(key)
        .and_then(Value::as_array)
        .filter(|b| !b.is_empty() && b.len() <= 16)
        .ok_or_else(invalid)?;
    let mut bytes = Vec::new();
    for block in blocks {
        if block.get("version").unwrap_or(&Value::Null) != &file.version
            || block.get("totalBytes").unwrap_or(&Value::Null) != file.raw_bytes
        {
            return Err(stale());
        }
        let chunk = decode_v3_block(block, cursor, end.saturating_sub(cursor) as usize)?;
        cursor = cursor.saturating_add(chunk.len() as u64);
        bytes.extend(chunk);
    }
    if (cursor == end && !raw.get("nextOffset").is_none_or(serde_json::Value::is_null))
        || (cursor < end
            && raw.get("nextOffset").and_then(serde_json::Value::as_u64) != Some(cursor))
    {
        return Err(invalid());
    }
    Ok(bytes)
}

pub(super) async fn preview(
    runtime: &LodyClientRuntime,
    target: &ResolvedFileTarget,
    session: &str,
    path: &str,
    ctx: &V3Context,
) -> PortResult<Value> {
    let req = Request {
        runtime,
        target,
        session,
        path,
        ctx,
    };
    let raw = req.query(0, None).await?;
    if raw.get("status").unwrap_or(&serde_json::Value::Null) == "error"
        && raw.get("code").unwrap_or(&serde_json::Value::Null) == "too_large"
    {
        return Ok(too_large(path));
    }
    check_response(&raw)?;
    let file = descriptor(&raw, false)?;
    // A successful readFile always represents the complete file. The native
    // downloader recognizes too_large and switches to explicit chunk requests.
    if file.raw_bytes > WINDOW as u64 {
        return Ok(too_large(path));
    }
    let bytes = req.read(&file, 0, Some(&raw)).await?;
    if bytes.len() as u64 != file.raw_bytes {
        return Ok(too_large(path));
    }
    let mut result = json!({"status":"ok","path":path,"kind":file.kind,"bytes":file.raw_bytes});
    match file.kind {
        Kind::Text => crate::util::json_set(
            &mut result,
            "text",
            json!(String::from_utf8(bytes).map_err(|_| invalid())?),
        )?,
        Kind::Binary => {
            crate::util::json_set(&mut result, "base64", json!(STANDARD.encode(bytes)))?
        }
    }
    Ok(result)
}

fn too_large(path: &str) -> Value {
    json!({"status":"error","path":path,"code":"too_large"})
}

pub(super) async fn chunk(
    runtime: &LodyClientRuntime,
    target: &ResolvedFileTarget,
    p: &ReadFileChunkParams,
    path: &str,
    ctx: &V3Context,
) -> PortResult<Value> {
    let req = Request {
        runtime,
        target,
        session: &p.session_id,
        path,
        ctx,
    };
    let binding = Binding::new(runtime, target, &p.session_id, "file", json!(path))?;
    let (file, revision, inline) = if let Some(token) = &p.revision {
        let descriptor: File =
            decode_cursor(&binding.open(token.strip_prefix("cc3.").ok_or_else(stale)?)?)?;
        (descriptor, token.clone(), None)
    } else {
        let raw = req.query(p.offset, Some(false)).await?;
        if raw.get("status").unwrap_or(&serde_json::Value::Null) == "error"
            && raw.get("code").unwrap_or(&serde_json::Value::Null) == "too_large"
        {
            return Ok(too_large(path));
        }
        check_response(&raw)?;
        let file = descriptor(&raw, true)?;
        let revision = format!("cc3.{}", binding.seal(&encode_cursor(&file)?)?);
        (file, revision, Some(raw))
    };
    let bytes = req.read(&file, p.offset, inline.as_ref()).await?;
    Ok(
        json!({"status":"ok","path":path,"revision":revision,"sizeBytes":file.raw_bytes,"offset":p.offset,"data":STANDARD.encode(bytes)}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn browsing_can_resume_an_empty_limited_page_but_not_a_rebound_directory() {
        let mut data = json!({"revision":"r1","consistency":"live","entries":[{"error":"item_too_large"}],
            "coverage":"limited","limitedReason":"size","nextCursor":"after-a"});
        let first = dir_page(&data, "", 1, true, None).unwrap();
        assert_eq!(first["entries"], json!([]));
        let token: DirCursor = decode_cursor(first["nextCursor"].as_str().unwrap()).unwrap();
        assert!(dir_page(&data, "", 1, true, Some(&token)).is_err());
        data = json!({"revision":"r1","consistency":"live","entries":[{"name":"src","kind":"dir"}],
            "coverage":"complete","nextCursor":null});
        let second = dir_page(&data, "", 1, true, Some(&token)).unwrap();
        assert_eq!(
            second,
            json!({"entries":[{"name":"src","type":"directory"}],"truncated":true,"coverage":"limited"})
        );
        data["revision"] = json!("r2");
        assert!(dir_page(&data, "", 1, true, Some(&token)).is_err());
        data["entries"][0]["name"] = json!("../outside");
        assert!(dir_page(&data, "", 1, true, None).is_err());
        data["entries"][0]["name"] = json!("@member:other");
        let hidden = dir_page(&data, "", 1, true, None).unwrap();
        assert_eq!(hidden["coverage"], "limited");
        assert_eq!(hidden["entries"], json!([]));
        let v2 = json!({"path":"src","truncated":true,"entries":[{"name":"a","kind":"file"}],"nextCursor":"1"});
        assert_eq!(
            dir_page(&v2, "src", 1, false, None).unwrap()["coverage"],
            "partial"
        );
        assert!(dir_page(&v2, "other", 1, false, None).is_err());
    }

    #[test]
    fn file_window_rejects_spliced_versions_corrupt_bytes_and_concatenated_gzip() {
        let file = descriptor(
            &json!({"file":{"version":"v1","handle":"ref","rawBytes":10,"blockBytes":65536,"kind":"text"}}),
            false,
        )
        .unwrap();
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        gz.write_all(b"abc").unwrap();
        let bytes = gz.finish().unwrap();
        let mut data = json!({"nextOffset":7,"blocks":[{"version":"v1","totalBytes":10,"offset":4,
            "rawLength":3,"encodedLength":bytes.len(),"encoding":"gzip","data":STANDARD.encode(&bytes),
            "blockDigest":format!("sha256:{}",hex::encode(Sha256::digest(b"abc")))}]});
        assert_eq!(window(&data, "blocks", &file, 4, 10).unwrap(), b"abc");
        assert!(window(&data, "blocks", &file, 3, 10).is_err());
        assert!(window(&data, "blocks", &file, 4, 7).is_err());
        data["nextOffset"] = Value::Null;
        assert_eq!(window(&data, "blocks", &file, 4, 7).unwrap(), b"abc");
        assert!(window(&data, "blocks", &file, 4, 10).is_err());
        for (key, value) in [
            ("version", json!("v2")),
            ("totalBytes", json!(11)),
            ("blockDigest", json!("wrong")),
            ("rawLength", json!(2)),
        ] {
            let mut bad = data.clone();
            bad["blocks"][0][key] = value;
            assert!(window(&bad, "blocks", &file, 4, 7).is_err());
        }
        data["blocks"][0]["data"] = json!(STANDARD.encode(bytes.repeat(2)));
        data["blocks"][0]["encodedLength"] = json!(bytes.len() * 2);
        assert!(window(&data, "blocks", &file, 4, 7).is_err());
    }

    #[test]
    fn descriptor_splits_5_mib_preview_ceiling_from_100_mib_chunked_read_ceiling() {
        let bin_8m = json!({"file":{"version":"v1","handle":"ref","rawBytes":8 * 1024 * 1024,"blockBytes":65536,"kind":"binary"}});
        assert!(descriptor(&bin_8m, false).is_err());
        assert_eq!(
            descriptor(&bin_8m, true).unwrap().raw_bytes,
            8 * 1024 * 1024
        );

        let bin_100m = json!({"file":{"version":"v1","handle":"ref","rawBytes":CODE_COLLAB_V3_MAX_FILE_READ_BYTES,"blockBytes":65536,"kind":"binary"}});
        assert_eq!(
            descriptor(&bin_100m, true).unwrap().raw_bytes,
            CODE_COLLAB_V3_MAX_FILE_READ_BYTES
        );

        let bin_over_100m = json!({"file":{"version":"v1","handle":"ref","rawBytes":CODE_COLLAB_V3_MAX_FILE_READ_BYTES + 1,"blockBytes":65536,"kind":"binary"}});
        assert!(descriptor(&bin_over_100m, true).is_err());

        let text_over_10m = json!({"file":{"version":"v1","handle":"ref","rawBytes":CODE_COLLAB_V3_MAX_TEXT_BYTES + 1,"blockBytes":65536,"kind":"text"}});
        assert!(descriptor(&text_over_10m, true).is_err());
    }
}
