//! Pure, executor-side plugin tool resolution, per-turn freezing, and call-time
//! re-verification for the trusted pilot package program.
//!
//! Package activation, storage, and action execution remain outside this module.
//! External packages are never admitted or executed here.

use alloc::{string::String, vec::Vec};
use lody_app_protocol::next::{Error, MachineId, SessionId, TurnId, WorkspaceId};

/// Upper bound on installed package descriptors evaluated for one turn.
pub const MAX_PLUGIN_PACKAGES: usize = 16;
/// Upper bound on requested/frozen tools bound to one turn.
pub const MAX_PLUGIN_TOOLS: usize = 32;
/// Upper bound in UTF-8 bytes on logical identifiers in tool authorization.
/// Matches `lody_app_service::plugin::MAX_ID_BYTES`.
pub const MAX_ID_BYTES: usize = 64;
/// Exact length in ASCII hex bytes of a lowercase SHA-256 package digest.
pub const DIGEST_HEX_BYTES: usize = 64;

/// Stable package identity declared in the host-verified manifest.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageId(pub String);

/// Monotonic per-host activation counter. A replacement always gets a new value.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct InstallGeneration(pub u64);

/// Trust classification supplied by the host verifier, never by the package.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PackageTrust {
    TrustedPilot,
    External,
}

/// Compact capability bitmask used to intersect manifest, host, and turn grants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToolAccess(u8);

impl ToolAccess {
    pub const READ: Self = Self(1 << 0);
    pub const WRITE: Self = Self(1 << 1);
    pub const IMAGE: Self = Self(1 << 2);
    const KNOWN_MASK: u8 = Self::READ.0 | Self::WRITE.0 | Self::IMAGE.0;

    pub const fn empty() -> Self {
        Self(0)
    }

    pub const fn from_bits(bits: u8) -> Option<Self> {
        if bits & !Self::KNOWN_MASK == 0 {
            Some(Self(bits))
        } else {
            None
        }
    }

    pub const fn bits(self) -> u8 {
        self.0
    }

    pub const fn is_empty(self) -> bool {
        self.0 == 0
    }

    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    pub const fn intersection(self, other: Self) -> Self {
        Self(self.0 & other.0)
    }

    pub const fn contains(self, other: Self) -> bool {
        self.0 & other.0 == other.0
    }
}

/// Exact immutable binding of one activated package revision on an executor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PackageKey {
    pub package_id: PackageId,
    pub version: String,
    pub digest: String,
    pub install_generation: InstallGeneration,
}

/// Verified execution context for one turn; caller-supplied claims are ignored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnContext {
    pub principal_id: String,
    pub workspace_id: WorkspaceId,
    pub machine_id: MachineId,
    pub session_id: SessionId,
    pub turn_id: TurnId,
    pub granted_access: ToolAccess,
}

/// Tool schema and capability requirements declared by an installed package.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolSpec {
    pub name: String,
    pub schema_version: u16,
    pub required: ToolAccess,
    pub optional: ToolAccess,
}

/// Host-verified snapshot of one installed package on the executor machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledPackage {
    pub key: PackageKey,
    pub trust: PackageTrust,
    pub active: bool,
    pub manifest_caps: ToolAccess,
    pub host_caps: ToolAccess,
    pub tools: Vec<ToolSpec>,
}

/// Caller-side tool compatibility request for the current turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolRequirement {
    pub package_id: PackageId,
    pub tool_name: String,
    pub schema_version: u16,
}

/// Why a requested tool was excluded when freezing the turn toolset.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SkipReason {
    MissingPackage,
    UntrustedPackage,
    InactivePackage,
    SchemaMismatch,
    CapabilityDenied,
    DuplicateTool,
}

/// Diagnostic record for an excluded tool (contains no secrets or payloads).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkippedTool {
    pub package_id: PackageId,
    pub tool_name: String,
    pub reason: SkipReason,
}

/// One resolved tool frozen for the lifetime of a single turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrozenTool {
    pub key: PackageKey,
    pub name: String,
    pub schema_version: u16,
    pub effective_access: ToolAccess,
}

/// Immutable per-turn toolset produced before the turn starts running.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FrozenToolset {
    context: TurnContext,
    tools: Vec<FrozenTool>,
    skipped: Vec<SkippedTool>,
}

impl FrozenToolset {
    pub fn context(&self) -> &TurnContext {
        &self.context
    }

    pub fn tools(&self) -> &[FrozenTool] {
        &self.tools
    }

    pub fn skipped(&self) -> &[SkippedTool] {
        &self.skipped
    }

    pub fn get(&self, tool_name: &str) -> Option<&FrozenTool> {
        self.tools.iter().find(|tool| tool.name == tool_name)
    }
}

/// Verified call envelope checked immediately before the host dispatches a tool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCall {
    pub caller: TurnContext,
    pub package_key: PackageKey,
    pub tool_name: String,
    pub schema_version: u16,
    pub required_access: ToolAccess,
}

/// Proof that a call matches the frozen turn toolset and live host state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthorizedCall<'a> {
    pub tool: &'a FrozenTool,
    pub access: ToolAccess,
}

fn valid_id(raw: &str) -> bool {
    !raw.is_empty()
        && raw.len() <= MAX_ID_BYTES
        && raw.trim() == raw
        && !raw.chars().any(|ch| ch.is_control() || ch.is_whitespace())
}

fn valid_access(access: ToolAccess) -> bool {
    (access.bits() & !ToolAccess::KNOWN_MASK) == 0
}

fn valid_digest(raw: &str) -> bool {
    raw.len() == DIGEST_HEX_BYTES
        && raw
            .bytes()
            .all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn validate_key(key: &PackageKey) -> Result<(), Error> {
    if !valid_id(&key.package_id.0)
        || !valid_id(&key.version)
        || !valid_digest(&key.digest)
        || key.install_generation.0 == 0
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_context(ctx: &TurnContext) -> Result<(), Error> {
    if !valid_id(&ctx.principal_id)
        || !valid_id(&ctx.workspace_id.0)
        || !valid_id(&ctx.machine_id.0)
        || !valid_id(&ctx.session_id.0)
        || !valid_id(&ctx.turn_id.0)
        || !valid_access(ctx.granted_access)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn find_unique_package<'a>(
    installed: &'a [InstalledPackage],
    package_id: &PackageId,
) -> Result<Option<&'a InstalledPackage>, Error> {
    let mut matched = None;
    for package in installed {
        if package.key.package_id == *package_id {
            if matched.is_some() {
                return Err(Error::Stale);
            }
            matched = Some(package);
        }
    }
    Ok(matched)
}

fn validate_tool_spec(spec: &ToolSpec) -> Result<(), Error> {
    if !valid_id(&spec.name)
        || spec.schema_version == 0
        || spec.required.is_empty()
        || !valid_access(spec.required)
        || !valid_access(spec.optional)
    {
        return Err(Error::InvalidRequest);
    }
    Ok(())
}

fn validate_installed_package(package: &InstalledPackage) -> Result<(), Error> {
    validate_key(&package.key)?;
    if !valid_access(package.manifest_caps)
        || !valid_access(package.host_caps)
        || package.tools.len() > MAX_PLUGIN_TOOLS
    {
        return Err(Error::InvalidRequest);
    }
    for spec in &package.tools {
        validate_tool_spec(spec)?;
    }
    Ok(())
}

fn push_skipped(skipped: &mut Vec<SkippedTool>, req: &ToolRequirement, reason: SkipReason) {
    skipped.push(SkippedTool {
        package_id: req.package_id.clone(),
        tool_name: req.tool_name.clone(),
        reason,
    });
}

/// Resolve, filter, and freeze the compatible trusted-pilot toolset for one turn.
///
/// No package code is installed, activated, or executed by this function.
pub fn freeze_turn_tools(
    context: TurnContext,
    installed: &[InstalledPackage],
    requested: &[ToolRequirement],
) -> Result<FrozenToolset, Error> {
    validate_context(&context)?;
    if installed.len() > MAX_PLUGIN_PACKAGES || requested.len() > MAX_PLUGIN_TOOLS {
        return Err(Error::InvalidRequest);
    }
    for package in installed {
        validate_installed_package(package)?;
    }

    let mut tools = Vec::new();
    let mut skipped = Vec::new();

    for req in requested {
        if !valid_id(&req.package_id.0) || !valid_id(&req.tool_name) || req.schema_version == 0 {
            return Err(Error::InvalidRequest);
        }
        if tools
            .iter()
            .any(|tool: &FrozenTool| tool.name == req.tool_name)
        {
            push_skipped(&mut skipped, req, SkipReason::DuplicateTool);
            continue;
        }
        let Some(package) = find_unique_package(installed, &req.package_id)? else {
            push_skipped(&mut skipped, req, SkipReason::MissingPackage);
            continue;
        };
        if package.trust != PackageTrust::TrustedPilot {
            push_skipped(&mut skipped, req, SkipReason::UntrustedPackage);
            continue;
        }
        if !package.active {
            push_skipped(&mut skipped, req, SkipReason::InactivePackage);
            continue;
        }
        let Some(spec) = package.tools.iter().find(|spec| spec.name == req.tool_name) else {
            push_skipped(&mut skipped, req, SkipReason::MissingPackage);
            continue;
        };
        if spec.schema_version != req.schema_version {
            push_skipped(&mut skipped, req, SkipReason::SchemaMismatch);
            continue;
        }
        let ceiling = package
            .manifest_caps
            .intersection(package.host_caps)
            .intersection(context.granted_access);
        if !ceiling.contains(spec.required) {
            push_skipped(&mut skipped, req, SkipReason::CapabilityDenied);
            continue;
        }
        let effective_access = spec.required.union(spec.optional.intersection(ceiling));
        tools.push(FrozenTool {
            key: package.key.clone(),
            name: spec.name.clone(),
            schema_version: spec.schema_version,
            effective_access,
        });
    }

    Ok(FrozenToolset {
        context,
        tools,
        skipped,
    })
}

/// Re-verify a tool call against both the frozen turn toolset and the live
/// installed package snapshot before handing control to the host executor.
///
/// Upgraded, rolled back, disabled, uninstalled, or untrusted packages fail
/// closed rather than forwarding an old turn's call to a replacement handler.
pub fn authorize_call<'a>(
    frozen: &'a FrozenToolset,
    current_installed: &[InstalledPackage],
    call: &ToolCall,
) -> Result<AuthorizedCall<'a>, Error> {
    validate_context(&call.caller)?;
    validate_key(&call.package_key)?;
    if !valid_id(&call.tool_name)
        || call.schema_version == 0
        || call.required_access.is_empty()
        || !valid_access(call.required_access)
        || current_installed.len() > MAX_PLUGIN_PACKAGES
    {
        return Err(Error::InvalidRequest);
    }

    if call.caller.principal_id != frozen.context.principal_id
        || call.caller.workspace_id != frozen.context.workspace_id
        || call.caller.machine_id != frozen.context.machine_id
        || call.caller.session_id != frozen.context.session_id
        || call.caller.turn_id != frozen.context.turn_id
    {
        return Err(Error::Unauthorized);
    }

    let tool = frozen.get(&call.tool_name).ok_or(Error::Unsupported)?;
    if call.schema_version != tool.schema_version || call.package_key != tool.key {
        return Err(Error::Stale);
    }

    let package =
        find_unique_package(current_installed, &tool.key.package_id)?.ok_or(Error::Closed)?;
    if package.trust != PackageTrust::TrustedPilot {
        return Err(Error::Unauthorized);
    }
    if !package.active {
        return Err(Error::Closed);
    }
    if package.key != tool.key {
        return Err(Error::Stale);
    }
    let spec = package
        .tools
        .iter()
        .find(|spec| spec.name == tool.name)
        .ok_or(Error::Stale)?;
    validate_tool_spec(spec)?;
    if spec.schema_version != tool.schema_version {
        return Err(Error::Stale);
    }

    let live_ceiling = package
        .manifest_caps
        .intersection(package.host_caps)
        .intersection(call.caller.granted_access);
    let effective = tool.effective_access.intersection(live_ceiling);
    let declared = spec.required.union(spec.optional);
    if !declared.contains(call.required_access) || !effective.contains(call.required_access) {
        return Err(Error::Unauthorized);
    }

    Ok(AuthorizedCall {
        tool,
        access: call.required_access,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    fn digest(ch: char) -> String {
        let mut out = String::with_capacity(DIGEST_HEX_BYTES);
        for _ in 0..DIGEST_HEX_BYTES {
            out.push(ch);
        }
        out
    }

    fn turn_ctx(granted: ToolAccess) -> TurnContext {
        TurnContext {
            principal_id: String::from("user-alice"),
            workspace_id: WorkspaceId(String::from("ws-1")),
            machine_id: MachineId(String::from("m-1")),
            session_id: SessionId(String::from("s-1")),
            turn_id: TurnId(String::from("t-1")),
            granted_access: granted,
        }
    }

    fn today_key(generation: u64, version: &str, ch: char) -> PackageKey {
        PackageKey {
            package_id: PackageId(String::from("lody.today")),
            version: String::from(version),
            digest: digest(ch),
            install_generation: InstallGeneration(generation),
        }
    }

    fn today_pkg(
        generation: u64,
        version: &str,
        schema_version: u16,
        trust: PackageTrust,
        active: bool,
        host_caps: ToolAccess,
    ) -> InstalledPackage {
        InstalledPackage {
            key: today_key(generation, version, 'a'),
            trust,
            active,
            manifest_caps: ToolAccess::READ
                .union(ToolAccess::WRITE)
                .union(ToolAccess::IMAGE),
            host_caps,
            tools: vec![
                ToolSpec {
                    name: String::from("lody_today"),
                    schema_version,
                    required: ToolAccess::READ,
                    optional: ToolAccess::IMAGE,
                },
                ToolSpec {
                    name: String::from("lody_today_edit"),
                    schema_version,
                    required: ToolAccess::WRITE,
                    optional: ToolAccess::IMAGE,
                },
            ],
        }
    }

    fn today_reqs(schema_version: u16) -> Vec<ToolRequirement> {
        vec![
            ToolRequirement {
                package_id: PackageId(String::from("lody.today")),
                tool_name: String::from("lody_today"),
                schema_version,
            },
            ToolRequirement {
                package_id: PackageId(String::from("lody.today")),
                tool_name: String::from("lody_today_edit"),
                schema_version,
            },
        ]
    }

    #[test]
    fn today_pilot_intersects_manifest_host_and_turn_capabilities() {
        let all = ToolAccess::READ
            .union(ToolAccess::WRITE)
            .union(ToolAccess::IMAGE);
        let no_image_host = ToolAccess::READ.union(ToolAccess::WRITE);
        let installed = vec![today_pkg(
            1,
            "1.0.0",
            1,
            PackageTrust::TrustedPilot,
            true,
            no_image_host,
        )];

        // Writable member gets both tools, but optional IMAGE is masked out by host_caps.
        let frozen = freeze_turn_tools(turn_ctx(all), &installed, &today_reqs(1)).unwrap();
        assert_eq!(frozen.tools().len(), 2);
        assert!(frozen.skipped().is_empty());
        assert_eq!(
            frozen.get("lody_today").unwrap().effective_access,
            ToolAccess::READ
        );
        assert_eq!(
            frozen.get("lody_today_edit").unwrap().effective_access,
            ToolAccess::WRITE
        );

        let read_call = ToolCall {
            caller: turn_ctx(all),
            package_key: today_key(1, "1.0.0", 'a'),
            tool_name: String::from("lody_today"),
            schema_version: 1,
            required_access: ToolAccess::READ,
        };
        assert_eq!(
            authorize_call(&frozen, &installed, &read_call)
                .unwrap()
                .access,
            ToolAccess::READ
        );

        // Requesting optional IMAGE denied when host lacks it (even if caller asks for it).
        let image_call = ToolCall {
            required_access: ToolAccess::READ.union(ToolAccess::IMAGE),
            ..read_call.clone()
        };
        assert_eq!(
            authorize_call(&frozen, &installed, &image_call),
            Err(Error::Unauthorized)
        );

        // Read-only collaborator receives only lody_today; edit tool is skipped cleanly.
        let readonly =
            freeze_turn_tools(turn_ctx(ToolAccess::READ), &installed, &today_reqs(1)).unwrap();
        assert_eq!(readonly.tools().len(), 1);
        assert_eq!(readonly.tools()[0].name, "lody_today");
        assert_eq!(readonly.skipped()[0].reason, SkipReason::CapabilityDenied);
    }

    #[test]
    fn rejects_external_missing_and_mismatched_versions() {
        let all = ToolAccess::READ
            .union(ToolAccess::WRITE)
            .union(ToolAccess::IMAGE);
        let reqs = today_reqs(2);

        // Missing package.
        let missing = freeze_turn_tools(turn_ctx(all), &[], &reqs).unwrap();
        assert!(missing.tools().is_empty());
        assert_eq!(missing.skipped().len(), 2);
        assert_eq!(missing.skipped()[0].reason, SkipReason::MissingPackage);

        // Different schema version (`异版`).
        let old_pkg = vec![today_pkg(
            1,
            "1.0.0",
            1,
            PackageTrust::TrustedPilot,
            true,
            all,
        )];
        let mismatched = freeze_turn_tools(turn_ctx(all), &old_pkg, &reqs).unwrap();
        assert!(mismatched.tools().is_empty());
        assert_eq!(mismatched.skipped()[0].reason, SkipReason::SchemaMismatch);

        // Untrusted external package is refused without execution.
        let external = vec![today_pkg(1, "2.0.0", 2, PackageTrust::External, true, all)];
        let blocked = freeze_turn_tools(turn_ctx(all), &external, &reqs).unwrap();
        assert!(blocked.tools().is_empty());
        assert_eq!(blocked.skipped()[0].reason, SkipReason::UntrustedPackage);

        // Inactive package contributes no tools.
        let inactive = vec![today_pkg(
            1,
            "2.0.0",
            2,
            PackageTrust::TrustedPilot,
            false,
            all,
        )];
        let disabled = freeze_turn_tools(turn_ctx(all), &inactive, &reqs).unwrap();
        assert!(disabled.tools().is_empty());
        assert_eq!(disabled.skipped()[0].reason, SkipReason::InactivePackage);
    }

    #[test]
    fn authorize_call_binds_generation_principal_session_turn_and_live_grants() {
        let all = ToolAccess::READ
            .union(ToolAccess::WRITE)
            .union(ToolAccess::IMAGE);
        let installed = vec![today_pkg(
            1,
            "1.0.0",
            1,
            PackageTrust::TrustedPilot,
            true,
            all,
        )];
        let frozen = freeze_turn_tools(
            turn_ctx(ToolAccess::READ.union(ToolAccess::WRITE)),
            &installed,
            &today_reqs(1),
        )
        .unwrap();
        let base_call = ToolCall {
            caller: turn_ctx(ToolAccess::READ.union(ToolAccess::WRITE)),
            package_key: today_key(1, "1.0.0", 'a'),
            tool_name: String::from("lody_today_edit"),
            schema_version: 1,
            required_access: ToolAccess::WRITE,
        };
        assert!(authorize_call(&frozen, &installed, &base_call).is_ok());

        // Mid-turn install generation upgrade (same version/digest) never forwards old calls.
        let upgraded = vec![today_pkg(
            2,
            "1.0.0",
            1,
            PackageTrust::TrustedPilot,
            true,
            all,
        )];
        assert_eq!(
            authorize_call(&frozen, &upgraded, &base_call),
            Err(Error::Stale)
        );

        // Mid-turn uninstall / disable / trust revocation fail closed.
        assert_eq!(authorize_call(&frozen, &[], &base_call), Err(Error::Closed));
        let disabled = vec![today_pkg(
            1,
            "1.0.0",
            1,
            PackageTrust::TrustedPilot,
            false,
            all,
        )];
        assert_eq!(
            authorize_call(&frozen, &disabled, &base_call),
            Err(Error::Closed)
        );
        let untrusted = vec![today_pkg(1, "1.0.0", 1, PackageTrust::External, true, all)];
        assert_eq!(
            authorize_call(&frozen, &untrusted, &base_call),
            Err(Error::Unauthorized)
        );

        // Different principal, workspace, machine, session, or turn all fail Unauthorized.
        for mutate in [
            |c: &mut TurnContext| c.principal_id = String::from("user-bob"),
            |c: &mut TurnContext| c.workspace_id = WorkspaceId(String::from("ws-2")),
            |c: &mut TurnContext| c.machine_id = MachineId(String::from("m-2")),
            |c: &mut TurnContext| c.session_id = SessionId(String::from("s-2")),
            |c: &mut TurnContext| c.turn_id = TurnId(String::from("t-2")),
        ] {
            let mut wrong = base_call.clone();
            mutate(&mut wrong.caller);
            assert_eq!(
                authorize_call(&frozen, &installed, &wrong),
                Err(Error::Unauthorized)
            );
        }

        // Shrinking live grant blocks WRITE immediately; widening beyond frozen fails too.
        let mut shrunk = base_call.clone();
        shrunk.caller.granted_access = ToolAccess::READ;
        assert_eq!(
            authorize_call(&frozen, &installed, &shrunk),
            Err(Error::Unauthorized)
        );
        let mut widened = base_call.clone();
        widened.caller.granted_access = all;
        widened.required_access = ToolAccess::WRITE.union(ToolAccess::IMAGE);
        assert_eq!(
            authorize_call(&frozen, &installed, &widened),
            Err(Error::Unauthorized)
        );

        // Wrong schema version or digest in call fails Stale.
        let mut wrong_schema = base_call.clone();
        wrong_schema.schema_version = 2;
        assert_eq!(
            authorize_call(&frozen, &installed, &wrong_schema),
            Err(Error::Stale)
        );
        let mut wrong_digest = base_call;
        wrong_digest.package_key.digest = digest('b');
        assert_eq!(
            authorize_call(&frozen, &installed, &wrong_digest),
            Err(Error::Stale)
        );
    }

    #[test]
    fn blocks_duplicate_tool_hijack_ambiguous_packages_and_bad_bounds() {
        let all = ToolAccess::READ.union(ToolAccess::WRITE);
        let first = today_pkg(1, "1.0.0", 1, PackageTrust::TrustedPilot, true, all);
        let mut second = first.clone();
        second.key.package_id = PackageId(String::from("lody.shadow"));
        second.key.digest = digest('b');
        let installed = vec![first.clone(), second];
        let reqs = vec![
            ToolRequirement {
                package_id: PackageId(String::from("lody.today")),
                tool_name: String::from("lody_today"),
                schema_version: 1,
            },
            ToolRequirement {
                package_id: PackageId(String::from("lody.shadow")),
                tool_name: String::from("lody_today"),
                schema_version: 1,
            },
        ];
        let frozen = freeze_turn_tools(turn_ctx(all), &installed, &reqs).unwrap();
        assert_eq!(frozen.tools().len(), 1);
        assert_eq!(frozen.tools()[0].key.package_id.0, "lody.today");
        assert_eq!(frozen.skipped()[0].reason, SkipReason::DuplicateTool);

        // Ambiguous duplicate activation for the same package_id fails closed.
        let mut dup = first.clone();
        dup.key.install_generation = InstallGeneration(2);
        assert_eq!(
            freeze_turn_tools(turn_ctx(all), &[first, dup], &today_reqs(1)),
            Err(Error::Stale)
        );

        // Invalid digest, generation 0, unknown capability bits, and oversize inputs fail cleanly.
        let mut bad_pkg = today_pkg(0, "1.0.0", 1, PackageTrust::TrustedPilot, true, all);
        assert_eq!(
            freeze_turn_tools(turn_ctx(all), &[bad_pkg.clone()], &today_reqs(1)),
            Err(Error::InvalidRequest)
        );
        bad_pkg.key.install_generation = InstallGeneration(1);
        bad_pkg.key.digest = String::from("NOT-HEX");
        assert_eq!(
            freeze_turn_tools(turn_ctx(all), &[bad_pkg], &today_reqs(1)),
            Err(Error::InvalidRequest)
        );
        assert_eq!(ToolAccess::from_bits(0b1000_0000), None);
        let too_many_reqs: Vec<ToolRequirement> = (0..=MAX_PLUGIN_TOOLS)
            .map(|_| ToolRequirement {
                package_id: PackageId(String::from("lody.today")),
                tool_name: String::from("lody_today"),
                schema_version: 1,
            })
            .collect();
        assert_eq!(
            freeze_turn_tools(turn_ctx(all), &[], &too_many_reqs),
            Err(Error::InvalidRequest)
        );

        // Identity rules match `plugin.rs`: max 64 bytes and no internal whitespace.
        let id_64 = "a".repeat(MAX_ID_BYTES);
        let id_65 = "a".repeat(MAX_ID_BYTES + 1);
        assert!(valid_id(&id_64));
        assert!(!valid_id(&id_65));
        assert!(!valid_id("lody today"));
        let mut spaced_ctx = turn_ctx(all);
        spaced_ctx.principal_id = String::from("user alice");
        assert_eq!(
            freeze_turn_tools(spaced_ctx, &[], &[]),
            Err(Error::InvalidRequest)
        );
    }
}
