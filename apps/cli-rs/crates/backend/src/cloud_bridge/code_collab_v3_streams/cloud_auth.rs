//! Only the authenticated Host can ask the control plane to attest a Session read or machine write.
//! The token payload is untrusted until the verdict binds the same Ed25519 key.

use super::{
    CodeCollabV3StreamsAuthKind, CodeCollabV3StreamsAuthPort, CodeCollabV3StreamsAuthRequest,
    CodeCollabV3StreamsVerifiedGrant,
};
use crate::convex_client::{ConvexAsyncClient, build_async_http_client_with_redirect};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use lody_ports::code_collab_v3::StreamsGrantFuture;
use parking_lot::RwLock;
use serde::Deserialize;
use serde_json::json;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use std::time::Duration;
use zeroize::Zeroizing;

struct CloudVerifier {
    convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
    auth_revoked: Arc<AtomicBool>,
    http: reqwest::Client,
    read_endpoint: reqwest::Url,
    write_endpoint: Option<reqwest::Url>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantHint {
    pop_public_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct GrantVerdict {
    allowed: bool,
    granted_access: Option<CodeCollabV3StreamsAuthKind>,
    reply_key: String,
    subject_user_id: String,
    caller_device_id: String,
    auth_generation: String,
    pop_public_key: String,
    expires_at: u64,
}

fn endpoint(auth_base: &str, kind: CodeCollabV3StreamsAuthKind) -> Option<reqwest::Url> {
    let action = match kind {
        CodeCollabV3StreamsAuthKind::SessionRead => "read",
        CodeCollabV3StreamsAuthKind::MachineWrite => "write",
    };
    let url = reqwest::Url::parse(&format!(
        "{}/api/rpc/authorize-session-{action}",
        auth_base.trim_end_matches('/')
    ))
    .ok()?;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    #[cfg(test)]
    if url.scheme() == "http" && url.host_str() == Some("127.0.0.1") {
        return Some(url);
    }
    (url.scheme() == "https").then_some(url)
}

pub(in crate::cloud_bridge) fn cloud_verifier(
    convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
    auth_revoked: Arc<AtomicBool>,
    writes_enabled: bool,
) -> Option<Arc<dyn CodeCollabV3StreamsAuthPort>> {
    let client = convex.read().clone();
    let cfg = client.config();
    let read_endpoint = endpoint(&cfg.auth_base_url, CodeCollabV3StreamsAuthKind::SessionRead)?;
    let write_endpoint = if writes_enabled {
        endpoint(
            &cfg.auth_base_url,
            CodeCollabV3StreamsAuthKind::MachineWrite,
        )
    } else {
        None
    };
    if cfg.credentials.token.trim().is_empty() {
        return None;
    }
    // A redirect must never forward the grant or accept an unrelated verdict.
    let http =
        build_async_http_client_with_redirect(&cfg.network, Some(Duration::from_secs(8)), false)
            .ok()?;
    Some(Arc::new(CloudVerifier {
        convex,
        auth_revoked,
        http,
        read_endpoint,
        write_endpoint,
    }))
}

impl CodeCollabV3StreamsAuthPort for CloudVerifier {
    fn supports_machine_write(&self) -> bool {
        self.write_endpoint.is_some()
    }

    fn proof_key_hint(&self, token: &str) -> Option<[u8; 32]> {
        let mut parts = token.strip_prefix("rpc-identity-v1.")?.split('.');
        let payload = URL_SAFE_NO_PAD.decode(parts.next()?).ok()?;
        if parts.next()?.is_empty() || parts.next().is_some() {
            return None;
        }
        let hint: GrantHint = serde_json::from_slice(&payload).ok()?;
        URL_SAFE_NO_PAD
            .decode(hint.pop_public_key)
            .ok()?
            .try_into()
            .ok()
    }

    fn verify<'a>(&'a self, req: &'a CodeCollabV3StreamsAuthRequest) -> StreamsGrantFuture<'a> {
        Box::pin(async move { Ok(self.authorize(req).await) })
    }

    fn is_revoked(&self, _: &str, _: &str, _: &str, _: &str, _: &str) -> bool {
        // Known local revocation remains immediate. Remote decisions expire naturally.
        self.auth_revoked.load(Ordering::SeqCst)
    }
}

impl CloudVerifier {
    async fn authorize(
        &self,
        req: &CodeCollabV3StreamsAuthRequest,
    ) -> Option<CodeCollabV3StreamsVerifiedGrant> {
        let convex = self.convex.read().clone();
        let cfg = convex.config();
        let target = match (req.kind, req.method.as_str()) {
            (
                CodeCollabV3StreamsAuthKind::SessionRead,
                "code-collab/v3-query"
                | "code-collab/v3-read"
                | "code-collab/v3-diff"
                | "code-collab/v3-diff-read",
            ) => &self.read_endpoint,
            (CodeCollabV3StreamsAuthKind::MachineWrite, "code-collab/v3-save") => {
                self.write_endpoint.as_ref()?
            }
            _ => return None,
        };
        if self.auth_revoked.load(Ordering::SeqCst)
            || &endpoint(&cfg.auth_base_url, req.kind)? != target
            || cfg
                .credentials
                .machine_id
                .as_deref()
                .is_some_and(|id| id != req.machine_id)
        {
            return None;
        }
        let mut body = json!({
            "grantToken": req.grant_token,
            "workspaceId": req.workspace_id,
            "machineId": req.machine_id,
            "sessionId": req.session_id,
            "ownerSessionId": req.owner_session_id,
            "callerDeviceId": req.caller_device_id,
            "authGeneration": req.auth_generation,
        });
        if let Some(owner) = &req.session_owner_user_id {
            body["sessionOwnerUserId"] = json!(owner);
        }
        if let Some(project) = &req.local_project_id {
            body["localProjectId"] = json!(project);
        }
        let mut response = self
            .http
            .post(target.clone())
            .bearer_auth(&cfg.credentials.token)
            .json(&body)
            .send()
            .await
            .ok()?;
        if response.status() != reqwest::StatusCode::OK {
            return None;
        }
        let mut bytes = Zeroizing::new(Vec::new());
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len().saturating_add(chunk.len()) > 8_192 {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        let verdict: GrantVerdict = serde_json::from_slice(&bytes).ok()?;
        let encoded_key = Zeroizing::new(verdict.reply_key);
        // Existing read verdicts omit the access field. A write verdict
        // must explicitly attest machine write authority.
        let granted_access = verdict
            .granted_access
            .unwrap_or(CodeCollabV3StreamsAuthKind::SessionRead);
        if !verdict.allowed
            || granted_access != req.kind
            || !Arc::ptr_eq(&convex, &self.convex.read())
        {
            return None;
        }
        let mut reply_key = Zeroizing::new([0u8; 32]);
        if URL_SAFE_NO_PAD
            .decode_slice(encoded_key.as_bytes(), &mut *reply_key)
            .ok()?
            != 32
        {
            return None;
        }
        Some(CodeCollabV3StreamsVerifiedGrant {
            reply_key: Arc::new(reply_key),
            subject_user_id: verdict.subject_user_id,
            caller_device_id: verdict.caller_device_id,
            auth_generation: verdict.auth_generation,
            pop_public_key: URL_SAFE_NO_PAD
                .decode(verdict.pop_public_key)
                .ok()?
                .try_into()
                .ok()?,
            granted_access,
            expires_at_ms: verdict.expires_at,
        })
    }
}
