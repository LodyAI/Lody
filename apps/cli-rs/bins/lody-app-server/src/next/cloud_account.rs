//! Read-only K6 cloud account projection (profile, entitlement, usage) bound to
//! the already-verified desktop cloud login and window. Never exposes tokens,
//! cookies, profile URLs, unmasked emails, other members' usage, or writes.

use super::{Directory, Error, Window, wire};
use lody_core::e2ee::retained_binding::validate_workspace_id_component;
use lody_ports::{PlatformCapability, WorkspaceId, names_local_workspace};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::sync::Arc;

const MAX_NAME_BYTES: usize = 128;
const MAX_EMAIL_BYTES: usize = 128;
const MAX_MODEL_ID_BYTES: usize = 128;
const MAX_MODELS: usize = 32;
// Align integer bounds with JS Number.MAX_SAFE_INTEGER enforced by the UI parser.
const MAX_SAFE_INT: f64 = 9_007_199_254_740_991.0;
pub(in crate::next::cloud) const MAX_RESPONSE_BYTES: usize = 64 * 1024;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::next::cloud) enum UsageRange {
    Day,
    Week,
    #[default]
    Month,
    Total,
}

impl UsageRange {
    pub(in crate::next::cloud) const fn as_str(self) -> &'static str {
        match self {
            Self::Day => "day",
            Self::Week => "week",
            Self::Month => "month",
            Self::Total => "total",
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub(in crate::next::cloud) enum Request {
    AccountProfile {},
    AccountEntitlement {
        workspace_id: String,
    },
    AccountUsage {
        workspace_id: String,
        #[serde(default)]
        range: UsageRange,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::next::cloud) struct ProfileDto {
    pub(in crate::next::cloud) op: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(in crate::next::cloud) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(in crate::next::cloud) email: Option<String>,
    pub(in crate::next::cloud) email_verified: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::next::cloud) struct EntitlementDto {
    pub(in crate::next::cloud) op: &'static str,
    pub(in crate::next::cloud) workspace_id: String,
    pub(in crate::next::cloud) plan_tier: &'static str,
    pub(in crate::next::cloud) effective_plan_tier: &'static str,
    pub(in crate::next::cloud) entitlement_source: &'static str,
    pub(in crate::next::cloud) checkout_pending: bool,
    pub(in crate::next::cloud) promotional_entitlement_ends_at: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::next::cloud) struct ModelUsageDto {
    pub(in crate::next::cloud) model_id: String,
    pub(in crate::next::cloud) tokens: u64,
    pub(in crate::next::cloud) cost_usd: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::next::cloud) struct UsageBucketDto {
    pub(in crate::next::cloud) tokens: u64,
    pub(in crate::next::cloud) cost_usd: f64,
    pub(in crate::next::cloud) models: Vec<ModelUsageDto>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::next::cloud) struct UsageDto {
    pub(in crate::next::cloud) op: &'static str,
    pub(in crate::next::cloud) workspace_id: String,
    pub(in crate::next::cloud) range: UsageRange,
    pub(in crate::next::cloud) totals: UsageBucketDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(in crate::next::cloud) mine: Option<UsageBucketDto>,
}

enum Checked {
    Profile,
    Entitlement(WorkspaceId),
    Usage(WorkspaceId, UsageRange),
}

fn sanitize_line(raw: &str, max_bytes: usize) -> Option<String> {
    let mut out = String::with_capacity(raw.len().min(max_bytes));
    let mut prev_space = true;
    for ch in raw.chars() {
        let mapped = if ch.is_control() || ch.is_whitespace() {
            ' '
        } else {
            ch
        };
        if mapped == ' ' {
            if prev_space {
                continue;
            }
            prev_space = true;
        } else {
            prev_space = false;
        }
        if out.len() + mapped.len_utf8() > max_bytes {
            break;
        }
        out.push(mapped);
    }
    let trimmed = out.trim_end();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Masks an email address (`alice@example.com` -> `a***@example.com`).
/// Returns `None` for malformed, whitespace-containing, or overlong addresses.
fn mask_email(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|ch| ch.is_control() || ch.is_whitespace())
    {
        return None;
    }
    let (local, domain) = trimmed.split_once('@')?;
    if local.is_empty() || domain.is_empty() || domain.contains('@') || !domain.contains('.') {
        return None;
    }
    let first = local.chars().next()?;
    let masked = format!("{first}***@{domain}");
    (masked.len() <= MAX_EMAIL_BYTES).then_some(masked)
}

fn validate_cloud_workspace(raw: &str) -> Result<WorkspaceId, Error> {
    if validate_workspace_id_component(raw).is_err() || names_local_workspace(raw) {
        return Err(Error::InvalidRequest);
    }
    Ok(WorkspaceId(raw.to_owned()))
}

fn safe_non_neg_u64(val: Option<&Value>) -> Result<u64, Error> {
    let num = val.and_then(Value::as_f64).ok_or(Error::Unconfirmed)?;
    if !num.is_finite() || num < 0.0 || num.fract() != 0.0 || num > MAX_SAFE_INT {
        return Err(Error::Unconfirmed);
    }
    Ok(num as u64)
}

fn non_neg_f64(val: Option<&Value>) -> Result<f64, Error> {
    let num = val.and_then(Value::as_f64).ok_or(Error::Unconfirmed)?;
    if !num.is_finite() || num < 0.0 {
        return Err(Error::Unconfirmed);
    }
    Ok(num)
}

fn optional_non_neg_u64(val: Option<&Value>) -> u64 {
    val.and_then(Value::as_f64)
        .filter(|n| n.is_finite() && *n >= 0.0 && n.fract() == 0.0 && *n <= MAX_SAFE_INT)
        .map_or(0, |n| n as u64)
}

fn project_models(map: Option<&Map<String, Value>>) -> Vec<ModelUsageDto> {
    let Some(map) = map else {
        return Vec::new();
    };
    let mut rows = Vec::with_capacity(map.len().min(MAX_MODELS));
    for (raw_id, entry) in map {
        let Some(model_id) = sanitize_line(raw_id, MAX_MODEL_ID_BYTES) else {
            continue;
        };
        let Some(obj) = entry.as_object() else {
            continue;
        };
        let tokens = optional_non_neg_u64(obj.get("inputTokens"))
            .saturating_add(optional_non_neg_u64(obj.get("outputTokens")))
            .saturating_add(optional_non_neg_u64(obj.get("cacheReadInputTokens")))
            .saturating_add(optional_non_neg_u64(obj.get("cacheCreationInputTokens")))
            .saturating_add(optional_non_neg_u64(obj.get("reasoningOutputTokens")))
            .min(MAX_SAFE_INT as u64);
        let cost_usd = obj
            .get("costUSD")
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n >= 0.0)
            .unwrap_or(0.0);
        rows.push(ModelUsageDto {
            model_id,
            tokens,
            cost_usd,
        });
    }
    rows.sort_by(|a, b| {
        b.tokens
            .cmp(&a.tokens)
            .then_with(|| a.model_id.cmp(&b.model_id))
    });
    rows.truncate(MAX_MODELS);
    rows
}

fn project_usage_bucket(obj: &Map<String, Value>) -> Result<UsageBucketDto, Error> {
    Ok(UsageBucketDto {
        tokens: safe_non_neg_u64(obj.get("tokens"))?,
        cost_usd: non_neg_f64(obj.get("costUSD"))?,
        models: project_models(obj.get("modelUsage").and_then(Value::as_object)),
    })
}

/// Projects Better Auth `/api/auth/get-session` output while verifying the user
/// binding and stripping tokens, session IDs, IPs, user agents, and image URLs.
pub(in crate::next::cloud) fn project_profile(
    expected_user_id: &str,
    raw: &Value,
) -> Result<ProfileDto, Error> {
    if raw.is_null() {
        return Err(Error::Unauthorized);
    }
    let root = raw.get("data").filter(|v| v.is_object()).unwrap_or(raw);
    let user = root
        .get("user")
        .and_then(Value::as_object)
        .ok_or(Error::Unauthorized)?;
    let user_id = user
        .get("id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or(Error::Unauthorized)?;
    if user_id != expected_user_id {
        return Err(Error::Unauthorized);
    }
    if root
        .get("session")
        .and_then(Value::as_object)
        .and_then(|s| s.get("userId"))
        .and_then(Value::as_str)
        != Some(expected_user_id)
    {
        return Err(Error::Unauthorized);
    }
    Ok(ProfileDto {
        op: "accountProfile",
        name: user
            .get("name")
            .and_then(Value::as_str)
            .filter(|s| !s.contains('@') && !s.contains("://") && *s != expected_user_id)
            .and_then(|s| sanitize_line(s, MAX_NAME_BYTES)),
        email: user
            .get("email")
            .and_then(Value::as_str)
            .and_then(mask_email),
        email_verified: user
            .get("emailVerified")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    })
}

/// Projects `billing:getWorkspaceBillingEntitlement` strictly read-only.
/// Matches `control_backend::decode_session_entitlement_reply` enum checks.
pub(in crate::next::cloud) fn project_entitlement(
    expected_ws: &str,
    raw: &Value,
) -> Result<EntitlementDto, Error> {
    if raw.is_null() {
        return Err(Error::Unauthorized);
    }
    let obj = raw.as_object().ok_or(Error::Unconfirmed)?;
    if let Some(returned) = obj.get("workspaceId")
        && returned.as_str() != Some(expected_ws)
    {
        return Err(Error::Unauthorized);
    }
    let plan_tier = match obj.get("planTier").and_then(Value::as_str) {
        Some("free") => "free",
        Some("plus") => "plus",
        Some("enterprise") => "enterprise",
        _ => return Err(Error::Unconfirmed),
    };
    let effective_plan_tier = match obj.get("effectivePlanTier").and_then(Value::as_str) {
        Some("free") => "free",
        Some("plus") => "plus",
        Some("enterprise") => "enterprise",
        _ => return Err(Error::Unconfirmed),
    };
    let entitlement_source = match obj.get("entitlementSource").and_then(Value::as_str) {
        Some("free") => "free",
        Some("stripe") => "stripe",
        Some("stripe_gift") => "stripe_gift",
        Some("enterprise") => "enterprise",
        _ => return Err(Error::Unconfirmed),
    };
    let checkout_pending = obj
        .get("checkoutPending")
        .and_then(Value::as_bool)
        .ok_or(Error::Unconfirmed)?;
    let promotional_entitlement_ends_at = match obj.get("promotionalEntitlementEndsAt") {
        Some(Value::Null) => None,
        Some(v) => Some(safe_non_neg_u64(Some(v))?),
        None => return Err(Error::Unconfirmed),
    };
    Ok(EntitlementDto {
        op: "accountEntitlement",
        workspace_id: expected_ws.to_owned(),
        plan_tier,
        effective_plan_tier,
        entitlement_source,
        checkout_pending,
        promotional_entitlement_ends_at,
    })
}

/// Projects `usage:getWorkspaceUsageSummary`, retaining aggregate totals and
/// ONLY the caller's own `byUser` entry (dropping all other members).
pub(in crate::next::cloud) fn project_usage(
    expected_ws: &str,
    expected_range: UsageRange,
    expected_user_id: &str,
    raw: &Value,
) -> Result<UsageDto, Error> {
    let obj = raw.as_object().ok_or(Error::Unconfirmed)?;
    if obj.get("workspaceId").and_then(Value::as_str) != Some(expected_ws)
        || obj.get("range").and_then(Value::as_str) != Some(expected_range.as_str())
    {
        return Err(Error::Unauthorized);
    }
    let totals = obj
        .get("totals")
        .and_then(Value::as_object)
        .ok_or(Error::Unconfirmed)?;
    let mine = obj
        .get("byUser")
        .and_then(Value::as_array)
        .and_then(|rows| {
            rows.iter()
                .filter_map(Value::as_object)
                .find(|entry| entry.get("userId").and_then(Value::as_str) == Some(expected_user_id))
        })
        .map(project_usage_bucket)
        .transpose()?;
    Ok(UsageDto {
        op: "accountUsage",
        workspace_id: expected_ws.to_owned(),
        range: expected_range,
        totals: project_usage_bucket(totals)?,
        mine,
    })
}

impl Directory {
    pub(super) async fn account(
        self: &Arc<Self>,
        window: &Window,
        request: Request,
    ) -> Result<Value, Error> {
        let checked = match request {
            Request::AccountProfile {} => Checked::Profile,
            Request::AccountEntitlement { workspace_id } => {
                Checked::Entitlement(validate_cloud_workspace(&workspace_id)?)
            }
            Request::AccountUsage {
                workspace_id,
                range,
            } => Checked::Usage(validate_cloud_workspace(&workspace_id)?, range),
        };
        let (login, session) = self.authenticate().await?;
        if !window
            .login
            .get_or_init(|| Arc::downgrade(&login))
            .ptr_eq(&Arc::downgrade(&login))
        {
            return Err(Error::Stale);
        }
        if !self
            .source
            .account_supports(PlatformCapability::CloudAccount)
        {
            return Err(Error::Unsupported);
        }
        let mut authority = window.authority.get().cloned();
        if let Some(rx) = &mut authority {
            let _revision = *rx.borrow_and_update();
        }
        let workspace = match &checked {
            Checked::Profile => None,
            Checked::Entitlement(ws)
                if self.source.account_supports(PlatformCapability::Billing) =>
            {
                Some(ws)
            }
            Checked::Usage(ws, _)
                if self
                    .source
                    .account_supports(PlatformCapability::UsageAnalytics) =>
            {
                Some(ws)
            }
            _ => return Err(Error::Unsupported),
        };
        // A cached directory row is only a hint. The workspace may have been
        // removed or the caller's access revoked while the query was running.
        if let Some(ws) = workspace {
            self.source.account_member(&session, ws).await?;
            self.confirm(&login).await?;
        }
        let out = match &checked {
            Checked::Profile => self.source.account_profile(&session).await?,
            Checked::Entitlement(ws) => self.source.account_entitlement(&session, ws).await?,
            Checked::Usage(ws, range) => self.source.account_usage(&session, ws, *range).await?,
        };
        if let Some(ws) = workspace {
            self.source.account_member(&session, ws).await?;
        }
        self.confirm(&login).await?;
        if authority.is_some_and(|rx| rx.has_changed().unwrap_or(true)) {
            return Err(Error::Stale);
        }
        wire(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::next::{
        cloud::{Admission, Row, Session, Source},
        parse,
    };
    use async_trait::async_trait;
    use lody_ports::VirtualClock;
    use parking_lot::Mutex;
    use serde_json::json;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use tokio::sync::{Notify, oneshot};
    use tokio_util::sync::CancellationToken;

    struct SyntheticAccount {
        epoch: AtomicU64,
        login: Mutex<Option<(&'static str, &'static str)>>,
        member: AtomicBool,
        usage_enabled: AtomicBool,
        calls: AtomicU64,
        entered: Notify,
        gate: Mutex<Option<oneshot::Receiver<()>>>,
    }

    #[async_trait]
    impl Source for SyntheticAccount {
        fn epoch(&self) -> Option<u64> {
            Some(self.epoch.load(Ordering::SeqCst))
        }

        async fn session(&self) -> Result<Session, Error> {
            let (user, token) = (*self.login.lock()).ok_or(Error::Unauthorized)?;
            Session::verified(self.epoch().unwrap(), user.to_owned(), token.to_owned())
        }

        async fn catalog(&self, _session: &Session) -> Result<Vec<Row>, Error> {
            Ok(Vec::new())
        }

        async fn check(&self, _session: &Session, _ws: &WorkspaceId) -> Result<Admission, Error> {
            Ok(Admission::NoRole)
        }

        fn account_supports(&self, capability: PlatformCapability) -> bool {
            match capability {
                PlatformCapability::CloudAccount | PlatformCapability::Billing => true,
                PlatformCapability::UsageAnalytics => self.usage_enabled.load(Ordering::SeqCst),
                _ => false,
            }
        }

        async fn account_member(&self, _session: &Session, ws: &WorkspaceId) -> Result<(), Error> {
            if ws.0 == "ws_1" && self.member.load(Ordering::SeqCst) {
                Ok(())
            } else {
                Err(Error::Unauthorized)
            }
        }

        async fn account_profile(&self, session: &Session) -> Result<Value, Error> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let pending = self.gate.lock().take();
            if let Some(rx) = pending {
                self.entered.notify_one();
                let _cancelled = rx.await;
            }
            let dto = project_profile(
                &session.owner.user.0,
                &json!({
                    "session": { "userId": session.owner.user.0 },
                    "user": {
                        "id": session.owner.user.0,
                        "name": session.owner.user.0,
                        "email": format!("{}@example.com", session.owner.user.0),
                        "emailVerified": true
                    }
                }),
            )?;
            serde_json::to_value(dto).map_err(|_| Error::Unconfirmed)
        }

        async fn account_entitlement(
            &self,
            _session: &Session,
            ws: &WorkspaceId,
        ) -> Result<Value, Error> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let pending = self.gate.lock().take();
            if let Some(rx) = pending {
                self.entered.notify_one();
                let _cancelled = rx.await;
            }
            let dto = project_entitlement(
                &ws.0,
                &json!({
                    "workspaceId": ws.0,
                    "planTier": "plus",
                    "effectivePlanTier": "plus",
                    "entitlementSource": "stripe",
                    "checkoutPending": false,
                    "promotionalEntitlementEndsAt": null
                }),
            )?;
            serde_json::to_value(dto).map_err(|_| Error::Unconfirmed)
        }

        async fn account_usage(
            &self,
            session: &Session,
            ws: &WorkspaceId,
            range: UsageRange,
        ) -> Result<Value, Error> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let pending = self.gate.lock().take();
            if let Some(rx) = pending {
                self.entered.notify_one();
                let _cancelled = rx.await;
            }
            let dto = project_usage(
                &ws.0,
                range,
                &session.owner.user.0,
                &json!({
                    "workspaceId": ws.0,
                    "range": range.as_str(),
                    "totals": { "tokens": 10, "costUSD": 0.1, "modelUsage": {} },
                    "byUser": []
                }),
            )?;
            serde_json::to_value(dto).map_err(|_| Error::Unconfirmed)
        }
    }

    fn account_fixture() -> (Arc<Directory>, Arc<SyntheticAccount>) {
        let source = Arc::new(SyntheticAccount {
            epoch: AtomicU64::new(1),
            login: Mutex::new(Some(("alice", "session-alice"))),
            member: AtomicBool::new(true),
            usage_enabled: AtomicBool::new(true),
            calls: AtomicU64::new(0),
            entered: Notify::new(),
            gate: Mutex::default(),
        });
        let dir = Arc::new(Directory {
            server: lody_core::ServerId::official_cloud(),
            host: Mutex::default(),
            source: source.clone(),
            clock: Arc::new(VirtualClock::new(1_000)),
            login: Default::default(),
        });
        dir.bind_host(1, &CancellationToken::new());
        (dir, source)
    }

    #[test]
    fn request_rejects_payment_writes_forged_identity_and_local_workspaces() {
        assert!(parse::<Request>(json!({ "op": "accountProfile" })).is_ok());
        assert!(
            parse::<Request>(json!({
                "op": "accountEntitlement",
                "workspaceId": "ws_cloud"
            }))
            .is_ok()
        );
        assert!(
            parse::<Request>(json!({
                "op": "accountUsage",
                "workspaceId": "ws_cloud",
                "range": "week"
            }))
            .is_ok()
        );
        for bad in [
            json!({ "op": "accountProfile", "userId": "other" }),
            json!({ "op": "accountProfile", "token": "secret" }),
            json!({ "op": "createCheckoutSession", "workspaceId": "ws_cloud" }),
            json!({ "op": "createBillingPortalSession", "workspaceId": "ws_cloud" }),
            json!({ "op": "accountUsage", "workspaceId": "ws_cloud", "range": "year" }),
        ] {
            assert!(parse::<Request>(bad).is_err());
        }
        assert_eq!(
            validate_cloud_workspace("lw_local"),
            Err(Error::InvalidRequest)
        );
        assert_eq!(
            validate_cloud_workspace("local"),
            Err(Error::InvalidRequest)
        );
    }

    #[test]
    fn profile_strips_secrets_urls_masks_email_and_rejects_wrong_user() {
        let raw = json!({
            "user": {
                "id": "u-alice",
                "name": "Alice\nLody",
                "email": "alice@example.com",
                "emailVerified": true,
                "image": "https://cdn.example.com/avatar.png"
            },
            "session": {
                "id": "sess-secret",
                "userId": "u-alice",
                "token": "tok-secret",
                "ipAddress": "127.0.0.1"
            }
        });
        let dto = project_profile("u-alice", &raw).unwrap();
        let encoded = serde_json::to_string(&dto).unwrap();
        assert_eq!(dto.name.as_deref(), Some("Alice Lody"));
        assert_eq!(dto.email.as_deref(), Some("a***@example.com"));
        assert!(dto.email_verified);
        for secret in [
            "u-alice",
            "alice@example.com",
            "avatar.png",
            "sess-secret",
            "tok-secret",
            "127.0.0.1",
        ] {
            assert!(!encoded.contains(secret), "{secret}");
        }
        assert_eq!(project_profile("u-bob", &raw), Err(Error::Unauthorized));
        assert_eq!(
            project_profile("u-alice", &Value::Null),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            project_profile("u-alice", &json!({"user":{"id":"u-alice"}})),
            Err(Error::Unauthorized)
        );

        let mut alias = raw.clone();
        alias["user"]["name"] = json!("alice@example.com");
        assert!(project_profile("u-alice", &alias).unwrap().name.is_none());

        let mut bad_session_uid = raw;
        bad_session_uid["session"]["userId"] = json!(123);
        assert_eq!(
            project_profile("u-alice", &bad_session_uid),
            Err(Error::Unauthorized)
        );

        assert_eq!(mask_email("invalid"), None);
        assert_eq!(mask_email("a b@example.com"), None);
        assert_eq!(mask_email(&format!("a@{}.com", "d".repeat(130))), None);
    }

    #[test]
    fn entitlement_and_usage_enforce_safe_ints_enums_scope_and_bounds() {
        let raw = json!({
            "workspaceId": "ws_1",
            "planTier": "plus",
            "effectivePlanTier": "plus",
            "entitlementSource": "stripe",
            "promotionalEntitlementEndsAt": null,
            "checkoutPending": false,
            "stripeCustomerId": "cus_secret"
        });
        let dto = project_entitlement("ws_1", &raw).unwrap();
        assert_eq!(dto.plan_tier, "plus");
        assert!(!serde_json::to_string(&dto).unwrap().contains("cus_secret"));
        assert_eq!(
            project_entitlement("ws_other", &raw),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            project_entitlement("ws_1", &Value::Null),
            Err(Error::Unauthorized)
        );

        for (field, bad_val) in [
            ("planTier", json!("godmode")),
            ("promotionalEntitlementEndsAt", json!(12.5)),
            (
                "promotionalEntitlementEndsAt",
                json!(9_007_199_254_740_992_u64),
            ),
        ] {
            let mut bad = raw.clone();
            bad[field] = bad_val;
            assert_eq!(project_entitlement("ws_1", &bad), Err(Error::Unconfirmed));
        }

        let mut model_usage = Map::new();
        for i in 0..40_usize {
            model_usage.insert(
                format!("m-{i:02}"),
                json!({
                    "inputTokens": i * 10,
                    "outputTokens": 5,
                    "cacheReadInputTokens": 0,
                    "costUSD": 0.1
                }),
            );
        }
        let usage = json!({
            "workspaceId": "ws_1",
            "range": "month",
            "totals": { "tokens": 500, "costUSD": 2.5, "modelUsage": model_usage },
            "byUser": [
                { "userId": "u-bob", "tokens": 400, "costUSD": 2.0, "modelUsage": {} },
                { "userId": "u-alice", "tokens": 100, "costUSD": 0.5, "modelUsage": {
                    "claude": {
                        "inputTokens": 60,
                        "outputTokens": 40,
                        "cacheReadInputTokens": 0,
                        "costUSD": 0.5
                    }
                }}
            ]
        });
        let dto = project_usage("ws_1", UsageRange::Month, "u-alice", &usage).unwrap();
        assert!(!serde_json::to_string(&dto).unwrap().contains("u-bob"));
        assert_eq!(dto.totals.models.len(), MAX_MODELS);
        assert_eq!(dto.mine.unwrap().tokens, 100);
        assert_eq!(
            project_usage("ws_2", UsageRange::Month, "u-alice", &usage),
            Err(Error::Unauthorized)
        );
        assert_eq!(
            project_usage("ws_1", UsageRange::Day, "u-alice", &usage),
            Err(Error::Unauthorized)
        );
    }

    #[tokio::test]
    async fn account_workspace_reads_require_capability_and_live_membership() {
        let (dir, source) = account_fixture();
        let window = Window::default();
        source.usage_enabled.store(false, Ordering::SeqCst);
        let usage = || Request::AccountUsage {
            workspace_id: "ws_1".to_owned(),
            range: UsageRange::Week,
        };
        assert_eq!(dir.account(&window, usage()).await, Err(Error::Unsupported));
        let entitlement = |ws: &str| Request::AccountEntitlement {
            workspace_id: ws.to_owned(),
        };
        assert_eq!(
            dir.account(&window, entitlement("other")).await,
            Err(Error::Unauthorized)
        );
        assert_eq!(source.calls.load(Ordering::SeqCst), 0);
        let plan = dir.account(&window, entitlement("ws_1")).await.unwrap();
        assert_eq!(plan["effectivePlanTier"], "plus");
        source.usage_enabled.store(true, Ordering::SeqCst);
        assert_eq!(
            dir.account(&window, usage()).await.unwrap()["range"],
            "week"
        );

        let (tx, rx) = oneshot::channel();
        *source.gate.lock() = Some(rx);
        let revoke = async {
            source.entered.notified().await;
            source.member.store(false, Ordering::SeqCst);
            tx.send(()).unwrap();
        };
        let (result, ()) = tokio::join!(dir.account(&window, usage()), revoke);
        assert_eq!(result, Err(Error::Unauthorized));
        assert_eq!(
            dir.account(&window, entitlement("ws_1")).await,
            Err(Error::Unauthorized)
        );
    }

    #[tokio::test]
    async fn window_rejects_account_switch_and_discards_in_flight_account_replies() {
        let (dir, source) = account_fixture();
        let window = Window::default();
        let alice = dir
            .account(&window, Request::AccountProfile {})
            .await
            .unwrap();
        assert_eq!(alice["email"], "a***@example.com");
        assert!(alice.get("userId").is_none());
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);

        // Switching the host account must never serve Bob on Alice's window.
        *source.login.lock() = Some(("bob", "session-bob"));
        assert_eq!(
            dir.account(&window, Request::AccountProfile {}).await,
            Err(Error::Stale)
        );
        assert_eq!(source.calls.load(Ordering::SeqCst), 1);

        // Token rotation or account switch in flight discards the reply.
        let fresh_window = Window::default();
        let (tx, rx) = oneshot::channel();
        *source.gate.lock() = Some(rx);
        let req = dir.account(
            &fresh_window,
            Request::AccountUsage {
                workspace_id: "ws_1".to_owned(),
                range: UsageRange::Month,
            },
        );
        let rotate = async {
            source.entered.notified().await;
            *source.login.lock() = Some(("bob", "session-bob-rotated"));
            tx.send(()).unwrap();
        };
        let (res, ()) = tokio::join!(req, rotate);
        assert_eq!(res, Err(Error::Stale));

        // Invalid workspace fails before binding the window or calling upstream.
        let untouched = Window::default();
        let before = source.calls.load(Ordering::SeqCst);
        assert_eq!(
            dir.account(
                &untouched,
                Request::AccountEntitlement {
                    workspace_id: "lw_local".to_owned()
                }
            )
            .await,
            Err(Error::InvalidRequest)
        );
        assert_eq!(source.calls.load(Ordering::SeqCst), before);
        assert!(untouched.login.get().is_none());
    }

    #[tokio::test]
    async fn host_organizations_session_rejects_redirects_401_null_and_oversize() {
        use crate::mock_convex_server::{MockConvexServer, MockHttpResponse};
        use lody_backend::convex_client::HostOrganizations;
        use lody_core::ServerProfile;
        use lody_ports::PortErrorKind;

        let issuer = MockConvexServer::start_sync(|req| {
            if req.method != "GET" || req.path != "/api/auth/get-session" {
                return MockHttpResponse::json(404, "Not Found", Value::Null);
            }
            match req.header("authorization") {
                Some("Bearer ok-session") => MockHttpResponse::ok_json(json!({
                    "user": { "id": "alice", "email": "alice@example.com", "emailVerified": true },
                    "session": { "userId": "alice" }
                })),
                Some("Bearer null-session") => MockHttpResponse::ok_json(Value::Null),
                Some("Bearer redirect-session") => MockHttpResponse {
                    status: 302,
                    reason: "Found",
                    body: String::new(),
                },
                Some("Bearer big-session") => MockHttpResponse::ok_json(json!({
                    "user": { "id": "alice", "name": "x".repeat(MAX_RESPONSE_BYTES + 32) }
                })),
                _ => MockHttpResponse::json(401, "Unauthorized", Value::Null),
            }
        })
        .await;
        let profile = ServerProfile::from_discovery_json(
            issuer.url(),
            &json!({
                "schemaVersion": 1,
                "instanceId": "account",
                "controlApiUrl": issuer.url(),
                "authIssuerUrl": issuer.url(),
                "capabilities": { "features": { "capabilities": ["cloudSync"] } }
            })
            .to_string(),
            Default::default(),
        )
        .unwrap();
        let orgs = HostOrganizations::new(&profile).unwrap();

        let ok = orgs
            .session("ok-session", MAX_RESPONSE_BYTES)
            .await
            .unwrap();
        assert_eq!(
            project_profile("alice", &ok).unwrap().email.as_deref(),
            Some("a***@example.com")
        );
        assert_eq!(
            orgs.session("null-session", MAX_RESPONSE_BYTES)
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Unauthorized
        );
        assert_eq!(
            orgs.session("bad-session", MAX_RESPONSE_BYTES)
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::Unauthorized
        );
        assert!(
            orgs.session("redirect-session", MAX_RESPONSE_BYTES)
                .await
                .is_err()
        );
        assert_eq!(
            orgs.session("big-session", MAX_RESPONSE_BYTES)
                .await
                .unwrap_err()
                .kind,
            PortErrorKind::InvalidInput
        );
    }
}
