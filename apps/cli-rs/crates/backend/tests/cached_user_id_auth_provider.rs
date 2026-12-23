use async_trait::async_trait;
use lody_backend::{
    CloudCredentials, ControlBackendPortAdapter, ConvexAuthProvider, ConvexControlBackend,
    ServerProfile,
};
use lody_ports::{BackendPort, PortResult, UserId, VirtualClock};
use parking_lot::Mutex;
use serde_json::json;
use std::sync::Arc;

/// Builds a synthetic unsigned JWT carrying `sub` (only base64 payload is inspected locally).
fn fake_jwt(sub: &str) -> String {
    use base64::Engine;
    let b64 = base64::engine::general_purpose::URL_SAFE_NO_PAD;
    let head = b64.encode(r#"{"alg":"none","typ":"JWT"}"#);
    let body = b64.encode(json!({ "sub": sub }).to_string());
    format!("{head}.{body}.sig")
}

struct MutableJwtProvider {
    cached: Mutex<Option<String>>,
}

#[async_trait]
impl ConvexAuthProvider for MutableJwtProvider {
    async fn convex_bearer(&self) -> PortResult<Option<String>> {
        Ok(self.cached.lock().clone())
    }

    fn cached_convex_bearer(&self) -> Option<String> {
        self.cached.lock().clone()
    }

    fn invalidate(&self, rejected: &str) -> bool {
        let mut guard = self.cached.lock();
        if guard.as_deref() == Some(rejected) {
            *guard = None;
            return true;
        }
        false
    }

    fn clear_cache(&self) {
        *self.cached.lock() = None;
    }
}

fn test_profile() -> ServerProfile {
    let url = "http://127.0.0.1:1";
    ServerProfile::from_discovery_json(
        url,
        &json!({
            "schemaVersion": 1,
            "instanceId": "test",
            "controlApiUrl": url,
            "authIssuerUrl": url,
            "authMethods": [{ "kind": "browser_token_exchange" }],
            "capabilities": {
                "features": { "capabilities": ["cloudSync"] },
                "rpcSecretV2": false
            }
        })
        .to_string(),
        Default::default(),
    )
    .unwrap()
}

#[test]
fn cached_user_id_with_auth_provider_uses_stored_id_clears_on_logout_and_never_leaks_on_switch() {
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let provider = Arc::new(MutableJwtProvider {
        cached: Mutex::new(None),
    });
    let backend = Arc::new(
        ConvexControlBackend::from_profile(test_profile(), None, clock)
            .unwrap()
            .with_auth_provider(Arc::clone(&provider) as _),
    );
    let adapter = ControlBackendPortAdapter::new(Arc::clone(&backend));

    // 1. Provider set with empty JWT cache + stored user_id returns stored user_id.
    backend
        .set_cli_credentials(Some(CloudCredentials {
            token: String::new(),
            user_id: Some("user_owner".to_string()),
            machine_id: None,
            machine_name: None,
        }))
        .unwrap();
    assert_eq!(
        adapter.control_plane().cached_authenticated_user_id(),
        Some(UserId("user_owner".to_string())),
        "must fall back to stored credentials.user_id when provider JWT cache is empty"
    );

    // 2. Account switch from A -> B never returns A even if provider still held A's JWT.
    *provider.cached.lock() = Some(fake_jwt("user_a"));
    backend
        .set_cli_credentials(Some(CloudCredentials {
            token: "synth_tok_b".to_string(),
            user_id: Some("user_b".to_string()),
            machine_id: None,
            machine_name: None,
        }))
        .unwrap();
    assert_eq!(
        adapter.control_plane().cached_authenticated_user_id(),
        Some(UserId("user_b".to_string())),
        "account switch A -> B must never return A"
    );
    assert!(
        provider.cached.lock().is_none(),
        "account switch must clear provider JWT cache"
    );

    // 3. Logout clears stored user_id and must return None even if provider still held a JWT.
    *provider.cached.lock() = Some(fake_jwt("user_b"));
    backend.set_cli_credentials(None).unwrap();
    assert_eq!(
        adapter.control_plane().cached_authenticated_user_id(),
        None,
        "logout must return None even when provider previously cached a JWT"
    );
    assert!(
        provider.cached.lock().is_none(),
        "logout must clear provider JWT cache"
    );
}
