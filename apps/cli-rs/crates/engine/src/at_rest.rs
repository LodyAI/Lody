//! In-memory keys for one-time decryption of legacy schema 2 namespaces.
//! RepoEngine never requests these keys for new or standard schema 1 databases.

use loro_repo_engine::{AtRestKey, AtRestKeyProvider, RepoError};
use parking_lot::RwLock;
use std::collections::BTreeMap;

/// Per-namespace at-rest keys, installed by the E2EE host before the namespace is opened.
#[derive(Default)]
pub struct AtRestKeyRegistry {
    keys: RwLock<BTreeMap<String, AtRestKey>>,
}

impl AtRestKeyRegistry {
    pub fn install(&self, namespace: &str, key: AtRestKey) {
        self.keys.write().insert(namespace.to_string(), key);
    }

    pub fn forget(&self, namespace: &str) {
        self.keys.write().remove(namespace);
    }
}

impl AtRestKeyProvider for AtRestKeyRegistry {
    fn at_rest_key(&self, namespace: &str) -> Result<Option<AtRestKey>, RepoError> {
        Ok(self.keys.read().get(namespace).cloned())
    }
}

impl std::fmt::Debug for AtRestKeyRegistry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AtRestKeyRegistry")
            .field("namespaces", &self.keys.read().len())
            .finish()
    }
}
