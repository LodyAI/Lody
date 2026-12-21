//! Private ordinary-workspace Agent state. Only the display projection enters Flock.
use crate::LoroEngineHub;
use lody_ports::{PortError, PortErrorKind, PortResult, ProviderConfigRevision, WorkspaceId};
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

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Receipt {
    id: String,
    result: Value,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AgentStore {
    version: u32,
    migrated: bool,
    sequence: u64,
    rows: Vec<Value>,
    revisions: BTreeMap<String, u64>,
    #[serde(default)]
    setup_revisions: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pending_revisions: BTreeMap<String, u64>,
    deleted: BTreeSet<String>,
    pending_review: Vec<Value>,
    #[serde(default)]
    approved: Rows,
    #[serde(default)]
    awaiting: Rows,
    operations: VecDeque<Receipt>,
    // Long-lived requests can still be in the stream after a daemon restart.
    // Store only a digest and expiry, never an interaction or its parameters.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    provider_requests: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pending_capability_cleanups: BTreeSet<String>,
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

fn unavailable() -> PortError {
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
fn missing() -> Value {
    json!({"ok":false,"code":"not-found","error":"This entry no longer exists."})
}

fn view(c: &Value, revision: u64) -> Value {
    let mut v = c.clone();
    v["revision"] = json!(revision);
    if let Some(env) = v["env"].as_object_mut() {
        for val in env.values_mut() {
            *val = json!({"set":true});
        }
    }
    v
}

fn display(config: &Value) -> Value {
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
        if let Some(v) = config.get(key) {
            result[key] = v.clone();
        }
    }
    result
}

pub(crate) struct AcpProviderPolicy {
    pub cli_type: Option<String>,
    pub runtime_overridden: Option<bool>,
}

const ACP_LAUNCH_IDENTITY_FIELDS: [&str; 10] = [
    "cliType",
    "agentType",
    "customAcp",
    "runtimeOverrides",
    "magpieGatewayUrl",
    "env",
    "codexAuth",
    "accountProfile",
    "profileSharedAssets",
    "sessionDefaults",
];

fn acp_launch_identity(config: &Value) -> Value {
    let mut identity = serde_json::Map::new();
    for key in ACP_LAUNCH_IDENTITY_FIELDS {
        if let Some(value) = config.get(key) {
            identity.insert(key.to_string(), value.clone());
        }
    }
    Value::Object(identity)
}

fn acp_launch_identity_changed(before: Option<&Value>, after: Option<&Value>) -> bool {
    match (before, after) {
        (None, None) => false,
        (Some(before), Some(after)) => acp_launch_identity(before) != acp_launch_identity(after),
        _ => true,
    }
}

const CAPABILITY_CACHE_FAMILIES: [&str; 4] = [
    "acpCapability",
    "acpModelCapability",
    "acpModelConfigOptions",
    "acpModelConfigOptionsShape",
];

impl AgentStore {
    fn load(root: &Path, ws: &WorkspaceId, mid: &str, path: &Path) -> PortResult<Self> {
        let store: Self = match fs::read(path) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| unavailable())?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let legacy = root.join(format!(
                    "agents-{}.json",
                    hex::encode(Sha256::digest(format!("{}\0{mid}", ws.0)))
                ));
                let mut initial = Self {
                    version: 1,
                    migrated: true,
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
        if store.version != 1 {
            return Err(unavailable());
        }
        let mut seen = BTreeSet::new();
        for row in &store.rows {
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
                || store.deleted.contains(id)
            {
                return Err(unavailable());
            }
        }
        Ok(store)
    }
    fn persist(&self, path: &Path) -> PortResult<()> {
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
    /// Clear every private capability row and queue the shared-projection cleanup together.
    fn reset_capability_cache(&mut self, id: &str) {
        self.rows.retain(|r| {
            r["key"][1] != id
                || !CAPABILITY_CACHE_FAMILIES.contains(&r["key"][0].as_str().unwrap_or_default())
        });
        self.pending_capability_cleanups.insert(id.to_string());
    }

    fn publish(&mut self, id: &str, c: Value, setup: bool) -> Value {
        self.sequence += 1;
        self.revisions.insert(id.into(), self.sequence);
        self.pending_revisions.remove(id);
        self.remove("providerSetup", id);
        self.put("agentConfig", id, c);
        if setup {
            self.setup_revisions.insert(id.into(), self.sequence);
        } else {
            self.setup_revisions.remove(id);
        }
        json!({"ok":true,"id":id,"revision":self.sequence})
    }
    fn apply(&mut self, mut op: Value, mid: &str, now: u64) -> Value {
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
                self.reset_capability_cache(id);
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
                    let previous_setup = pending.as_ref().map(|v| &v["config"]);
                    if previous_setup.is_none()
                        || acp_launch_identity_changed(previous_setup, Some(&c))
                    {
                        self.sequence = self.sequence.saturating_add(1);
                        self.pending_revisions.insert(id.into(), self.sequence);
                        self.reset_capability_cache(id);
                    }
                    let created = pending
                        .as_ref()
                        .and_then(|x| x["createdAt"].as_u64())
                        .unwrap_or(now);
                    self.put("providerSetup",id,json!({"v":1,"id":id,"machineId":mid,"status":"queued","config":c,"attempt":attempt,"createdAt":created,"updatedAt":now}));
                    return json!({"ok":true,"id":id});
                }
                if self.get("agentConfig", id) == Some(&c) {
                    return json!({"ok":true,"id":id,"revision":current});
                }
                let previous = self.get("agentConfig", id).cloned();
                if acp_launch_identity_changed(previous.as_ref(), Some(&c)) {
                    self.reset_capability_cache(id);
                }
                return self.publish(id, c, false);
            }
            _ => return conflict(),
        }
        self.revisions.remove(id);
        self.setup_revisions.remove(id);
        self.pending_revisions.remove(id);
        self.deleted.insert(id.into());
        self.rows.retain(|r| {
            r["key"][1] != id
                || !matches!(
                    r["key"][0].as_str(),
                    Some(
                        "agentConfig"
                            | "providerSetup"
                            | "acpCapability"
                            | "acpModelCapability"
                            | "acpModelConfigOptions"
                            | "acpModelConfigOptionsShape"
                            | "rateLimit"
                    )
                )
        });
        self.pending_capability_cleanups.insert(id.to_string());
        json!({"ok":true,"id":id})
    }
}
impl LoroEngineHub {
    fn owner_path(&self, ws: &WorkspaceId) -> PortResult<PathBuf> {
        let dir = self
            .data_dir()
            .and_then(Path::parent)
            .ok_or_else(unavailable)?;
        let identity = json!([ws.0, self.machine_id().0]).to_string();
        Ok(dir
            .join("agent-configs")
            .join(format!("{}.json", hex::encode(Sha256::digest(identity)))))
    }
    pub(crate) fn is_ordinary_workspace(&self, ws: &WorkspaceId) -> bool {
        matches!(
            self.workspace_security_mode(ws),
            lody_ports::WorkspaceSecurityMode::Plaintext
        )
    }

    pub(crate) fn acp_provider_config_revision(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
    ) -> PortResult<ProviderConfigRevision> {
        if machine_id != self.machine_id().0
            || !self.is_ordinary_workspace(ws)
            || self.data_dir().is_none()
        {
            return Ok(ProviderConfigRevision::Unavailable);
        }
        let revision = self.with_migrated_owner_store(ws, |store| {
            store
                .revisions
                .get(config_id)
                .or_else(|| store.pending_revisions.get(config_id))
                .copied()
                .map(ProviderConfigRevision::Revision)
                .unwrap_or_else(|| {
                    if store.get("agentConfig", config_id).is_some()
                        || store.get("providerSetup", config_id).is_some()
                    {
                        ProviderConfigRevision::Revision(0)
                    } else {
                        ProviderConfigRevision::Missing
                    }
                })
        })?;
        Ok(revision.unwrap_or(ProviderConfigRevision::Unavailable))
    }

    pub(crate) fn acp_provider_policy(
        &self,
        ws: &WorkspaceId,
        machine_id: &str,
        config_id: &str,
    ) -> Option<AcpProviderPolicy> {
        if machine_id != self.machine_id().0 || self.data_dir().is_none() {
            return None;
        }
        self.with_migrated_owner_store(ws, |store| {
            let config = store.get("agentConfig", config_id).or_else(|| {
                store
                    .get("providerSetup", config_id)
                    .map(|setup| &setup["config"])
            });
            AcpProviderPolicy {
                cli_type: config
                    .and_then(|config| config["cliType"].as_str())
                    .map(str::to_owned),
                runtime_overridden: config.map(|config| {
                    config
                        .get("runtimeOverrides")
                        .and_then(Value::as_object)
                        .is_some_and(|overrides| {
                            overrides.values().any(|value| match value {
                                Value::Array(values) => !values.is_empty(),
                                Value::String(text) => !text.trim().is_empty(),
                                _ => false,
                            })
                        })
                }),
            }
        })
        .ok()
        .flatten()
    }

    pub(crate) fn ensure_expected_provider_revision(
        &self,
        ws: &WorkspaceId,
        config_id: &str,
        expected: Option<u64>,
    ) -> PortResult<()> {
        let Some(expected) = expected else {
            return Ok(());
        };
        match self.acp_provider_config_revision(ws, &self.machine_id().0, config_id)? {
            ProviderConfigRevision::Revision(actual) if actual == expected => Ok(()),
            _ => Err(PortError::new(
                PortErrorKind::Conflict,
                "Provider changed during verification",
            )),
        }
    }

    /// Caller must hold this config's capability commit lock; re-checks the pending
    /// marker under that lock before deleting shared rows.
    pub(crate) fn cleanup_pending_capability_cleanup_locked(
        &self,
        ws: &WorkspaceId,
        config_id: &str,
    ) -> PortResult<()> {
        if self.data_dir().is_none() || !self.is_ordinary_workspace(ws) {
            return Ok(());
        }
        let Some(has_pending) = self.with_migrated_owner_store(ws, |store| {
            store.pending_capability_cleanups.contains(config_id)
        })?
        else {
            return Ok(());
        };
        if !has_pending {
            return Ok(());
        }
        let room = RoomKey::flock(format!("{}:mf:{}", ws.0, self.machine_id().0));
        let mut keys = Vec::new();
        for family in CAPABILITY_CACHE_FAMILIES {
            for (key, _) in self.flock_scan_prefix(ws, &room, &[family, config_id])? {
                keys.push(key);
            }
        }
        for key in keys {
            let key_refs: Vec<&str> = key.iter().map(String::as_str).collect();
            self.flock_delete(ws, &room, &key_refs)?;
        }
        let file = self.owner_path(ws)?;
        let mut stores = self.agents.lock();
        if let Some(store) = stores.get_mut(ws)
            && store.pending_capability_cleanups.contains(config_id)
        {
            let mut next = store.clone();
            next.pending_capability_cleanups.remove(config_id);
            next.persist(&file)?;
            *store = next;
        }
        Ok(())
    }

    pub(crate) fn flush_pending_capability_cleanups(&self, ws: &WorkspaceId) -> PortResult<()> {
        if self.data_dir().is_none() || !self.is_ordinary_workspace(ws) {
            return Ok(());
        }
        let Some(pending) = self.with_migrated_owner_store(ws, |store| {
            store
                .pending_capability_cleanups
                .iter()
                .cloned()
                .collect::<Vec<_>>()
        })?
        else {
            return Ok(());
        };
        for config_id in pending {
            let commit_lock = self.acp_capability_commit_lock(ws, &config_id);
            let _commit_guard = commit_lock.lock();
            self.cleanup_pending_capability_cleanup_locked(ws, &config_id)?;
        }
        Ok(())
    }

    fn with_migrated_owner_store<T>(
        &self,
        ws: &WorkspaceId,
        f: impl FnOnce(&AgentStore) -> T,
    ) -> PortResult<Option<T>> {
        if !self.is_ordinary_workspace(ws) {
            return Ok(None);
        }
        let path = self.owner_path(ws)?;
        let mut stores = self.agents.lock();
        if !stores.contains_key(ws) {
            let root = self.data_dir().ok_or_else(unavailable)?;
            let store = AgentStore::load(root, ws, &self.machine_id().0, &path)?;
            if !store.migrated
                || (!path.try_exists().map_err(|_| unavailable())? && store.rows.is_empty())
            {
                return Ok(None);
            }
            stores.insert(ws.clone(), store);
        }
        let store = stores.get(ws).ok_or_else(unavailable)?;
        if !store.migrated {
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
        if !self.is_ordinary_workspace(ws) {
            return Ok(None);
        }
        let path = self.owner_path(ws)?;
        let mut stores = self.agents.lock();
        if !stores.contains_key(ws) {
            let root = self.data_dir().ok_or_else(unavailable)?;
            let store = AgentStore::load(root, ws, &self.machine_id().0, &path)?;
            if !path.try_exists().map_err(|_| unavailable())? && store.rows.is_empty() {
                return Ok(None);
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
                return Ok(None);
            }
            stores.insert(ws.clone(), store);
        }
        let store = stores.get(ws).ok_or_else(unavailable)?;
        let config = store.get("agentConfig", id).or_else(|| {
            if setup {
                store.get("providerSetup", id).map(|r| &r["config"])
            } else {
                None
            }
        });
        Ok(Some(config.cloned()))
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
                .map(|r| r["value"].clone())
                .collect()
        })
    }

    pub(crate) fn owner_list_unmigrated_agent_configs(
        &self,
        ws: &WorkspaceId,
    ) -> PortResult<Vec<Value>> {
        if !self.is_ordinary_workspace(ws) {
            return Ok(Vec::new());
        }
        let path = self.owner_path(ws)?;
        let stores = self.agents.lock();
        if let Some(store) = stores.get(ws)
            && store.migrated
        {
            return Ok(Vec::new());
        }
        let root = self.data_dir().ok_or_else(unavailable)?;
        let store = AgentStore::load(root, ws, &self.machine_id().0, &path)?;
        if store.migrated
            || (!path.try_exists().map_err(|_| unavailable())? && store.rows.is_empty())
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

    pub(crate) fn control_agents_with_capabilities(
        &self,
        ws: &WorkspaceId,
        op: Value,
        published_capabilities: &[&str],
    ) -> PortResult<Value> {
        if !self.is_ordinary_workspace(ws) {
            return Err(unavailable());
        }
        let lock_target = match op["action"].as_str() {
            Some("save") => op["config"]["id"].as_str(),
            Some("delete" | "review" | "setup-retry" | "setup-cancel" | "_settle") => {
                op["id"].as_str()
            }
            _ => None,
        }
        .map(str::to_owned);
        let commit_lock = lock_target
            .as_deref()
            .map(|id| self.acp_capability_commit_lock(ws, id));
        let _commit_guard = commit_lock.as_ref().map(|lock| lock.lock());
        let mid = &self.machine_id().0;
        let file = self.owner_path(ws)?;
        let room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        let mut stores = self.agents.lock();
        if !stores.contains_key(ws) {
            let mut initial =
                AgentStore::load(self.data_dir().ok_or_else(unavailable)?, ws, mid, &file)?;
            if !file.try_exists().map_err(|_| unavailable())? || !initial.migrated {
                let mut migrated = self.collect_legacy_meta_agent_configs(ws, mid)?;
                for (key, row) in self.flock_scan_prefix(ws, &room, &["agentConfig"])? {
                    let Some(id) = key.get(1) else { continue };
                    if valid_migrated_agent_config(&row, id, mid) {
                        migrated.insert(id.clone(), row);
                    }
                }
                for (id, cfg) in migrated {
                    if initial.deleted.contains(&id)
                        || initial.revisions.contains_key(&id)
                        || initial.has_pending_review(&id)
                        || initial.get("agentConfig", &id).is_some()
                    {
                        continue;
                    }
                    initial.sequence += 1;
                    initial.revisions.insert(id.clone(), initial.sequence);
                    initial.put("agentConfig", &id, cfg);
                }
                for (key, row) in self.flock_scan_prefix(ws, &room, &["providerSetup"])? {
                    let Some(id) = key.get(1) else { continue };
                    if initial.deleted.contains(id)
                        || initial.revisions.contains_key(id)
                        || initial.has_pending_review(id)
                        || initial.get("agentConfig", id).is_some()
                        || initial.get("providerSetup", id).is_some()
                        || row.get("needsReview").and_then(Value::as_bool) == Some(true)
                        || !valid_migrated_agent_config(&row["config"], id, mid)
                    {
                        continue;
                    }
                    initial.sequence = initial.sequence.saturating_add(1);
                    initial
                        .pending_revisions
                        .insert(id.to_string(), initial.sequence);
                    initial.put("providerSetup", id, row);
                }
                initial.migrated = true;
                initial.persist(&file)?;
            }
            stores.insert(ws.clone(), initial);
        }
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
            _ => {
                let Some(id) = op["operationId"]
                    .as_str()
                    .filter(|v| v.len() == 36)
                    .map(str::to_owned)
                else {
                    return Ok(invalid());
                };
                if let Some(prev) = store.operations.iter().find(|r| r.id == id) {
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
            for (key, old) in self.flock_scan_prefix(ws, &room, &[family])? {
                let Some(id) = key.get(1) else { continue };
                match desired.remove(id) {
                    Some(v) if old != v => self.flock_put(ws, &room, &[family, id], &v)?,
                    None if store.deleted.contains(id)
                        || store.get("agentConfig", id).is_some() =>
                    {
                        self.flock_delete(ws, &room, &[family, id])?
                    }
                    _ => {}
                }
            }
            for (id, v) in desired {
                self.flock_put(ws, &room, &[family, &id], &v)?;
            }
        }
        drop(stores);
        if let Some(id) = lock_target.as_deref() {
            self.cleanup_pending_capability_cleanup_locked(ws, id)?;
        }
        drop(_commit_guard);
        drop(commit_lock);
        self.flush_pending_capability_cleanups(ws)?;
        if !published_capabilities.is_empty() {
            self.publish_machine_protocol_capabilities(ws, mid, published_capabilities)?;
        }
        Ok(result)
    }
}
