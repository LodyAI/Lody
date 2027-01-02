//! A native continuation is opaque to Swift and Kotlin. Bind it to the current
//! runtime and target so a refresh cannot resume a different comparison or lane.
use super::{LodyClientRuntime, ResolvedFileTarget};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chacha20poly1305::{
    ChaCha20Poly1305, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Serialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

const MAX_CURSOR_BYTES: usize = 12 * 1024;
const MAX_NATIVE_TOKEN: usize = 24 * 1024;
const IDLE_MS: u64 = 600_000;

pub(super) fn invalid() -> PortError {
    PortError::new(PortErrorKind::Unavailable, "invalid_code_collab_response")
}

pub(super) fn stale() -> PortError {
    PortError::new(PortErrorKind::Conflict, "stale")
}

pub(super) fn check_response(value: &Value) -> PortResult<()> {
    if value.get("status").unwrap_or(&serde_json::Value::Null) == "ok" {
        return Ok(());
    }
    match value.get("code").and_then(serde_json::Value::as_str) {
        Some("permission_denied" | "forbidden") => Err(PortError::new(
            PortErrorKind::Forbidden,
            "permission_denied",
        )),
        Some("context_mismatch" | "stale" | "handle_expired") => Err(stale()),
        Some(code)
            if !code.is_empty()
                && code.len() <= 64
                && code.bytes().all(|c| c.is_ascii_lowercase() || c == b'_') =>
        {
            Err(PortError::new(PortErrorKind::Unavailable, code))
        }
        _ => Err(invalid()),
    }
}

pub(super) fn root_path(path: &str) -> (&str, &str) {
    if let Some((root, rest)) = path.strip_prefix('@').and_then(|p| p.split_once('/'))
        && lody_ports::code_collab::is_valid_v3_root_id(root)
    {
        return (root, rest);
    }
    ("main", path.strip_prefix('/').unwrap_or(path))
}

// Meta only selects candidate roots. The host authorizes each page independently.
pub(super) fn project_roots(run: Option<&Value>, machine: &str) -> Vec<String> {
    let mut roots = vec!["main".to_owned()];
    if let Some(members) = run.and_then(|v| v.get("members").and_then(serde_json::Value::as_object))
    {
        for (id, member) in members {
            let src = member.get("src").unwrap_or(&serde_json::Value::Null);
            let root = format!("member:{id}");
            if matches!(
                member.get("access").and_then(serde_json::Value::as_str),
                Some("additional" | "link")
            ) && member
                .get("placement")
                .and_then(|v| v.get("kind"))
                .unwrap_or(&serde_json::Value::Null)
                == "root"
                && src.get("kind").unwrap_or(&serde_json::Value::Null) == "local"
                && src.get("machineId").unwrap_or(&serde_json::Value::Null) == machine
                && src
                    .get("localProjectId")
                    .unwrap_or(&serde_json::Value::Null)
                    .as_str()
                    .is_some_and(|id| !id.trim().is_empty())
                && lody_ports::code_collab::is_valid_v3_root_id(&root)
            {
                roots.push(root);
            }
        }
        if let Some(rest) = roots.get_mut(1..) {
            rest.sort_unstable();
        }
    }
    roots
}

// Conversation links use ProjectRun paths. Keep the explicit @root/ form as
// an escape when a main-root filename would otherwise resolve to a member.
#[derive(Serialize)]
pub(super) struct Mounts(Vec<(String, String)>);

impl Mounts {
    pub(super) fn from_run(run: Option<&Value>, roots: &[String]) -> PortResult<Self> {
        let mut mounts = Vec::new();
        for root in roots {
            let Some(id) = root.strip_prefix("member:") else {
                continue;
            };
            let Some(path) = run
                .and_then(|v| v.get("members"))
                .and_then(|m| m.get(id))
                .and_then(|m| m.get("path"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            if !lody_ports::is_valid_v3_diff_rel_path(path)
                || path
                    .split('/')
                    .next()
                    .and_then(|s| s.strip_prefix('@'))
                    .is_some_and(lody_ports::code_collab::is_valid_v3_root_id)
            {
                return Err(invalid());
            }
            mounts.push((path.to_owned(), root.clone()));
        }
        mounts.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        if mounts
            .windows(2)
            .any(|pair| matches!(pair, [a, b] if a.0 == b.0))
        {
            return Err(invalid());
        }
        Ok(Self(mounts))
    }

    pub(super) fn resolve<'a>(&'a self, display: &'a str, directory: bool) -> (&'a str, &'a str) {
        let path = display.strip_prefix('/').unwrap_or(display);
        let explicit = root_path(path);
        if explicit != ("main", path) {
            return explicit;
        }
        for (mount, root) in &self.0 {
            if directory && mount == path {
                return (root, "");
            }
            if let Some(relative) = path.strip_prefix(mount).and_then(|s| s.strip_prefix('/')) {
                return (root, relative);
            }
        }
        ("main", path)
    }

    pub(super) fn request(&self, path: &str) -> Value {
        let (root, relative) = self.resolve(path, false);
        if root == "main" {
            json!({"path":relative})
        } else {
            json!({"rootId":root,"path":relative})
        }
    }

    pub(super) fn display(&self, raw: &str) -> String {
        let (root, relative) = root_path(raw);
        if root == "main" && self.resolve(raw, false).0 != "main" {
            return format!("@main/{relative}");
        }
        if let Some((mount, _)) = self.0.iter().find(|(_, r)| r == root) {
            let name = format!("{mount}/{relative}");
            if self.resolve(&name, false) == (root, relative) {
                return name;
            }
        }
        raw.to_owned()
    }
}

pub(super) fn page_limit(limit: Option<u32>) -> PortResult<u32> {
    match limit.unwrap_or(64) {
        n @ 1..=128 => Ok(n),
        _ => Err(PortError::new(
            PortErrorKind::InvalidInput,
            "invalid_page_limit",
        )),
    }
}

pub(super) fn encode_cursor<T: Serialize>(value: &T) -> PortResult<String> {
    let bytes = serde_json::to_vec(value).map_err(|_| invalid())?;
    if bytes.len() > MAX_CURSOR_BYTES {
        return Err(invalid());
    }
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}
pub(super) fn decode_cursor<T: DeserializeOwned>(cursor: &str) -> PortResult<T> {
    if cursor.len() > MAX_CURSOR_BYTES * 4 / 3 {
        return Err(stale());
    }
    let bytes = URL_SAFE_NO_PAD.decode(cursor).map_err(|_| stale())?;
    serde_json::from_slice(&bytes).map_err(|_| stale())
}

#[derive(Clone, Debug, serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct V3Context {
    pub(super) host_instance: String,
    pub(super) capability_generation: u64,
    pub(super) browse: bool,
    pub(super) files: bool,
    pub(super) diff_list: bool,
    pub(super) diff: bool,
}

impl V3Context {
    pub(super) fn parse(meta: &Value, encrypted: bool) -> PortResult<Option<Self>> {
        if !encrypted {
            return Ok(None);
        }
        let snapshot = meta
            .get("codeCollabV3E2eeContext")
            .unwrap_or(&serde_json::Value::Null);
        let has = |key: &str| {
            meta.get("protocolCapabilities")
                .and_then(|m| m.get(key))
                .and_then(Value::as_u64)
                == Some(1)
                && snapshot
                    .get("capabilities")
                    .and_then(|c| c.get(key))
                    .and_then(Value::as_u64)
                    == Some(1)
        };
        let files = has("codeCollabV3E2eeFiles");
        let browse = files || has("codeCollabV3E2eeBrowse");
        let diff = has("codeCollabV3E2eeDiff");
        let diff_list = diff || has("codeCollabV3E2eeDiffList");
        if !browse && !diff_list {
            return Ok(None);
        }
        let instance = snapshot
            .get("hostInstance")
            .unwrap_or(&serde_json::Value::Null)
            .as_str()
            .filter(|s| {
                s.len() == 32
                    && s.bytes()
                        .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            })
            .ok_or_else(invalid)?;
        let generation = snapshot
            .get("capabilityGeneration")
            .unwrap_or(&serde_json::Value::Null)
            .as_u64()
            .filter(|v| (1..=9_007_199_254_740_991).contains(v))
            .ok_or_else(invalid)?;
        Ok(Some(Self {
            host_instance: instance.into(),
            capability_generation: generation,
            browse,
            files,
            diff_list,
            diff,
        }))
    }
}

pub(super) struct Binding<'a> {
    runtime: &'a LodyClientRuntime,
    aad: Vec<u8>,
}

impl<'a> Binding<'a> {
    pub(super) fn new(
        runtime: &'a LodyClientRuntime,
        target: &ResolvedFileTarget,
        session_id: &str,
        kind: &str,
        request: Value,
    ) -> PortResult<Self> {
        let aad = serde_json::to_vec(&json!([
            "mobile-code-collab:1",
            target.workspace_id.0,
            target.machine_id,
            target.owner_session_id,
            session_id,
            target.encrypted,
            target.plain_read.as_ref().map(|target| target.binding()),
            target.user_id,
            target.v3,
            target.roots,
            target.mounts,
            kind,
            request
        ]))
        .map_err(|_| invalid())?;
        Ok(Self { runtime, aad })
    }
    fn cipher(&self) -> PortResult<ChaCha20Poly1305> {
        let key = &self.runtime.mobile_cursor_key;
        let secret = match key.get() {
            Some(secret) => secret,
            None => {
                let candidate = zeroize::Zeroizing::new(crate::util::random_bytes::<32>()?);
                key.get_or_init(move || candidate)
            }
        };
        Ok(ChaCha20Poly1305::new((&**secret).into()))
    }
    pub(super) fn seal(&self, inner: &str) -> PortResult<String> {
        let now = self.runtime.clock().now_monotonic_ms().0;
        seal(&self.cipher()?, &self.aad, now, inner)
    }
    pub(super) fn open(&self, token: &str) -> PortResult<String> {
        let now = self.runtime.clock().now_monotonic_ms().0;
        open(&self.cipher()?, &self.aad, now, token)
    }
    pub(super) fn wrap_page(&self, mut page: Value, previous: Option<&str>) -> PortResult<Value> {
        if let Some(next) = page.get("nextCursor").filter(|v| !v.is_null()) {
            let raw = next
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(invalid)?;
            if Some(raw) == previous {
                return Err(stale());
            }
            let sealed = self.seal(raw)?;
            crate::util::json_set(&mut page, "nextCursor", json!(sealed))?;
        }
        Ok(page)
    }
}

fn seal(cipher: &ChaCha20Poly1305, aad: &[u8], now: u64, inner: &str) -> PortResult<String> {
    if inner.is_empty() || inner.len() > MAX_CURSOR_BYTES * 4 / 3 {
        return Err(invalid());
    }
    let nonce = crate::util::random_bytes::<12>()?;
    let mut bytes = nonce.to_vec();
    let msg = [now.to_le_bytes().as_slice(), inner.as_bytes()].concat();
    bytes.extend(
        cipher
            .encrypt(Nonce::from_slice(&nonce), Payload { msg: &msg, aad })
            .map_err(|_| invalid())?,
    );
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}
fn open(cipher: &ChaCha20Poly1305, aad: &[u8], now: u64, token: &str) -> PortResult<String> {
    if token.len() > MAX_NATIVE_TOKEN {
        return Err(stale());
    }
    let bytes = URL_SAFE_NO_PAD.decode(token).map_err(|_| stale())?;
    let (nonce, msg) = bytes.split_at_checked(12).ok_or_else(stale)?;
    let payload = cipher
        .decrypt(Nonce::from_slice(nonce), Payload { msg, aad })
        .map_err(|_| stale())?;
    let (ts, inner) = payload.split_at_checked(8).ok_or_else(stale)?;
    let ts = u64::from_le_bytes(ts.try_into().map_err(|_| stale())?);
    if now.checked_sub(ts).is_none_or(|idle| idle >= IDLE_MS) {
        return Err(stale());
    }
    String::from_utf8(inner.to_vec()).map_err(|_| stale())
}

pub(super) struct MobileDiff<'a> {
    pub(super) runtime: &'a LodyClientRuntime,
    pub(super) target: &'a ResolvedFileTarget,
    pub(super) session_id: &'a str,
    pub(super) path: Option<&'a str>,
    pub(super) scope: Option<lody_mobile_projection::DiffScope>,
    pub(super) turn_id: Option<&'a str>,
    pub(super) cursor: Option<&'a str>,
    pub(super) limit: u32,
}
impl MobileDiff<'_> {
    pub(super) async fn page(&self) -> PortResult<Option<Value>> {
        let v3 = self.target.v3.as_ref().filter(|c| {
            if self.path.is_some() {
                c.diff
            } else {
                c.diff_list
            }
        });
        if v3.is_none() && !self.target.diff_blobs {
            return if self.cursor.is_some() {
                Err(stale())
            } else {
                Ok(None)
            };
        }
        let binding = Binding::new(
            self.runtime,
            self.target,
            self.session_id,
            "diff",
            json!([
                self.path,
                self.turn_id,
                self.scope,
                self.limit,
                v3.is_some()
            ]),
        )?;
        let inner = self.cursor.map(|token| binding.open(token)).transpose()?;
        let req = MobileDiff {
            cursor: inner.as_deref(),
            ..*self
        };
        let mut page = match v3 {
            Some(context) => super::v3_diff::load(&req, context).await?,
            None => super::manifest::load(&req).await?,
        };
        if let Some(files) = page.get_mut("files").and_then(Value::as_array_mut) {
            for file in files {
                let raw = file
                    .get("path")
                    .and_then(serde_json::Value::as_str)
                    .ok_or_else(invalid)?;
                file["path"] = json!(self.target.mounts.display(raw));
            }
        }
        binding.wrap_page(page, req.cursor).map(Some)
    }
}

pub(super) fn decode_v3_block(block: &Value, offset: u64, max_bytes: usize) -> PortResult<Vec<u8>> {
    use base64::engine::general_purpose::STANDARD;
    use lody_ports::code_collab_v3_files::{CodeCollabV3BlockEncoding, CodeCollabV3DataBlock};
    use std::io::Read;
    let b: CodeCollabV3DataBlock = serde_json::from_value(block.clone()).map_err(|_| invalid())?;
    if b.offset != offset
        || !(1..=max_bytes.min(65536)).contains(&b.raw_length)
        || offset
            .checked_add(b.raw_length as u64)
            .is_none_or(|end| end > b.total_bytes)
        || b.data.len() > 65536usize.div_ceil(3) * 4
        || !(1..=65536).contains(&b.encoded_length)
    {
        return Err(invalid());
    }
    let data = STANDARD.decode(b.data).map_err(|_| invalid())?;
    if data.len() != b.encoded_length {
        return Err(invalid());
    }
    let raw = match b.encoding {
        CodeCollabV3BlockEncoding::Raw => data,
        CodeCollabV3BlockEncoding::Gzip => {
            let mut reader = flate2::bufread::GzDecoder::new(data.as_slice());
            let mut out = Vec::with_capacity(b.raw_length);
            reader
                .by_ref()
                .take(b.raw_length as u64 + 1)
                .read_to_end(&mut out)
                .map_err(|_| invalid())?;
            if !reader.into_inner().is_empty() {
                return Err(invalid());
            }
            out
        }
        CodeCollabV3BlockEncoding::Zstd => return Err(invalid()),
    };
    if raw.len() != b.raw_length
        || format!("sha256:{}", hex::encode(Sha256::digest(&raw))) != b.block_digest
    {
        return Err(invalid());
    }
    Ok(raw)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn project_links_and_diff_entries_resolve_to_the_same_file() {
        let run = json!({"members":{"a":{"path":"docs"},"b":{"path":"docs/api"}}});
        let roots = ["main".into(), "member:a".into(), "member:b".into()];
        let mounts = Mounts::from_run(Some(&run), &roots).unwrap();
        assert_eq!(mounts.resolve("docs", true), ("member:a", ""));
        assert_eq!(
            mounts.request("/docs/api/lib.rs"),
            json!({"rootId":"member:b","path":"lib.rs"})
        );
        assert_eq!(mounts.request("@scope/pkg"), json!({"path":"@scope/pkg"}));
        for (wire, display) in [
            ("@member:a/a.md", "docs/a.md"),
            ("@member:b/lib.rs", "docs/api/lib.rs"),
            ("docs/a.md", "@main/docs/a.md"),
            ("@member:a/api/lib.rs", "@member:a/api/lib.rs"),
            ("docs2/file", "docs2/file"),
        ] {
            assert_eq!(mounts.display(wire), display);
            assert_eq!(mounts.resolve(display, false), root_path(wire));
        }
        let duplicate = json!({"members":{"a":{"path":"docs"},"b":{"path":"docs"}}});
        assert!(Mounts::from_run(Some(&duplicate), &roots).is_err());
    }

    #[test]
    fn diff_resume_requires_same_account_target_scope_and_runtime() {
        let cipher = ChaCha20Poly1305::new(&[0x26; 32].into());
        let scope = b"alice/workspace/machine/session/current";
        let token = seal(&cipher, scope, 30, "pinned-page").unwrap();
        assert_eq!(open(&cipher, scope, 31, &token).unwrap(), "pinned-page");
        assert!(open(&cipher, scope, 30 + IDLE_MS, &token).is_err());
        for other in [
            b"bob/workspace/machine/session/current".as_slice(),
            b"alice/workspace/machine/session/turn",
            b"alice/workspace/another/session/current",
        ] {
            assert!(open(&cipher, other, 31, &token).is_err());
        }
        let restarted = ChaCha20Poly1305::new(&[0x27; 32].into());
        assert!(open(&restarted, scope, 31, &token).is_err());
        let mut bytes = URL_SAFE_NO_PAD.decode(&token).unwrap();
        bytes[15] ^= 1;
        assert!(open(&cipher, scope, 31, &URL_SAFE_NO_PAD.encode(bytes)).is_err());
    }

    #[test]
    fn encrypted_mobile_needs_matching_host_and_capability_evidence() {
        let mut meta = json!({
            "protocolCapabilities":{"codeCollabV3E2eeDiff":1,"codeCollabV3E2eeFiles":2},
            "codeCollabV3E2eeContext":{"hostInstance":"ab".repeat(16),"capabilityGeneration":1,
                "capabilities":{"codeCollabV3E2eeDiff":1,"codeCollabV3E2eeFiles":1,"codeCollabV3E2eeBrowse":1}}
        });
        assert!(V3Context::parse(&meta, false).unwrap().is_none());
        let ctx = V3Context::parse(&meta, true).unwrap().unwrap();
        assert!(ctx.diff && ctx.diff_list && !ctx.files && !ctx.browse);
        meta["codeCollabV3E2eeContext"]["capabilityGeneration"] = json!(0);
        assert!(V3Context::parse(&meta, true).is_err());
        for code in ["permission_denied", "context_mismatch", "handle_expired"] {
            let err = check_response(&json!({"status":"error","code":code})).unwrap_err();
            assert_eq!(
                err.kind,
                if code == "permission_denied" {
                    PortErrorKind::Forbidden
                } else {
                    PortErrorKind::Conflict
                }
            );
        }
    }
}
