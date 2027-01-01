#![forbid(unsafe_code)]

use async_trait::async_trait;
use lody_ports::{PortError, PortResult};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::Arc;
use zeroize::Zeroizing;

/// Protocol spoken by a custom provider endpoint hosted in Sorbet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SorbetCustomProviderProtocol {
    /// Anthropic Messages API protocol (`anthropic-messages`).
    AnthropicMessages,
    /// OpenAI Responses API protocol (`openai-responses`).
    OpenaiResponses,
    /// OpenAI Chat Completions API protocol (`openai-completions`).
    OpenaiCompletions,
}

/// Model descriptor registered under a custom Sorbet provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetCustomProviderModel {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Authentication mode for a custom or local provider endpoint in Sorbet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SorbetCustomProviderAuthMode {
    /// API key required before models are available.
    ApiKey,
    /// Works without a key; an optional API key may still be added.
    Optional,
    /// Keyless local endpoint; no API key login advertised.
    None,
}

/// Grouping kind for a stored Sorbet endpoint definition.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SorbetCustomProviderKind {
    Custom,
    Local,
}

/// Input payload for creating a custom provider in Sorbet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetCustomProviderInput {
    pub name: String,
    pub protocol: SorbetCustomProviderProtocol,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_mode: Option<SorbetCustomProviderAuthMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<SorbetCustomProviderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    pub models: Vec<SorbetCustomProviderModel>,
}

/// Editable fields when updating an existing Sorbet custom provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetCustomProviderEdit {
    pub name: String,
    pub protocol: SorbetCustomProviderProtocol,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_mode: Option<SorbetCustomProviderAuthMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<SorbetCustomProviderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
}

/// Stored custom provider definition returned by Sorbet and store mirrors.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetCustomProvider {
    pub id: String,
    pub name: String,
    pub protocol: SorbetCustomProviderProtocol,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_mode: Option<SorbetCustomProviderAuthMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<SorbetCustomProviderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,
    pub models: Vec<SorbetCustomProviderModel>,
}

/// Input payload for creating a derived official provider account in Sorbet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetProviderAccountInput {
    pub base_provider_id: String,
    pub name: String,
}

/// Editable fields when renaming an existing derived official provider account in Sorbet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetProviderAccountEdit {
    pub name: String,
}

/// Stored derived official provider account returned by Sorbet and store mirrors.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetProviderAccount {
    pub id: String,
    pub base_provider_id: String,
    pub name: String,
}

/// Persisted or native endpoint configuration for an official Sorbet provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetProviderEndpointConfig {
    pub api_type: String,
    pub base_url: String,
}

/// Configurable official provider endpoint summary returned by Sorbet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetConfigurableProvider {
    pub provider_id: String,
    pub supported: Vec<String>,
    pub required: bool,
    pub current: Option<SorbetProviderEndpointConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_configuration: Option<SorbetProviderEndpointConfig>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overridden: Option<bool>,
}

/// Protocol/baseUrl option advertised by a local gateway preset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetLocalGatewayProtocolOption {
    pub protocol: SorbetCustomProviderProtocol,
    pub base_url: String,
}

/// On-demand loopback probe outcome for one local runtime or gateway preset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetLocalGatewayProbeResult {
    pub preset_id: String,
    pub name: String,
    pub category: String,
    pub default_protocol: SorbetCustomProviderProtocol,
    pub default_base_url: String,
    pub protocol_options: Vec<SorbetLocalGatewayProtocolOption>,
    pub default_auth_mode: SorbetCustomProviderAuthMode,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub discovered_model_count: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_models: Option<Vec<String>>,
}

/// Non-secret summary of a credential stored in Sorbet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetCredentialSummary {
    pub provider_id: String,
    #[serde(rename = "type")]
    pub credential_type: String,
}

/// Authentication mechanism kind advertised by Sorbet's provider catalog.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SorbetAuthMethodType {
    /// API key authentication.
    ApiKey,
    /// OAuth browser or device flow authentication.
    Oauth,
}

/// Authentication method descriptor advertised by Sorbet.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetAuthenticationMethod {
    pub id: String,
    pub provider_id: String,
    pub provider_name: String,
    #[serde(rename = "type")]
    pub method_type: SorbetAuthMethodType,
    pub name: String,
    pub is_custom: bool,
}

/// Available model entry exposed by Sorbet's unified model catalog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetAvailableModel {
    pub selector: String,
    pub provider_id: String,
    pub model_id: String,
    pub display_name: String,
}

/// Model reference used in Sorbet host-wide session defaults.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetHostSettingsModelRef {
    pub provider_id: String,
    pub model_id: String,
}

/// Outbound network restriction mode for Sorbet-hosted sessions.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SorbetNetworkMode {
    /// Unrestricted outbound network access.
    Open,
    /// Restricted to `allowed_domains`.
    Allowlist,
}

/// Host-wide network settings for Sorbet-hosted sessions.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetHostSettingsNetwork {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mode: Option<SorbetNetworkMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allowed_domains: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_local_binding: Option<bool>,
}

/// Filesystem sandbox mode configured in Sorbet host settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SorbetSandboxMode {
    /// Read-only access to the active workspace.
    WorkspaceRead,
    /// Read/write access constrained to the active workspace.
    WorkspaceWrite,
    /// Sandbox disabled.
    Disabled,
}

/// Maximum permission mode ceiling permitted by Sorbet host settings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SorbetPermissionModeCeiling {
    /// Always ask before privileged operations.
    Ask,
    /// Allow auto-approval within policy bounds.
    Auto,
    /// Allow full-access mode.
    FullAccess,
}

/// Harness feedback opt-in toggle stored in Sorbet host settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetHarnessFeedback {
    pub enabled: bool,
}

/// Machine-wide Sorbet host settings snapshot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetHostSettings {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub locale: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_mode: Option<SorbetSandboxMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode_ceiling: Option<SorbetPermissionModeCeiling>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<SorbetHostSettingsNetwork>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<SorbetHostSettingsModelRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_reviewer: Option<SorbetHostSettingsModelRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_child_model: Option<SorbetHostSettingsModelRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness_feedback: Option<SorbetHarnessFeedback>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

/// Merge patch for [`SorbetHostSettings`].
///
/// For `locale`, `default_model`, `approval_reviewer` and `default_child_model`, `None` leaves the stored
/// value unchanged, `Some(None)` (`null` on the wire) clears the override back
/// to Sorbet's built-in fallback, and `Some(Some(ref))` sets it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetHostSettingsUpdate {
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub locale: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub default_model: Option<Option<SorbetHostSettingsModelRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_mode: Option<SorbetSandboxMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode_ceiling: Option<SorbetPermissionModeCeiling>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub network: Option<SorbetHostSettingsNetwork>,
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub approval_reviewer: Option<Option<SorbetHostSettingsModelRef>>,
    #[serde(
        default,
        deserialize_with = "deserialize_double_option",
        skip_serializing_if = "Option::is_none"
    )]
    pub default_child_model: Option<Option<SorbetHostSettingsModelRef>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub harness_feedback: Option<SorbetHarnessFeedback>,
}

/// Closed set of 10 pure machine-level plaintext Sorbet management commands.
///
/// By contract, `SorbetControlCommand` is strictly workspace-agnostic and must
/// never carry `config_id` or workspace identifiers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "method")]
pub enum SorbetControlCommand {
    /// Lists non-secret credential summaries and available authentication methods.
    #[serde(rename = "sorbet/credentials-list")]
    CredentialsList,

    /// Logs out and removes the stored credential for `provider_id`.
    #[serde(rename = "sorbet/credentials-logout", rename_all = "camelCase")]
    CredentialsLogout { provider_id: String },

    /// Lists custom providers registered in the machine's Sorbet store.
    #[serde(rename = "sorbet/providers-list")]
    ProvidersList,

    /// Creates a new custom provider in the machine's Sorbet store.
    #[serde(rename = "sorbet/providers-create", rename_all = "camelCase")]
    ProvidersCreate { provider: SorbetCustomProviderInput },

    /// Updates mutable endpoint metadata for an existing custom provider.
    #[serde(rename = "sorbet/providers-update", rename_all = "camelCase")]
    ProvidersUpdate {
        provider_id: String,
        provider: SorbetCustomProviderEdit,
    },

    /// Deletes a custom provider from the machine's Sorbet store.
    #[serde(rename = "sorbet/providers-delete", rename_all = "camelCase")]
    ProvidersDelete { provider_id: String },

    /// Lists derived official provider accounts registered in the machine's Sorbet store.
    #[serde(rename = "sorbet/provider-accounts-list")]
    ProviderAccountsList,

    /// Creates a new derived official provider account in the machine's Sorbet store.
    #[serde(rename = "sorbet/provider-accounts-create", rename_all = "camelCase")]
    ProviderAccountsCreate { account: SorbetProviderAccountInput },

    /// Updates mutable metadata for an existing derived official provider account.
    #[serde(rename = "sorbet/provider-accounts-update", rename_all = "camelCase")]
    ProviderAccountsUpdate {
        provider_id: String,
        account: SorbetProviderAccountEdit,
    },

    /// Deletes a derived official provider account from the machine's Sorbet store.
    #[serde(rename = "sorbet/provider-accounts-delete", rename_all = "camelCase")]
    ProviderAccountsDelete { provider_id: String },

    /// Refreshes provider/model discovery for one provider or all providers.
    #[serde(rename = "sorbet/providers-refresh", rename_all = "camelCase")]
    ProvidersRefresh {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_id: Option<String>,
    },

    /// Lists available models across Sorbet providers, optionally filtered by `provider_id`.
    #[serde(rename = "sorbet/models-list", rename_all = "camelCase")]
    ModelsList {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider_id: Option<String>,
    },

    /// Lists official Sorbet providers whose endpoints can be overridden.
    #[serde(rename = "sorbet/provider-endpoints-list")]
    ProviderEndpointsList,

    /// Overrides the endpoint URL for an official Sorbet provider.
    #[serde(rename = "sorbet/provider-endpoints-set", rename_all = "camelCase")]
    ProviderEndpointsSet {
        provider_id: String,
        api_type: String,
        base_url: String,
    },

    /// Resets an official Sorbet provider's endpoint back to its native default.
    #[serde(rename = "sorbet/provider-endpoints-reset", rename_all = "camelCase")]
    ProviderEndpointsReset { provider_id: String },

    /// Probes loopback runtimes and local gateways on this machine on demand.
    #[serde(rename = "sorbet/local-providers-probe")]
    LocalProvidersProbe,

    /// Reads the machine-wide Sorbet host settings.
    #[serde(rename = "sorbet/host-settings-get", rename_all = "camelCase")]
    HostSettingsGet {
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        include_harness_feedback: bool,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        include_locale: bool,
    },

    /// Applies a merge patch to the machine-wide Sorbet host settings.
    #[serde(rename = "sorbet/host-settings-update", rename_all = "camelCase")]
    HostSettingsUpdate {
        patch: SorbetHostSettingsUpdate,
        #[serde(default, skip_serializing_if = "std::ops::Not::not")]
        include_locale: bool,
    },

    /// Scans the external and Pi plugins this machine can load.
    #[serde(rename = "sorbet/plugins-scan", rename_all = "camelCase")]
    PluginsScan {
        #[serde(default, skip_serializing_if = "Option::is_none")]
        workspace: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        skip_pi_preflight: Option<bool>,
    },

    /// Reads the machine-wide plugin configuration.
    #[serde(rename = "sorbet/plugins-config-get")]
    PluginsConfigGet,

    /// Merges `patch` into the machine-wide plugin configuration. Sorbet owns its schema.
    #[serde(rename = "sorbet/plugins-config-update")]
    PluginsConfigUpdate { patch: Value },

    /// Changes one plugin entry, machine-wide or for one workspace directory.
    #[serde(rename = "sorbet/plugins-entry-configure")]
    PluginsEntryConfigure {
        #[serde(flatten)]
        entry: serde_json::Map<String, Value>,
    },
}

/// Typed result corresponding to each [`SorbetControlCommand`] variant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum SorbetControlResult {
    /// Result for [`SorbetControlCommand::CredentialsList`].
    #[serde(rename = "sorbet/credentials-list", rename_all = "camelCase")]
    CredentialsList {
        credentials: Vec<SorbetCredentialSummary>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        authentication_methods: Option<Vec<SorbetAuthenticationMethod>>,
    },

    /// Result for [`SorbetControlCommand::CredentialsLogout`].
    #[serde(rename = "sorbet/credentials-logout")]
    CredentialsLogout,

    /// Result for [`SorbetControlCommand::ProvidersList`].
    #[serde(rename = "sorbet/providers-list", rename_all = "camelCase")]
    ProvidersList {
        providers: Vec<SorbetCustomProvider>,
    },

    /// Result for [`SorbetControlCommand::ProvidersCreate`].
    #[serde(rename = "sorbet/providers-create", rename_all = "camelCase")]
    ProvidersCreate { provider: SorbetCustomProvider },

    /// Result for [`SorbetControlCommand::ProvidersUpdate`].
    #[serde(rename = "sorbet/providers-update", rename_all = "camelCase")]
    ProvidersUpdate { provider: SorbetCustomProvider },

    /// Result for [`SorbetControlCommand::ProvidersDelete`].
    #[serde(rename = "sorbet/providers-delete")]
    ProvidersDelete,

    /// Result for [`SorbetControlCommand::ProviderAccountsList`].
    #[serde(rename = "sorbet/provider-accounts-list", rename_all = "camelCase")]
    ProviderAccountsList {
        accounts: Vec<SorbetProviderAccount>,
    },

    /// Result for [`SorbetControlCommand::ProviderAccountsCreate`].
    #[serde(rename = "sorbet/provider-accounts-create", rename_all = "camelCase")]
    ProviderAccountsCreate { account: SorbetProviderAccount },

    /// Result for [`SorbetControlCommand::ProviderAccountsUpdate`].
    #[serde(rename = "sorbet/provider-accounts-update", rename_all = "camelCase")]
    ProviderAccountsUpdate { account: SorbetProviderAccount },

    /// Result for [`SorbetControlCommand::ProviderAccountsDelete`].
    #[serde(rename = "sorbet/provider-accounts-delete")]
    ProviderAccountsDelete,

    /// Result for [`SorbetControlCommand::ProvidersRefresh`].
    #[serde(rename = "sorbet/providers-refresh")]
    ProvidersRefresh,

    /// Result for [`SorbetControlCommand::ModelsList`].
    #[serde(rename = "sorbet/models-list", rename_all = "camelCase")]
    ModelsList { models: Vec<SorbetAvailableModel> },

    /// Result for [`SorbetControlCommand::ProviderEndpointsList`].
    #[serde(rename = "sorbet/provider-endpoints-list", rename_all = "camelCase")]
    ProviderEndpointsList {
        endpoints: Vec<SorbetConfigurableProvider>,
    },

    /// Result for [`SorbetControlCommand::ProviderEndpointsSet`].
    #[serde(rename = "sorbet/provider-endpoints-set")]
    ProviderEndpointsSet,

    /// Result for [`SorbetControlCommand::ProviderEndpointsReset`].
    #[serde(rename = "sorbet/provider-endpoints-reset")]
    ProviderEndpointsReset,

    /// Result for [`SorbetControlCommand::LocalProvidersProbe`].
    #[serde(rename = "sorbet/local-providers-probe", rename_all = "camelCase")]
    LocalProvidersProbe {
        results: Vec<SorbetLocalGatewayProbeResult>,
    },

    /// Result for [`SorbetControlCommand::HostSettingsGet`].
    #[serde(rename = "sorbet/host-settings-get", rename_all = "camelCase")]
    HostSettingsGet { settings: SorbetHostSettings },

    /// Result for [`SorbetControlCommand::HostSettingsUpdate`].
    #[serde(rename = "sorbet/host-settings-update", rename_all = "camelCase")]
    HostSettingsUpdate { settings: SorbetHostSettings },

    /// Result for [`SorbetControlCommand::PluginsScan`].
    #[serde(rename = "sorbet/plugins-scan")]
    PluginsScan { scan: Value },

    /// Result for [`SorbetControlCommand::PluginsConfigGet`].
    #[serde(rename = "sorbet/plugins-config-get")]
    PluginsConfigGet { config: Value },

    /// Result for [`SorbetControlCommand::PluginsConfigUpdate`].
    #[serde(rename = "sorbet/plugins-config-update")]
    PluginsConfigUpdate { config: Value },

    /// Result for [`SorbetControlCommand::PluginsEntryConfigure`].
    #[serde(rename = "sorbet/plugins-entry-configure")]
    PluginsEntryConfigure { config: Value },
}

/// Non-secret machine-level snapshot of Sorbet's store for Flock mirroring.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SorbetStoreMirror {
    #[serde(default)]
    pub credentials: Vec<SorbetCredentialSummary>,
    #[serde(default)]
    pub providers: Vec<SorbetCustomProvider>,
    #[serde(default)]
    pub models: Vec<SorbetAvailableModel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accounts: Option<Vec<SorbetProviderAccount>>,
}

/// Observer notified when the machine's [`SorbetStoreMirror`] snapshot changes.
pub trait StoreMirrorSink: Send + Sync {
    /// Delivers the updated machine-wide [`SorbetStoreMirror`] snapshot.
    fn on_store_mirror_changed(&self, mirror: SorbetStoreMirror);
}

/// RAII handle representing an active [`StoreMirrorSink`] subscription.
///
/// Dropping the handle cancels the underlying subscription when a cancellation
/// callback was registered.
pub struct StoreMirrorSubscription {
    on_drop: Option<Box<dyn FnOnce() + Send + Sync>>,
}

impl std::fmt::Debug for StoreMirrorSubscription {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StoreMirrorSubscription")
            .field("active", &self.on_drop.is_some())
            .finish()
    }
}

impl StoreMirrorSubscription {
    /// Creates an inert subscription handle that performs no work on drop.
    pub fn noop() -> Self {
        Self { on_drop: None }
    }

    /// Creates a subscription handle that invokes `unsubscribe` on drop.
    pub fn from_unsubscribe(unsubscribe: impl FnOnce() + Send + Sync + 'static) -> Self {
        Self {
            on_drop: Some(Box::new(unsubscribe)),
        }
    }
}

impl Drop for StoreMirrorSubscription {
    fn drop(&mut self) {
        if let Some(cancel) = self.on_drop.take() {
            cancel();
        }
    }
}

/// Machine-level Sorbet control and store-mirror port.
///
/// Accepts strictly machine-wide plaintext commands (`SorbetControlCommand`)
/// with zero `config_id`, workspace, Loro, or E2EE coupling.
#[async_trait]
pub trait SorbetControlPort: Send + Sync {
    /// Executes one of the 10 closed machine-level Sorbet control commands.
    async fn execute(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult>;

    /// Executes one of the 10 closed machine-level Sorbet control commands together with
    /// caller-unsealed plaintext credential values (keyed by field name, e.g. `"apiKey"`),
    /// maintaining zero `config_id` and zero E2EE coupling.
    async fn execute_with_secrets(
        &self,
        command: SorbetControlCommand,
        _secrets: BTreeMap<String, Zeroizing<String>>,
    ) -> PortResult<SorbetControlResult> {
        self.execute(command).await
    }

    /// Reads the current machine-wide [`SorbetStoreMirror`] snapshot.
    ///
    /// Returns `Ok(None)` when Sorbet has never been initialized on this machine
    /// so an uninitialized host does not fabricate an empty store mirror.
    async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>>;

    /// Registers `sink` to receive the current [`SorbetStoreMirror`] in the background and
    /// every later update until the
    /// returned [`StoreMirrorSubscription`] guard is dropped.
    async fn subscribe_store_mirror(
        &self,
        sink: Arc<dyn StoreMirrorSink>,
    ) -> PortResult<StoreMirrorSubscription>;
}

/// Stub [`SorbetControlPort`] returning explicit `CapabilityUnavailable` errors
/// when Sorbet control is not wired on the host.
#[derive(Debug, Default)]
pub struct UnavailableSorbetControl;

#[async_trait]
impl SorbetControlPort for UnavailableSorbetControl {
    async fn execute(&self, _command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
        Err(PortError::capability_unavailable("sorbetControl"))
    }

    async fn execute_with_secrets(
        &self,
        _command: SorbetControlCommand,
        _secrets: BTreeMap<String, Zeroizing<String>>,
    ) -> PortResult<SorbetControlResult> {
        Err(PortError::capability_unavailable("sorbetControl"))
    }

    async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
        Err(PortError::capability_unavailable("sorbetControl"))
    }

    async fn subscribe_store_mirror(
        &self,
        _sink: Arc<dyn StoreMirrorSink>,
    ) -> PortResult<StoreMirrorSubscription> {
        Err(PortError::capability_unavailable("sorbetControl"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use lody_ports::PortErrorKind;
    use parking_lot::Mutex;

    struct RecordingMirrorSink {
        snapshots: Mutex<Vec<SorbetStoreMirror>>,
    }

    impl StoreMirrorSink for RecordingMirrorSink {
        fn on_store_mirror_changed(&self, mirror: SorbetStoreMirror) {
            self.snapshots.lock().push(mirror);
        }
    }

    struct StubSorbetControl {
        mirror: Mutex<Option<SorbetStoreMirror>>,
        sinks: Mutex<Vec<Arc<dyn StoreMirrorSink>>>,
        received_secrets: Mutex<Vec<BTreeMap<String, String>>>,
    }

    #[async_trait]
    impl SorbetControlPort for StubSorbetControl {
        async fn execute(&self, command: SorbetControlCommand) -> PortResult<SorbetControlResult> {
            self.execute_with_secrets(command, BTreeMap::new()).await
        }

        async fn execute_with_secrets(
            &self,
            command: SorbetControlCommand,
            secrets: BTreeMap<String, Zeroizing<String>>,
        ) -> PortResult<SorbetControlResult> {
            if !secrets.is_empty() {
                self.received_secrets.lock().push(
                    secrets
                        .iter()
                        .map(|(k, v)| (k.clone(), v.as_str().to_string()))
                        .collect(),
                );
            }
            match command {
                SorbetControlCommand::CredentialsList => Ok(SorbetControlResult::CredentialsList {
                    credentials: Vec::new(),
                    authentication_methods: Some(Vec::new()),
                }),
                SorbetControlCommand::CredentialsLogout { .. } => {
                    Ok(SorbetControlResult::CredentialsLogout)
                }
                SorbetControlCommand::ProvidersList => Ok(SorbetControlResult::ProvidersList {
                    providers: Vec::new(),
                }),
                SorbetControlCommand::ProvidersCreate { provider } => {
                    let created = SorbetCustomProvider {
                        id: "custom-1".to_string(),
                        name: provider.name,
                        protocol: provider.protocol,
                        base_url: provider.base_url,
                        auth_mode: provider.auth_mode,
                        kind: provider.kind,
                        preset_id: provider.preset_id,
                        models: provider.models,
                    };
                    let snapshot = SorbetStoreMirror {
                        credentials: Vec::new(),
                        providers: vec![created.clone()],
                        models: Vec::new(),
                        accounts: None,
                    };
                    *self.mirror.lock() = Some(snapshot.clone());
                    for sink in self.sinks.lock().iter() {
                        sink.on_store_mirror_changed(snapshot.clone());
                    }
                    Ok(SorbetControlResult::ProvidersCreate { provider: created })
                }
                SorbetControlCommand::ProvidersUpdate {
                    provider_id,
                    provider,
                } => Ok(SorbetControlResult::ProvidersUpdate {
                    provider: SorbetCustomProvider {
                        id: provider_id,
                        name: provider.name,
                        protocol: provider.protocol,
                        base_url: provider.base_url,
                        auth_mode: provider.auth_mode,
                        kind: provider.kind,
                        preset_id: provider.preset_id,
                        models: Vec::new(),
                    },
                }),
                SorbetControlCommand::ProvidersDelete { .. } => {
                    Ok(SorbetControlResult::ProvidersDelete)
                }
                SorbetControlCommand::ProviderAccountsList => {
                    Ok(SorbetControlResult::ProviderAccountsList {
                        accounts: Vec::new(),
                    })
                }
                SorbetControlCommand::ProviderAccountsCreate { account } => {
                    Ok(SorbetControlResult::ProviderAccountsCreate {
                        account: SorbetProviderAccount {
                            id: format!(
                                "{}--00000000-0000-4000-8000-000000000001",
                                account.base_provider_id
                            ),
                            base_provider_id: account.base_provider_id,
                            name: account.name,
                        },
                    })
                }
                SorbetControlCommand::ProviderAccountsUpdate {
                    provider_id,
                    account,
                } => Ok(SorbetControlResult::ProviderAccountsUpdate {
                    account: SorbetProviderAccount {
                        id: provider_id,
                        base_provider_id: "openai-codex".to_string(),
                        name: account.name,
                    },
                }),
                SorbetControlCommand::ProviderAccountsDelete { .. } => {
                    Ok(SorbetControlResult::ProviderAccountsDelete)
                }
                SorbetControlCommand::ProvidersRefresh { .. } => {
                    Ok(SorbetControlResult::ProvidersRefresh)
                }
                SorbetControlCommand::ModelsList { .. } => {
                    Ok(SorbetControlResult::ModelsList { models: Vec::new() })
                }
                SorbetControlCommand::ProviderEndpointsList => {
                    Ok(SorbetControlResult::ProviderEndpointsList {
                        endpoints: Vec::new(),
                    })
                }
                SorbetControlCommand::ProviderEndpointsSet { .. } => {
                    Ok(SorbetControlResult::ProviderEndpointsSet)
                }
                SorbetControlCommand::ProviderEndpointsReset { .. } => {
                    Ok(SorbetControlResult::ProviderEndpointsReset)
                }
                SorbetControlCommand::LocalProvidersProbe => {
                    Ok(SorbetControlResult::LocalProvidersProbe {
                        results: Vec::new(),
                    })
                }
                SorbetControlCommand::HostSettingsGet { .. } => {
                    Ok(SorbetControlResult::HostSettingsGet {
                        settings: SorbetHostSettings::default(),
                    })
                }
                SorbetControlCommand::HostSettingsUpdate { patch, .. } => {
                    let settings = SorbetHostSettings {
                        sandbox_mode: patch.sandbox_mode,
                        permission_mode_ceiling: patch.permission_mode_ceiling,
                        network: patch.network,
                        approval_reviewer: patch.approval_reviewer.flatten(),
                        default_child_model: patch.default_child_model.flatten(),
                        harness_feedback: patch.harness_feedback,
                        ..SorbetHostSettings::default()
                    };
                    Ok(SorbetControlResult::HostSettingsUpdate { settings })
                }
                SorbetControlCommand::PluginsScan { .. } => {
                    Ok(SorbetControlResult::PluginsScan { scan: Value::Null })
                }
                SorbetControlCommand::PluginsConfigGet => {
                    Ok(SorbetControlResult::PluginsConfigGet {
                        config: Value::Null,
                    })
                }
                SorbetControlCommand::PluginsConfigUpdate { patch } => {
                    Ok(SorbetControlResult::PluginsConfigUpdate { config: patch })
                }
                SorbetControlCommand::PluginsEntryConfigure { entry } => {
                    Ok(SorbetControlResult::PluginsEntryConfigure {
                        config: Value::Object(entry),
                    })
                }
            }
        }

        async fn read_store_mirror(&self) -> PortResult<Option<SorbetStoreMirror>> {
            Ok(self.mirror.lock().clone())
        }

        async fn subscribe_store_mirror(
            &self,
            sink: Arc<dyn StoreMirrorSink>,
        ) -> PortResult<StoreMirrorSubscription> {
            self.sinks.lock().push(sink);
            Ok(StoreMirrorSubscription::noop())
        }
    }

    #[test]
    fn sorbet_control_commands_roundtrip_without_config_id() {
        let commands = vec![
            SorbetControlCommand::CredentialsList,
            SorbetControlCommand::CredentialsLogout {
                provider_id: "anthropic".to_string(),
            },
            SorbetControlCommand::ProvidersList,
            SorbetControlCommand::ProvidersCreate {
                provider: SorbetCustomProviderInput {
                    name: "Local Proxy".to_string(),
                    protocol: SorbetCustomProviderProtocol::OpenaiResponses,
                    base_url: "http://127.0.0.1:4000/v1".to_string(),
                    auth_mode: Some(SorbetCustomProviderAuthMode::Optional),
                    kind: Some(SorbetCustomProviderKind::Local),
                    preset_id: Some("litellm".to_string()),
                    models: vec![SorbetCustomProviderModel {
                        id: "gpt-5".to_string(),
                        name: Some("GPT-5".to_string()),
                    }],
                },
            },
            SorbetControlCommand::ProvidersUpdate {
                provider_id: "custom-1".to_string(),
                provider: SorbetCustomProviderEdit {
                    name: "Updated Proxy".to_string(),
                    protocol: SorbetCustomProviderProtocol::AnthropicMessages,
                    base_url: "http://127.0.0.1:4001".to_string(),
                    auth_mode: None,
                    kind: None,
                    preset_id: None,
                },
            },
            SorbetControlCommand::ProvidersDelete {
                provider_id: "custom-1".to_string(),
            },
            SorbetControlCommand::ProviderAccountsList,
            SorbetControlCommand::ProviderAccountsCreate {
                account: SorbetProviderAccountInput {
                    base_provider_id: "openai-codex".to_string(),
                    name: "OpenAI Codex · Work".to_string(),
                },
            },
            SorbetControlCommand::ProviderAccountsUpdate {
                provider_id: "openai-codex--00000000-0000-4000-8000-000000000001".to_string(),
                account: SorbetProviderAccountEdit {
                    name: "OpenAI Codex · Enterprise".to_string(),
                },
            },
            SorbetControlCommand::ProviderAccountsDelete {
                provider_id: "openai-codex--00000000-0000-4000-8000-000000000001".to_string(),
            },
            SorbetControlCommand::ProvidersRefresh {
                provider_id: Some("custom-1".to_string()),
            },
            SorbetControlCommand::ModelsList { provider_id: None },
            SorbetControlCommand::ProviderEndpointsList,
            SorbetControlCommand::ProviderEndpointsSet {
                provider_id: "anthropic".to_string(),
                api_type: "anthropic".to_string(),
                base_url: "http://127.0.0.1:3425".to_string(),
            },
            SorbetControlCommand::ProviderEndpointsReset {
                provider_id: "anthropic".to_string(),
            },
            SorbetControlCommand::LocalProvidersProbe,
            SorbetControlCommand::HostSettingsGet {
                include_harness_feedback: true,
                include_locale: true,
            },
            SorbetControlCommand::HostSettingsUpdate {
                patch: SorbetHostSettingsUpdate {
                    sandbox_mode: Some(SorbetSandboxMode::WorkspaceWrite),
                    permission_mode_ceiling: Some(SorbetPermissionModeCeiling::Auto),
                    network: Some(SorbetHostSettingsNetwork {
                        mode: Some(SorbetNetworkMode::Allowlist),
                        allowed_domains: Some(vec!["api.anthropic.com".to_string()]),
                        allow_local_binding: Some(false),
                    }),
                    approval_reviewer: Some(None),
                    default_child_model: Some(Some(SorbetHostSettingsModelRef {
                        provider_id: "openai".to_string(),
                        model_id: "gpt-5-mini".to_string(),
                    })),
                    harness_feedback: Some(SorbetHarnessFeedback { enabled: false }),
                    locale: Some(None),
                    default_model: None,
                },
                include_locale: true,
            },
            SorbetControlCommand::PluginsScan {
                workspace: Some("/work".to_string()),
                skip_pi_preflight: Some(true),
            },
            SorbetControlCommand::PluginsConfigGet,
            SorbetControlCommand::PluginsConfigUpdate {
                patch: serde_json::json!({ "discovery": { "piUser": true } }),
            },
            SorbetControlCommand::PluginsEntryConfigure {
                entry: serde_json::Map::from_iter([
                    ("entryId".to_string(), Value::from("directory:lint")),
                    ("enabled".to_string(), Value::Null),
                ]),
            },
        ];

        assert_eq!(commands.len(), 22);
        for cmd in commands {
            let raw = serde_json::to_string(&cmd).expect("serialize command");
            assert!(
                !raw.contains("configId") && !raw.contains("config_id"),
                "SorbetControlCommand must never carry config_id: {raw}"
            );
            let parsed: SorbetControlCommand =
                serde_json::from_str(&raw).expect("deserialize command");
            assert_eq!(parsed, cmd);
        }

        // Verify 3-state distinction: omitted vs null vs object on HostSettingsUpdate.
        let omitted: SorbetHostSettingsUpdate =
            serde_json::from_str(r"{}").expect("deserialize empty patch");
        assert_eq!(omitted.approval_reviewer, None);
        let cleared: SorbetHostSettingsUpdate =
            serde_json::from_str(r#"{"approvalReviewer":null}"#).expect("deserialize null patch");
        assert_eq!(cleared.approval_reviewer, Some(None));
    }

    #[tokio::test]
    async fn sorbet_control_port_stub_executes_and_notifies_mirror_sink() {
        let unavailable = UnavailableSorbetControl;
        let err = unavailable
            .execute(SorbetControlCommand::CredentialsList)
            .await
            .unwrap_err();
        assert_eq!(err.kind, PortErrorKind::CapabilityUnavailable);
        assert_eq!(
            unavailable.read_store_mirror().await.unwrap_err().kind,
            PortErrorKind::CapabilityUnavailable
        );

        let control = StubSorbetControl {
            mirror: Mutex::new(None),
            sinks: Mutex::new(Vec::new()),
            received_secrets: Mutex::new(Vec::new()),
        };
        assert_eq!(control.read_store_mirror().await.expect("mirror"), None);

        let sink = Arc::new(RecordingMirrorSink {
            snapshots: Mutex::new(Vec::new()),
        });
        let _sub = control
            .subscribe_store_mirror(Arc::clone(&sink) as Arc<dyn StoreMirrorSink>)
            .await
            .expect("subscribe");

        let created = control
            .execute(SorbetControlCommand::ProvidersCreate {
                provider: SorbetCustomProviderInput {
                    name: "Local".to_string(),
                    protocol: SorbetCustomProviderProtocol::OpenaiCompletions,
                    base_url: "http://127.0.0.1:8080/v1".to_string(),
                    auth_mode: Some(SorbetCustomProviderAuthMode::None),
                    kind: Some(SorbetCustomProviderKind::Local),
                    preset_id: Some("llama-cpp".to_string()),
                    models: vec![],
                },
            })
            .await
            .expect("create provider");
        assert!(matches!(
            created,
            SorbetControlResult::ProvidersCreate { .. }
        ));
        assert_eq!(sink.snapshots.lock().len(), 1);
        assert_eq!(
            control
                .read_store_mirror()
                .await
                .expect("read mirror")
                .expect("present")
                .providers
                .len(),
            1
        );
    }
}
