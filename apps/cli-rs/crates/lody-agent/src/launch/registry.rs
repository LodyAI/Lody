use crate::launch::LaunchRequest;
use crate::launch::binary::{self, RegistryBinaryEntry};
use crate::launch::npx::{self, NPX_CACHE_MODE_ARG, NpxInstallState, NpxPackageSpec};
use lody_ports::AcpFailure;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

const REGISTRY_GENERATED_JSON: &str =
    include_str!("../../../../../../packages/shared/src/acp/registry-generated.json");

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryLocalDistribution {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryNpxDistribution {
    pub package: String,
    #[serde(default)]
    pub registry: Option<String>,
    #[serde(default)]
    pub platform_packages: BTreeMap<String, BTreeMap<String, String>>,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryUvxDistribution {
    pub package: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryAcpDistribution {
    #[serde(default)]
    pub local: Option<RegistryLocalDistribution>,
    #[serde(default)]
    pub npx: Option<RegistryNpxDistribution>,
    #[serde(default)]
    pub uvx: Option<RegistryUvxDistribution>,
    #[serde(default)]
    pub binary: Option<BTreeMap<String, RegistryBinaryEntry>>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryAcpAgent {
    pub id: String,
    pub name: String,
    pub version: String,
    pub distribution: RegistryAcpDistribution,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegistryCatalog {
    pub hardcoded_agents: Vec<RegistryAcpAgent>,
    pub remote_agents: Vec<RegistryAcpAgent>,
    pub compat_agents: Vec<RegistryAcpAgent>,
}

pub fn registry_catalog() -> &'static RegistryCatalog {
    static CATALOG: OnceLock<RegistryCatalog> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(REGISTRY_GENERATED_JSON).unwrap_or(RegistryCatalog {
            hardcoded_agents: Vec::new(),
            remote_agents: Vec::new(),
            compat_agents: Vec::new(),
        })
    })
}

pub fn all_registry_agents() -> Vec<&'static RegistryAcpAgent> {
    let cat = registry_catalog();
    cat.hardcoded_agents
        .iter()
        .chain(cat.remote_agents.iter())
        .chain(cat.compat_agents.iter())
        .collect()
}

pub fn find_registry_agent(id: &str) -> Option<&'static RegistryAcpAgent> {
    all_registry_agents().into_iter().find(|a| a.id == id)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistryLaunchKind {
    Local,
    Npx,
    Uvx,
    Binary,
    None,
}

pub fn registry_launch_kind(dist: &RegistryAcpDistribution) -> RegistryLaunchKind {
    if dist
        .local
        .as_ref()
        .is_some_and(|l| !l.command.trim().is_empty())
    {
        return RegistryLaunchKind::Local;
    }
    if dist
        .npx
        .as_ref()
        .is_some_and(|n| !n.package.trim().is_empty())
    {
        return RegistryLaunchKind::Npx;
    }
    if dist
        .uvx
        .as_ref()
        .is_some_and(|u| !u.package.trim().is_empty())
    {
        return RegistryLaunchKind::Uvx;
    }
    if dist.binary.as_ref().is_some_and(|b| !b.is_empty()) {
        return RegistryLaunchKind::Binary;
    }
    RegistryLaunchKind::None
}

fn host_node_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "win32",
        other => other,
    }
}

fn host_node_arch() -> &'static str {
    match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    }
}

pub fn resolve_registry_npx_package(
    dist: &RegistryNpxDistribution,
    platform: &str,
    arch: &str,
) -> String {
    dist.platform_packages
        .get(platform)
        .and_then(|arches| arches.get(arch))
        .cloned()
        .unwrap_or_else(|| dist.package.clone())
}

#[derive(Debug, Clone)]
pub struct ResolvedRegistryRaw {
    pub command: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub source_version: String,
    pub is_npx: bool,
    pub is_cold_npx: bool,
    pub npx_package_spec: Option<NpxPackageSpec>,
}

pub(crate) fn resolve_registry(
    req: &LaunchRequest<'_>,
    data_dir: &Path,
) -> Result<ResolvedRegistryRaw, AcpFailure> {
    let agent =
        find_registry_agent(&req.config.agent_type).ok_or_else(|| AcpFailure::LaunchConfig {
            agent_type: req.config.agent_type.clone(),
            detail: format!("Unknown registry ACP agent '{}'", req.config.agent_type),
        })?;
    let source_version = format!("{}@{}", agent.id, agent.version);
    let kind = registry_launch_kind(&agent.distribution);

    match kind {
        RegistryLaunchKind::Local => {
            let local =
                agent
                    .distribution
                    .local
                    .as_ref()
                    .ok_or_else(|| AcpFailure::LaunchConfig {
                        agent_type: agent.id.clone(),
                        detail: "missing local distribution".to_string(),
                    })?;
            let mut args = local.args.clone();
            args.extend(req.extra_args.iter().cloned());
            Ok(ResolvedRegistryRaw {
                command: PathBuf::from(&local.command),
                args,
                env: local.env.clone(),
                source_version,
                is_npx: false,
                is_cold_npx: false,
                npx_package_spec: None,
            })
        }
        RegistryLaunchKind::Npx => {
            let npx_dist =
                agent
                    .distribution
                    .npx
                    .as_ref()
                    .ok_or_else(|| AcpFailure::LaunchConfig {
                        agent_type: agent.id.clone(),
                        detail: "missing npx distribution".to_string(),
                    })?;
            let pkg_spec =
                resolve_registry_npx_package(npx_dist, host_node_platform(), host_node_arch());
            let mut args = Vec::new();
            if let Some(reg) = npx_dist.registry.as_deref().filter(|s| !s.is_empty()) {
                args.push(format!("--registry={reg}"));
            }
            args.push(NPX_CACHE_MODE_ARG.to_string());
            args.push("-y".to_string());
            args.push(pkg_spec.clone());
            args.extend(npx_dist.args.iter().cloned());
            args.extend(req.extra_args.iter().cloned());

            let parsed_spec = npx::parse_npx_package_spec(&pkg_spec);
            let roots = npx::get_npx_cache_roots(req.base_env, data_dir);
            let is_cold_npx = parsed_spec.as_ref().is_some_and(|spec| {
                !matches!(
                    npx::inspect_npx_install_state(&spec.name, &spec.version, &roots),
                    NpxInstallState::Ready { .. }
                )
            });

            Ok(ResolvedRegistryRaw {
                command: PathBuf::from("npx"),
                args,
                env: npx_dist.env.clone(),
                source_version,
                is_npx: true,
                is_cold_npx,
                npx_package_spec: parsed_spec,
            })
        }
        RegistryLaunchKind::Uvx => {
            let uvx_dist =
                agent
                    .distribution
                    .uvx
                    .as_ref()
                    .ok_or_else(|| AcpFailure::LaunchConfig {
                        agent_type: agent.id.clone(),
                        detail: "missing uvx distribution".to_string(),
                    })?;
            let mut args = vec![uvx_dist.package.clone()];
            args.extend(uvx_dist.args.iter().cloned());
            args.extend(req.extra_args.iter().cloned());
            Ok(ResolvedRegistryRaw {
                command: PathBuf::from("uvx"),
                args,
                env: uvx_dist.env.clone(),
                source_version,
                is_npx: false,
                is_cold_npx: false,
                npx_package_spec: None,
            })
        }
        RegistryLaunchKind::Binary => {
            let bin_map =
                agent
                    .distribution
                    .binary
                    .as_ref()
                    .ok_or_else(|| AcpFailure::LaunchConfig {
                        agent_type: agent.id.clone(),
                        detail: "missing binary distribution".to_string(),
                    })?;
            let bin_launch = binary::ensure_registry_binary(
                &agent.id,
                &agent.version,
                bin_map,
                data_dir,
                req.proxy_url,
                Some(&req.binary_in_flight),
                req.binary_downloader,
            )?;
            let mut args = bin_launch.args;
            args.extend(req.extra_args.iter().cloned());
            Ok(ResolvedRegistryRaw {
                command: bin_launch.command,
                args,
                env: bin_launch.env,
                source_version,
                is_npx: false,
                is_cold_npx: false,
                npx_package_spec: None,
            })
        }
        RegistryLaunchKind::None => Err(AcpFailure::LaunchConfig {
            agent_type: agent.id.clone(),
            detail: format!("Registry ACP '{}' has no supported launcher", agent.id),
        }),
    }
}
