//! Mobile read-only v3 diff projection. One native request advances one window of
//! a pinned comparison. The caller has already negotiated the authenticated read plane.
use lody_ports::{
    CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES, CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE,
    CODE_COLLAB_V3_MAX_TEXT_BYTES, CodeCollabV3Consistency, CodeCollabV3Coverage as Coverage,
    CodeCollabV3DiffBlobDescriptor as Blob, CodeCollabV3DiffDetailStatus as DetailStatus,
    CodeCollabV3DiffDetailsOk, CodeCollabV3DiffEntryStatus, CodeCollabV3DiffPage,
    CodeCollabV3EntryOrTooLarge, PortError, PortErrorKind, PortResult,
    code_collab::{is_valid_v3_opaque_token, parse_v3_diff_request},
    code_collab_v3_files::is_valid_v3_sha256_digest,
    is_valid_v3_diff_rel_path, parse_v3_diff_read_request,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256, digest::common::hazmat::SerializableState};

use super::{
    MobileDiff, V3Context, check_response, decode_cursor, decode_v3_block, encode_cursor,
    forward_file_rpc, invalid, root_path, stale,
};

#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RootCursor {
    index: usize,
    current: Option<ListCursor>,
    limited: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct ListCursor {
    cursor: String,
    revision: String,
    comparison_id: String,
    base: Option<String>,
}

fn diff_source(req: &MobileDiff<'_>) -> Value {
    if let Some(turn_id) = req.turn_id {
        return json!({"kind":"turn","turnId": turn_id});
    }
    let mut source = json!({"kind":"current"});
    if let Some(scope) = req.scope
        && let Some(obj) = source.as_object_mut()
    {
        obj.insert("scope".to_owned(), json!(scope));
    }
    source
}

async fn call(
    req: &MobileDiff<'_>,
    ctx: &V3Context,
    root_id: &str,
    mut params: Value,
) -> PortResult<Value> {
    crate::util::json_set(&mut params, "sessionId", json!(req.session_id))?;
    crate::util::json_set(&mut params, "rootId", json!(root_id))?;
    crate::util::json_set(&mut params, "hostInstance", json!(ctx.host_instance))?;
    crate::util::json_set(
        &mut params,
        "capabilityGeneration",
        json!(ctx.capability_generation),
    )?;
    let method = if params.get("reads").is_some() {
        parse_v3_diff_read_request(&params).map_err(|_| invalid())?;
        "code-collab/v3-diff-read"
    } else {
        crate::util::json_set(&mut params, "source", diff_source(req))?;
        parse_v3_diff_request(&params).map_err(|_| invalid())?;
        "code-collab/v3-diff"
    };
    crate::util::json_set(
        &mut params,
        "ownerSessionId",
        json!(req.target.owner_session_id),
    )?;
    let value = forward_file_rpc(req.runtime, req.target, method, params).await?;
    check_response(&value)?;
    Ok(value)
}

pub(super) async fn load(req: &MobileDiff<'_>, context: &V3Context) -> PortResult<Value> {
    if !req.target.encrypted && req.target.plain_read.is_none() {
        return Err(PortError::new(
            PortErrorKind::Forbidden,
            "permission_denied",
        ));
    }
    if let Some(path) = req.path {
        return file_diff(req, context, path).await;
    }
    let roots = &req.target.roots;
    let position: RootCursor = req
        .cursor
        .map(decode_cursor)
        .transpose()?
        .unwrap_or_default();
    let root = roots.get(position.index).ok_or_else(stale)?;
    let mut params = json!({"limit":req.limit});
    if let Some(prev) = &position.current {
        crate::util::json_set(&mut params, "cursor", json!(prev.cursor))?;
    }
    let value = call(req, context, root, params).await?;
    list_page(value, req.limit, &position, roots)
}

fn list_page(
    value: Value,
    limit: u32,
    position: &RootCursor,
    roots: &[String],
) -> PortResult<Value> {
    let root = roots.get(position.index).ok_or_else(stale)?;
    let previous = position.current.as_ref();
    let page: CodeCollabV3DiffPage = serde_json::from_value(value).map_err(|_| invalid())?;
    if page.consistency != CodeCollabV3Consistency::Snapshot
        || page.entries.len() > limit as usize
        || !is_valid_v3_opaque_token(&page.revision)
        || !is_valid_v3_opaque_token(&page.comparison_id)
        || page
            .next_cursor
            .as_deref()
            .is_some_and(|s| !is_valid_v3_opaque_token(s))
        || page.base.as_deref().is_some_and(|s| {
            s.trim().is_empty() || s.chars().count() > 1024 || s.chars().any(char::is_control)
        })
        || page.focus_detail.is_some()
        || (page.coverage == Coverage::Limited) != page.limited_reason.is_some()
        || (page.coverage == Coverage::Complete && page.next_cursor.is_some())
        || (page.coverage == Coverage::Partial && page.next_cursor.is_none())
    {
        return Err(invalid());
    }
    if previous.is_some_and(|prev| {
        page.revision != prev.revision
            || page.comparison_id != prev.comparison_id
            || page.base != prev.base
            || page.next_cursor.as_ref() == Some(&prev.cursor)
    }) {
        return Err(stale());
    }
    let mut limited = page.coverage == Coverage::Limited || position.limited;
    let mut paths = std::collections::HashSet::new();
    let mut files = Vec::with_capacity(page.entries.len());
    for entry in page.entries {
        let row = match entry {
            CodeCollabV3EntryOrTooLarge::Entry(row) => row,
            CodeCollabV3EntryOrTooLarge::TooLarge(item) => {
                if item.error != "item_too_large" || page.coverage != Coverage::Limited {
                    return Err(invalid());
                }
                limited = true;
                continue;
            }
        };
        // Never reinterpret an unrepresentable path from the main root as a mount.
        if row.status == CodeCollabV3DiffEntryStatus::Unavailable
            || !is_valid_v3_diff_rel_path(&row.path)
            || (root == "main" && root_path(&row.path) != ("main", row.path.as_str()))
        {
            limited = true;
            continue;
        }
        if !paths.insert(row.path.clone()) {
            return Err(invalid());
        }
        let path = if root == "main" {
            row.path
        } else {
            format!("@{root}/{}", row.path)
        };
        let mut file = json!({"path":path});
        if let Some(add) = row.add {
            crate::util::json_set(&mut file, "add", json!(add))?;
        }
        if let Some(del) = row.del {
            crate::util::json_set(&mut file, "del", json!(del))?;
        }
        files.push(file);
    }
    let next_index = position.index + usize::from(page.next_cursor.is_none());
    let coverage = if limited {
        Coverage::Limited
    } else if next_index < roots.len() {
        Coverage::Partial
    } else {
        Coverage::Complete
    };
    let base = if roots.len() > 1 {
        "…"
    } else {
        page.base.as_deref().unwrap_or("HEAD")
    };
    let mut result = json!({
        "status":"ok", "base":base, "files":files, "coverage":coverage,
    });
    if next_index < roots.len() {
        crate::util::json_set(
            &mut result,
            "nextCursor",
            json!(encode_cursor(&RootCursor {
                index: next_index,
                current: page.next_cursor.map(|cursor| ListCursor {
                    cursor,
                    revision: page.revision,
                    comparison_id: page.comparison_id,
                    base: page.base,
                }),
                limited,
            })?),
        )?;
    }
    Ok(result)
}

/// Two sides fit even with worst-case JSON escaping on the native bridge.
const WINDOW: u64 = 16 * 1024;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct DetailCursor {
    comparison_id: String,
    sides: [Option<Side>; 2],
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Side {
    blob: Blob,
    offset: u64,
    // RustCrypto's serialized state can contain a partial plaintext block. This
    // cursor travels exclusively inside the process-local encrypted envelope.
    hash_state: Vec<u8>,
    pending_utf8: Vec<u8>,
}

fn verify_digest(hash: Sha256, expected: &str) -> PortResult<()> {
    if format!("sha256:{}", hex::encode(hash.finalize())) != expected {
        return Err(PortError::new(
            PortErrorKind::Unavailable,
            "digest_mismatch",
        ));
    }
    Ok(())
}

impl Side {
    fn new(blob: Blob) -> PortResult<Self> {
        if !is_valid_v3_opaque_token(&blob.handle)
            || !is_valid_v3_opaque_token(&blob.version)
            || !is_valid_v3_sha256_digest(&blob.digest)
            || !(1..=CODE_COLLAB_V3_MAX_BLOCK_RAW_BYTES).contains(&blob.block_bytes)
            || blob.raw_bytes > CODE_COLLAB_V3_MAX_TEXT_BYTES
        {
            return Err(invalid());
        }
        if blob.raw_bytes == 0 {
            verify_digest(Sha256::new(), &blob.digest)?;
        }
        Ok(Self {
            blob,
            offset: 0,
            hash_state: Vec::new(),
            pending_utf8: Vec::new(),
        })
    }

    fn remaining(&self) -> u64 {
        self.blob.raw_bytes.saturating_sub(self.offset)
    }

    fn length(&self) -> u64 {
        self.remaining().min(WINDOW)
    }

    fn consume(&mut self, blocks: &[Value], next_offset: Option<u64>) -> PortResult<String> {
        let start = self.offset;
        let end = start + self.length();
        let mut data = Vec::new();
        for block in blocks {
            let pos = start + data.len() as u64;
            let cap = self.blob.block_bytes.min((end - pos) as usize);
            if block.get("totalBytes").and_then(serde_json::Value::as_u64)
                != Some(self.blob.raw_bytes)
                || block.get("version").and_then(serde_json::Value::as_str)
                    != Some(self.blob.version.as_str())
            {
                return Err(stale());
            }
            let raw = decode_v3_block(block, pos, cap)?;
            if raw.is_empty() || raw.len() > cap {
                return Err(invalid());
            }
            data.extend_from_slice(&raw);
        }
        let received_end = start + data.len() as u64;
        if data.is_empty() || next_offset != (received_end < end).then_some(received_end) {
            return Err(invalid());
        }
        let mut hash = if start == 0 {
            Sha256::new()
        } else {
            let serialized = self.hash_state.as_slice().try_into().map_err(|_| stale())?;
            Sha256::deserialize(serialized).map_err(|_| stale())?
        };
        hash.update(&data);
        self.offset += data.len() as u64;
        if self.remaining() == 0 {
            verify_digest(hash, &self.blob.digest)?;
            self.hash_state.clear();
        } else {
            self.hash_state = hash.serialize().to_vec();
        }
        // A short read may end in the middle of a code point. Carry at most
        // three already-hashed bytes and resume at exactly the host offset.
        let mut text = std::mem::take(&mut self.pending_utf8);
        text.extend_from_slice(&data);
        if let Err(e) = std::str::from_utf8(&text) {
            if e.error_len().is_some() || self.remaining() == 0 {
                return Err(invalid());
            }
            self.pending_utf8 = text.split_off(e.valid_up_to());
        }
        String::from_utf8(text).map_err(|_| invalid())
    }
}

impl DetailCursor {
    fn open(value: Value, path: &str) -> PortResult<Result<Self, DetailStatus>> {
        let item = value
            .get("details")
            .and_then(Value::as_array)
            .and_then(|details| details.first())
            .ok_or_else(invalid)?;
        if item.get("base").is_none() || item.get("head").is_none() {
            return Err(invalid());
        }
        let mut page: CodeCollabV3DiffDetailsOk =
            serde_json::from_value(value).map_err(|_| invalid())?;
        if !is_valid_v3_opaque_token(&page.comparison_id) || page.details.len() != 1 {
            return Err(invalid());
        }
        let detail = page.details.pop().ok_or_else(invalid)?;
        if detail.path != path || detail.inline_blocks.is_some() || detail.inline_patch.is_some() {
            return Err(invalid());
        }
        if !matches!(detail.status, DetailStatus::Ok | DetailStatus::NotChanged) {
            return Ok(Err(detail.status));
        }
        if detail.base.is_none() && detail.head.is_none() {
            return Err(invalid());
        }
        Ok(Ok(Self {
            comparison_id: page.comparison_id,
            sides: [
                detail.base.map(Side::new).transpose()?,
                detail.head.map(Side::new).transpose()?,
            ],
        }))
    }

    fn reads(&self) -> Vec<Value> {
        self.sides.iter().flatten().filter(|side| side.remaining() > 0)
            .map(|side| json!({"handle":side.blob.handle,"offset":side.offset,"length":side.length()}))
            .collect()
    }

    fn consume(mut self, response: Option<Value>, base: &str, path: &str) -> PortResult<Value> {
        let mut output = json!({"status":"ok","path":path,"base":base});
        let Some(output_obj) = output.as_object_mut() else {
            return Err(invalid());
        };
        let mut slots = Vec::new();
        for (i, key) in ["old", "new"].into_iter().enumerate() {
            if let Some(Some(_)) = self.sides.get(i) {
                output_obj.insert(key.to_owned(), json!({"kind":"text","text":""}));
                if self
                    .sides
                    .get(i)
                    .and_then(Option::as_ref)
                    .is_some_and(|s| s.remaining() > 0)
                {
                    slots.push((i, key));
                }
            } else {
                output_obj.insert(key.to_owned(), json!({"kind":"missing"}));
            }
        }
        if let Some(reply) = response {
            let results = reply
                .get("results")
                .and_then(Value::as_array)
                .ok_or_else(invalid)?;
            if results.is_empty() || results.len() > slots.len() {
                return Err(invalid());
            }
            let mut expected_next = (results.len() < slots.len()).then_some(results.len() as u64);
            let mut total_blocks = 0usize;
            for (index, result) in results.iter().enumerate() {
                if result.get("index").and_then(Value::as_u64) != Some(index as u64) {
                    return Err(invalid());
                }
                if let Some(error) = result.get("error") {
                    check_response(&json!({"status":"error", "code": error.get("code")}))?;
                    return Err(invalid());
                }
                let next = optional_offset(result.get("nextOffset").unwrap_or(&Value::Null))?;
                if next.is_some() {
                    if index.saturating_add(1) != results.len() {
                        return Err(invalid());
                    }
                    expected_next = Some(index as u64);
                }
                let blocks = result
                    .get("blocks")
                    .and_then(Value::as_array)
                    .ok_or_else(invalid)?;
                total_blocks = total_blocks.saturating_add(blocks.len());
                if total_blocks > CODE_COLLAB_V3_MAX_BLOCKS_PER_RESPONSE {
                    return Err(invalid());
                }
                let &(slot, key) = slots.get(index).ok_or_else(invalid)?;
                let side = self
                    .sides
                    .get_mut(slot)
                    .and_then(Option::as_mut)
                    .ok_or_else(invalid)?;
                let consumed = side.consume(blocks, next)?;
                let Some(entry_obj) = output_obj.get_mut(key).and_then(Value::as_object_mut) else {
                    return Err(invalid());
                };
                entry_obj.insert("text".to_owned(), Value::String(consumed));
            }
            if optional_offset(reply.get("nextIndex").unwrap_or(&Value::Null))? != expected_next {
                return Err(invalid());
            }
        } else if !slots.is_empty() {
            return Err(invalid());
        }
        if self.sides.iter().flatten().any(|s| s.remaining() != 0) {
            output_obj.insert("coverage".to_owned(), json!(Coverage::Partial));
            output_obj.insert("nextCursor".to_owned(), json!(encode_cursor(&self)?));
        } else {
            output_obj.insert("coverage".to_owned(), json!(Coverage::Complete));
        }
        Ok(output)
    }
}

fn optional_offset(value: &Value) -> PortResult<Option<u64>> {
    if value.is_null() {
        Ok(None)
    } else {
        value.as_u64().map(Some).ok_or_else(invalid)
    }
}

async fn file_diff(
    req: &MobileDiff<'_>,
    context: &V3Context,
    display_path: &str,
) -> PortResult<Value> {
    let (root_id, path) = req.target.mounts.resolve(display_path, false);
    let base = if req.turn_id.is_some() {
        "turn"
    } else {
        "current"
    };
    let state = if let Some(cursor) = req.cursor {
        decode_cursor::<DetailCursor>(cursor)?
    } else {
        // The native viewer consumes real old/new text, never a synthetic
        // concatenation of sparse hunks. Only ask for the side descriptors.
        let details = call(req, context, root_id, json!({"path":path,"limit":1})).await?;
        match DetailCursor::open(details, path)? {
            Ok(state) => state,
            Err(reason) => {
                return Ok(json!({
                    "status":"unavailable","base":base,"path":display_path,"reason":reason
                }));
            }
        }
    };
    if state
        .sides
        .iter()
        .flatten()
        .any(|side| side.offset > side.blob.raw_bytes)
    {
        return Err(stale());
    }
    let reads = state.reads();
    let response = if reads.is_empty() {
        None
    } else {
        Some(
            call(
                req,
                context,
                root_id,
                json!({
                    "comparisonId":state.comparison_id,
                    "reads":reads,
                    "acceptEncodings":["raw","gzip"],
                }),
            )
            .await?,
        )
    };
    state.consume(response, base, display_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{Engine as _, engine::general_purpose::STANDARD};

    fn digest(input: &[u8]) -> String {
        format!("sha256:{}", hex::encode(Sha256::digest(input)))
    }

    fn blob(handle: &str, bytes: &[u8]) -> Value {
        json!({
            "handle":handle,"version":format!("version-{handle}"),"digest":digest(bytes),
            "rawBytes":bytes.len(),"blockBytes":65536
        })
    }

    fn details(base: Value, head: Value) -> Value {
        json!({
            "status":"ok","comparisonId":"pinned","nextCursor":null,
            "details":[{"status":"ok","path":"a.txt","base":base,"head":head}]
        })
    }

    fn block(handle: &str, total: usize, offset: usize, bytes: &[u8]) -> Value {
        json!({
            "version":format!("version-{handle}"),"offset":offset,"rawLength":bytes.len(),
            "totalBytes":total,"encoding":"raw","encodedLength":bytes.len(),
            "blockDigest":digest(bytes),"data":STANDARD.encode(bytes)
        })
    }

    #[test]
    fn mobile_changes_pins_the_basis_and_keeps_omissions_visible() {
        let mut response = json!({
            "status":"ok","comparisonId":"A","base":"HEAD","revision":"r1",
            "entries":[{"status":"ok","path":"a.txt","add":1,"del":0},
                       {"error":"item_too_large","itemId":"item"}],
            "consistency":"snapshot", "coverage":"limited","limitedReason":"budget",
            "nextCursor":"page2"
        });
        let roots = ["main".to_owned()];
        let page = list_page(response.clone(), 2, &RootCursor::default(), &roots).unwrap();
        assert_eq!(page["files"], json!([{"path":"a.txt","add":1,"del":0}]));
        let cursor: RootCursor = decode_cursor(page["nextCursor"].as_str().unwrap()).unwrap();
        assert!(list_page(response.clone(), 2, &cursor, &roots).is_err());
        response["entries"] = json!([{"status":"ok","path":"b.txt"}]);
        response["nextCursor"] = Value::Null;
        response["coverage"] = json!("complete");
        response.as_object_mut().unwrap().remove("limitedReason");
        let page = list_page(response.clone(), 2, &cursor, &roots).unwrap();
        assert_eq!(page["coverage"], "limited");
        assert!(page.get("nextCursor").is_none());
        response["comparisonId"] = json!("B");
        assert!(list_page(response, 2, &cursor, &roots).is_err());
    }

    #[test]
    fn changed_files_advance_one_registered_root_at_a_time() {
        let member = json!({"access":"link","placement":{"kind":"root"},"src":{"kind":"local","machineId":"host","localProjectId":"p"}});
        let mut run = json!({"members":{"api":member,"wrong":member,"nested":member}});
        run["members"]["wrong"]["src"]["machineId"] = json!("other");
        run["members"]["nested"]["placement"]["kind"] = json!("nested");
        let roots = super::super::paging::project_roots(Some(&run), "host");
        assert_eq!(roots, ["main", "member:api"]);
        let mut data = json!({"status":"ok","comparisonId":"A","base":"HEAD","revision":"r1",
            "entries":[],"consistency":"snapshot","coverage":"complete","nextCursor":null});
        let first = list_page(data.clone(), 1, &RootCursor::default(), &roots).unwrap();
        assert_eq!(first["coverage"], "partial");
        let second: RootCursor = decode_cursor(first["nextCursor"].as_str().unwrap()).unwrap();
        assert!(second.current.is_none());
        data["comparisonId"] = json!("B");
        data["entries"] = json!([{"status":"ok","path":"src/app.rs"}]);
        let last = list_page(data, 1, &second, &roots).unwrap();
        assert_eq!(last["coverage"], "complete");
        assert_eq!(
            root_path(last["files"][0]["path"].as_str().unwrap()),
            ("member:api", "src/app.rs")
        );
        assert!(last.get("nextCursor").is_none());
    }

    #[test]
    fn mobile_diff_partial_window_preserves_utf8_and_checks_whole_digest() {
        let mut head = vec![b'x'; WINDOW as usize - 1];
        head.extend_from_slice("🍐\r\n".as_bytes());
        let state = DetailCursor::open(details(blob("old", b"abc"), blob("new", &head)), "a.txt")
            .unwrap()
            .unwrap();
        assert_eq!(
            state.reads(),
            vec![
                json!({"handle":"old","offset":0,"length":3}),
                json!({"handle":"new","offset":0,"length":WINDOW})
            ]
        );
        let first = json!({"results":[
            {"index":0,"blocks":[block("old",3,0,b"abc")],"nextOffset":null},
            {"index":1,"blocks":[block("new",head.len(),0,&head[..WINDOW as usize])],"nextOffset":null}
        ],"nextIndex":null});
        let page = state.consume(Some(first), "turn", "a.txt").unwrap();
        assert_eq!(page["old"]["text"], "abc");
        assert_eq!(
            page["new"]["text"].as_str().unwrap().len(),
            WINDOW as usize - 1
        );
        assert_eq!(page["coverage"], "partial");
        let next = || decode_cursor::<DetailCursor>(page["nextCursor"].as_str().unwrap()).unwrap();
        let offset = WINDOW as usize;
        assert_eq!(
            next().reads(),
            vec![json!({"handle":"new","offset":offset,"length":5})]
        );
        assert_eq!(next().comparison_id, "pinned");
        let second = |bytes: &[u8]| {
            json!({"results":[
            {"index":0,"blocks":[block("new",head.len(),offset,bytes)],"nextOffset":null}
        ],"nextIndex":null})
        };
        // The block has a correct digest for the wrong content.
        assert!(
            next()
                .consume(Some(second(&"🍐ab".as_bytes()[1..])), "turn", "a.txt")
                .is_err()
        );
        let final_page = next()
            .consume(Some(second(&head[offset..])), "turn", "a.txt")
            .unwrap();
        assert_eq!(final_page["coverage"], "complete");
        assert!(final_page.get("nextCursor").is_none());
        assert_eq!(final_page["old"]["text"], "");
        assert_eq!(final_page["new"]["text"], "🍐\r\n");
    }

    #[test]
    fn mobile_diff_refuses_wrong_basis_and_inconsistent_short_reads() {
        let detail = || details(Value::Null, blob("new", b"abcd"));
        assert!(DetailCursor::open(detail(), "b.txt").is_err());
        let open = || DetailCursor::open(detail(), "a.txt").unwrap().unwrap();
        let mut raw = json!({"results":[
            {"index":0,"blocks":[block("new",4,0,b"ab")],"nextOffset":2}
        ],"nextIndex":0});
        let page = open()
            .consume(Some(raw.clone()), "current", "a.txt")
            .unwrap();
        assert_eq!(page["old"], json!({"kind":"missing"}));
        assert_eq!(page["new"]["text"], "ab");
        assert_eq!(page["coverage"], "partial");
        raw["nextIndex"] = Value::Null;
        assert!(
            open()
                .consume(Some(raw.clone()), "current", "a.txt")
                .is_err()
        );
        raw["nextIndex"] = json!(0);
        raw["results"][0]["blocks"][0]["version"] = json!("wrong");
        assert!(open().consume(Some(raw), "current", "a.txt").is_err());
        let empty = DetailCursor::open(details(blob("old", b""), Value::Null), "a.txt")
            .unwrap()
            .unwrap();
        let removed = empty.consume(None, "turn", "a.txt").unwrap();
        assert_eq!(removed["old"], json!({"kind":"text","text":""}));
        assert_eq!(removed["new"], json!({"kind":"missing"}));
        assert_eq!(removed["coverage"], "complete");
    }
}
