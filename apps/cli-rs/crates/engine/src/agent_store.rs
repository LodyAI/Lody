//! Private machine Agent state. Only the display projection enters Flock.
use crate::LoroEngineHub;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::RoomKey;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    fs,
    io::Write,
    path::{Path, PathBuf},
};

type Rows = BTreeMap<String, Value>;
type StoreGuard<'a> = parking_lot::MutexGuard<'a, BTreeMap<WorkspaceId, AgentStore>>;

pub(crate) struct AgentStoreFile<'a> {
    _permit: crate::local_writer_lock::LocalWritePermit<'a>,
    path: PathBuf,
    encrypted_owner: Option<String>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Receipt {
    pub(crate) id: String,
    pub(crate) result: Value,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentStore {
    version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    encrypted_owner: Option<String>,
    migrated: bool,
    sequence: u64,
    rows: Vec<Value>,
    revisions: BTreeMap<String, u64>,
    #[serde(default)]
    setup_revisions: BTreeMap<String, u64>,
    deleted: BTreeSet<String>,
    pending_review: Vec<Value>,
    #[serde(default)]
    pub(crate) approved: Rows,
    #[serde(default)]
    pub(crate) awaiting: Rows,
    pub(crate) operations: VecDeque<Receipt>,
    // Long-lived requests can still be in the stream after a daemon restart.
    // Store only a digest and expiry, never an interaction or its parameters.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    provider_requests: BTreeMap<String, u64>,
    #[serde(flatten)]
    other: Rows,
}

#[derive(Deserialize)]
struct Legacy {
    sequence: u64,
    configs: Rows,
    revisions: BTreeMap<String, u64>,
    receipts: VecDeque<(String, Value)>,
}

fn valid_migrated_agent_config(c: &Value, id: &str, mid: &str) -> bool {
    c["machineId"] == mid
        && c["id"] == id
        && c.get("needsReview").and_then(Value::as_bool) != Some(true)
        && matches!(
            c["cliType"].as_str(),
            Some("builtin" | "registry" | "custom")
        )
        && ["name", "agentType"]
            .iter()
            .all(|k| c[k].as_str().is_some_and(|s| !s.trim().is_empty()))
        && if c["cliType"] == "custom" {
            c.get("customAcp").is_some_and(|a| {
                a.get("command")
                    .and_then(Value::as_str)
                    .is_some_and(|s| !s.trim().is_empty())
            })
        } else {
            c.get("customAcp").is_none_or(|v| v.is_null())
        }
        && c["env"].as_object().is_some_and(|env| {
            env.iter().all(|(k, v)| {
                !k.is_empty()
                    && !k.contains(['=', '\0'])
                    && v.as_str()
                        .is_some_and(|s| s.len() <= 65536 && !s.contains('\0'))
            })
        })
}

/// Matches `MANAGED_BUILTIN_RUNTIMES` in `packages/shared/src/ai.ts`.
fn managed_builtin_display_name(agent_type: &str) -> Option<&'static str> {
    match agent_type {
        "antigravity" => Some("Antigravity"),
        "kimi" => Some("Kimi Code"),
        "devin" => Some("Devin"),
        "grok" => Some("Grok"),
        "claude" => Some("Claude Code"),
        "codex" => Some("Codex"),
        "pi" => Some("Pi"),
        _ => None,
    }
}

fn managed_builtin_agent_type(c: &Value) -> Option<&str> {
    if c["cliType"].as_str() != Some("builtin") {
        return None;
    }
    let agent_type = c["agentType"].as_str()?;
    managed_builtin_display_name(agent_type).map(|_| agent_type)
}

/// Builtin agent types that startup auto-registration and `builtinAgentOptOut` cover.
/// Matches `isAutoRegisteredBuiltinAgentType` in `packages/shared/src/ai.ts`.
fn auto_registered_builtin_display_name(agent_type: &str) -> Option<&'static str> {
    managed_builtin_display_name(agent_type).or(match agent_type {
        "deepseek" => Some("DeepSeek Harness"),
        _ => None,
    })
}

fn auto_registered_builtin_agent_type(c: &Value) -> Option<&str> {
    if c["cliType"].as_str() != Some("builtin") {
        return None;
    }
    let agent_type = c["agentType"].as_str()?;
    auto_registered_builtin_display_name(agent_type).map(|_| agent_type)
}

fn is_plain_local_agent(c: &Value) -> bool {
    managed_builtin_agent_type(c).is_some()
        && c["env"].as_object().is_some_and(|env| env.is_empty())
        && [
            "customAcp",
            "runtimeOverrides",
            "magpieGatewayUrl",
            "codexAuth",
            "accountProfile",
            "prompt",
            "sessionDefaults",
            "titleGeneration",
        ]
        .iter()
        .all(|k| c.get(*k).is_none_or(Value::is_null))
}

pub(crate) fn unavailable() -> PortError {
    PortError::new(
        PortErrorKind::Unavailable,
        "Private Agent store unavailable",
    )
}
fn invalid() -> Value {
    json!({"ok":false,"code":"invalid","error":"Invalid Agent configuration"})
}
fn conflict() -> Value {
    json!({"ok":false,"code":"conflict","error":"This Agent changed on another device."})
}
fn operation_conflict() -> Value {
    json!({"ok":false,"code":"conflict","error":"operationId was already used with different parameters."})
}
fn missing() -> Value {
    json!({"ok":false,"code":"not-found","error":"This entry no longer exists."})
}
fn parse_rename_op(op: &Value) -> Option<(String, String, u64, String)> {
    let o = op.as_object()?;
    let allowed = [
        "action",
        "operationId",
        "id",
        "expectedRevision",
        "name",
        "_now",
    ];
    if o.keys().any(|k| !allowed.contains(&k.as_str()))
        || o.get("_now").is_some_and(|v| v.as_u64().is_none())
    {
        return None;
    }
    let op_id = o.get("operationId").and_then(Value::as_str).filter(|s| {
        s.len() == 36
            && s.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            })
    })?;
    let id = o
        .get("id")
        .and_then(Value::as_str)
        .filter(|v| !v.trim().is_empty() && v.len() <= 256)?;
    let rev = o
        .get("expectedRevision")
        .and_then(Value::as_u64)
        .filter(|&n| n >= 1)?;
    let name = o
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 128 && !v.chars().any(char::is_control))?;
    Some((op_id.to_owned(), id.to_owned(), rev, name.to_owned()))
}
fn rename_fingerprint(id: &str, rev: u64, name: &str) -> String {
    let p = json!({"action":"_rename","id":id,"expectedRevision":rev,"name":name});
    hex::encode(Sha256::digest(p.to_string().as_bytes()))
}
fn wrap_rename_receipt(fp: String, result: &Value) -> Value {
    json!({"_rename": fp, "result": result})
}
fn unwrap_rename_receipt(v: &Value) -> Option<(&str, &Value)> {
    let o = v.as_object()?;
    (o.len() == 2)
        .then(|| Some((o.get("_rename")?.as_str()?, o.get("result")?)))
        .flatten()
}

fn strip_display_only_fields(c: &mut Value) {
    if let Some(obj) = c.as_object_mut() {
        obj.remove("needsReview");
        obj.remove("accountKind");
        obj.remove("usesManagedRuntime");
    }
}

fn view(c: &Value, revision: u64) -> Value {
    let mut v = lody_ports::strip_managed_profile_legacy_guards(c);
    strip_display_only_fields(&mut v);
    v["revision"] = json!(revision);
    if let Some(env) = v["env"].as_object_mut() {
        for val in env.values_mut() {
            *val = json!({"set":true});
        }
    }
    v
}

fn managed_builtin_runtime_path_key(agent_type: &str) -> Option<&'static str> {
    match agent_type {
        "antigravity" => Some("antigravityPath"),
        "kimi" => Some("kimiPath"),
        "devin" => Some("devinPath"),
        "grok" => Some("grokPath"),
        "claude" => Some("claudeCodeExecutable"),
        "codex" => Some("codexPath"),
        "pi" => Some("piPath"),
        _ => None,
    }
}

fn resolve_agent_account_kind(config: &Value) -> Option<&'static str> {
    if config
        .get("magpieGatewayUrl")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        return Some("gateway");
    }
    if config
        .get("codexAuth")
        .and_then(|v| v.get("mode"))
        .and_then(Value::as_str)
        == Some("api-key")
    {
        return Some("custom-api");
    }
    let has_managed_profile = config.get("codexAuth").is_some_and(|v| !v.is_null())
        || config.get("accountProfile").is_some_and(|v| !v.is_null());
    if has_managed_profile {
        return Some(
            if config.get("profileSharedAssets").and_then(Value::as_bool) == Some(true) {
                "isolated-shared"
            } else {
                "isolated"
            },
        );
    }
    match config.get("accountKind").and_then(Value::as_str) {
        Some("custom-api") => Some("custom-api"),
        Some("isolated") => Some("isolated"),
        Some("isolated-shared") => Some("isolated-shared"),
        Some("gateway") => Some("gateway"),
        _ => None,
    }
}

fn display(config: &Value) -> Value {
    let clean = lody_ports::strip_managed_profile_legacy_guards(config);
    let mut result = json!({"env":{}});
    for key in [
        "id",
        "machineId",
        "name",
        "description",
        "cliType",
        "agentType",
        "prompt",
        "sessionDefaults",
        "brandId",
    ] {
        if let Some(v) = clean.get(key).filter(|v| !v.is_null()) {
            result[key] = v.clone();
        }
    }
    if let Some(account_kind) = resolve_agent_account_kind(&clean) {
        result["accountKind"] = json!(account_kind);
    }
    if clean["cliType"].as_str() == Some("builtin")
        && let Some(path_key) = clean["agentType"]
            .as_str()
            .and_then(managed_builtin_runtime_path_key)
        && clean
            .get("runtimeOverrides")
            .and_then(|o| o.get(path_key))
            .and_then(Value::as_str)
            .is_none_or(|s| s.trim().is_empty())
    {
        result["usesManagedRuntime"] = json!(true);
    }
    result
}

fn is_own_machine_flock_row(family: &str, row: &Value, mid: &str) -> bool {
    let row_machine_id = if family == "providerSetup" {
        row.get("machineId")
            .or_else(|| row.get("config").and_then(|c| c.get("machineId")))
            .and_then(Value::as_str)
    } else {
        row.get("machineId").and_then(Value::as_str)
    };
    row_machine_id.is_none_or(|m| m == mid)
}

impl AgentStore {
    /// Nothing was ever saved, imported or deleted here.
    fn is_untouched_empty(&self) -> bool {
        self.sequence == 0
            && self.rows.is_empty()
            && self.revisions.is_empty()
            && self.deleted.is_empty()
            && self.pending_review.is_empty()
            && self.operations.is_empty()
    }

    fn validate_loaded(&self, mid: &str) -> PortResult<()> {
        if self.version != 1 {
            return Err(unavailable());
        }
        let mut seen = BTreeSet::new();
        for row in &self.rows {
            let c = match row["key"][0].as_str() {
                Some("agentConfig") => &row["value"],
                Some("providerSetup") => &row["value"]["config"],
                _ => continue,
            };
            let id = row["key"][1].as_str().ok_or_else(unavailable)?;
            if !seen.insert(id)
                || c["machineId"] != mid
                || c["id"] != id
                || !c["env"].is_object()
                || self.deleted.contains(id)
            {
                return Err(unavailable());
            }
        }
        Ok(())
    }
    fn load(
        root: &Path,
        ws: &WorkspaceId,
        mid: &str,
        file: &AgentStoreFile<'_>,
    ) -> PortResult<Self> {
        let store: Self = match fs::read(&file.path) {
            Ok(bytes) => {
                let mut store: Self = serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
                // Older builds recorded an empty migration when Agent settings opened before the
                // first sync. Treat it as not migrated, so the synced Agents are imported.
                if store.is_untouched_empty() {
                    store.migrated = false;
                }
                store
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Neither older layout records which encrypted device owned the file.
                if let Some(owner) = &file.encrypted_owner {
                    return Ok(Self {
                        version: 1,
                        encrypted_owner: Some(owner.clone()),
                        ..Self::default()
                    });
                }
                let legacy = root.join(format!(
                    "agents-{}.json",
                    hex::encode(Sha256::digest(format!("{}\0{mid}", ws.0)))
                ));
                let mut initial = Self {
                    version: 1,
                    migrated: false,
                    ..Self::default()
                };
                match fs::read(legacy) {
                    Ok(bytes) => {
                        let old: Legacy =
                            serde_json::from_slice(&bytes).map_err(|_| unavailable())?;
                        initial.sequence = old.sequence;
                        initial.revisions = old.revisions;
                        initial.operations = old
                            .receipts
                            .into_iter()
                            .map(|(id, result)| Receipt { id, result })
                            .collect();
                        for (id, c) in old.configs {
                            initial.put("agentConfig", &id, c);
                        }
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(_) => return Err(unavailable()),
                }
                initial
            }
            Err(_) => return Err(unavailable()),
        };
        if store.encrypted_owner != file.encrypted_owner {
            return Err(unavailable());
        }
        store.validate_loaded(mid)?;
        Ok(store)
    }
    pub(crate) fn persist(&self, file: &AgentStoreFile<'_>) -> PortResult<()> {
        let path = &file.path;
        let dir = path.parent().ok_or_else(unavailable)?;
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder
            .recursive(true)
            .create(dir)
            .map_err(|_| unavailable())?;
        let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
        let mut options = fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut f = options
            .write(true)
            .create_new(true)
            .open(&tmp)
            .map_err(|_| unavailable())?;
        let r = (|| -> std::io::Result<()> {
            f.write_all(&serde_json::to_vec(self)?)?;
            f.sync_all()?;
            drop(f);
            fs::rename(&tmp, path)
        })();
        if r.is_err()
            && let Err(error) = fs::remove_file(tmp)
            && error.kind() != std::io::ErrorKind::NotFound
        {
            lody_telemetry::tracing::warn!(
                kind = ?error.kind(),
                "failed to remove temporary agent store after a failed write"
            );
        }
        r.map_err(|_| unavailable())
    }
    fn has_pending_review(&self, id: &str) -> bool {
        self.pending_review.iter().any(|r| r["key"][1] == id)
    }
    fn get(&self, family: &str, id: &str) -> Option<&Value> {
        self.rows
            .iter()
            .find(|r| r["key"][0] == family && r["key"][1] == id)
            .map(|r| &r["value"])
    }
    fn remove(&mut self, family: &str, id: &str) {
        self.rows
            .retain(|r| r["key"][0] != family || r["key"][1] != id);
    }
    fn put(&mut self, family: &str, id: &str, v: Value) {
        self.remove(family, id);
        self.rows.push(json!({"key":[family,id],"value":v}));
    }
    fn list(&self) -> Value {
        let mut configs = vec![];
        let mut preparing = vec![];
        let owner_view = |c: &Value| {
            view(
                c,
                self.revisions
                    .get(c["id"].as_str().unwrap_or_default())
                    .copied()
                    .unwrap_or(1),
            )
        };
        for r in &self.rows {
            let v = &r["value"];
            match r["key"][0].as_str() {
                Some("agentConfig") => configs.push(owner_view(v)),
                Some("providerSetup") => {
                    preparing.push(json!({"status":v["status"],"config":owner_view(&v["config"])}))
                }
                _ => {}
            }
        }
        let pending: Vec<_> = self
            .pending_review
            .iter()
            .map(|r| owner_view(&r["value"]))
            .collect();
        json!({"ok":true,"configs":configs,"preparing":preparing,"pendingReview":pending})
    }
    fn publish(&mut self, id: &str, c: Value, setup: bool) -> Value {
        if let Some(agent_type) = auto_registered_builtin_agent_type(&c).map(str::to_owned) {
            self.remove("builtinAgentOptOut", &agent_type);
        }
        self.sequence += 1;
        self.revisions.insert(id.into(), self.sequence);
        self.remove("providerSetup", id);
        self.put("agentConfig", id, c);
        if setup {
            self.setup_revisions.insert(id.into(), self.sequence);
        } else {
            self.setup_revisions.remove(id);
        }
        json!({"ok":true,"id":id,"revision":self.sequence})
    }
    fn apply_rename(
        &mut self,
        id: &str,
        expected_rev: u64,
        name: &str,
        mid: &str,
    ) -> (Value, bool) {
        if self.deleted.contains(id)
            || self.has_pending_review(id)
            || self.get("providerSetup", id).is_some()
        {
            return (conflict(), false);
        }
        let (Some(mut c), Some(current)) = (
            self.get("agentConfig", id).cloned(),
            self.revisions.get(id).copied(),
        ) else {
            return (missing(), false);
        };
        if !valid_migrated_agent_config(&c, id, mid) || current != expected_rev {
            return (conflict(), false);
        }
        if c.get("name").and_then(Value::as_str) == Some(name) {
            return (json!({"ok":true,"id":id,"revision":current}), false);
        }
        let Some(obj) = c.as_object_mut() else {
            return (conflict(), false);
        };
        obj.insert("name".into(), json!(name));
        // A user edit ends the setup window. Both Rust and older Node stores
        // accept a null-revision save while the setup marker matches.
        self.setup_revisions.remove(id);
        self.sequence += 1;
        self.revisions.insert(id.into(), self.sequence);
        self.put("agentConfig", id, c);
        (json!({"ok":true,"id":id,"revision":self.sequence}), true)
    }
    pub(crate) fn apply(&mut self, mut op: Value, mid: &str, now: u64) -> Value {
        let action = op["action"].as_str().unwrap_or_default().to_owned();
        if matches!(action.as_str(), "approve" | "revoke") {
            let Some(hash) = op["hash"]
                .as_str()
                .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            else {
                return invalid();
            };
            if action == "approve" {
                let Some(item) = self.awaiting.remove(hash) else {
                    return missing();
                };
                self.approved.insert(
                    hash.into(),
                    json!({"kind":item["kind"],"id":item["id"],"approvedAt":now}),
                );
            } else if self.approved.remove(hash).is_none() {
                return missing();
            }
            return json!({"ok":true});
        }
        let Some(id) = (if action == "save" {
            &op["config"]["id"]
        } else {
            &op["id"]
        })
        .as_str()
        .filter(|v| !v.trim().is_empty() && v.len() <= 256)
        .map(str::to_owned) else {
            return invalid();
        };
        let id = id.as_str();
        let current = self.revisions.get(id).copied();
        let pending = self.get("providerSetup", id).cloned();
        let same_setup = current.is_some() && self.setup_revisions.get(id).copied() == current;
        let mut attempt = 1;
        if let Some(v) = &pending {
            attempt = v["attempt"].as_u64().unwrap_or_default().saturating_add(1);
        }
        match action.as_str() {
            "setup-retry" => {
                let Some(mut v) = pending else {
                    return missing();
                };
                v["status"] = json!("queued");
                v["attempt"] = json!(attempt);
                v["updatedAt"] = json!(now);
                if let Some(o) = v.as_object_mut() {
                    o.remove("failureCode");
                }
                self.put("providerSetup", id, v);
                return json!({"ok":true,"id":id});
            }
            "setup-cancel" if pending.is_some() || same_setup => {}
            "delete" if current.is_some() && op["expectedRevision"] == json!(current) => {}
            "review" => {
                let Some(i) = self.pending_review.iter().position(|v| v["key"][1] == id) else {
                    return missing();
                };
                if op["expectedRevision"] != json!(current.unwrap_or(1)) {
                    return conflict();
                }
                if !matches!(op["decision"].as_str(), Some("keep" | "remove")) {
                    return invalid();
                }
                let c = self.pending_review.remove(i)["value"].take();
                if op["decision"] == "keep" {
                    return self.publish(id, c, false);
                }
                return json!({"ok":true,"id":id});
            }
            "save" => {
                if self.deleted.contains(id)
                    || self.pending_review.iter().any(|r| r["key"][1] == id)
                    || (op.get("expectedRevision") != Some(&json!(current))
                        && !(same_setup && op.get("expectedRevision") == Some(&Value::Null)))
                {
                    return conflict();
                }
                let mut c = op["config"].take();
                if c["machineId"] != mid
                    || !matches!(
                        c["cliType"].as_str(),
                        Some("builtin" | "registry" | "custom")
                    )
                    || ["name", "agentType"]
                        .iter()
                        .any(|k| c[k].as_str().is_none_or(|s| s.trim().is_empty()))
                    || (c["cliType"] == "custom") != c.get("customAcp").is_some()
                {
                    return invalid();
                }
                let Some(env) = c["env"].as_object_mut() else {
                    return invalid();
                };
                for (key, v) in env {
                    if v.is_null() {
                        let Some(old) = self
                            .get("agentConfig", id)
                            .or_else(|| pending.as_ref().map(|v| &v["config"]))
                            .and_then(|v| v["env"].get(key))
                        else {
                            return invalid();
                        };
                        *v = old.clone();
                    }
                    if key.is_empty()
                        || key.contains(['=', '\0'])
                        || v.as_str()
                            .is_none_or(|s| s.len() > 65536 || s.contains('\0'))
                    {
                        return invalid();
                    }
                }
                if op["setup"] == true && current.is_none() {
                    if c["cliType"] != "builtin"
                        || c.get("runtimeOverrides").is_some_and(|x| x != &json!({}))
                    {
                        return invalid();
                    }
                    let persisted = lody_ports::encode_managed_profile_legacy_guards(&c);
                    let created = pending
                        .as_ref()
                        .and_then(|x| x["createdAt"].as_u64())
                        .unwrap_or(now);
                    self.put("providerSetup",id,json!({"v":1,"id":id,"machineId":mid,"status":"queued","config":persisted,"attempt":attempt,"createdAt":created,"updatedAt":now}));
                    return json!({"ok":true,"id":id});
                }
                let persisted = lody_ports::encode_managed_profile_legacy_guards(&c);
                if self.get("agentConfig", id) == Some(&persisted) {
                    return json!({"ok":true,"id":id,"revision":current});
                }
                return self.publish(id, persisted, false);
            }
            _ => return conflict(),
        }
        let deleted_builtin_type = if action == "delete" {
            self.get("agentConfig", id)
                .and_then(auto_registered_builtin_agent_type)
                .map(str::to_owned)
        } else {
            None
        };
        self.revisions.remove(id);
        self.setup_revisions.remove(id);
        self.deleted.insert(id.into());
        self.rows.retain(|r| {
            r["key"][1] != id
                || !matches!(
                    r["key"][0].as_str(),
                    Some(
                        "agentConfig"
                            | "providerSetup"
                            | "acpCapability"
                            | "acpModelConfigOptions"
                            | "acpModelConfigOptionsShape"
                            | "rateLimit"
                    )
                )
        });
        if let Some(agent_type) = deleted_builtin_type {
            let remaining = self.rows.iter().any(|r| {
                r["key"][0] == "agentConfig"
                    && auto_registered_builtin_agent_type(&r["value"]) == Some(agent_type.as_str())
            });
            if !remaining && self.get("builtinAgentOptOut", &agent_type).is_none() {
                self.put(
                    "builtinAgentOptOut",
                    &agent_type,
                    json!({"v": 1, "removedAt": now}),
                );
            }
        }
        json!({"ok":true,"id":id})
    }
}
impl LoroEngineHub {
    fn owner_file(&self, ws: &WorkspaceId) -> PortResult<AgentStoreFile<'_>> {
        let dir = self
            .data_dir()
            .and_then(Path::parent)
            .ok_or_else(unavailable)?
            .join("agent-configs");
        let mid = &self.machine_id().0;
        let (dir, identity, encrypted) = match self.workspace_security_mode(ws) {
            // Preserve the TypeScript ordinaryAgentFile name exactly.
            lody_ports::WorkspaceSecurityMode::Plaintext => (dir, json!([ws.0, mid]), false),
            lody_ports::WorkspaceSecurityMode::Unknown => return Err(unavailable()),
            lody_ports::WorkspaceSecurityMode::Encrypted { genesis_hash } => {
                let state = self.workspace_e2ee_state(ws).ok_or_else(unavailable)?;
                let owners = self.keyring_owners.lock();
                let device = match owners.get(ws) {
                    Some(keys) => keys.machine_device_id().ok_or_else(unavailable)?,
                    // Direct content-v0 configuration has one admitted local Ed25519 signer.
                    None if state.admitted_pubkeys.contains(&state.signing_pubkey) => {
                        state.signing_pubkey
                    }
                    None => return Err(unavailable()),
                };
                (
                    dir.join("encrypted"),
                    json!([ws.0, mid, genesis_hash, hex::encode(device)]),
                    true,
                )
            }
        };
        let digest = hex::encode(Sha256::digest(identity.to_string()));
        Ok(AgentStoreFile {
            _permit: self.local_write_permit()?,
            path: dir.join(format!("{digest}.json")),
            encrypted_owner: encrypted.then_some(digest),
        })
    }

    /// Pairing can replace the machine signer without replacing the engine hub.
    pub(crate) fn lock_agent_store(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<(AgentStoreFile<'_>, StoreGuard<'_>)> {
        let mut stores = self.agents.lock();
        let file = self.owner_file(ws)?;
        if stores
            .get(ws)
            .is_some_and(|store| store.encrypted_owner != file.encrypted_owner)
        {
            stores.remove(ws);
        }
        Ok((file, stores))
    }

    pub(crate) fn is_ordinary_workspace(&self, ws: &WorkspaceId) -> bool {
        matches!(
            self.workspace_security_mode(ws),
            lody_ports::WorkspaceSecurityMode::Plaintext
        )
    }

    fn is_local_only_workspace(ws: &WorkspaceId) -> bool {
        lody_ports::names_local_workspace(&ws.0)
    }

    pub(crate) fn is_unlocked_encrypted_workspace(&self, ws: &WorkspaceId) -> bool {
        matches!(
            self.workspace_security_mode(ws),
            lody_ports::WorkspaceSecurityMode::Encrypted { .. }
        ) && self.workspace_e2ee_state(ws).is_some()
    }

    pub(crate) fn can_use_agent_store(&self, ws: &WorkspaceId) -> bool {
        self.is_ordinary_workspace(ws) || self.is_unlocked_encrypted_workspace(ws)
    }

    fn with_migrated_owner_store<T>(
        &self,
        ws: &WorkspaceId,
        f: impl FnOnce(&AgentStore) -> T,
    ) -> PortResult<Option<T>> {
        if !self.can_use_agent_store(ws) {
            return Ok(None);
        }
        let (file, mut stores) = self.lock_agent_store(ws)?;
        let encrypted = file.encrypted_owner.is_some();
        if !stores.contains_key(ws) {
            let root = self.data_dir().ok_or_else(unavailable)?;
            let store = AgentStore::load(root, ws, &self.machine_id().0, &file)?;
            if !store.migrated
                || (!file.path.try_exists().map_err(|_| unavailable())? && store.rows.is_empty())
            {
                return if encrypted {
                    Ok(Some(f(&store)))
                } else {
                    Ok(None)
                };
            }
            stores.insert(ws.clone(), store);
        }
        let store = stores.get(ws).ok_or_else(unavailable)?;
        if !store.migrated && !encrypted {
            return Ok(None);
        }
        Ok(Some(f(store)))
    }

    pub(crate) fn owner_read(
        &self,
        ws: &WorkspaceId,
        id: &str,
        setup: bool,
    ) -> PortResult<Option<Option<Value>>> {
        if !self.can_use_agent_store(ws) {
            return Ok(None);
        }
        let (file, mut stores) = self.lock_agent_store(ws)?;
        let encrypted = file.encrypted_owner.is_some();
        if !stores.contains_key(ws) {
            let root = self.data_dir().ok_or_else(unavailable)?;
            let store = AgentStore::load(root, ws, &self.machine_id().0, &file)?;
            if !file.path.try_exists().map_err(|_| unavailable())? && store.rows.is_empty() {
                return if encrypted { Ok(Some(None)) } else { Ok(None) };
            }
            if !store.migrated {
                if store.deleted.contains(id) || store.has_pending_review(id) {
                    return Ok(Some(None));
                }
                if let Some(cfg) = store.get("agentConfig", id) {
                    return Ok(Some(Some(cfg.clone())));
                }
                if setup && let Some(ps) = store.get("providerSetup", id) {
                    return Ok(Some(Some(ps["config"].clone())));
                }
                return if encrypted { Ok(Some(None)) } else { Ok(None) };
            }
            stores.insert(ws.clone(), store);
        }
        let store = stores.get(ws).ok_or_else(unavailable)?;
        if !store.migrated {
            if store.deleted.contains(id) || store.has_pending_review(id) {
                return Ok(Some(None));
            }
            if let Some(cfg) = store.get("agentConfig", id) {
                return Ok(Some(Some(lody_ports::strip_managed_profile_legacy_guards(
                    cfg,
                ))));
            }
            if setup && let Some(ps) = store.get("providerSetup", id) {
                return Ok(Some(Some(lody_ports::strip_managed_profile_legacy_guards(
                    &ps["config"],
                ))));
            }
            return if encrypted { Ok(Some(None)) } else { Ok(None) };
        }
        let config = store.get("agentConfig", id).or_else(|| {
            if setup {
                store.get("providerSetup", id).map(|r| &r["config"])
            } else {
                None
            }
        });
        Ok(Some(
            config.map(lody_ports::strip_managed_profile_legacy_guards),
        ))
    }

    pub(crate) fn owner_list_agent_configs(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Option<Vec<Value>>> {
        self.with_migrated_owner_store(ws, |store| {
            store
                .rows
                .iter()
                .filter(|r| r["key"][0] == "agentConfig")
                .map(|r| lody_ports::strip_managed_profile_legacy_guards(&r["value"]))
                .collect()
        })
    }

    pub(crate) fn owner_list_provider_setup_configs(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Vec<Value>> {
        Ok(self
            .with_migrated_owner_store(ws, |store| {
                store
                    .rows
                    .iter()
                    .filter(|r| r["key"][0] == "providerSetup")
                    .map(|r| lody_ports::strip_managed_profile_legacy_guards(&r["value"]["config"]))
                    .collect()
            })?
            .unwrap_or_default())
    }

    pub(crate) fn owner_list_unmigrated_agent_configs(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Vec<Value>> {
        if !self.can_use_agent_store(ws) {
            return Ok(Vec::new());
        }
        let (file, stores) = self.lock_agent_store(ws)?;
        if let Some(store) = stores.get(ws)
            && store.migrated
        {
            return Ok(Vec::new());
        }
        let root = self.data_dir().ok_or_else(unavailable)?;
        let store = AgentStore::load(root, ws, &self.machine_id().0, &file)?;
        if store.migrated
            || (!file.path.try_exists().map_err(|_| unavailable())? && store.rows.is_empty())
        {
            return Ok(Vec::new());
        }
        Ok(store
            .rows
            .iter()
            .filter(|r| {
                r["key"][0] == "agentConfig"
                    && r["key"][1].as_str().is_some_and(|id| {
                        !store.deleted.contains(id) && !store.has_pending_review(id)
                    })
            })
            .map(|r| r["value"].clone())
            .collect())
    }

    fn publish_machine_protocol_capabilities(
        &self,
        ws: &WorkspaceId,
        mid: &str,
        published_capabilities: &[&str],
    ) -> PortResult<()> {
        let meta = RoomKey::meta();
        let machine = format!("machine-{mid}");
        let key = ["m", &machine, "protocolCapabilities"];
        if let Some(mut caps) = self.flock_get_optional(ws, &meta, &key)?
            && caps.is_object()
        {
            let orig = caps.clone();
            for cap_key in published_capabilities {
                caps[*cap_key] = json!(if *cap_key == "previewControl" { 2 } else { 1 })
            }
            if orig != caps {
                self.flock_put(ws, &meta, &key, &caps)?;
            }
        }
        Ok(())
    }

    fn collect_legacy_meta_agent_configs(
        &self,
        ws: &WorkspaceId,
        mid: &str,
    ) -> PortResult<BTreeMap<String, Value>> {
        let meta_room = RoomKey::meta();
        let mut active_doc_ids = BTreeSet::new();
        for (key, value) in self.flock_scan_prefix(ws, &meta_room, &["e"])? {
            if key.len() == 2 && key[1].starts_with("agent-") && value.as_bool() == Some(true) {
                active_doc_ids.insert(key[1].clone());
            }
        }
        if active_doc_ids.is_empty() {
            return Ok(BTreeMap::new());
        }
        let mut records: BTreeMap<String, serde_json::Map<String, Value>> = BTreeMap::new();
        for (key, value) in self.flock_scan_prefix(ws, &meta_room, &["m"])? {
            if key.len() < 2 || !key[1].starts_with("agent-") || !active_doc_ids.contains(&key[1]) {
                continue;
            }
            if key.len() == 2 {
                if let Some(fields) = value.as_object() {
                    records
                        .entry(key[1].clone())
                        .or_default()
                        .extend(fields.clone());
                }
            } else {
                records
                    .entry(key[1].clone())
                    .or_default()
                    .insert(key[2].clone(), value);
            }
        }
        let mut out = BTreeMap::new();
        for doc_id in active_doc_ids {
            let Some(id) = doc_id
                .strip_prefix("agent-")
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 256)
            else {
                continue;
            };
            let Some(mut fields) = records.remove(&doc_id) else {
                continue;
            };
            fields.entry("env").or_insert_with(|| json!({}));
            let cfg = Value::Object(fields);
            if valid_migrated_agent_config(&cfg, id, mid) {
                out.insert(id.to_string(), cfg);
            }
        }
        Ok(out)
    }

    pub(crate) fn control_agents(&self, ws: &WorkspaceId, op: Value) -> PortResult<Value> {
        self.control_agents_with_capabilities(
            ws,
            op,
            &[
                "machineAgentConfig",
                "machineDiskStatus",
                "rpcSecretV2",
                "providerSetup",
            ],
        )
    }

    pub(crate) fn read_encrypted_own_agent_config(
        &self,
        ws: &WorkspaceId,
        id: &str,
    ) -> PortResult<Option<Value>> {
        if self.data_dir().is_none() {
            return Ok(None);
        }
        Ok(self.owner_read(ws, id, false)?.flatten())
    }

    pub(crate) fn ensure_encrypted_agent_store_migrated(&self, ws: &WorkspaceId) -> PortResult<()> {
        if !self.is_unlocked_encrypted_workspace(ws) || self.data_dir().is_none() {
            return Ok(());
        }
        let mid = &self.machine_id().0;
        let room_id = format!("{}:mf:{mid}", ws.0);
        let room = RoomKey::flock(room_id.clone());
        if !self.is_remote_room_bootstrapped(ws, &room) {
            return Ok(());
        }
        let published = {
            let (file, mut stores) = self.lock_agent_store(ws)?;
            self.load_and_migrate_store_report(&mut stores, ws, mid, &file, &room)?
        };
        if published {
            self.notify_push_sink(
                &ws.0,
                lody_ports::DataPlaneRoom::FlockDoc {
                    flock_doc_id: room_id,
                },
            );
        }
        Ok(())
    }

    pub(crate) fn load_and_migrate_store(
        &self,
        stores: &mut BTreeMap<WorkspaceId, AgentStore>,
        ws: &WorkspaceId,
        mid: &str,
        file: &AgentStoreFile<'_>,
        room: &RoomKey,
    ) -> PortResult<()> {
        self.load_and_migrate_store_report(stores, ws, mid, file, room)
            .map(|_| ())
    }

    fn load_and_migrate_store_report(
        &self,
        stores: &mut BTreeMap<WorkspaceId, AgentStore>,
        ws: &WorkspaceId,
        mid: &str,
        file: &AgentStoreFile<'_>,
        room: &RoomKey,
    ) -> PortResult<bool> {
        let keep_all = file.encrypted_owner.is_none();
        let can_migrate = if keep_all {
            Self::is_local_only_workspace(ws) || self.is_remote_room_bootstrapped(ws, room)
        } else {
            self.is_remote_room_bootstrapped(ws, room)
        };
        if stores
            .get(ws)
            .is_some_and(|store| store.migrated || !can_migrate)
        {
            return Ok(false);
        }
        let existed = file.path.try_exists().map_err(|_| unavailable())?;
        if !stores.contains_key(ws) {
            let initial =
                AgentStore::load(self.data_dir().ok_or_else(unavailable)?, ws, mid, file)?;
            stores.insert(ws.clone(), initial);
        }
        if !can_migrate {
            return Ok(false);
        }
        let store = stores.get_mut(ws).ok_or_else(unavailable)?;
        if !existed || !store.migrated {
            // An untouched empty store that stays empty is already on disk.
            let mut changed = !existed
                || !store.is_untouched_empty()
                || !store.approved.is_empty()
                || !store.awaiting.is_empty();
            let mut migrated = if keep_all {
                self.collect_legacy_meta_agent_configs(ws, mid)?
            } else {
                BTreeMap::new()
            };
            if !keep_all {
                // In encrypted workspaces, shared providerSetup configs are never queued
                // for automatic probing; they enter the same candidate set for review.
                for (key, row) in self.flock_scan_prefix(ws, room, &["providerSetup"])? {
                    let Some(id) = key.get(1) else { continue };
                    if row.get("needsReview").and_then(Value::as_bool) != Some(true)
                        && valid_migrated_agent_config(&row["config"], id, mid)
                    {
                        migrated.insert(id.clone(), row["config"].clone());
                    }
                }
            }
            for (key, row) in self.flock_scan_prefix(ws, room, &["agentConfig"])? {
                let Some(id) = key.get(1) else { continue };
                if valid_migrated_agent_config(&row, id, mid) {
                    migrated.insert(id.clone(), row);
                }
            }
            for (id, mut cfg) in migrated {
                if store.deleted.contains(&id)
                    || store.revisions.contains_key(&id)
                    || store.has_pending_review(&id)
                    || store.get("agentConfig", &id).is_some()
                    || store.get("providerSetup", &id).is_some()
                {
                    continue;
                }
                let had_account_kind = cfg.get("accountKind").is_some_and(|v| !v.is_null());
                strip_display_only_fields(&mut cfg);
                store.sequence += 1;
                store.revisions.insert(id.clone(), store.sequence);
                if keep_all || (!had_account_kind && is_plain_local_agent(&cfg)) {
                    store.put("agentConfig", &id, cfg);
                } else {
                    store
                        .pending_review
                        .push(json!({ "key": ["agentConfig", &id], "value": cfg }));
                }
                changed = true;
            }
            if keep_all {
                for (key, row) in self.flock_scan_prefix(ws, room, &["providerSetup"])? {
                    let Some(id) = key.get(1) else { continue };
                    if store.deleted.contains(id)
                        || store.revisions.contains_key(id)
                        || store.has_pending_review(id)
                        || store.get("agentConfig", id).is_some()
                        || store.get("providerSetup", id).is_some()
                        || row.get("needsReview").and_then(Value::as_bool) == Some(true)
                        || !valid_migrated_agent_config(&row["config"], id, mid)
                    {
                        continue;
                    }
                    store.put("providerSetup", id, row);
                    changed = true;
                }
            }
            for (key, row) in self.flock_scan_prefix(ws, room, &["builtinAgentOptOut"])? {
                let Some(agent_type) = key.get(1) else {
                    continue;
                };
                if auto_registered_builtin_display_name(agent_type).is_none()
                    || store.get("builtinAgentOptOut", agent_type).is_some()
                {
                    continue;
                }
                let has_owner_config = store.rows.iter().any(|r| {
                    r["key"][0] == "agentConfig"
                        && auto_registered_builtin_agent_type(&r["value"])
                            == Some(agent_type.as_str())
                });
                if !has_owner_config {
                    store.put("builtinAgentOptOut", agent_type, row);
                    changed = true;
                }
            }
            store.migrated = true;
            if changed {
                store.persist(file)?;
            }
            return self.publish_agent_store_to_flock(ws, room, mid, store);
        }
        Ok(false)
    }

    pub(crate) fn control_agents_with_capabilities(
        &self,
        ws: &WorkspaceId,
        op: Value,
        published_capabilities: &[&str],
    ) -> PortResult<Value> {
        if !self.can_use_agent_store(ws) {
            return Err(unavailable());
        }
        let mid = &self.machine_id().0;
        let room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        let (file, mut stores) = self.lock_agent_store(ws)?;
        // The job probe runs on workspace attach. A store it created before the
        // first Machine Flock sync would record an empty migration and hide every
        // config that the sync then delivers.
        if op["action"] == "_jobs"
            && !stores.contains_key(ws)
            && !self.is_remote_room_bootstrapped(ws, &room)
            && !file.path.try_exists().map_err(|_| unavailable())?
        {
            return Ok(json!([]));
        }
        self.load_and_migrate_store(&mut stores, ws, mid, &file, &room)?;
        let store = stores.get_mut(ws).ok_or_else(unavailable)?;
        let now = op["_now"].as_u64().unwrap_or(0);
        let result = match op["action"].as_str() {
            Some("list") => store.list(),
            Some("approvals") => {
                let approved:Vec<_>=store.approved.iter().map(|(hash,v)|json!({"hash":hash,"kind":v["kind"],"id":v["id"],"approvedAt":v["approvedAt"]})).collect();
                json!({"ok":true,"approvals":{"awaiting":store.awaiting.values().collect::<Vec<_>>(),"approved":approved}})
            }
            Some("_claim_provider_request") => {
                let id = op["id"].as_str().ok_or_else(unavailable)?;
                let expiry = op["expiresAt"].as_u64().ok_or_else(unavailable)?;
                let key = hex::encode(Sha256::digest(id.as_bytes()));
                if expiry <= now
                    || store
                        .provider_requests
                        .get(&key)
                        .is_some_and(|exp| *exp > now)
                {
                    return Ok(json!(false));
                }
                let mut next = store.clone();
                next.provider_requests.retain(|_, exp| *exp > now);
                if next.provider_requests.len() >= 4096 {
                    return Err(unavailable());
                }
                next.provider_requests.insert(key, expiry);
                next.persist(&file)?;
                *store = next;
                return Ok(json!(true));
            }
            Some("_attempt") => {
                return Ok(op["id"]
                    .as_str()
                    .and_then(|id| store.get("providerSetup", id))
                    .map(|s| s["attempt"].clone())
                    .unwrap_or(Value::Null));
            }
            Some("_ensure_defaults") => {
                let sync_ready = Self::is_local_only_workspace(ws)
                    || (self.is_remote_room_bootstrapped(ws, &RoomKey::meta())
                        && self.is_remote_room_bootstrapped(ws, &room));
                if !sync_ready || !store.migrated {
                    return Ok(json!({"ok": true, "created": []}));
                }
                let mut next = store.clone();
                let mut created = Vec::new();
                if let Some(entries) = op["defaults"].as_array() {
                    for entry in entries {
                        let Some(cli_type) = entry["cliType"].as_str() else {
                            continue;
                        };
                        let Some(id) = entry["id"].as_str().filter(|s| !s.trim().is_empty()) else {
                            continue;
                        };
                        let Some(display_name) = auto_registered_builtin_display_name(cli_type)
                        else {
                            continue;
                        };
                        if next.get("builtinAgentOptOut", cli_type).is_some() {
                            continue;
                        }
                        if cli_type == "pi"
                            && next.rows.iter().any(|r| {
                                r["key"][0] == "agentConfig"
                                    && r["value"]["cliType"] == "registry"
                                    && r["value"]["agentType"] == "pi-acp"
                            })
                        {
                            continue;
                        }
                        if next.rows.iter().any(|r| {
                            r["key"][0] == "agentConfig"
                                && r["value"]["cliType"] == "builtin"
                                && r["value"]["agentType"] == cli_type
                        }) {
                            continue;
                        }
                        let cfg = json!({
                            "id": id,
                            "machineId": mid,
                            "name": display_name,
                            "cliType": "builtin",
                            "agentType": cli_type,
                            "env": {}
                        });
                        next.publish(id, cfg, false);
                        created.push(Value::String(id.to_string()));
                    }
                }
                if !created.is_empty() {
                    next.persist(&file)?;
                    *store = next;
                }
                json!({"ok": true, "created": created})
            }
            Some("_jobs") => {
                return Ok(json!(
                    store
                        .rows
                        .iter()
                        .filter(|r| r["key"][0] == "providerSetup"
                            && matches!(
                                r["value"]["status"].as_str(),
                                Some("queued" | "installing" | "verifying")
                            ))
                        .map(|r| json!({"id":r["key"][1],"attempt":r["value"]["attempt"]}))
                        .collect::<Vec<_>>()
                ));
            }
            Some("_settle") => {
                let id = op["id"].as_str().ok_or_else(unavailable)?;
                let Some(mut v) = store.get("providerSetup", id).cloned() else {
                    return Ok(missing());
                };
                if v["attempt"] != op["attempt"] {
                    return Ok(conflict());
                }
                let mut next = store.clone();
                if op["status"] == "verified" {
                    next.publish(id, v["config"].take(), true);
                } else {
                    v["status"] = op["status"].clone();
                    v["updatedAt"] = json!(now);
                    if v["status"] == "failed" {
                        v["failureCode"] = if op["failureCode"] == "runtime-unavailable" {
                            json!("runtime-unavailable")
                        } else {
                            json!("verification-failed")
                        };
                    }
                    next.put("providerSetup", id, v);
                }
                next.persist(&file)?;
                *store = next;
                json!({"ok":true})
            }
            Some("_rename") => {
                let Some((op_id, id, rev, name)) = parse_rename_op(&op) else {
                    return Ok(invalid());
                };
                let fp = rename_fingerprint(&id, rev, &name);
                if let Some(prev) = store.operations.iter().find(|r| r.id == op_id) {
                    return Ok(match unwrap_rename_receipt(&prev.result) {
                        Some((saved_fp, res)) if saved_fp == fp => res.clone(),
                        _ => operation_conflict(),
                    });
                }
                let mut next = store.clone();
                let (result, changed) = next.apply_rename(&id, rev, &name, mid);
                let stored = wrap_rename_receipt(fp, &result);
                next.operations.push_back(Receipt {
                    id: op_id,
                    result: stored,
                });
                while next.operations.len() > 256 {
                    next.operations.pop_front();
                }
                next.persist(&file)?;
                *store = next;
                if !changed {
                    return Ok(result);
                }
                result
            }
            _ => {
                let Some(id) = op["operationId"]
                    .as_str()
                    .filter(|v| v.len() == 36)
                    .map(str::to_owned)
                else {
                    return Ok(invalid());
                };
                if let Some(prev) = store.operations.iter().find(|r| r.id == id) {
                    if unwrap_rename_receipt(&prev.result).is_some() {
                        return Ok(operation_conflict());
                    }
                    prev.result.clone()
                } else {
                    let mut next = store.clone();
                    let result = next.apply(op, mid, now);
                    next.operations.push_back(Receipt {
                        id,
                        result: result.clone(),
                    });
                    while next.operations.len() > 256 {
                        next.operations.pop_front();
                    }
                    next.persist(&file)?;
                    *store = next;
                    result
                }
            }
        };
        self.publish_agent_store_to_flock(ws, &room, mid, store)?;
        if !published_capabilities.is_empty() {
            self.publish_machine_protocol_capabilities(ws, mid, published_capabilities)?;
        }
        Ok(result)
    }

    fn publish_agent_store_to_flock(
        &self,
        ws: &WorkspaceId,
        room: &RoomKey,
        mid: &str,
        store: &AgentStore,
    ) -> PortResult<bool> {
        // Before first sync completes, an untouched store must not touch the shared
        // Machine Flock; explicit local mutations publish additively without pruning.
        if !store.migrated
            && store.rows.is_empty()
            && store.pending_review.is_empty()
            && store.deleted.is_empty()
        {
            return Ok(false);
        }
        // After migration in an encrypted workspace, a shared row this machine does not know is
        // never usable and is removed. Before migration finishes, or in an ordinary workspace,
        // unknown shared rows are kept so synced Agents that have not been imported yet are not
        // erased.
        let prune_unknown = store.migrated && store.encrypted_owner.is_some();
        let mut changed = false;
        for family in ["agentConfig", "providerSetup"] {
            let mut desired = Rows::new();
            for r in &store.rows {
                if r["key"][0] != family {
                    continue;
                }
                let id = r["key"][1].as_str().ok_or_else(unavailable)?;
                let mut v = r["value"].clone();
                if family == "providerSetup" {
                    v["config"] = display(&v["config"]);
                } else {
                    v = display(&v);
                }
                desired.insert(id.into(), v);
            }
            if family == "agentConfig" {
                for r in &store.pending_review {
                    if r["key"][0] != "agentConfig" {
                        continue;
                    }
                    let id = r["key"][1].as_str().ok_or_else(unavailable)?;
                    let mut v = display(&r["value"]);
                    v["needsReview"] = json!(true);
                    desired.insert(id.into(), v);
                }
            }
            for (key, old) in self.flock_scan_prefix(ws, room, &[family])? {
                let Some(id) = key.get(1) else { continue };
                match desired.remove(id) {
                    Some(v) if old != v => {
                        self.flock_put(ws, room, &[family, id], &v)?;
                        changed = true;
                    }
                    None if store.deleted.contains(id)
                        || store.get("agentConfig", id).is_some()
                        || (prune_unknown && is_own_machine_flock_row(family, &old, mid)) =>
                    {
                        self.flock_delete(ws, room, &[family, id])?;
                        changed = true;
                    }
                    _ => {}
                }
            }
            for (id, v) in desired {
                self.flock_put(ws, room, &[family, &id], &v)?;
                changed = true;
            }
        }
        let mut desired_opt_outs = Rows::new();
        for r in &store.rows {
            if r["key"][0] != "builtinAgentOptOut" {
                continue;
            }
            let agent_type = r["key"][1].as_str().ok_or_else(unavailable)?;
            desired_opt_outs.insert(agent_type.into(), r["value"].clone());
        }
        for (key, old) in self.flock_scan_prefix(ws, room, &["builtinAgentOptOut"])? {
            let Some(agent_type) = key.get(1) else {
                continue;
            };
            match desired_opt_outs.remove(agent_type) {
                Some(v) if old != v => {
                    self.flock_put(ws, room, &["builtinAgentOptOut", agent_type], &v)?;
                    changed = true;
                }
                None if store.migrated
                    || store.rows.iter().any(|r| {
                        r["key"][0] == "agentConfig"
                            && auto_registered_builtin_agent_type(&r["value"])
                                == Some(agent_type.as_str())
                    }) =>
                {
                    self.flock_delete(ws, room, &["builtinAgentOptOut", agent_type])?;
                    changed = true;
                }
                _ => {}
            }
        }
        for (agent_type, v) in desired_opt_outs {
            self.flock_put(ws, room, &["builtinAgentOptOut", &agent_type], &v)?;
            changed = true;
        }
        Ok(changed)
    }

    /// Re-publishes this machine's authoritative private Agent store rows into
    /// `<ws>:mf:<mid>` whenever another client altered or removed them.
    /// Mirrors TS `WorkspaceDocument.publishMachineAgents()`.
    pub(crate) fn republish_machine_agents(&self, ws: &WorkspaceId) -> PortResult<bool> {
        if !self.can_use_agent_store(ws) || self.data_dir().is_none() {
            return Ok(false);
        }
        let mid = &self.machine_id().0;
        let room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        match self.with_migrated_owner_store(ws, |store| {
            self.publish_agent_store_to_flock(ws, &room, mid, store)
        })? {
            Some(res) => res,
            None => Ok(false),
        }
    }
}

#[cfg(test)]
mod republish_tests {
    use super::*;
    use lody_ports::MachineId;
    use serde_json::json;

    #[test]
    fn republish_machine_agents_restores_tampered_and_deleted_shared_rows_idempotently() {
        let dir = tempfile::tempdir().expect("tempdir");
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId("m-pub".into())).expect("open hub");
        let ws = WorkspaceId("local".into());
        let mf_room = RoomKey::flock("local:mf:m-pub");

        let save = hub
            .control_agents(
                &ws,
                json!({
                    "action": "save",
                    "operationId": "11111111-1111-4111-8111-111111111111",
                    "expectedRevision": null,
                    "_now": 1000,
                    "config": {
                        "id": "agent-1",
                        "name": "My Claude",
                        "cliType": "builtin",
                        "agentType": "claude",
                        "machineId": "m-pub",
                        "env": { "ANTHROPIC_API_KEY": "sk-secret" }
                    }
                }),
            )
            .expect("save agent");
        assert_eq!(save["ok"], true);

        // Already in sync -> no-op.
        assert!(!hub.republish_machine_agents(&ws).expect("idempotent"));

        // Simulate another client tampering with the published display row.
        hub.flock_put(
            &ws,
            &mf_room,
            &["agentConfig", "agent-1"],
            &json!({ "id": "agent-1", "name": "Tampered" }),
        )
        .expect("tamper");
        assert!(
            hub.republish_machine_agents(&ws)
                .expect("republish after tamper")
        );
        let restored = hub
            .flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-1"])
            .expect("read")
            .expect("row present");
        assert_eq!(restored["name"], "My Claude");
        assert!(
            restored["env"].get("ANTHROPIC_API_KEY").is_none(),
            "published row must strip secret env values"
        );

        // Simulate another client deleting the published row.
        hub.flock_delete(&ws, &mf_room, &["agentConfig", "agent-1"])
            .expect("delete");
        assert!(
            hub.republish_machine_agents(&ws)
                .expect("republish after delete")
        );
        assert!(
            hub.flock_get_optional(&ws, &mf_room, &["agentConfig", "agent-1"])
                .expect("read")
                .is_some()
        );
        // Second call is a no-op.
        assert!(!hub.republish_machine_agents(&ws).expect("idempotent 2"));
    }

    fn save_op(op_id: &str, id: &str, name: &str, mid: &str, expected_rev: Value) -> Value {
        json!({
            "action": "save",
            "operationId": op_id,
            "expectedRevision": expected_rev,
            "_now": 1000,
            "config": {
                "id": id,
                "name": name,
                "cliType": "builtin",
                "agentType": "claude",
                "machineId": mid,
                "env": {}
            }
        })
    }

    fn seed_remote_config(hub: &LoroEngineHub, ws: &WorkspaceId, mid: &str, id: &str, name: &str) {
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        hub.flock_put(
            ws,
            &mf_room,
            &["agentConfig", id],
            &json!({
                "id": id,
                "machineId": mid,
                "name": name,
                "cliType": "builtin",
                "agentType": "claude",
                "env": {}
            }),
        )
        .expect("seed remote config");
    }

    #[test]
    fn cloud_list_before_first_sync_does_not_hide_synced_configs() {
        use lody_ports::DataPlaneSyncPort as _;

        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-list-sync";
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
        let ws = WorkspaceId("ws_cloud_list".into());
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));

        // User opens Agent settings before cloud_bridge even marks the room pending.
        let pre = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list before sync");
        assert_eq!(pre["ok"], true);
        assert_eq!(pre["configs"], json!([]));
        assert!(
            !hub.owner_file(&ws).expect("owner file").path.exists(),
            "list before first sync must not persist an empty migrated store"
        );

        // First sync delivers a remote config and marks the room bootstrapped.
        seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
        hub.mark_remote_room_bootstrapped(&ws, &mf_room);

        let post = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list after sync");
        let configs = post["configs"].as_array().expect("configs");
        assert!(
            configs.iter().any(|c| c["id"] == "cfg-cloud"),
            "synced config missing after list-before-sync: {post}"
        );
        assert!(
            hub.read_agent_config(&ws, mid, "cfg-cloud")
                .expect("read config")
                .is_some(),
            "synced config must be launchable"
        );
    }

    #[test]
    fn cloud_save_before_first_sync_keeps_local_config_and_imports_missing_synced_configs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-save-sync";
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
        let ws = WorkspaceId("ws_cloud_save".into());
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));

        // User saves two configs before first sync arrives.
        let r1 = hub
            .control_agents(
                &ws,
                save_op(
                    "22222222-2222-4222-8222-222222222222",
                    "cfg-local",
                    "Local Only",
                    mid,
                    Value::Null,
                ),
            )
            .expect("save local");
        assert_eq!(r1["ok"], true);
        let r2 = hub
            .control_agents(
                &ws,
                save_op(
                    "33333333-3333-4333-8333-333333333333",
                    "cfg-same",
                    "User Edited",
                    mid,
                    Value::Null,
                ),
            )
            .expect("save same");
        assert_eq!(r2["ok"], true);

        // First sync delivers an older version of cfg-same plus a missing cfg-cloud.
        seed_remote_config(&hub, &ws, mid, "cfg-same", "Stale Synced");
        seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
        hub.mark_remote_room_bootstrapped(&ws, &mf_room);

        let post = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list after sync");
        let configs = post["configs"].as_array().expect("configs");
        assert_eq!(
            configs
                .iter()
                .find(|c| c["id"] == "cfg-local")
                .map(|c| &c["name"]),
            Some(&json!("Local Only")),
            "local save must survive sync: {post}"
        );
        assert_eq!(
            configs
                .iter()
                .find(|c| c["id"] == "cfg-same")
                .map(|c| &c["name"]),
            Some(&json!("User Edited")),
            "user save must not be overwritten by synced row: {post}"
        );
        assert_eq!(
            configs
                .iter()
                .find(|c| c["id"] == "cfg-cloud")
                .map(|c| &c["name"]),
            Some(&json!("Cloud Claude")),
            "missing synced config must be imported once after sync: {post}"
        );
    }

    #[test]
    fn cloud_delete_before_first_sync_does_not_resurrect_deleted_config() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-del-sync";
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
        let ws = WorkspaceId("ws_cloud_del".into());
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));

        let saved = hub
            .control_agents(
                &ws,
                save_op(
                    "44444444-4444-4444-8444-444444444444",
                    "cfg-del",
                    "To Delete",
                    mid,
                    Value::Null,
                ),
            )
            .expect("save cfg-del");
        assert_eq!(saved["ok"], true);
        let rev = saved["revision"].clone();
        let deleted = hub
            .control_agents(
                &ws,
                json!({
                    "action": "delete",
                    "operationId": "55555555-5555-4555-8555-555555555555",
                    "id": "cfg-del",
                    "expectedRevision": rev,
                    "_now": 1001
                }),
            )
            .expect("delete cfg-del");
        assert_eq!(deleted["ok"], true);

        // First sync brings back cfg-del alongside another config cfg-cloud.
        seed_remote_config(&hub, &ws, mid, "cfg-del", "Resurrected");
        seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
        hub.mark_remote_room_bootstrapped(&ws, &mf_room);

        let post = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list after sync");
        let configs = post["configs"].as_array().expect("configs");
        assert!(
            !configs.iter().any(|c| c["id"] == "cfg-del"),
            "deleted config must not be resurrected by sync: {post}"
        );
        assert!(
            configs.iter().any(|c| c["id"] == "cfg-cloud"),
            "missing synced config must still be imported: {post}"
        );
    }

    #[test]
    fn local_only_workspace_migrates_without_waiting_for_remote_sync() {
        for ws_id in ["local", "lw_solo_workspace"] {
            let dir = tempfile::tempdir().expect("tempdir");
            let mid = "m-local-only";
            let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
            let ws = WorkspaceId(ws_id.into());
            seed_remote_config(&hub, &ws, mid, "cfg-existing", "Local Existing");

            let listed = hub
                .control_agents(&ws, json!({ "action": "list" }))
                .expect("list local-only");
            let configs = listed["configs"].as_array().expect("configs");
            assert!(
                configs.iter().any(|c| c["id"] == "cfg-existing"),
                "local-only workspace {ws_id} must migrate immediately without remote sync: {listed}"
            );
            assert!(
                hub.owner_file(&ws).expect("owner file").path.exists(),
                "local-only workspace {ws_id} should persist migrated store immediately"
            );
        }
    }

    #[test]
    fn cloud_list_before_sync_then_read_agent_config_before_next_list_still_sees_synced_config() {
        use lody_ports::DataPlaneSyncPort as _;

        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-read-sync";
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
        let ws = WorkspaceId("ws_cloud_read".into());

        // Pre-sync list caches the unmigrated store in memory.
        let pre = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("pre list");
        assert_eq!(pre["configs"], json!([]));

        // First sync delivers cfg-cloud; session launch reads before list runs again.
        seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
        let cfg = hub
            .read_agent_config(&ws, mid, "cfg-cloud")
            .expect("read config");
        assert!(
            cfg.is_some(),
            "cached unmigrated store must not hide synced config from read_agent_config"
        );
    }

    #[tokio::test]
    async fn shutdown_drains_an_admitted_agent_write_and_fences_late_saves_after_reopen() {
        use std::task::{Context, Waker};

        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-drain";
        let ws = WorkspaceId("local".into());
        let open = || LoroEngineHub::open_dir(dir.path(), MachineId(mid.into()));
        let old = open().expect("old hub");
        let file = old.owner_file(&ws).expect("admitted agent update");
        let path = file.path.clone();
        let mut shutdown = std::pin::pin!(old.suspend_storage());
        // Queue shutdown deterministically while the previous write owns its file.
        assert!(
            shutdown
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
                .is_pending()
        );
        assert!(
            matches!(old.owner_file(&ws), Err(error) if error.kind == PortErrorKind::Unavailable)
        );
        assert!(matches!(open(), Err(error) if error.kind == PortErrorKind::Conflict));
        AgentStore {
            version: 1,
            migrated: true,
            ..AgentStore::default()
        }
        .persist(&file)
        .expect("finish the admitted write");
        drop(file);
        shutdown.await.expect("storage released");

        let current = open().expect("fresh hub");
        let save = |op, id| save_op(op, id, id, mid, Value::Null);
        let saved = current
            .control_agents(&ws, save("11111111-1111-4111-8111-111111111111", "fresh"))
            .expect("save on new hub");
        assert_eq!(saved["ok"], true);
        let committed = fs::read(&path).expect("new agent store");
        let late = old
            .control_agents(&ws, save("22222222-2222-4222-8222-222222222222", "late"))
            .expect_err("old writer refused");
        assert_eq!(late.kind, PortErrorKind::Unavailable);
        assert_eq!(fs::read(&path).expect("agent store intact"), committed);
    }

    #[test]
    fn offline_reopen_with_existing_migrated_store_keeps_configs_without_sync() {
        use lody_ports::DataPlaneSyncPort as _;

        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-offline";
        let ws = WorkspaceId("ws_cloud_offline".into());
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        {
            let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open 1");
            seed_remote_config(&hub, &ws, mid, "cfg-cloud", "Cloud Claude");
            hub.mark_remote_room_bootstrapped(&ws, &mf_room);
            let listed = hub
                .control_agents(&ws, json!({ "action": "list" }))
                .expect("migrate online");
            assert_eq!(listed["configs"].as_array().unwrap().len(), 1);
        }

        // Reopen offline (remote_bootstrapped_rooms is empty).
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open 2");
        assert!(!hub.is_remote_room_bootstrapped(&ws, &mf_room));
        let listed = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list offline");
        assert_eq!(listed["configs"][0]["id"], "cfg-cloud");
        assert!(
            hub.read_agent_config(&ws, mid, "cfg-cloud")
                .expect("read offline")
                .is_some()
        );
    }

    fn write_empty_migrated_store(hub: &LoroEngineHub, ws: &WorkspaceId) -> PathBuf {
        let file = hub.owner_file(ws).expect("owner file");
        AgentStore {
            version: 1,
            migrated: true,
            encrypted_owner: file.encrypted_owner.clone(),
            ..AgentStore::default()
        }
        .persist(&file)
        .expect("write empty migrated store");
        file.path
    }

    #[test]
    fn empty_migrated_store_recovers_synced_agents_after_bootstrap() {
        use lody_ports::DataPlaneSyncPort as _;

        // 1. Untouched empty store recovers synced configs once bootstrapped.
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-recover";
        let ws = WorkspaceId("ws_cloud_recover".into());
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
        let _path = write_empty_migrated_store(&hub, &ws);
        seed_remote_config(&hub, &ws, mid, "cfg-recovered", "Recovered Claude");

        // Before bootstrap, recovery waits.
        let pre = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list pre");
        assert_eq!(pre["configs"], json!([]));

        hub.mark_remote_room_bootstrapped(&ws, &mf_room);
        let post = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list post");
        assert_eq!(post["configs"][0]["id"], "cfg-recovered");
        assert!(
            hub.read_agent_config(&ws, mid, "cfg-recovered")
                .expect("read recovered")
                .is_some()
        );

        // 2. When synced config is also empty, repeated reads must not rewrite the store file.
        let dir_empty = tempfile::tempdir().expect("tempdir empty");
        let ws_empty = WorkspaceId("ws_cloud_still_empty".into());
        let mf_empty = RoomKey::flock(format!("{}:mf:{mid}", ws_empty.0));
        let hub_empty =
            LoroEngineHub::open_dir(dir_empty.path(), MachineId(mid.into())).expect("open empty");
        let empty_path = write_empty_migrated_store(&hub_empty, &ws_empty);
        let initial_mtime = fs::metadata(&empty_path).unwrap().modified().unwrap();
        let initial_bytes = fs::read(&empty_path).unwrap();
        hub_empty.mark_remote_room_bootstrapped(&ws_empty, &mf_empty);
        for _ in 0..3 {
            let res = hub_empty
                .control_agents(&ws_empty, json!({ "action": "list" }))
                .expect("list empty");
            assert_eq!(res["configs"], json!([]));
        }
        assert_eq!(fs::read(&empty_path).unwrap(), initial_bytes);
        assert_eq!(
            fs::metadata(&empty_path).unwrap().modified().unwrap(),
            initial_mtime
        );
    }

    #[test]
    fn store_where_user_deleted_every_agent_stays_empty_after_bootstrap() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-del-all";
        let ws = WorkspaceId("ws_cloud_del_all".into());
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        let path = {
            let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open 1");
            hub.mark_remote_room_bootstrapped(&ws, &mf_room);
            let saved = hub
                .control_agents(
                    &ws,
                    save_op(
                        "66666666-6666-4666-8666-666666666666",
                        "cfg-only",
                        "Only Agent",
                        mid,
                        Value::Null,
                    ),
                )
                .expect("save");
            let deleted = hub
                .control_agents(
                    &ws,
                    json!({
                        "action": "delete",
                        "operationId": "77777777-7777-4777-8777-777777777777",
                        "id": "cfg-only",
                        "expectedRevision": saved["revision"],
                        "_now": 1001
                    }),
                )
                .expect("delete");
            assert_eq!(deleted["ok"], true);
            hub.owner_file(&ws).expect("owner file").path
        };

        // Reopen with a stale synced row present alongside another config.
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open 2");
        seed_remote_config(&hub, &ws, mid, "cfg-only", "Stale Only");
        seed_remote_config(&hub, &ws, mid, "cfg-other", "Other Remote");
        hub.mark_remote_room_bootstrapped(&ws, &mf_room);
        let listed = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list after reopen");
        assert_eq!(
            listed["configs"],
            json!([]),
            "store with user deletions must not re-run migration: {listed}"
        );
        let persisted: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(persisted["migrated"], true);
        assert!(
            persisted["rows"].as_array().unwrap().is_empty()
                || persisted["deleted"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|v| v == "cfg-only")
        );
    }

    #[test]
    fn encrypted_store_rejects_a_misplaced_file_without_overwriting_it() {
        let dir = tempfile::tempdir().unwrap();
        let mid = MachineId("same-host".into());
        let ws = WorkspaceId("encrypted".into());
        let hub = LoroEngineHub::open_dir(dir.path(), mid).unwrap();
        hub.configure_workspace_e2ee(&ws, [1; 32], [2; 32], &[])
            .unwrap();
        let path = write_empty_migrated_store(&hub, &ws);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(path.parent().unwrap())
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
        }
        let mut contents: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        contents["encryptedOwner"] = json!("another-owner");
        let bytes = serde_json::to_vec(&contents).unwrap();
        fs::write(&path, &bytes).unwrap();
        hub.mark_remote_room_bootstrapped(&ws, &RoomKey::flock("encrypted:mf:same-host"));
        assert!(hub.control_agents(&ws, json!({"action":"list"})).is_err());
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }

    #[test]
    fn encrypted_empty_migrated_store_recovers_into_pending_review() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mid = "m-enc-recover";
        let ws = WorkspaceId("ws_enc_recover".into());
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open hub");
        hub.configure_workspace_e2ee(&ws, [0x42u8; 32], [0x24u8; 32], &[])
            .expect("configure e2ee");
        let _path = write_empty_migrated_store(&hub, &ws);
        hub.flock_put(
            &ws,
            &mf_room,
            &["agentConfig", "cfg-shared-secret"],
            &json!({
                "id": "cfg-shared-secret",
                "machineId": mid,
                "name": "Untrusted Secret Agent",
                "cliType": "builtin",
                "agentType": "claude",
                "env": { "ANTHROPIC_API_KEY": "sk-remote" }
            }),
        )
        .expect("seed non-plain shared config");
        hub.mark_remote_room_bootstrapped(&ws, &mf_room);

        let listed = hub
            .control_agents(&ws, json!({ "action": "list" }))
            .expect("list encrypted");
        assert_eq!(
            listed["configs"],
            json!([]),
            "non-plain shared config in encrypted workspace must never enter runnable configs"
        );
        assert_eq!(listed["pendingReview"][0]["id"], "cfg-shared-secret");
    }

    fn rename_op(op_id: &str, id: &str, rev: Value, name: &str, now: u64) -> Value {
        json!({"action":"_rename","operationId":op_id,"id":id,"expectedRevision":rev,"name":name,"_now":now})
    }
    fn patch_json(path: &Path, f: impl FnOnce(&mut Value)) {
        let mut raw: Value = serde_json::from_slice(&fs::read(path).expect("read")).expect("json");
        f(&mut raw);
        fs::write(path, serde_json::to_vec(&raw).expect("encode")).expect("write");
    }

    #[test]
    fn rename_preserves_fields_and_clock_clears_setup_marker_and_hides_receipt_wrapper() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mid, ws) = ("m-ren-keep", WorkspaceId("local".into()));
        let mf_room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open");
        let saved = hub
            .control_agents_with_capabilities(
                &ws,
                json!({
                    "action": "save", "operationId": "10000000-0000-4000-8000-000000000001",
                    "expectedRevision": null, "_now": 1000,
                    "config": {
                        "id": "cfg-custom", "machineId": mid, "name": "Old Custom",
                        "cliType": "custom", "agentType": "my-acp",
                        "customAcp": {"command":"/bin/acp","args":["--flag"]},
                        "runtimeOverrides": {"extra":"v1"}, "options": {"model":"fast"},
                        "limits": {"rpm":12}, "createdAt": 900, "updatedAt": 1000,
                        "env": {"API_KEY":"sk-top-secret"}, "customExtra": {"nested":[1,2]}
                    }
                }),
                &[],
            )
            .expect("save");
        let rev1 = saved["revision"].as_u64().expect("rev1");
        let rev2 = rev1 + 1;
        let path = hub.owner_file(&ws).expect("owner file").path;
        drop(hub);
        patch_json(&path, |raw| {
            raw["rows"]
                .as_array_mut()
                .expect("rows")
                .push(json!({"key":["rateLimit","cfg-custom"],"value":{"rpm":12}}));
            raw["setupRevisions"]["cfg-custom"] = json!(rev1);
        });
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("reopen");
        let op_id = "10000000-0000-4000-8000-000000000002";
        let renamed = hub
            .control_agents_with_capabilities(
                &ws,
                rename_op(op_id, "cfg-custom", json!(rev1), "  New Custom  ", 1001),
                &[],
            )
            .expect("rename");
        assert_eq!(
            renamed,
            json!({"ok":true,"id":"cfg-custom","revision":rev2})
        );
        assert!(renamed.get("_rename").is_none());

        let after: Value = serde_json::from_slice(&fs::read(&path).expect("read")).expect("json");
        assert_eq!(after["revisions"]["cfg-custom"], rev2);
        assert!(after["setupRevisions"].get("cfg-custom").is_none());
        let rc = after["operations"]
            .as_array()
            .expect("ops")
            .iter()
            .find(|r| r["id"] == op_id)
            .expect("rc");
        assert!(rc.get("fingerprint").is_none());
        assert_eq!(rc["result"]["result"], renamed);
        assert!(
            rc["result"]["_rename"]
                .as_str()
                .is_some_and(|s| s.len() == 64)
        );

        let rows = after["rows"].as_array().expect("rows");
        let cfg = &rows
            .iter()
            .find(|r| r["key"] == json!(["agentConfig", "cfg-custom"]))
            .expect("cfg")["value"];
        for (k, v) in [
            ("name", json!("New Custom")),
            ("customAcp", json!({"command":"/bin/acp","args":["--flag"]})),
            ("runtimeOverrides", json!({"extra":"v1"})),
            ("options", json!({"model":"fast"})),
            ("limits", json!({"rpm":12})),
            ("createdAt", json!(900)),
            ("updatedAt", json!(1000)),
            ("customExtra", json!({"nested":[1,2]})),
        ] {
            assert_eq!(cfg[k], v, "field {k}");
        }
        assert_eq!(cfg["env"]["API_KEY"], "sk-top-secret");
        assert!(
            rows.iter()
                .any(|r| r["key"] == json!(["rateLimit", "cfg-custom"])
                    && r["value"] == json!({"rpm":12}))
        );
        let pub_row = hub
            .flock_get_optional(&ws, &mf_room, &["agentConfig", "cfg-custom"])
            .expect("get")
            .expect("row");
        assert_eq!(pub_row["name"], "New Custom");
        assert!(pub_row["env"].get("API_KEY").is_none());
        let noop = hub
            .control_agents_with_capabilities(
                &ws,
                rename_op(
                    "10000000-0000-4000-8000-000000000003",
                    "cfg-custom",
                    json!(rev2),
                    "New Custom",
                    1002,
                ),
                &[],
            )
            .expect("noop");
        assert_eq!(noop, json!({"ok":true,"id":"cfg-custom","revision":rev2}));
    }

    #[test]
    fn rename_rejects_late_setup_save_and_cancel_after_reopen() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mid, ws) = ("m-ren-setup", WorkspaceId("local".into()));
        let open = || LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open");
        let hub = open();
        let id = "cfg-setup";
        let mut setup = save_op(
            "30000000-0000-4000-8000-000000000001",
            id,
            "Initial",
            mid,
            Value::Null,
        );
        setup["setup"] = json!(true);
        assert_eq!(
            hub.control_agents(&ws, setup.clone()).expect("queue setup")["ok"],
            true
        );
        let settled = hub
            .control_agents(
                &ws,
                json!({"action":"_settle", "id":id, "attempt":1, "status":"verified", "_now":1001}),
            )
            .expect("complete setup");
        assert_eq!(settled["ok"], true);
        let path = hub.owner_file(&ws).expect("owner file").path;
        let stored =
            || serde_json::from_slice::<Value>(&fs::read(&path).expect("read")).expect("json");
        let before = stored();
        let rev = before["revisions"][id].as_u64().expect("setup revision");
        assert_eq!(before["setupRevisions"][id], rev);
        let renamed = hub
            .control_agents(
                &ws,
                rename_op(
                    "30000000-0000-4000-8000-000000000002",
                    id,
                    json!(rev),
                    "User edit",
                    1002,
                ),
            )
            .expect("rename");
        assert_eq!(renamed, json!({"ok":true, "id":id, "revision":rev + 1}));
        drop(hub);

        let hub = open();
        setup["operationId"] = json!("30000000-0000-4000-8000-000000000003");
        let cancel = json!({"action":"setup-cancel","id":id,"operationId":"30000000-0000-4000-8000-000000000004"});
        for stale in [setup, cancel] {
            let result = hub.control_agents(&ws, stale).expect("late setup action");
            assert_eq!(result["ok"], false);
            assert_eq!(result["code"], "conflict");
        }
        let after = stored();
        assert!(after["setupRevisions"].get(id).is_none());
        assert_eq!(after["revisions"][id], rev + 1);
        let list = hub
            .control_agents(&ws, json!({"action":"list"}))
            .expect("list");
        assert_eq!(list["configs"][0]["name"], "User edit");
        assert_eq!(list["configs"][0]["revision"], rev + 1);
    }

    #[test]
    fn rename_cas_idempotency_reopen_and_cross_action_conflicts() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mid, ws) = ("m-ren-cas", WorkspaceId("local".into()));
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open");
        let (save_id, op_a, op_b) = (
            "20000000-0000-4000-8000-000000000001",
            "20000000-0000-4000-8000-000000000002",
            "20000000-0000-4000-8000-000000000003",
        );
        let rev1 = hub
            .control_agents(&ws, save_op(save_id, "cfg-1", "Initial", mid, Value::Null))
            .expect("save")["revision"]
            .as_u64()
            .expect("rev1");
        let rev2 = rev1 + 1;
        let first = hub
            .control_agents_with_capabilities(
                &ws,
                rename_op(op_a, "cfg-1", json!(rev1), "Alpha", 1001),
                &[],
            )
            .expect("rename A");
        assert_eq!(first, json!({"ok":true,"id":"cfg-1","revision":rev2}));

        // Simulate Node Zod keeping only operations[].{id,result} across reopen.
        let path = hub.owner_file(&ws).expect("owner file").path;
        drop(hub);
        patch_json(&path, |raw| {
            for item in raw["operations"].as_array_mut().expect("ops") {
                item.as_object_mut()
                    .expect("obj")
                    .retain(|k, _| matches!(k.as_str(), "id" | "result"));
            }
        });
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("reopen");
        assert_eq!(
            hub.control_agents_with_capabilities(
                &ws,
                rename_op(op_a, "cfg-1", json!(rev1), "  Alpha  ", 1002),
                &[]
            )
            .expect("replay"),
            first
        );
        for bad in [
            rename_op(op_a, "cfg-1", json!(rev1), "Different", 1003),
            rename_op(op_a, "cfg-other", json!(rev1), "Alpha", 1003),
            rename_op(op_a, "cfg-1", json!(rev2), "Alpha", 1003),
            rename_op(save_id, "cfg-1", json!(rev2), "Hijack", 1004),
        ] {
            assert_eq!(
                hub.control_agents_with_capabilities(&ws, bad, &[])
                    .expect("conflict")["code"],
                "conflict"
            );
        }
        let cross_save = hub
            .control_agents(&ws, save_op(op_a, "cfg-1", "Hijack", mid, json!(rev2)))
            .expect("cross save");
        assert_eq!(cross_save["code"], "conflict");
        assert!(cross_save.get("_rename").is_none());

        let stale = hub
            .control_agents_with_capabilities(
                &ws,
                rename_op(op_b, "cfg-1", json!(rev1), "Beta", 1005),
                &[],
            )
            .expect("stale");
        assert_eq!(stale["code"], "conflict");
        assert_eq!(
            hub.control_agents_with_capabilities(
                &ws,
                rename_op(op_b, "cfg-1", json!(rev1), "Beta", 1006),
                &[]
            )
            .expect("stale replay"),
            stale
        );
        let listed = hub
            .control_agents(&ws, json!({"action":"list"}))
            .expect("list");
        assert_eq!(
            (
                listed["configs"][0]["name"].as_str(),
                listed["configs"][0]["revision"].as_u64()
            ),
            (Some("Alpha"), Some(rev2))
        );
    }

    #[test]
    fn rename_rejects_disallowed_states_and_invalid_inputs() {
        let dir = tempfile::tempdir().expect("tempdir");
        let (mid, ws) = ("m-ren-bad", WorkspaceId("local".into()));
        let hub = LoroEngineHub::open_dir(dir.path(), MachineId(mid.into())).expect("open");
        let ren = |op| {
            hub.control_agents_with_capabilities(&ws, op, &[])
                .expect("ren")
        };
        assert_eq!(
            ren(rename_op(
                "30000000-0000-4000-8000-000000000001",
                "missing",
                json!(1),
                "X",
                1000
            ))["code"],
            "not-found"
        );

        let mut setup_op = save_op(
            "30000000-0000-4000-8000-000000000002",
            "cfg-setup",
            "Setup",
            mid,
            Value::Null,
        );
        setup_op["setup"] = json!(true);
        assert_eq!(ren(setup_op)["ok"], true);
        assert_eq!(
            ren(rename_op(
                "30000000-0000-4000-8000-000000000003",
                "cfg-setup",
                json!(1),
                "X",
                1001
            ))["code"],
            "conflict"
        );

        let del_rev = hub
            .control_agents(
                &ws,
                save_op(
                    "30000000-0000-4000-8000-000000000004",
                    "cfg-del",
                    "Del",
                    mid,
                    Value::Null,
                ),
            )
            .expect("save")["revision"]
            .clone();
        hub.control_agents(&ws, json!({"action":"delete","operationId":"30000000-0000-4000-8000-000000000005","id":"cfg-del","expectedRevision":del_rev,"_now":1001})).expect("del");
        assert_eq!(
            ren(rename_op(
                "30000000-0000-4000-8000-000000000006",
                "cfg-del",
                del_rev,
                "X",
                1002
            ))["code"],
            "conflict"
        );

        let rev = hub
            .control_agents(
                &ws,
                save_op(
                    "30000000-0000-4000-8000-000000000007",
                    "cfg-ok",
                    "Orig",
                    mid,
                    Value::Null,
                ),
            )
            .expect("save")["revision"]
            .as_u64()
            .expect("rev");
        let (reusable, long_a, long_u, long_id) = (
            "30000000-0000-4000-8000-000000000008",
            "a".repeat(129),
            "中".repeat(43),
            "i".repeat(257),
        );
        for bad in [
            rename_op("bad-uuid", "cfg-ok", json!(rev), "Ok", 1003),
            rename_op(reusable, "   ", json!(rev), "Ok", 1003),
            rename_op(reusable, &long_id, json!(rev), "Ok", 1003),
            rename_op(reusable, "cfg-ok", json!(0), "Ok", 1003),
            rename_op(reusable, "cfg-ok", json!(-1), "Ok", 1003),
            rename_op(reusable, "cfg-ok", json!(1.0), "Ok", 1003),
            rename_op(reusable, "cfg-ok", Value::Null, "Ok", 1003),
            rename_op(reusable, "cfg-ok", json!(rev), "   ", 1003),
            rename_op(reusable, "cfg-ok", json!(rev), &long_a, 1003),
            rename_op(reusable, "cfg-ok", json!(rev), &long_u, 1003),
            rename_op(reusable, "cfg-ok", json!(rev), "Bad\nName", 1003),
            rename_op(reusable, "cfg-ok", json!(rev), "Bad\0Name", 1003),
            rename_op(reusable, "cfg-ok", json!(rev), "Bad\x1bName", 1003),
            json!({"action":"_rename","operationId":reusable,"id":"cfg-ok","expectedRevision":rev,"name":"Ok","env":{}}),
            json!({"action":"_rename","operationId":reusable,"id":"cfg-ok","expectedRevision":rev,"name":"Ok","_now":"bad"}),
        ] {
            assert_eq!(ren(bad)["code"], "invalid");
        }
        assert_eq!(
            ren(rename_op(
                reusable,
                "cfg-ok",
                json!(rev),
                &"中".repeat(42),
                1004
            )),
            json!({"ok":true,"id":"cfg-ok","revision":rev + 1})
        );

        let mut store = AgentStore::default();
        store.publish("foreign", json!({"id":"foreign","machineId":"other","name":"F","cliType":"builtin","agentType":"claude","env":{}}), false);
        assert_eq!(
            store.apply_rename("foreign", 1, "M", mid),
            (conflict(), false)
        );
        let rev_cfg = json!({"id":"rev-1","machineId":mid,"name":"R","cliType":"builtin","agentType":"claude","env":{}});
        store.publish("rev-1", rev_cfg.clone(), false);
        store
            .pending_review
            .push(json!({"key":["agentConfig","rev-1"],"value":rev_cfg}));
        assert_eq!(
            store.apply_rename("rev-1", 2, "M", mid),
            (conflict(), false)
        );
    }
}
