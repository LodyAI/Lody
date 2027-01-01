//! Private machine Agent state. Only the display projection enters Flock.
use crate::LoroEngineHub;
use crate::hub::{flock_key, value_to_wire};
use lody_ports::{AgentRepublishStep, PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::RoomKey;
use loro_repo_types::FlockOp;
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
                    o.remove("failureDetail");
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
            return self.publish_agent_store_to_flock_immediate(ws, room, mid, store);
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
                        if let Some(detail) = op["failureDetail"]
                            .as_str()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            let capped: String = detail.chars().take(240).collect();
                            v["failureDetail"] = json!(capped);
                        } else if let Some(o) = v.as_object_mut() {
                            o.remove("failureDetail");
                        }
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
        let _step = self.publish_agent_store_through_breaker(ws, &room, mid, store)?;
        if !published_capabilities.is_empty() {
            self.publish_machine_protocol_capabilities(ws, mid, published_capabilities)?;
        }
        Ok(result)
    }
}

pub(crate) const AGENT_RECOVERY_WINDOW_MS: u64 = 10 * 60 * 1_000;
pub(crate) const AGENT_MAX_RECOVERIES_IN_WINDOW: usize = 3;
pub(crate) const AGENT_OPEN_BACKOFF_INITIAL_MS: u64 = 5 * 60 * 1_000;
pub(crate) const AGENT_OPEN_BACKOFF_MAX_MS: u64 = 60 * 60 * 1_000;
pub(crate) const AGENT_HALF_OPEN_SETTLE_MS: u64 = 10 * 60 * 1_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum AgentPublishBreakerState {
    Closed,
    Open { next_probe_at_ms: u64 },
    HalfOpen { recovered_at_ms: Option<u64> },
}

#[derive(Debug, Clone)]
pub(crate) struct AgentPublishBreaker {
    state: AgentPublishBreakerState,
    last_published_projection_digest: Option<[u8; 32]>,
    recovery_timestamps: VecDeque<u64>,
    open_backoff_ms: u64,
}

impl Default for AgentPublishBreaker {
    fn default() -> Self {
        Self {
            state: AgentPublishBreakerState::Closed,
            last_published_projection_digest: None,
            recovery_timestamps: VecDeque::new(),
            open_backoff_ms: AGENT_OPEN_BACKOFF_INITIAL_MS,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BreakerWriteKind {
    LocalProjectionChanged,
    ClosedRecovery,
    HalfOpenRecovery,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BreakerDecision {
    NoOp {
        close_reason: Option<&'static str>,
        next_timer_ms: Option<u64>,
    },
    Write {
        kind: BreakerWriteKind,
    },
    SuppressAndOpen {
        double_backoff: bool,
    },
    SuppressAlreadyOpen {
        next_timer_ms: u64,
    },
}

impl AgentPublishBreaker {
    #[cfg(test)]
    pub(crate) fn state(&self) -> AgentPublishBreakerState {
        self.state
    }

    fn prune_window(&mut self, now_ms: u64) {
        let cutoff = now_ms.saturating_sub(AGENT_RECOVERY_WINDOW_MS);
        while self
            .recovery_timestamps
            .front()
            .is_some_and(|&ts| ts <= cutoff)
        {
            self.recovery_timestamps.pop_front();
        }
    }

    fn effective_state(&self, now_ms: u64) -> (AgentPublishBreakerState, Option<&'static str>) {
        match self.state {
            AgentPublishBreakerState::Open { next_probe_at_ms } if now_ms >= next_probe_at_ms => (
                AgentPublishBreakerState::HalfOpen {
                    recovered_at_ms: None,
                },
                None,
            ),
            AgentPublishBreakerState::HalfOpen {
                recovered_at_ms: Some(recovered_at),
            } if now_ms >= recovered_at.saturating_add(AGENT_HALF_OPEN_SETTLE_MS) => {
                (AgentPublishBreakerState::Closed, Some("settled"))
            }
            other => (other, None),
        }
    }

    fn enter_open(
        &mut self,
        ws: &WorkspaceId,
        mid: &str,
        now_ms: u64,
        families: &[&'static str],
    ) -> u64 {
        let backoff_ms = self.open_backoff_ms;
        let next_probe_at_ms = now_ms.saturating_add(backoff_ms);
        self.state = AgentPublishBreakerState::Open { next_probe_at_ms };
        lody_telemetry::tracing::warn!(
            workspace_id = %ws.0,
            machine_id = %mid,
            recoveries = self.recovery_timestamps.len(),
            families = %families.join(","),
            next_probe_at_ms,
            "Machine Agent republish circuit OPEN"
        );
        backoff_ms
    }

    fn transition_half_open_to_closed(&mut self, ws: &WorkspaceId, mid: &str, reason: &str) {
        self.state = AgentPublishBreakerState::Closed;
        self.recovery_timestamps.clear();
        self.open_backoff_ms = AGENT_OPEN_BACKOFF_INITIAL_MS;
        lody_telemetry::tracing::info!(
            workspace_id = %ws.0,
            machine_id = %mid,
            reason,
            "Machine Agent republish circuit CLOSED"
        );
    }

    /// Purely inspects current state + plan without mutating recovery counters or
    /// `HalfOpen` recovery timestamps until the underlying Flock write succeeds.
    fn decide(&self, now_ms: u64, plan: &AgentStorePublishPlan) -> BreakerDecision {
        let (effective, settled_reason) = self.effective_state(now_ms);
        if !plan.has_diff() {
            let close_reason = settled_reason.or_else(|| {
                matches!(
                    effective,
                    AgentPublishBreakerState::HalfOpen {
                        recovered_at_ms: None
                    }
                )
                .then_some("no-diff")
            });
            let next_timer_ms = if close_reason.is_some() {
                None
            } else {
                match effective {
                    AgentPublishBreakerState::Open { next_probe_at_ms } => {
                        Some(next_probe_at_ms.saturating_sub(now_ms))
                    }
                    AgentPublishBreakerState::HalfOpen {
                        recovered_at_ms: Some(recovered_at),
                    } => Some(
                        recovered_at
                            .saturating_add(AGENT_HALF_OPEN_SETTLE_MS)
                            .saturating_sub(now_ms),
                    ),
                    _ => None,
                }
            };
            return BreakerDecision::NoOp {
                close_reason,
                next_timer_ms,
            };
        }

        // Local projection changed since last publish: write immediately even when OPEN,
        // without resetting backoff or counting as a recovery.
        let local_projection_changed = self
            .last_published_projection_digest
            .is_some_and(|prev| prev != plan.projection_digest);
        if local_projection_changed {
            return BreakerDecision::Write {
                kind: BreakerWriteKind::LocalProjectionChanged,
            };
        }

        // Projection unchanged (including first publish after startup): governed recovery.
        match effective {
            AgentPublishBreakerState::Open { next_probe_at_ms } => {
                BreakerDecision::SuppressAlreadyOpen {
                    next_timer_ms: next_probe_at_ms.saturating_sub(now_ms),
                }
            }
            AgentPublishBreakerState::HalfOpen {
                recovered_at_ms: Some(_),
            } => BreakerDecision::SuppressAndOpen {
                double_backoff: true,
            },
            AgentPublishBreakerState::HalfOpen {
                recovered_at_ms: None,
            } => BreakerDecision::Write {
                kind: BreakerWriteKind::HalfOpenRecovery,
            },
            AgentPublishBreakerState::Closed => {
                let cutoff = now_ms.saturating_sub(AGENT_RECOVERY_WINDOW_MS);
                let active_count = self
                    .recovery_timestamps
                    .iter()
                    .filter(|&&ts| ts > cutoff)
                    .count();
                if active_count >= AGENT_MAX_RECOVERIES_IN_WINDOW {
                    BreakerDecision::SuppressAndOpen {
                        double_backoff: false,
                    }
                } else {
                    BreakerDecision::Write {
                        kind: BreakerWriteKind::ClosedRecovery,
                    }
                }
            }
        }
    }

    fn commit_no_op(
        &mut self,
        ws: &WorkspaceId,
        mid: &str,
        projection_digest: [u8; 32],
        close_reason: Option<&'static str>,
        next_timer_ms: Option<u64>,
    ) -> Option<u64> {
        self.last_published_projection_digest = Some(projection_digest);
        if let Some(reason) = close_reason {
            self.transition_half_open_to_closed(ws, mid, reason);
        }
        next_timer_ms
    }

    fn commit_write(
        &mut self,
        ws: &WorkspaceId,
        mid: &str,
        now_ms: u64,
        projection_digest: [u8; 32],
        kind: BreakerWriteKind,
    ) -> Option<u64> {
        let (effective, settled_reason) = self.effective_state(now_ms);
        if let Some(reason) = settled_reason {
            self.transition_half_open_to_closed(ws, mid, reason);
        } else {
            self.state = effective;
        }
        self.last_published_projection_digest = Some(projection_digest);
        match kind {
            BreakerWriteKind::LocalProjectionChanged => match self.state {
                AgentPublishBreakerState::Open { next_probe_at_ms } => {
                    Some(next_probe_at_ms.saturating_sub(now_ms))
                }
                AgentPublishBreakerState::HalfOpen {
                    recovered_at_ms: Some(recovered_at),
                } => Some(
                    recovered_at
                        .saturating_add(AGENT_HALF_OPEN_SETTLE_MS)
                        .saturating_sub(now_ms),
                ),
                _ => None,
            },
            BreakerWriteKind::ClosedRecovery => {
                self.prune_window(now_ms);
                self.recovery_timestamps.push_back(now_ms);
                None
            }
            BreakerWriteKind::HalfOpenRecovery => {
                self.state = AgentPublishBreakerState::HalfOpen {
                    recovered_at_ms: Some(now_ms),
                };
                Some(AGENT_HALF_OPEN_SETTLE_MS)
            }
        }
    }

    fn commit_suppress_and_open(
        &mut self,
        ws: &WorkspaceId,
        mid: &str,
        now_ms: u64,
        families: &[&'static str],
        double_backoff: bool,
    ) -> u64 {
        self.prune_window(now_ms);
        if double_backoff {
            self.open_backoff_ms = self
                .open_backoff_ms
                .saturating_mul(2)
                .min(AGENT_OPEN_BACKOFF_MAX_MS);
        }
        self.enter_open(ws, mid, now_ms, families)
    }

    fn record_local_publish(&mut self, projection_digest: [u8; 32]) {
        self.last_published_projection_digest = Some(projection_digest);
    }
}

struct AgentStorePublishPlan {
    projection_digest: [u8; 32],
    ops: Vec<FlockOp>,
    families: Vec<&'static str>,
}

impl AgentStorePublishPlan {
    fn has_diff(&self) -> bool {
        !self.ops.is_empty()
    }
}

fn canonicalize_value(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut sorted: BTreeMap<String, Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), canonicalize_value(v));
            }
            let mut out = serde_json::Map::new();
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_value).collect()),
        other => other.clone(),
    }
}

impl LoroEngineHub {
    fn plan_agent_store_publish(
        &self,
        ws: &WorkspaceId,
        room: &RoomKey,
        mid: &str,
        store: &AgentStore,
    ) -> PortResult<Option<AgentStorePublishPlan>> {
        // Before first sync completes, an untouched store must not touch the shared
        // Machine Flock; explicit local mutations publish additively without pruning.
        if !store.migrated
            && store.rows.is_empty()
            && store.pending_review.is_empty()
            && store.deleted.is_empty()
        {
            return Ok(None);
        }
        // After migration in an encrypted workspace, a shared row this machine does not know is
        // never usable and is removed. Before migration finishes, or in an ordinary workspace,
        // unknown shared rows are kept so synced Agents that have not been imported yet are not
        // erased.
        let prune_unknown = store.migrated && store.encrypted_owner.is_some();
        let mut ops: Vec<FlockOp> = Vec::new();
        let mut families: BTreeSet<&'static str> = BTreeSet::new();
        let mut projection_entries: BTreeMap<(String, String), Value> = BTreeMap::new();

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
            for (id, v) in &desired {
                projection_entries.insert((family.to_string(), id.clone()), canonicalize_value(v));
            }
            for (key, old) in self.flock_scan_prefix(ws, room, &[family])? {
                let Some(id) = key.get(1) else { continue };
                match desired.remove(id) {
                    Some(v) if old != v => {
                        ops.push(FlockOp::Put {
                            key: flock_key(&[family, id]),
                            value: value_to_wire(&v)?,
                        });
                        families.insert(family);
                    }
                    None if store.deleted.contains(id)
                        || store.get("agentConfig", id).is_some()
                        || (prune_unknown && is_own_machine_flock_row(family, &old, mid)) =>
                    {
                        ops.push(FlockOp::Delete {
                            key: flock_key(&[family, id]),
                        });
                        families.insert(family);
                    }
                    _ => {}
                }
            }
            for (id, v) in desired {
                ops.push(FlockOp::Put {
                    key: flock_key(&[family, &id]),
                    value: value_to_wire(&v)?,
                });
                families.insert(family);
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
        for (agent_type, v) in &desired_opt_outs {
            projection_entries.insert(
                ("builtinAgentOptOut".to_string(), agent_type.clone()),
                canonicalize_value(v),
            );
        }
        for (key, old) in self.flock_scan_prefix(ws, room, &["builtinAgentOptOut"])? {
            let Some(agent_type) = key.get(1) else {
                continue;
            };
            match desired_opt_outs.remove(agent_type) {
                Some(v) if old != v => {
                    ops.push(FlockOp::Put {
                        key: flock_key(&["builtinAgentOptOut", agent_type]),
                        value: value_to_wire(&v)?,
                    });
                    families.insert("builtinAgentOptOut");
                }
                None if store.migrated
                    || store.rows.iter().any(|r| {
                        r["key"][0] == "agentConfig"
                            && auto_registered_builtin_agent_type(&r["value"])
                                == Some(agent_type.as_str())
                    }) =>
                {
                    ops.push(FlockOp::Delete {
                        key: flock_key(&["builtinAgentOptOut", agent_type]),
                    });
                    families.insert("builtinAgentOptOut");
                }
                _ => {}
            }
        }
        for (agent_type, v) in desired_opt_outs {
            ops.push(FlockOp::Put {
                key: flock_key(&["builtinAgentOptOut", &agent_type]),
                value: value_to_wire(&v)?,
            });
            families.insert("builtinAgentOptOut");
        }

        let mut hasher = Sha256::new();
        let encoded = serde_json::to_vec(&json!({
            "rows": projection_entries
                .into_iter()
                .map(|((f, id), v)| json!([f, id, v]))
                .collect::<Vec<_>>(),
            "deleted": store.deleted.iter().collect::<Vec<_>>(),
        }))
        .map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))?;
        hasher.update(encoded);
        let projection_digest: [u8; 32] = hasher.finalize().into();

        Ok(Some(AgentStorePublishPlan {
            projection_digest,
            ops,
            families: families.into_iter().collect(),
        }))
    }

    /// One-time migration write: publishes immediately without consuming recovery budget.
    fn publish_agent_store_to_flock_immediate(
        &self,
        ws: &WorkspaceId,
        room: &RoomKey,
        mid: &str,
        store: &AgentStore,
    ) -> PortResult<bool> {
        let Some(plan) = self.plan_agent_store_publish(ws, room, mid, store)? else {
            return Ok(false);
        };
        let digest = plan.projection_digest;
        let has_diff = plan.has_diff();
        if has_diff {
            self.flock_apply_ops(ws, room, plan.ops)?;
        }
        self.agent_publish_breakers
            .lock()
            .entry(ws.clone())
            .or_default()
            .record_local_publish(digest);
        Ok(has_diff)
    }

    /// Evaluates a publish plan against the per-workspace circuit breaker, executes the
    /// batched Flock write first, and commits breaker state only after the write succeeds.
    fn publish_agent_store_through_breaker(
        &self,
        ws: &WorkspaceId,
        room: &RoomKey,
        mid: &str,
        store: &AgentStore,
    ) -> PortResult<AgentRepublishStep> {
        let Some(plan) = self.plan_agent_store_publish(ws, room, mid, store)? else {
            return Ok(AgentRepublishStep::default());
        };
        let now_ms = self.now_epoch_ms();
        let decision = {
            let mut breakers = self.agent_publish_breakers.lock();
            let breaker = breakers.entry(ws.clone()).or_default();
            breaker.decide(now_ms, &plan)
        };
        match decision {
            BreakerDecision::NoOp {
                close_reason,
                next_timer_ms,
            } => {
                let next_timer_ms = self
                    .agent_publish_breakers
                    .lock()
                    .entry(ws.clone())
                    .or_default()
                    .commit_no_op(ws, mid, plan.projection_digest, close_reason, next_timer_ms);
                Ok(AgentRepublishStep {
                    published: false,
                    next_timer_ms,
                })
            }
            BreakerDecision::Write { kind } => {
                self.flock_apply_ops(ws, room, plan.ops)?;
                let next_timer_ms = self
                    .agent_publish_breakers
                    .lock()
                    .entry(ws.clone())
                    .or_default()
                    .commit_write(ws, mid, now_ms, plan.projection_digest, kind);
                Ok(AgentRepublishStep {
                    published: true,
                    next_timer_ms,
                })
            }
            BreakerDecision::SuppressAndOpen { double_backoff } => {
                let delay = self
                    .agent_publish_breakers
                    .lock()
                    .entry(ws.clone())
                    .or_default()
                    .commit_suppress_and_open(ws, mid, now_ms, &plan.families, double_backoff);
                Ok(AgentRepublishStep {
                    published: false,
                    next_timer_ms: Some(delay),
                })
            }
            BreakerDecision::SuppressAlreadyOpen { next_timer_ms } => Ok(AgentRepublishStep {
                published: false,
                next_timer_ms: Some(next_timer_ms),
            }),
        }
    }

    /// Re-publishes this machine's authoritative private Agent store rows into
    /// `<ws>:mf:<mid>` whenever another client altered or removed them, gated
    /// by the per-workspace circuit breaker.
    pub(crate) fn republish_machine_agents(&self, ws: &WorkspaceId) -> PortResult<bool> {
        Ok(self.republish_machine_agents_scheduled(ws)?.published)
    }

    /// Re-publishes through the per-workspace circuit breaker and returns both
    /// whether a write occurred and any timer delay (ms) for `OPEN`/`HALF_OPEN`.
    pub(crate) fn republish_machine_agents_scheduled(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<AgentRepublishStep> {
        if !self.can_use_agent_store(ws) || self.data_dir().is_none() {
            return Ok(AgentRepublishStep::default());
        }
        let mid = &self.machine_id().0;
        let room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        match self.with_migrated_owner_store(ws, |store| {
            self.publish_agent_store_through_breaker(ws, &room, mid, store)
        })? {
            Some(res) => res,
            None => Ok(AgentRepublishStep::default()),
        }
    }
}

#[cfg(test)]
#[path = "agent_store_tests.rs"]
mod republish_tests;
