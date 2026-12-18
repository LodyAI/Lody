//! Only the authenticated Host can ask the control plane to attest a Session read.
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

struct CloudReadVerifier {
    convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
    auth_revoked: Arc<AtomicBool>,
    http: reqwest::Client,
    endpoint: reqwest::Url,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantHint {
    pop_public_key: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReadVerdict {
    allowed: bool,
    reply_key: String,
    subject_user_id: String,
    caller_device_id: String,
    auth_generation: String,
    pop_public_key: String,
    expires_at: u64,
}

fn endpoint(auth_base: &str) -> Option<reqwest::Url> {
    let url = reqwest::Url::parse(&format!(
        "{}/api/rpc/authorize-session-read",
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

pub(in crate::cloud_bridge) fn cloud_read_verifier(
    convex: Arc<RwLock<Arc<ConvexAsyncClient>>>,
    auth_revoked: Arc<AtomicBool>,
) -> Option<Arc<dyn CodeCollabV3StreamsAuthPort>> {
    let client = convex.read().clone();
    let cfg = client.config();
    let endpoint = endpoint(&cfg.auth_base_url)?;
    if cfg.credentials.token.trim().is_empty() {
        return None;
    }
    // A redirect must never forward the grant or accept an unrelated verdict.
    let http =
        build_async_http_client_with_redirect(&cfg.network, Some(Duration::from_secs(8)), false)
            .ok()?;
    Some(Arc::new(CloudReadVerifier {
        convex,
        auth_revoked,
        http,
        endpoint,
    }))
}

impl CodeCollabV3StreamsAuthPort for CloudReadVerifier {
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
        Box::pin(async move { Ok(self.authorize_read(req).await) })
    }

    fn is_revoked(&self, _: &str, _: &str, _: &str, _: &str, _: &str) -> bool {
        // Known local revocation remains immediate. Remote decisions expire naturally.
        self.auth_revoked.load(Ordering::SeqCst)
    }
}

impl CloudReadVerifier {
    async fn authorize_read(
        &self,
        req: &CodeCollabV3StreamsAuthRequest,
    ) -> Option<CodeCollabV3StreamsVerifiedGrant> {
        let convex = self.convex.read().clone();
        let cfg = convex.config();
        if req.kind != CodeCollabV3StreamsAuthKind::SessionRead
            || !matches!(
                req.method.as_str(),
                "code-collab/v3-query"
                    | "code-collab/v3-read"
                    | "code-collab/v3-diff"
                    | "code-collab/v3-diff-read"
            )
            || self.auth_revoked.load(Ordering::SeqCst)
            || endpoint(&cfg.auth_base_url)? != self.endpoint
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
            .post(self.endpoint.clone())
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
        let verdict: ReadVerdict = serde_json::from_slice(&bytes).ok()?;
        let encoded_key = Zeroizing::new(verdict.reply_key);
        if !verdict.allowed || !Arc::ptr_eq(&convex, &self.convex.read()) {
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
            granted_access: CodeCollabV3StreamsAuthKind::SessionRead,
            expires_at_ms: verdict.expires_at,
        })
    }
}
