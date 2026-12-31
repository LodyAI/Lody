//! Only the desktop service can construct this source. Cookies, bearer tokens,
//! role replies, member lists and profile URLs never enter renderer responses.
use super::{Admission, DEADLINE, Directory, Error, Owner, Row, Session, Source, account};
use crate::{
    auth::DesktopHostCoordinator, connected_rpc::ProfileE2eeCloudRpc,
    ports::RemoteDesktopHostBridge,
};
use async_trait::async_trait;
use lody_app_protocol::HostAuthTokenParams;
use lody_backend::{
    ConvexControlBackend,
    convex_auth::{parse_jwt_sub, post_convex_rpc},
    convex_client::{HostOrganizations, build_async_http_client},
    with_convex_auth_retry,
};
use lody_client::{E2eeConvexEndpoint, e2ee_runtime::VerifiedPinProof};
use lody_core::e2ee::retained_binding::{
    RetainedModeVerdict, classify_retained_e2ee_mode, validate_workspace_id_component,
};
use lody_core::{LodyControlBackend, ServerProfile};
use lody_env::{HostEnv, InstallationPlatform};
use lody_ports::{
    ClockPort, PlatformCapability, PortError, PortErrorKind, WorkspaceId, WorkspaceSecurityMode,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};

const MAX_ROWS: usize = 4096;

struct Connected {
    coordinator: Arc<DesktopHostCoordinator>,
    host: Arc<RemoteDesktopHostBridge>,
    profile: ServerProfile,
    data_dir: PathBuf,
    origin: String,
    rpc: Arc<ProfileE2eeCloudRpc>,
    organizations: HostOrganizations,
    http: reqwest::Client,
}

impl Directory {
    /// Assembly passes the concrete backend and host-only exchange provider
    /// it just constructed. Injected backends and external bearers lack this pair.
    pub(crate) fn new(
        managed: bool,
        environment: Option<&HostEnv>,
        coordinator: Arc<DesktopHostCoordinator>,
        host: Arc<RemoteDesktopHostBridge>,
        backend: Option<&ConvexControlBackend>,
        rpc: Option<Arc<ProfileE2eeCloudRpc>>,
        clock: Arc<dyn ClockPort>,
    ) -> Option<Arc<Self>> {
        let environment = environment?;
        if !managed || environment.platform != InstallationPlatform::Cloud {
            return None;
        }
        let profile = backend?.profile();
        let rpc = rpc?;
        if !profile.supports(PlatformCapability::CloudSync) {
            return None;
        }
        let origin = profile.auth_target_origin()?;
        let issuer = profile.auth_issuer_url().ok()?;
        if issuer.to_url().ok()?.origin().ascii_serialization() != origin {
            return None;
        }
        let organizations = HostOrganizations::new(profile).ok()?;
        let http = build_async_http_client(&profile.network, Some(DEADLINE)).ok()?;
        Some(Arc::new(Self {
            server: profile.server_id.clone(),
            host: Default::default(),
            source: Arc::new(Connected {
                coordinator,
                host,
                profile: profile.clone(),
                // Match LodyClientRuntime::start for both retained identities
                // and pins. Only the official deployment uses the base directory.
                data_dir: profile.scoped_data_dir(&environment.data_dir),
                origin,
                rpc,
                organizations,
                http,
            }),
            clock,
            login: Default::default(),
        }))
    }
}

impl Connected {
    async fn organizations(&self, session: &Session) -> Result<Value, Error> {
        self.organizations
            .list(&session.token)
            .await
            .map_err(|err| match err.kind {
                PortErrorKind::Unauthorized => Error::Unauthorized,
                PortErrorKind::InvalidInput => Error::BudgetTooSmall,
                _ => Error::Unconfirmed,
            })
    }

    // Use the same exchange and retry provider as ProfileE2eeCloudRpc. The
    // host may switch accounts during an exchange. Fence both attempts to
    // the captured user before making the query. Convex validates the JWT.
    async fn query(&self, owner: &Owner, endpoint: E2eeConvexEndpoint) -> Result<Value, Error> {
        let url = self
            .profile
            .control_api_url()
            .and_then(|api| api.convex_rpc_url(endpoint.kind().as_str()))
            .map_err(|_| Error::Unconfirmed)?;
        let path = endpoint.path();
        let args = endpoint.into_args().map_err(|_| Error::Unconfirmed)?;
        let (args, url) = (&args, &url);
        with_convex_auth_retry(self.rpc.as_ref(), |bearer| async move {
            let valid =
                bearer.as_deref().and_then(parse_jwt_sub).as_deref() == Some(owner.user.0.as_str());
            if !valid || self.epoch() != Some(owner.epoch) {
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "desktop login changed",
                ));
            }
            post_convex_rpc(&self.http, url, path, args, bearer.as_deref()).await
        })
        .await
        .map_err(|_| Error::Unconfirmed)
    }

    async fn query_account(&self, owner: &Owner, path: &str, args: &Value) -> Result<Value, Error> {
        let url = self
            .profile
            .control_api_url()
            .and_then(|api| api.convex_rpc_url("query"))
            .map_err(|_| Error::Unconfirmed)?;
        let login_changed = AtomicBool::new(false);
        let (args, url, login_changed) = (args, &url, &login_changed);
        let value = with_convex_auth_retry(self.rpc.as_ref(), |bearer| async move {
            let valid =
                bearer.as_deref().and_then(parse_jwt_sub).as_deref() == Some(owner.user.0.as_str());
            if !valid || self.epoch() != Some(owner.epoch) {
                login_changed.store(true, Ordering::SeqCst);
                return Err(PortError::new(
                    PortErrorKind::Forbidden,
                    "desktop login changed",
                ));
            }
            post_convex_rpc(&self.http, url, path, args, bearer.as_deref()).await
        })
        .await
        .map_err(|err| {
            if login_changed.load(Ordering::SeqCst) {
                Error::Stale
            } else if err.kind == PortErrorKind::Unauthorized {
                Error::Unauthorized
            } else {
                Error::Unconfirmed
            }
        })?;
        if self.epoch() != Some(owner.epoch) {
            return Err(Error::Stale);
        }
        Ok(value)
    }
}

#[async_trait]
impl Source for Connected {
    fn epoch(&self) -> Option<u64> {
        self.coordinator.active_epoch()
    }

    async fn session(&self) -> Result<Session, Error> {
        let epoch = self.epoch().ok_or(Error::Closed)?;
        let reply = self
            .host
            .auth_token(HostAuthTokenParams {
                server_id: self.profile.server_id.as_str().to_owned(),
                target_origin: Some(self.origin.clone()),
                credential_kind: None,
                force_refresh: false,
            })
            .await
            .map_err(|_| Error::Unconfirmed)?;
        // The existing reverse protocol also returns an empty object on
        // an identity race. Absence alone cannot confirm sign-out.
        let token = reply.token.ok_or(Error::Unconfirmed)?;
        Session::verified(epoch, reply.user_id.unwrap_or_default(), token)
    }

    async fn catalog(&self, session: &Session) -> Result<Vec<Row>, Error> {
        let (ordinary, encrypted) = tokio::try_join!(
            self.organizations(session),
            self.query(&session.owner, E2eeConvexEndpoint::E2eeMembersWorkspaces),
        )?;
        merge(&ordinary, &encrypted)
    }

    async fn pairing_genesis(&self, session: &Session, row: &Row) -> Result<String, Error> {
        let (members, descriptor) = tokio::try_join!(
            self.query(&session.owner, E2eeConvexEndpoint::E2eeMembersWorkspaces),
            self.query(
                &session.owner,
                E2eeConvexEndpoint::E2eeWorkspacesDescribe {
                    workspace_id: row.id.0.clone(),
                }
            ),
        )?;
        pairing_genesis(row, &members, &descriptor)
    }

    async fn pairing_prompt(
        &self,
        owner: &Owner,
        params: lody_app_protocol::HostPersonalPairingParams<'_>,
    ) -> Result<lody_app_protocol::HostPersonalPairingResult, Error> {
        let payload = serde_json::to_value(params).map_err(|_| Error::Unconfirmed)?;
        let reply = self
            .coordinator
            .send_reverse_request_bound(
                lody_app_protocol::METHOD_HOST_NEXT_PERSONAL_PAIRING,
                payload,
                None,
                Some(owner.epoch),
            )
            .await
            .map_err(|_| Error::Unconfirmed)?;
        if self.epoch() != Some(owner.epoch) {
            return Err(Error::Stale);
        }
        serde_json::from_value(reply).map_err(|_| Error::InvalidRequest)
    }

    async fn check(&self, session: &Session, ws: &WorkspaceId) -> Result<Admission, Error> {
        let descriptor = self
            .query(
                &session.owner,
                E2eeConvexEndpoint::E2eeWorkspacesDescribe {
                    workspace_id: ws.0.clone(),
                },
            )
            .await?;
        if is_encrypted(ws, &descriptor)? {
            return Ok(Admission::Encrypted);
        }
        // Reuses the backend's /get-session user binding and active role
        // lookup. No role from the directory is ever used for admission.
        let role = self
            .organizations
            .role(&session.token, ws, &session.owner.user)
            .await
            .map_err(|_| Error::Unconfirmed)?;
        let admission = match role.as_deref() {
            Some("owner") => Admission::Owner,
            Some("admin" | "member" | "guest") => Admission::Member,
            // None also covers malformed replies. It is not evidence of
            // revocation. Fail closed without clearing any local data.
            None => return Ok(Admission::NoRole),
            _ => return Err(Error::Unconfirmed),
        };
        let (dir, account, id) = (
            self.data_dir.clone(),
            session.owner.user.0.clone(),
            ws.0.clone(),
        );
        tokio::task::spawn_blocking(move || {
            match classify_retained_e2ee_mode(&dir, &account, &id, Some("plaintext"), None) {
                RetainedModeVerdict::NoBinding => Ok(admission),
                RetainedModeVerdict::Unreadable { .. } => Err(Error::Unconfirmed),
                _ => Ok(Admission::Encrypted),
            }
        })
        .await
        .map_err(|_| Error::Unconfirmed)?
    }

    fn account_supports(&self, capability: PlatformCapability) -> bool {
        self.profile.supports(capability)
    }

    async fn account_member(&self, session: &Session, ws: &WorkspaceId) -> Result<(), Error> {
        // Check the current session's own role. Neither the renderer nor the
        // directory can nominate a different user for the membership lookup.
        let role = self
            .organizations
            .role(&session.token, ws, &session.owner.user)
            .await
            .map_err(|err| match err.kind {
                PortErrorKind::Unauthorized => Error::Unauthorized,
                _ => Error::Unconfirmed,
            })?;
        match role.as_deref() {
            Some("owner" | "admin" | "member" | "guest") => Ok(()),
            None => Err(Error::Unauthorized),
            _ => Err(Error::Unconfirmed),
        }
    }

    async fn account_profile(&self, session: &Session) -> Result<Value, Error> {
        let raw = self
            .organizations
            .session(&session.token, account::MAX_RESPONSE_BYTES)
            .await
            .map_err(|err| match err.kind {
                PortErrorKind::Unauthorized => Error::Unauthorized,
                PortErrorKind::InvalidInput => Error::BudgetTooSmall,
                _ => Error::Unconfirmed,
            })?;
        if self.epoch() != Some(session.owner.epoch) {
            return Err(Error::Stale);
        }
        let dto = account::project_profile(&session.owner.user.0, &raw)?;
        serde_json::to_value(dto).map_err(|_| Error::Unconfirmed)
    }

    async fn account_entitlement(
        &self,
        session: &Session,
        ws: &WorkspaceId,
    ) -> Result<Value, Error> {
        let raw = self
            .query_account(
                &session.owner,
                "billing:getWorkspaceBillingEntitlement",
                &json!({ "workspaceId": ws.0 }),
            )
            .await?;
        let dto = account::project_entitlement(&ws.0, &raw)?;
        serde_json::to_value(dto).map_err(|_| Error::Unconfirmed)
    }

    async fn account_usage(
        &self,
        session: &Session,
        ws: &WorkspaceId,
        range: account::UsageRange,
    ) -> Result<Value, Error> {
        let raw = self
            .query_account(
                &session.owner,
                "usage:getWorkspaceUsageSummary",
                &json!({ "workspaceId": ws.0, "range": range.as_str() }),
            )
            .await?;
        let dto = account::project_usage(&ws.0, range, &session.owner.user.0, &raw)?;
        serde_json::to_value(dto).map_err(|_| Error::Unconfirmed)
    }
}

// The cached list is a navigation aid. Only a fresh membership row and
// the matching descriptor can supply the hint for an account pairing.
pub(super) fn pairing_genesis(
    row: &Row,
    members: &Value,
    descriptor: &Value,
) -> Result<String, Error> {
    let rows = members.as_array().ok_or(Error::Unconfirmed)?;
    if !row.encrypted || rows.len() > MAX_ROWS || !is_encrypted(&row.id, descriptor)? {
        return Err(Error::Unauthorized);
    }
    let mut matching = rows
        .iter()
        .filter(|m| m["id"].as_str() == Some(row.id.0.as_str()));
    let member = matching.next().ok_or(Error::Unauthorized)?;
    let genesis = member["genesisHash"].as_str().ok_or(Error::Unconfirmed)?;
    if matching.next().is_some()
        || member["contentMode"] != "e2ee"
        || member["name"].as_str() != Some(row.name.as_str())
        || descriptor["genesisHash"] != genesis
        || descriptor
            .get("cryptoOrgId")
            .is_some_and(|id| id != genesis)
        || genesis.len() != 64
        || !genesis
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return Err(Error::Unconfirmed);
    }
    Ok(genesis.to_owned())
}

pub(super) fn is_encrypted(ws: &WorkspaceId, descriptor: &Value) -> Result<bool, Error> {
    if descriptor["workspaceId"].as_str() != Some(ws.0.as_str())
        || descriptor["contentModeVersion"].as_f64() != Some(1.0)
    {
        return Err(Error::Unconfirmed);
    }
    match descriptor["contentMode"].as_str() {
        Some("e2ee") => Ok(true),
        Some("plaintext")
            if descriptor.get("genesisHash").is_none()
                && descriptor.get("cryptoOrgId").is_none()
                && descriptor.get("admission").is_none() =>
        {
            // Validate only. An admission probe must never create or replace a pin.
            VerifiedPinProof::from_backend_workspace_describe(
                ws.clone(),
                &WorkspaceSecurityMode::Plaintext,
                descriptor,
            )
            .map_err(|_| Error::Unconfirmed)?;
            Ok(false)
        }
        _ => Err(Error::Unconfirmed),
    }
}

pub(super) fn merge(ordinary: &Value, encrypted: &Value) -> Result<Vec<Row>, Error> {
    let mut rows = BTreeMap::new();
    let ordinary = ordinary.get("data").unwrap_or(ordinary);
    for (source, protected) in [(ordinary, false), (encrypted, true)] {
        let items = source.as_array().ok_or(Error::Unconfirmed)?;
        if items.len() > MAX_ROWS {
            return Err(Error::BudgetTooSmall);
        }
        for item in items {
            let id = item["id"].as_str().ok_or(Error::Unconfirmed)?;
            let name = item["name"].as_str().ok_or(Error::Unconfirmed)?;
            if validate_workspace_id_component(id).is_err()
                || lody_ports::names_local_workspace(id)
                || name.trim().is_empty()
                || name.len() > 512
                || name.chars().any(char::is_control)
            {
                return Err(Error::Unconfirmed);
            }
            let encrypted = protected
                || item.get("contentMode").is_some_and(|v| v != "plaintext")
                || item.get("genesisHash").is_some()
                || item.get("cryptoOrgId").is_some();
            let row = Row {
                id: WorkspaceId(id.to_owned()),
                name: name.to_owned(),
                encrypted,
            };
            // Membership hints can overlap with the organization list. Never
            // allow a second plaintext-looking row to downgrade the first.
            rows.entry(id)
                .and_modify(|old: &mut Row| old.encrypted |= encrypted)
                .or_insert(row);
            if rows.len() > MAX_ROWS {
                return Err(Error::BudgetTooSmall);
            }
        }
    }
    Ok(rows.into_values().collect())
}
