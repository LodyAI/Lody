//! Private ordinary-workspace Agent state. Only the display projection enters Flock.
use crate::LoroEngineHub;
use lody_ports::{PortError, PortErrorKind, PortResult, WorkspaceId};
use loro_repo_engine::RoomKey;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, VecDeque},
    fs,
    io::Write,
    path::Path,
};

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct AgentStore {
    sequence: u64,
    pub configs: BTreeMap<String, Value>,
    revisions: BTreeMap<String, u64>,
    receipts: VecDeque<(String, Value)>,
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

impl AgentStore {
    fn persist(&self, path: &Path) -> std::io::Result<()> {
        let tmp = path.with_extension("tmp");
        let mut options = fs::OpenOptions::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.write(true).create(true).truncate(true).open(&tmp)?;
        file.write_all(&serde_json::to_vec(self)?)?;
        file.sync_all()?;
        fs::rename(tmp, path)
    }

    fn list(&self) -> Value {
        let views: Vec<_> = self
            .configs
            .iter()
            .map(|(id, c)| {
                let mut view = c.clone();
                view["revision"] = json!(self.revisions.get(id));
                if let Some(env) = view.get_mut("env").and_then(Value::as_object_mut) {
                    for v in env.values_mut() {
                        *v = json!({"set":true});
                    }
                }
                view
            })
            .collect();
        json!({"ok":true,"configs":views,"preparing":[],"pendingReview":[]})
    }

    fn apply(&mut self, mut op: Value, machine: &str) -> Value {
        let save = op["action"] == "save";
        let Some(id) = (if save { &op["config"]["id"] } else { &op["id"] })
            .as_str()
            .filter(|id| !id.trim().is_empty() && id.len() <= 256)
            .map(str::to_owned)
        else {
            return invalid();
        };
        let current = self.revisions.get(&id).copied();
        if op.get("expectedRevision") != Some(&json!(current)) {
            return json!({"ok":false,"code":"conflict","error":"This Agent changed on another device."});
        }
        if op["action"] == "delete" && current.is_some() {
            self.configs.remove(&id);
            self.revisions.remove(&id);
            return json!({"ok":true});
        }
        if !save {
            return invalid();
        }
        let mut config = op["config"].take();
        if config["machineId"] != machine
            || !matches!(
                config["cliType"].as_str(),
                Some("builtin" | "registry" | "custom")
            )
            || ["name", "agentType"]
                .iter()
                .any(|k| config[k].as_str().is_none_or(|s| s.trim().is_empty()))
            || (config["cliType"] == "custom") != config.get("customAcp").is_some()
            || (config["cliType"] == "custom"
                && config["customAcp"]["command"]
                    .as_str()
                    .is_none_or(|s| s.trim().is_empty()))
        {
            return invalid();
        }
        let Some(env) = config.get_mut("env").and_then(Value::as_object_mut) else {
            return invalid();
        };
        for (name, value) in env.iter_mut() {
            if value.is_null() {
                let Some(old) = self.configs.get(&id).and_then(|c| c["env"].get(name)) else {
                    return invalid();
                };
                *value = old.clone();
            }
            if name.is_empty()
                || name.contains(['=', '\0'])
                || value
                    .as_str()
                    .is_none_or(|s| s.len() > 65536 || s.contains('\0'))
            {
                return invalid();
            }
        }
        self.sequence += 1;
        self.configs.insert(id.clone(), config);
        self.revisions.insert(id.clone(), self.sequence);
        json!({"ok":true,"id":id,"revision":self.sequence})
    }
}

impl LoroEngineHub {
    pub(crate) fn control_agents(&self, ws: &WorkspaceId, op: Value) -> PortResult<Value> {
        if self.workspace_e2ee_state(ws).is_some() {
            return Err(unavailable());
        }
        let mid = &self.machine_id().0;
        let dir = self.data_dir().ok_or_else(unavailable)?;
        let file = dir.join(format!(
            "agents-{}.json",
            hex::encode(Sha256::digest(format!("{}\0{mid}", ws.0)))
        ));
        let room = RoomKey::flock(format!("{}:mf:{mid}", ws.0));
        let mut stores = self.agents.lock();
        let shared = self.flock_scan_prefix(ws, &room, &["agentConfig"])?;
        if !stores.contains_key(ws) {
            let store = match fs::read(&file) {
                Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| unavailable())?,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                    let mut initial = AgentStore::default();
                    for (key, c) in &shared {
                        let Some(id) = key.get(1) else { continue };
                        if c["machineId"] != *mid || c["id"] != *id {
                            return Err(unavailable());
                        }
                        initial.sequence += 1;
                        initial.configs.insert(id.clone(), c.clone());
                        initial.revisions.insert(id.clone(), initial.sequence);
                    }
                    initial.persist(&file).map_err(|_| unavailable())?;
                    initial
                }
                Err(_) => return Err(unavailable()),
            };
            stores.insert(ws.clone(), store);
        }
        let store = stores.get_mut(ws).ok_or_else(unavailable)?;
        let result = if op["action"] == "list" {
            store.list()
        } else if op["action"] == "approvals" {
            json!({"ok":true,"approvals":{"awaiting":[],"approved":[]}})
        } else {
            let Some(request) = op["operationId"]
                .as_str()
                .filter(|s| s.len() == 36)
                .map(str::to_owned)
            else {
                return Ok(invalid());
            };
            if let Some((_, result)) = store.receipts.iter().find(|(k, _)| *k == request) {
                result.clone()
            } else {
                let mut next = store.clone();
                let result = next.apply(op, mid);
                next.receipts.push_back((request, result.clone()));
                if next.receipts.len() > 256 {
                    next.receipts.pop_front();
                }
                next.persist(&file).map_err(|_| unavailable())?;
                *store = next;
                result
            }
        };
        let mut desired: BTreeMap<_, _> = store
            .configs
            .iter()
            .map(|(id, c)| (id.clone(), display(c)))
            .collect();
        for (key, old) in shared {
            let Some(id) = key.get(1) else { continue };
            match desired.remove(id) {
                Some(new) if old != new => self.flock_put(ws, &room, &["agentConfig", id], &new)?,
                None => self.flock_delete(ws, &room, &["agentConfig", id])?,
                _ => {}
            }
        }
        for (id, new) in desired {
            self.flock_put(ws, &room, &["agentConfig", &id], &new)?;
        }
        let meta = RoomKey::meta();
        let machine = format!("machine-{mid}");
        let key = ["m", &machine, "protocolCapabilities"];
        if let Some(mut caps) = self.flock_get_optional(ws, &meta, &key)?
            && caps.is_object()
            && (caps["machineAgentConfig"] != 1
                || caps["machineDiskStatus"] != 1
                || caps["rpcSecretV2"] != 1)
        {
            caps["machineAgentConfig"] = json!(1);
            caps["machineDiskStatus"] = json!(1);
            caps["rpcSecretV2"] = json!(1);
            self.flock_put(ws, &meta, &key, &caps)?;
        }
        Ok(result)
    }
}
