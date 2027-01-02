#![forbid(unsafe_code)]

use cargo_metadata::{CargoOpt, DependencyKind, Metadata, MetadataCommand, PackageId};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_LINES_PER_FILE: usize = 3000;
const MAX_PRODUCTION_SYSTEM_TIME_NOW: usize = 2;
const MAX_PRODUCTION_INSTANT_NOW: usize = 2;
const MAX_PRODUCTION_LET_UNDERSCORE: usize = 0;
const MAX_PRODUCTION_OK_SWALLOW: usize = 16;
const MAX_PRODUCTION_ERR_BRACE_SWALLOW: usize = 1;
const MAX_PRODUCTION_MAP_ERR_TO_STRING: usize = 2;
const MAX_PRODUCTION_UNWRAP: usize = 0;
const MAX_PRODUCTION_EXPECT: usize = 38;
const MAX_ENTRY_JSON_MACROS: usize = 233;
const MAX_RUNTIME_MESSAGE_MATCHING: usize = 0;
const MAX_DESKTOP_NEXT_ACTION_VARIANTS: usize = 1;
const MAX_APP_SERVER_NEXT_PROD_LOC: usize = 30_768;
const MAX_APP_SERVER_ROUTER_HELPERS_PROD_LOC: usize = 6_085;

const DAEMON_CRATES: [&str; 8] = [
    "lody-kernel",
    "lody-app",
    "lody-runtime",
    "lody-sqlite",
    "lody-sandbox",
    "lody-worktree",
    "lody-engine",
    "lody-entry",
];

const L3_ASSEMBLY_ROOTS: [&str; 3] = ["lody", "lody-app-server", "lody-mobile-uniffi"];
const TEST_OR_CONFORMANCE_CRATES: [&str; 3] = ["lody-conformance", "lody-sim", "lody-arch-check"];
const PORTABLE_APP_LAYERS: [&str; 2] = ["lody-client-sdk", "lody-app-service"];

#[derive(Debug, Clone)]
struct DepEdge {
    target: String,
    optional: bool,
}

#[derive(Debug, Clone, Default)]
struct DagModel {
    workspace_names: BTreeSet<String>,
    normal_deps: BTreeMap<String, Vec<DepEdge>>,
    dev_deps: BTreeMap<String, Vec<DepEdge>>,
    default_features: BTreeMap<String, Vec<String>>,
    workspace_pkg_ids: BTreeMap<String, String>,
    resolved_id_to_name: BTreeMap<String, String>,
    resolved_normal_by_id: BTreeMap<String, Vec<String>>,
}

impl DagModel {
    fn from_metadata(metadata: &Metadata) -> Self {
        let mut id_to_name: BTreeMap<&PackageId, String> = BTreeMap::new();
        let mut workspace_names = BTreeSet::new();
        let mut default_features = BTreeMap::new();
        let mut workspace_pkg_ids = BTreeMap::new();
        let mut resolved_id_to_name = BTreeMap::new();
        let workspace_members: BTreeSet<&PackageId> = metadata.workspace_members.iter().collect();

        for pkg in &metadata.packages {
            id_to_name.insert(&pkg.id, pkg.name.to_string());
            resolved_id_to_name.insert(pkg.id.repr.clone(), pkg.name.to_string());
            if workspace_members.contains(&pkg.id) {
                workspace_names.insert(pkg.name.to_string());
                workspace_pkg_ids.insert(pkg.name.to_string(), pkg.id.repr.clone());
                if let Some(defaults) = pkg.features.get("default") {
                    default_features.insert(pkg.name.to_string(), defaults.clone());
                }
            }
        }

        let mut normal_deps: BTreeMap<String, Vec<DepEdge>> = BTreeMap::new();
        let mut dev_deps: BTreeMap<String, Vec<DepEdge>> = BTreeMap::new();
        let mut resolved_normal_by_id: BTreeMap<String, Vec<String>> = BTreeMap::new();

        for pkg in &metadata.packages {
            let pkg_name = pkg.name.to_string();
            let mut optional_by_dep: BTreeMap<String, bool> = BTreeMap::new();
            for dep in &pkg.dependencies {
                match dep.kind {
                    DependencyKind::Normal => {
                        optional_by_dep
                            .entry(dep.name.clone())
                            .and_modify(|opt| *opt = *opt && dep.optional)
                            .or_insert(dep.optional);
                    }
                    DependencyKind::Development => {
                        dev_deps.entry(pkg_name.clone()).or_default().push(DepEdge {
                            target: dep.name.clone(),
                            optional: dep.optional,
                        });
                    }
                    DependencyKind::Build | DependencyKind::Unknown => {}
                }
            }

            if metadata.resolve.is_none() {
                for (target, optional) in optional_by_dep {
                    normal_deps
                        .entry(pkg_name.clone())
                        .or_default()
                        .push(DepEdge { target, optional });
                }
            }
        }

        if let Some(resolve) = &metadata.resolve {
            let mut optional_lookup: BTreeMap<(&str, &str), bool> = BTreeMap::new();
            for pkg in &metadata.packages {
                for dep in &pkg.dependencies {
                    if dep.kind == DependencyKind::Normal {
                        optional_lookup
                            .insert((pkg.name.as_str(), dep.name.as_str()), dep.optional);
                    }
                }
            }

            for node in &resolve.nodes {
                let Some(pkg_name) = id_to_name.get(&node.id) else {
                    continue;
                };
                let entry = normal_deps.entry(pkg_name.clone()).or_default();
                let id_entry = resolved_normal_by_id
                    .entry(node.id.repr.clone())
                    .or_default();
                for dep in &node.deps {
                    let is_normal = dep.dep_kinds.is_empty()
                        || dep
                            .dep_kinds
                            .iter()
                            .any(|k| k.kind == DependencyKind::Normal);
                    if !is_normal {
                        continue;
                    }
                    let Some(target_name) = id_to_name.get(&dep.pkg) else {
                        continue;
                    };
                    let optional = optional_lookup
                        .get(&(pkg_name.as_str(), target_name.as_str()))
                        .copied()
                        .unwrap_or(false);
                    entry.push(DepEdge {
                        target: target_name.clone(),
                        optional,
                    });
                    id_entry.push(dep.pkg.repr.clone());
                }
            }
        }

        Self {
            workspace_names,
            normal_deps,
            dev_deps,
            default_features,
            workspace_pkg_ids,
            resolved_id_to_name,
            resolved_normal_by_id,
        }
    }

    fn transitive_normal_closure(&self, root: &str) -> BTreeSet<String> {
        if let Some(root_id) = self.workspace_pkg_ids.get(root) {
            let mut visited_ids = BTreeSet::new();
            let mut visited_names = BTreeSet::new();
            let mut queue = VecDeque::new();

            if let Some(edges) = self.resolved_normal_by_id.get(root_id) {
                for target_id in edges {
                    if visited_ids.insert(target_id.clone()) {
                        if let Some(name) = self.resolved_id_to_name.get(target_id) {
                            visited_names.insert(name.clone());
                        }
                        queue.push_back(target_id.clone());
                    }
                }
            }

            while let Some(current_id) = queue.pop_front() {
                if let Some(edges) = self.resolved_normal_by_id.get(&current_id) {
                    for target_id in edges {
                        if visited_ids.insert(target_id.clone()) {
                            if let Some(name) = self.resolved_id_to_name.get(target_id) {
                                visited_names.insert(name.clone());
                            }
                            queue.push_back(target_id.clone());
                        }
                    }
                }
            }

            return visited_names;
        }

        let mut visited = BTreeSet::new();
        let mut queue = VecDeque::new();

        if let Some(edges) = self.normal_deps.get(root) {
            for edge in edges {
                if visited.insert(edge.target.clone()) {
                    queue.push_back(edge.target.clone());
                }
            }
        }

        while let Some(current) = queue.pop_front() {
            if let Some(edges) = self.normal_deps.get(&current) {
                for edge in edges {
                    if visited.insert(edge.target.clone()) {
                        queue.push_back(edge.target.clone());
                    }
                }
            }
        }

        visited
    }
}

#[derive(Debug, Clone)]
struct WorkspaceCrateSafety {
    name: String,
    manifest_has_forbid_unsafe: bool,
    root_source_has_forbid_unsafe: bool,
    requires_root_attribute: bool,
    win_pipe_acl_narrow_ok: bool,
}

fn allowed_internal_map() -> BTreeMap<&'static str, BTreeSet<&'static str>> {
    let mut allowed_internal: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    allowed_internal.insert("lody-kernel", BTreeSet::new());
    allowed_internal.insert("lody-ports", BTreeSet::new());
    allowed_internal.insert("lody-env", BTreeSet::new());
    allowed_internal.insert("lody-telemetry", BTreeSet::new());
    allowed_internal.insert("lody-task-scope", BTreeSet::from(["lody-telemetry"]));
    allowed_internal.insert("lody-wire", BTreeSet::from(["lody-ports"]));
    allowed_internal.insert("lody-app-protocol", BTreeSet::from(["lody-ports"]));
    for layer in PORTABLE_APP_LAYERS {
        allowed_internal.insert(layer, BTreeSet::from(["lody-app-protocol", "lody-ports"]));
    }
    allowed_internal.insert(
        "lody-mobile-projection",
        BTreeSet::from(["lody-app-protocol", "lody-ports"]),
    );
    allowed_internal.insert("lody-win-pipe-acl", BTreeSet::new());
    allowed_internal.insert(
        "lody-core",
        BTreeSet::from(["lody-ports", "lody-telemetry"]),
    );
    allowed_internal.insert(
        "lody-client",
        BTreeSet::from([
            "lody-core",
            "lody-mobile-projection",
            "lody-ports",
            "lody-task-scope",
            "lody-telemetry",
        ]),
    );
    allowed_internal.insert(
        "lody-mobile-uniffi",
        BTreeSet::from([
            "lody-app-protocol",
            "lody-app-service",
            "lody-backend",
            "lody-client",
            "lody-client-sdk",
            "lody-core",
            "lody-mobile-projection",
            "lody-ports",
            "lody-telemetry",
        ]),
    );
    allowed_internal.insert(
        "lody-sim",
        BTreeSet::from(["lody-client", "lody-core", "lody-ports", "lody-telemetry"]),
    );
    allowed_internal.insert(
        "lody-app",
        BTreeSet::from(["lody-kernel", "lody-ports", "lody-telemetry"]),
    );
    allowed_internal.insert(
        "lody-runtime",
        BTreeSet::from([
            "lody-agent",
            "lody-app",
            "lody-core",
            "lody-env",
            "lody-kernel",
            "lody-ports",
            "lody-task-scope",
            "lody-telemetry",
        ]),
    );
    allowed_internal.insert(
        "lody-entry",
        BTreeSet::from([
            "lody-app",
            "lody-ports",
            "lody-env",
            "lody-task-scope",
            "lody-telemetry",
            "lody-win-pipe-acl",
            "lody-wire",
        ]),
    );
    allowed_internal.insert(
        "lody-agent",
        BTreeSet::from([
            "lody-ports",
            "lody-task-scope",
            "lody-telemetry",
            "lody-win-pipe-acl",
        ]),
    );
    for leaf in [
        "lody-sqlite",
        "lody-sandbox",
        "lody-worktree",
        "lody-engine",
    ] {
        allowed_internal.insert(
            leaf,
            BTreeSet::from(["lody-ports", "lody-task-scope", "lody-telemetry"]),
        );
    }
    allowed_internal.insert(
        "lody-backend",
        BTreeSet::from([
            "lody-core",
            "lody-ports",
            "lody-task-scope",
            "lody-telemetry",
        ]),
    );
    allowed_internal
}

fn is_backend_crate(name: &str) -> bool {
    matches!(name, "lody-backend" | "backend-convex")
}

fn validate_architecture_dag(model: &DagModel) -> Vec<String> {
    let allowed_internal = allowed_internal_map();
    let forbidden_io_deps = BTreeSet::from([
        "tokio",
        "reqwest",
        "rusqlite",
        "axum",
        "portable-pty",
        "rquickjs",
    ]);

    let mut violations = Vec::new();

    for (pkg_name, edges) in &model.normal_deps {
        if !model.workspace_names.contains(pkg_name) && pkg_name != "lody-agent" {
            continue;
        }
        for edge in edges {
            let dep_name = edge.target.as_str();
            if is_backend_crate(dep_name) {
                let allowed_direct = L3_ASSEMBLY_ROOTS.contains(&pkg_name.as_str())
                    || TEST_OR_CONFORMANCE_CRATES.contains(&pkg_name.as_str())
                    || pkg_name == dep_name;
                if !allowed_direct {
                    violations.push(format!(
                        "rule 4 violation: {pkg_name} must never depend on {dep_name}"
                    ));
                }
                if dep_name == "lody-backend"
                    && matches!(pkg_name.as_str(), "lody" | "lody-app-server")
                    && !edge.optional
                {
                    violations.push(format!(
                        "rule 4 violation: {pkg_name} must keep lody-backend optional under connected feature"
                    ));
                }
            }

            // The portable SDK and service take only contracts as production dependencies.
            if let Some(allowed) = allowed_internal.get(pkg_name.as_str())
                && (model.workspace_names.contains(dep_name)
                    || PORTABLE_APP_LAYERS.contains(&pkg_name.as_str()))
                && !allowed.contains(dep_name)
            {
                violations.push(format!(
                    "hexagonal boundary violation: {pkg_name} -> {dep_name}"
                ));
            }

            if matches!(
                pkg_name.as_str(),
                "lody-kernel"
                    | "lody-ports"
                    | "lody-env"
                    | "lody-wire"
                    | "lody-app-protocol"
                    | "lody-mobile-projection"
            ) && (forbidden_io_deps.contains(dep_name)
                || matches!(dep_name, "native-tls" | "openssl-sys"))
            {
                violations.push(format!(
                    "purity violation: {pkg_name} must not depend on IO/async crate {dep_name}"
                ));
            }
        }
    }

    for (pkg_name, edges) in &model.dev_deps {
        if !model.workspace_names.contains(pkg_name) {
            continue;
        }
        for edge in edges {
            let dep_name = edge.target.as_str();
            if is_backend_crate(dep_name)
                && !L3_ASSEMBLY_ROOTS.contains(&pkg_name.as_str())
                && !TEST_OR_CONFORMANCE_CRATES.contains(&pkg_name.as_str())
                && pkg_name != dep_name
            {
                violations.push(format!(
                    "rule 4 violation: {pkg_name} dev-dependencies must not depend on {dep_name}"
                ));
            }
        }
    }

    // Rule 1: `lody-agent` transitive dependency tree must exclude core/loro/e2ee/daemon/client/pty/quickjs/axum/native-tls.
    if model.normal_deps.contains_key("lody-agent") || model.workspace_names.contains("lody-agent")
    {
        for dep in model.transitive_normal_closure("lody-agent") {
            let forbidden = dep == "lody-core"
                || dep == "lody-client"
                || dep.starts_with("loro")
                || dep.contains("e2ee")
                || DAEMON_CRATES.contains(&dep.as_str())
                || matches!(
                    dep.as_str(),
                    "portable-pty" | "rquickjs" | "axum" | "native-tls"
                );
            if forbidden {
                violations.push(format!(
                    "rule 1 violation: lody-agent transitive tree must not contain {dep}"
                ));
            }
        }
    }

    // Rule 2: `lody-client` and `lody-mobile-uniffi` transitive dependency trees must exclude daemon/agent/desktop/native-tls.
    for client_pkg in ["lody-client", "lody-mobile-uniffi"] {
        if model.normal_deps.contains_key(client_pkg) || model.workspace_names.contains(client_pkg)
        {
            for dep in model.transitive_normal_closure(client_pkg) {
                let forbidden = DAEMON_CRATES.contains(&dep.as_str())
                    || matches!(
                        dep.as_str(),
                        "lody-agent"
                            | "lody-acp"
                            | "lody-win-pipe-acl"
                            | "portable-pty"
                            | "rquickjs"
                            | "axum"
                            | "native-tls"
                            | "openssl-sys"
                    );
                if forbidden {
                    violations.push(format!(
                        "rule 2 violation: {client_pkg} transitive tree must not contain {dep}"
                    ));
                }
            }
        }
    }

    // Rule 3a: daemon crates must not depend on `lody-client`.
    for daemon_pkg in DAEMON_CRATES {
        if model.normal_deps.contains_key(daemon_pkg) || model.workspace_names.contains(daemon_pkg)
        {
            let closure = model.transitive_normal_closure(daemon_pkg);
            if closure.contains("lody-client") {
                violations.push(format!(
                    "rule 3a violation: {daemon_pkg} must not depend on lody-client"
                ));
            }
        }
    }

    // Rule 3b: `lody-core` must not depend on backend, host crates, or desktop/daemon crates.
    if model.normal_deps.contains_key("lody-core") || model.workspace_names.contains("lody-core") {
        for dep in model.transitive_normal_closure("lody-core") {
            let forbidden = is_backend_crate(&dep)
                || DAEMON_CRATES.contains(&dep.as_str())
                || matches!(
                    dep.as_str(),
                    "lody-entry"
                        | "lody-app-server"
                        | "lody-mobile-uniffi"
                        | "lody"
                        | "portable-pty"
                        | "rquickjs"
                        | "axum"
                        | "native-tls"
                        | "lody-acp"
                        | "lody-agent"
                        | "lody-win-pipe-acl"
                );
            if forbidden {
                violations.push(format!(
                    "rule 3b violation: lody-core transitive tree must not contain {dep}"
                ));
            }
        }
    }

    // Rule 3c: `lody-mobile-projection` is a pure L1 domain crate; its transitive closure
    // must never pull IO/async/DB/TLS crates or any L2/L3/daemon/agent/backend crates.
    if model.normal_deps.contains_key("lody-mobile-projection")
        || model.workspace_names.contains("lody-mobile-projection")
    {
        for dep in model.transitive_normal_closure("lody-mobile-projection") {
            let forbidden = is_backend_crate(&dep)
                || DAEMON_CRATES.contains(&dep.as_str())
                || forbidden_io_deps.contains(dep.as_str())
                || matches!(
                    dep.as_str(),
                    "lody-client"
                        | "lody-mobile-uniffi"
                        | "lody-core"
                        | "lody-app-server"
                        | "lody"
                        | "lody-agent"
                        | "lody-acp"
                        | "lody-win-pipe-acl"
                        | "native-tls"
                        | "openssl-sys"
                );
            if forbidden {
                violations.push(format!(
                    "rule 3c violation: lody-mobile-projection transitive tree must not contain {dep}"
                ));
            }
        }
    }

    // Rule 3d: host adapters stay outside both sides of the portable protocol.
    // Only follow normal edges. The integration harness can link both crates for tests.
    for root in PORTABLE_APP_LAYERS.into_iter().chain(["lody-app-protocol"]) {
        for dep in model.transitive_normal_closure(root) {
            let name = dep.as_str();
            if (model.workspace_names.contains(name)
                && !matches!(name, "lody-app-protocol" | "lody-ports"))
                || forbidden_io_deps.contains(name)
                || name.starts_with("loro-")
                || matches!(
                    name,
                    "loro"
                        | "flock-rs"
                        | "libsqlite3-sys"
                        | "sqlite-wasm-rs"
                        | "native-tls"
                        | "openssl-sys"
                        | "rustls"
                        | "hyper"
                        | "socket2"
                        | "wasm-bindgen"
                        | "web-sys"
                )
            {
                violations.push(format!(
                    "rule 3d violation: {root} transitive tree must not contain {dep}"
                ));
            }
        }
    }

    // Rule 4 (default-feature guard): default features of `lody` and `lody-app-server` must not enable `connected` or `lody-backend`.
    for bin_pkg in ["lody", "lody-app-server"] {
        if let Some(defaults) = model.default_features.get(bin_pkg)
            && defaults.iter().any(|feat| {
                feat == "connected" || feat == "lody-backend" || feat == "dep:lody-backend"
            })
        {
            violations.push(format!(
                "rule 4 violation: {bin_pkg} default features must not enable lody-backend/connected ({defaults:?})"
            ));
        }
    }

    // Rule 4 (transitive guard): non-L3/non-test workspace crates must not pull lody-backend transitively.
    for pkg_name in &model.workspace_names {
        if L3_ASSEMBLY_ROOTS.contains(&pkg_name.as_str())
            || TEST_OR_CONFORMANCE_CRATES.contains(&pkg_name.as_str())
            || is_backend_crate(pkg_name)
        {
            continue;
        }
        for dep in model.transitive_normal_closure(pkg_name) {
            if is_backend_crate(&dep) {
                violations.push(format!(
                    "rule 4 violation: {pkg_name} transitively pulls {dep} outside L3 assembly roots"
                ));
            }
        }
    }

    violations
}

fn validate_forbid_unsafe_code(crates: &[WorkspaceCrateSafety]) -> Vec<String> {
    let mut violations = Vec::new();
    for info in crates {
        if info.name == "lody-mobile-uniffi" {
            continue;
        }
        if info.name == "lody-win-pipe-acl" {
            if !info.win_pipe_acl_narrow_ok {
                violations.push(
                    "rule 5 violation: lody-win-pipe-acl narrow whitelist requires #![cfg_attr(not(windows), forbid(unsafe_code))], #![cfg_attr(windows, deny(unsafe_code))], and unsafe isolated solely to #[cfg(windows)] mod win32_acl".to_string(),
                );
            }
            continue;
        }
        if !info.manifest_has_forbid_unsafe {
            violations.push(format!(
                "rule 5 violation: {} must inherit workspace lints or forbid unsafe_code in Cargo.toml",
                info.name
            ));
        }
        if info.requires_root_attribute && !info.root_source_has_forbid_unsafe {
            violations.push(format!(
                "rule 5 violation: {} must declare #![forbid(unsafe_code)] in its crate root",
                info.name
            ));
        }
    }
    violations
}

fn collect_workspace_safety(metadata: &Metadata) -> Vec<WorkspaceCrateSafety> {
    let workspace_members: BTreeSet<&PackageId> = metadata.workspace_members.iter().collect();
    let mut out = Vec::new();

    for pkg in &metadata.packages {
        if !workspace_members.contains(&pkg.id) {
            continue;
        }
        let manifest_path = pkg.manifest_path.as_std_path();
        let manifest_text = fs::read_to_string(manifest_path).expect("read crate Cargo.toml");
        let manifest_has_forbid_unsafe =
            manifest_text
                .split("[lints]")
                .nth(1)
                .is_some_and(|section| {
                    let next_header = section.find("\n[").unwrap_or(section.len());
                    section[..next_header].contains("workspace = true")
                })
                || manifest_text
                    .split("[lints.rust]")
                    .nth(1)
                    .is_some_and(|section| {
                        let next_header = section.find("\n[").unwrap_or(section.len());
                        section[..next_header].contains("unsafe_code = \"forbid\"")
                    });

        let pkg_dir = manifest_path.parent().expect("crate dir");
        let root_rs = if pkg_dir.join("src/lib.rs").exists() {
            Some(pkg_dir.join("src/lib.rs"))
        } else if pkg_dir.join("src/main.rs").exists() {
            Some(pkg_dir.join("src/main.rs"))
        } else {
            None
        };

        let root_src = root_rs
            .as_ref()
            .and_then(|path| fs::read_to_string(path).ok())
            .unwrap_or_default();

        let root_source_has_forbid_unsafe = root_src.contains("#![forbid(unsafe_code)]");

        let requires_root_attribute = !matches!(
            pkg.name.as_str(),
            "lody-conformance" | "lody-scripted-acp" | "lody-mobile-uniffi" | "lody-win-pipe-acl"
        );

        let win_pipe_acl_narrow_ok = if pkg.name == "lody-win-pipe-acl" {
            let prod = strip_cfg_test_items(&root_src);
            let before_win_mod = prod.split("#[cfg(windows)]").next().unwrap_or(&prod);
            let after_not_win = prod.split("#[cfg(not(windows))]").nth(1).unwrap_or("");
            let has_actual_unsafe = |snippet: &str| -> bool {
                snippet
                    .lines()
                    .map(str::trim)
                    .filter(|l| !l.starts_with("//") && !l.starts_with("#![cfg_attr("))
                    .any(|l| {
                        l.contains("unsafe {")
                            || l.contains("unsafe fn")
                            || l.contains("unsafe impl")
                            || l.contains("unsafe trait")
                            || l.contains("allow(unsafe_code)")
                    })
            };
            let manifest_unused_must_use_deny = manifest_text
                .split("[lints.rust]")
                .nth(1)
                .is_some_and(|section| {
                    let next_header = section.find("\n[").unwrap_or(section.len());
                    section[..next_header].contains("unused_must_use = \"deny\"")
                });
            manifest_unused_must_use_deny
                && root_src.contains("#![cfg_attr(not(windows), forbid(unsafe_code))]")
                && root_src.contains("#![cfg_attr(windows, deny(unsafe_code))]")
                && prod.contains("#[cfg(windows)]\n#[allow(unsafe_code)]\nmod win32_acl")
                && !has_actual_unsafe(before_win_mod)
                && !has_actual_unsafe(after_not_win)
        } else {
            false
        };

        out.push(WorkspaceCrateSafety {
            name: pkg.name.to_string(),
            manifest_has_forbid_unsafe,
            root_source_has_forbid_unsafe,
            requires_root_attribute,
            win_pipe_acl_narrow_ok,
        });
    }

    out
}

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("workspace root")
        .to_path_buf()
}

fn load_workspace_metadata() -> Metadata {
    let root = workspace_root();
    let manifest = root.join("Cargo.toml");
    MetadataCommand::new()
        .manifest_path(&manifest)
        .features(CargoOpt::AllFeatures)
        .exec()
        .expect("cargo metadata")
}

fn collect_rs_files(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_rs_files(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("rs") {
            out.push(path);
        }
    }
}

/// Files pulled in only through `#[cfg(test)] #[path = "..."] mod ...;` are
/// test modules, not production source.
fn cfg_test_path_modules(files: &[PathBuf]) -> std::collections::BTreeSet<PathBuf> {
    let mut modules = std::collections::BTreeSet::new();
    for file in files {
        let Ok(text) = fs::read_to_string(file) else {
            continue;
        };
        let Some(dir) = file.parent() else {
            continue;
        };
        let mut previous_is_cfg_test = false;
        for line in text.lines() {
            let line = line.trim();
            if previous_is_cfg_test
                && let Some(rel) = line
                    .strip_prefix("#[path = \"")
                    .and_then(|rest| rest.strip_suffix("\"]"))
            {
                let joined = dir.join(rel);
                modules.insert(fs::canonicalize(&joined).unwrap_or(joined));
            }
            previous_is_cfg_test = line == "#[cfg(test)]";
        }
    }
    modules
}

fn production_src_files(root: &Path) -> Vec<(String, PathBuf)> {
    let mut results = Vec::new();
    for group in ["crates", "bins"] {
        let base = root.join(group);
        let Ok(entries) = fs::read_dir(&base) else {
            continue;
        };
        for entry in entries.flatten() {
            let pkg_dir = entry.path();
            if !pkg_dir.is_dir() {
                continue;
            }
            let Some(name) = pkg_dir.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if matches!(name, "conformance" | "scripted-acp" | "arch-check") {
                continue;
            }
            let src = pkg_dir.join("src");
            if !src.exists() {
                continue;
            }
            let mut files = Vec::new();
            collect_rs_files(&src, &mut files);
            let test_modules = cfg_test_path_modules(&files);
            for file in files {
                if file.file_name().and_then(|n| n.to_str()) == Some("loro_runner_tests.rs")
                    || test_modules
                        .contains(&fs::canonicalize(&file).unwrap_or_else(|_| file.clone()))
                {
                    continue;
                }
                results.push((name.to_string(), file));
            }
        }
    }
    results.sort_by(|a, b| a.1.cmp(&b.1));
    results
}

fn skip_line_comment(bytes: &[u8], mut idx: usize) -> usize {
    while idx < bytes.len() && bytes[idx] != b'\n' {
        idx += 1;
    }
    idx
}

fn skip_block_comment(bytes: &[u8], mut idx: usize) -> usize {
    // Assumes `bytes[idx..idx + 2] == *b"/*"`.
    idx += 2;
    let mut depth = 1usize;
    while idx < bytes.len() && depth > 0 {
        if idx + 1 < bytes.len() && bytes[idx] == b'/' && bytes[idx + 1] == b'*' {
            depth += 1;
            idx += 2;
        } else if idx + 1 < bytes.len() && bytes[idx] == b'*' && bytes[idx + 1] == b'/' {
            depth -= 1;
            idx += 2;
        } else {
            idx += 1;
        }
    }
    idx
}

fn try_skip_raw_string(bytes: &[u8], idx: usize) -> Option<usize> {
    let start = if bytes.get(idx) == Some(&b'r') {
        idx + 1
    } else if matches!(bytes.get(idx..idx + 2), Some(b"br" | b"cr")) {
        idx + 2
    } else {
        return None;
    };
    if idx > 0 {
        let prev = bytes[idx - 1];
        if prev.is_ascii_alphanumeric() || prev == b'_' {
            return None;
        }
    }
    let mut cur = start;
    let mut hashes = 0usize;
    while cur < bytes.len() && bytes[cur] == b'#' {
        hashes += 1;
        cur += 1;
    }
    if bytes.get(cur) != Some(&b'"') {
        return None;
    }
    cur += 1;
    while cur < bytes.len() {
        if bytes[cur] == b'"' {
            let mut matched = 0usize;
            while matched < hashes && bytes.get(cur + 1 + matched) == Some(&b'#') {
                matched += 1;
            }
            if matched == hashes {
                return Some(cur + 1 + hashes);
            }
        }
        cur += 1;
    }
    Some(bytes.len())
}

fn try_skip_string_or_char_kind(content: &str, idx: usize) -> Option<(bool, usize)> {
    let bytes = content.as_bytes();
    if let Some(end) = try_skip_raw_string(bytes, idx) {
        return Some((true, end));
    }
    let str_start = if bytes.get(idx) == Some(&b'"') {
        Some(idx + 1)
    } else if matches!(bytes.get(idx..idx + 2), Some(b"b\"" | b"c\""))
        && (idx == 0 || !(bytes[idx - 1].is_ascii_alphanumeric() || bytes[idx - 1] == b'_'))
    {
        Some(idx + 2)
    } else {
        None
    };
    if let Some(mut cur) = str_start {
        while cur < bytes.len() {
            if bytes[cur] == b'\\' {
                cur = (cur + 2).min(bytes.len());
                continue;
            }
            if bytes[cur] == b'"' {
                return Some((true, cur + 1));
            }
            cur += 1;
        }
        return Some((true, bytes.len()));
    }
    if bytes.get(idx) == Some(&b'\'')
        || (bytes.get(idx..idx + 2) == Some(b"b'")
            && (idx == 0 || !(bytes[idx - 1].is_ascii_alphanumeric() || bytes[idx - 1] == b'_')))
    {
        let quote_idx = if bytes[idx] == b'b' { idx + 1 } else { idx };
        let after = quote_idx + 1;
        if bytes.get(after) == Some(&b'\\') {
            let mut cur = after + 2;
            while cur < bytes.len() && bytes[cur] != b'\'' && bytes[cur] != b'\n' {
                if bytes[cur] == b'\\' {
                    cur = (cur + 2).min(bytes.len());
                } else {
                    cur += 1;
                }
            }
            if bytes.get(cur) == Some(&b'\'') {
                return Some((false, cur + 1));
            }
        } else if let Some(ch) = content[after..].chars().next()
            && ch != '\''
            && ch != '\n'
        {
            let next_idx = after + ch.len_utf8();
            if bytes.get(next_idx) == Some(&b'\'') {
                return Some((false, next_idx + 1));
            }
        }
    }
    None
}

fn try_skip_string_or_char(content: &str, idx: usize) -> Option<usize> {
    try_skip_string_or_char_kind(content, idx).map(|(_, end)| end)
}

fn try_skip_token(content: &str, idx: usize) -> Option<usize> {
    let bytes = content.as_bytes();
    if idx + 1 < bytes.len() && bytes[idx] == b'/' && bytes[idx + 1] == b'/' {
        return Some(skip_line_comment(bytes, idx));
    }
    if idx + 1 < bytes.len() && bytes[idx] == b'/' && bytes[idx + 1] == b'*' {
        return Some(skip_block_comment(bytes, idx));
    }
    try_skip_string_or_char(content, idx)
}

fn parse_attribute_end(content: &str, idx: usize) -> Option<usize> {
    let bytes = content.as_bytes();
    if bytes.get(idx..idx + 2) != Some(b"#[") {
        return None;
    }
    let mut cur = idx + 2;
    let mut depth = 1usize;
    while cur < bytes.len() && depth > 0 {
        if let Some(next) = try_skip_token(content, cur) {
            cur = next;
            continue;
        }
        match bytes[cur] {
            b'[' => depth += 1,
            b']' => depth -= 1,
            _ => {}
        }
        cur += 1;
    }
    Some(cur)
}

fn is_cfg_test_attribute(attr_slice: &str) -> bool {
    let compact: String = attr_slice.chars().filter(|c| !c.is_whitespace()).collect();
    compact == "#[cfg(test)]"
}

fn push_masked(out: &mut String, slice: &str) {
    for ch in slice.chars() {
        out.push(if ch == '\n' { '\n' } else { ' ' });
    }
}

/// Strips only `#[cfg(test)]`-annotated items (and their stacked attributes), preserving
/// line numbers and any production code that follows a test item or module.
fn strip_cfg_test_items(content: &str) -> String {
    let bytes = content.as_bytes();
    let mut out = String::with_capacity(content.len());
    let mut idx = 0usize;

    while idx < bytes.len() {
        if let Some(next) = try_skip_token(content, idx) {
            out.push_str(&content[idx..next]);
            idx = next;
            continue;
        }
        if let Some(attr_end) = parse_attribute_end(content, idx)
            && is_cfg_test_attribute(&content[idx..attr_end])
        {
            let mut cur = attr_end;
            loop {
                while cur < bytes.len() && bytes[cur].is_ascii_whitespace() {
                    cur += 1;
                }
                if cur + 1 < bytes.len() && bytes[cur] == b'/' && bytes[cur + 1] == b'/' {
                    cur = skip_line_comment(bytes, cur);
                    continue;
                }
                if cur + 1 < bytes.len() && bytes[cur] == b'/' && bytes[cur + 1] == b'*' {
                    cur = skip_block_comment(bytes, cur);
                    continue;
                }
                if let Some(next_attr_end) = parse_attribute_end(content, cur) {
                    cur = next_attr_end;
                    continue;
                }
                break;
            }
            let mut rel_depth = 0usize;
            let mut saw_brace = false;
            while cur < bytes.len() {
                if let Some(next) = try_skip_token(content, cur) {
                    cur = next;
                    continue;
                }
                match bytes[cur] {
                    b'{' => {
                        rel_depth += 1;
                        saw_brace = true;
                        cur += 1;
                    }
                    b'}' => {
                        if rel_depth > 0 {
                            rel_depth -= 1;
                            cur += 1;
                            if saw_brace && rel_depth == 0 {
                                break;
                            }
                        } else {
                            break;
                        }
                    }
                    b';' if rel_depth == 0 => {
                        cur += 1;
                        break;
                    }
                    _ => {
                        cur += 1;
                    }
                }
            }
            push_masked(&mut out, &content[idx..cur]);
            idx = cur;
            continue;
        }

        let ch = content[idx..].chars().next().expect("valid utf8 char");
        out.push(ch);
        idx += ch.len_utf8();
    }

    out
}

fn strip_comments_preserve_newlines(content: &str) -> String {
    let bytes = content.as_bytes();
    let mut out = String::with_capacity(content.len());
    let mut idx = 0usize;
    while idx < bytes.len() {
        if idx + 1 < bytes.len() && bytes[idx] == b'/' && bytes[idx + 1] == b'/' {
            let next = skip_line_comment(bytes, idx);
            push_masked(&mut out, &content[idx..next]);
            idx = next;
            continue;
        }
        if idx + 1 < bytes.len() && bytes[idx] == b'/' && bytes[idx + 1] == b'*' {
            let next = skip_block_comment(bytes, idx);
            push_masked(&mut out, &content[idx..next]);
            idx = next;
            continue;
        }
        if let Some(next) = try_skip_string_or_char(content, idx) {
            out.push_str(&content[idx..next]);
            idx = next;
            continue;
        }
        let ch = content[idx..].chars().next().expect("valid utf8 char");
        out.push(ch);
        idx += ch.len_utf8();
    }
    out
}

fn is_ascii_ident_char(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

/// Replaces string/char literals with empty literals and collapses whitespace so
/// multi-line calls and chained method expressions cannot evade substring gates.
fn compact_code_for_pattern_matching(code_without_tests_or_comments: &str) -> String {
    let bytes = code_without_tests_or_comments.as_bytes();
    let mut out = String::with_capacity(code_without_tests_or_comments.len());
    let mut idx = 0usize;

    while idx < bytes.len() {
        if let Some((is_str, end)) =
            try_skip_string_or_char_kind(code_without_tests_or_comments, idx)
        {
            out.push_str(if is_str { "\"\"" } else { "''" });
            idx = end;
            continue;
        }
        let ch = code_without_tests_or_comments[idx..]
            .chars()
            .next()
            .expect("valid utf8 char");
        if ch.is_whitespace() {
            let mut cur = idx + ch.len_utf8();
            while cur < bytes.len() {
                let next_ch = code_without_tests_or_comments[cur..]
                    .chars()
                    .next()
                    .expect("valid utf8 char");
                if next_ch.is_whitespace() {
                    cur += next_ch.len_utf8();
                } else {
                    break;
                }
            }
            if let (Some(prev), Some(next_ch)) = (
                out.chars().next_back(),
                code_without_tests_or_comments[cur..].chars().next(),
            ) && is_ascii_ident_char(prev)
                && is_ascii_ident_char(next_ch)
            {
                out.push(' ');
            }
            idx = cur;
            continue;
        }
        out.push(ch);
        idx += ch.len_utf8();
    }

    out
}

fn count_map_err_to_string(compacted: &str) -> usize {
    let prefix = ".map_err(|";
    let mut count = 0usize;
    let mut search_from = 0usize;
    while let Some(rel) = compacted[search_from..].find(prefix) {
        let start = search_from + rel + prefix.len();
        let rest = &compacted[start..];
        let Some(pipe_pos) = rest.find('|') else {
            break;
        };
        let param = &rest[..pipe_pos];
        if !param.is_empty() && param.chars().all(is_ascii_ident_char) {
            let after_pipe = &rest[pipe_pos + 1..];
            let (body, braced) = if let Some(stripped) = after_pipe.strip_prefix('{') {
                (stripped, true)
            } else {
                (after_pipe, false)
            };
            let expected = if braced {
                format!("{param}.to_string()}})")
            } else {
                format!("{param}.to_string())")
            };
            if body.starts_with(&expected) {
                count += 1;
            }
        }
        search_from = start;
    }
    count
}

fn contains_ident_bound_pattern(compacted: &str, pat: &str) -> bool {
    let mut from = 0usize;
    while let Some(rel) = compacted[from..].find(pat) {
        let match_idx = from + rel;
        let prev_is_ident = compacted[..match_idx]
            .chars()
            .next_back()
            .is_some_and(is_ascii_ident_char);
        if !prev_is_ident {
            return true;
        }
        from = match_idx + pat.len();
    }
    false
}

fn detect_direct_stdio_macros(code_without_tests_or_comments: &str) -> Vec<&'static str> {
    let compacted = compact_code_for_pattern_matching(code_without_tests_or_comments);
    ["println!(", "print!(", "eprintln!(", "eprint!("]
        .into_iter()
        .filter(|pat| contains_ident_bound_pattern(&compacted, pat))
        .collect()
}

fn detect_tracing_subscriber_init(code_without_tests_or_comments: &str) -> Vec<&'static str> {
    let compacted = compact_code_for_pattern_matching(code_without_tests_or_comments);
    ["tracing_subscriber", "set_global_default", ".try_init("]
        .into_iter()
        .filter(|pat| compacted.contains(pat))
        .collect()
}

#[derive(Debug, Default, PartialEq, Eq)]
struct SideEffectCounts {
    system_time_now: usize,
    instant_now: usize,
    let_underscore: usize,
    ok_swallow: usize,
    err_brace_swallow: usize,
    map_err_to_string: usize,
    prod_unwrap: usize,
    prod_expect: usize,
    json_macros: usize,
}

impl SideEffectCounts {
    fn from_code(code_without_tests_or_comments: &str) -> Self {
        let compacted = compact_code_for_pattern_matching(code_without_tests_or_comments);
        Self {
            system_time_now: compacted.matches("SystemTime::now").count(),
            instant_now: compacted.matches("Instant::now").count(),
            let_underscore: compacted.matches("let _=").count(),
            ok_swallow: compacted.matches(".ok();").count(),
            err_brace_swallow: compacted.matches("Err(_)=>{}").count(),
            map_err_to_string: count_map_err_to_string(&compacted),
            prod_unwrap: compacted.matches(".unwrap()").count(),
            prod_expect: compacted.matches(".expect(").count(),
            json_macros: compacted.matches("json!(").count(),
        }
    }
}

fn count_i6_error_message_matches(code_without_tests_or_comments: &str) -> usize {
    let compacted = compact_code_for_pattern_matching(code_without_tests_or_comments);
    let patterns = [
        ".message.contains(",
        ".message.starts_with(",
        ".message.strip_prefix(",
        ".message.ends_with(",
        ".message().contains(",
        ".message().starts_with(",
        ".message().strip_prefix(",
        ".message().ends_with(",
    ];
    patterns
        .iter()
        .map(|pat| compacted.matches(pat).count())
        .sum()
}

fn count_i6_error_message_eq_literals(code_without_tests_or_comments: &str) -> usize {
    let compacted = compact_code_for_pattern_matching(code_without_tests_or_comments);
    let patterns = [
        ".message==\"",
        ".message!=\"",
        ".message()==\"",
        ".message()!=\"",
    ];
    patterns
        .iter()
        .map(|pat| compacted.matches(pat).count())
        .sum()
}

#[test]
fn crate_dependency_dag_matches_four_layer_and_hexagonal_rules() {
    let metadata = load_workspace_metadata();
    let model = DagModel::from_metadata(&metadata);
    let mut violations = validate_architecture_dag(&model);

    let root = workspace_root();
    let manifest = root.join("Cargo.toml");
    let default_metadata = MetadataCommand::new()
        .manifest_path(&manifest)
        .other_options(["--locked".to_string()])
        .exec()
        .expect("cargo metadata --locked (default features)");
    let default_model = DagModel::from_metadata(&default_metadata);
    for bin_pkg in ["lody", "lody-app-server"] {
        for dep in default_model.transitive_normal_closure(bin_pkg) {
            if is_backend_crate(&dep) {
                violations.push(format!(
                    "rule 4 violation: default build of {bin_pkg} must not link {dep}"
                ));
            }
        }
    }

    assert!(
        violations.is_empty(),
        "Architecture dependency violations:\n{}",
        violations.join("\n")
    );
}

#[test]
fn workspace_crates_forbid_unsafe_code_except_mobile_uniffi() {
    let metadata = load_workspace_metadata();
    let safety = collect_workspace_safety(&metadata);
    let violations = validate_forbid_unsafe_code(&safety);

    assert!(
        violations.is_empty(),
        "Unsafe code policy violations:\n{}",
        violations.join("\n")
    );
}

#[test]
fn negative_rule_1_rejects_lody_agent_forbidden_transitive_deps() {
    for forbidden_target in [
        "lody-core",
        "loro-repo-engine",
        "lody-e2ee-core",
        "lody-engine",
        "lody-kernel",
        "lody-client",
        "portable-pty",
        "rquickjs",
        "axum",
        "native-tls",
    ] {
        let mut model = DagModel::default();
        model.workspace_names.insert("lody-agent".to_string());
        model.normal_deps.insert(
            "lody-agent".to_string(),
            vec![DepEdge {
                target: "intermediate-helper".to_string(),
                optional: false,
            }],
        );
        model.normal_deps.insert(
            "intermediate-helper".to_string(),
            vec![DepEdge {
                target: forbidden_target.to_string(),
                optional: false,
            }],
        );
        let violations = validate_architecture_dag(&model);
        assert!(
            violations
                .iter()
                .any(|v| v.contains("rule 1 violation") && v.contains(forbidden_target)),
            "expected rule 1 rejection for lody-agent -> {forbidden_target}, got: {violations:?}"
        );
    }
}

#[test]
fn negative_rule_2_rejects_client_and_mobile_uniffi_forbidden_transitive_deps() {
    for client_pkg in ["lody-client", "lody-mobile-uniffi"] {
        for forbidden_target in [
            "lody-kernel",
            "lody-engine",
            "lody-agent",
            "lody-acp",
            "lody-win-pipe-acl",
            "portable-pty",
            "rquickjs",
            "axum",
            "native-tls",
            "openssl-sys",
        ] {
            let mut model = DagModel::default();
            model.workspace_names.insert(client_pkg.to_string());
            model.normal_deps.insert(
                client_pkg.to_string(),
                vec![DepEdge {
                    target: "transitive-bridge".to_string(),
                    optional: false,
                }],
            );
            model.normal_deps.insert(
                "transitive-bridge".to_string(),
                vec![DepEdge {
                    target: forbidden_target.to_string(),
                    optional: false,
                }],
            );
            let violations = validate_architecture_dag(&model);
            assert!(
                violations.iter().any(|v| {
                    v.contains("rule 2 violation")
                        && v.contains(client_pkg)
                        && v.contains(forbidden_target)
                }),
                "expected rule 2 rejection for {client_pkg} -> {forbidden_target}, got: {violations:?}"
            );
        }
    }
}

#[test]
fn negative_rule_3a_rejects_daemon_depending_on_lody_client() {
    for daemon_pkg in DAEMON_CRATES {
        let mut model = DagModel::default();
        model.workspace_names.insert(daemon_pkg.to_string());
        model.workspace_names.insert("lody-client".to_string());
        model.normal_deps.insert(
            daemon_pkg.to_string(),
            vec![DepEdge {
                target: "lody-client".to_string(),
                optional: false,
            }],
        );
        let violations = validate_architecture_dag(&model);
        assert!(
            violations
                .iter()
                .any(|v| v.contains("rule 3a violation") && v.contains(daemon_pkg)),
            "expected rule 3a rejection for {daemon_pkg} -> lody-client, got: {violations:?}"
        );
    }
}

#[test]
fn negative_rule_3b_rejects_lody_core_forbidden_deps() {
    for forbidden_target in [
        "lody-backend",
        "backend-convex",
        "lody-entry",
        "lody-app-server",
        "lody-mobile-uniffi",
        "lody-engine",
        "portable-pty",
        "rquickjs",
        "axum",
        "native-tls",
    ] {
        let mut model = DagModel::default();
        model.workspace_names.insert("lody-core".to_string());
        model.normal_deps.insert(
            "lody-core".to_string(),
            vec![DepEdge {
                target: "transitive-core-dep".to_string(),
                optional: false,
            }],
        );
        model.normal_deps.insert(
            "transitive-core-dep".to_string(),
            vec![DepEdge {
                target: forbidden_target.to_string(),
                optional: false,
            }],
        );
        let violations = validate_architecture_dag(&model);
        assert!(
            violations
                .iter()
                .any(|v| v.contains("rule 3b violation") && v.contains(forbidden_target)),
            "expected rule 3b rejection for lody-core -> {forbidden_target}, got: {violations:?}"
        );
    }
}

#[test]
fn negative_rule_3c_rejects_lody_mobile_projection_io_and_layer_violations() {
    for forbidden_target in [
        "tokio",
        "reqwest",
        "rusqlite",
        "axum",
        "native-tls",
        "openssl-sys",
        "lody-backend",
        "lody-kernel",
        "lody-engine",
        "lody-agent",
        "lody-client",
        "lody-mobile-uniffi",
    ] {
        let mut model = DagModel::default();
        model
            .workspace_names
            .insert("lody-mobile-projection".to_string());
        if forbidden_target.starts_with("lody-") {
            model.workspace_names.insert(forbidden_target.to_string());
        }
        model.normal_deps.insert(
            "lody-mobile-projection".to_string(),
            vec![DepEdge {
                target: "transitive-helper".to_string(),
                optional: false,
            }],
        );
        model.normal_deps.insert(
            "transitive-helper".to_string(),
            vec![DepEdge {
                target: forbidden_target.to_string(),
                optional: false,
            }],
        );
        let violations = validate_architecture_dag(&model);
        assert!(
            violations
                .iter()
                .any(|v| v.contains("rule 3c violation") && v.contains(forbidden_target)),
            "expected rule 3c rejection for lody-mobile-projection -> {forbidden_target}, got: {violations:?}"
        );
    }
}

#[test]
fn portable_app_layers_share_contracts_but_never_link_each_other_or_host_io() {
    let edge = |target: &str| DepEdge {
        target: target.to_string(),
        optional: false,
    };
    let mut model = DagModel::default();
    for layer in PORTABLE_APP_LAYERS {
        model.workspace_names.insert(layer.to_string());
        model
            .normal_deps
            .insert(layer.to_string(), vec![edge("lody-app-protocol")]);
    }
    model
        .workspace_names
        .insert("lody-app-protocol".to_string());
    model.workspace_names.insert("lody-ports".to_string());
    model
        .normal_deps
        .insert("lody-app-protocol".to_string(), vec![edge("lody-ports")]);
    model.dev_deps.insert(
        "lody-app-service".to_string(),
        vec![edge("lody-client-sdk"), edge("wasm-bindgen")],
    );
    assert!(validate_architecture_dag(&model).is_empty());

    for (source, target) in [
        ("lody-client-sdk", "lody-app-service"),
        ("lody-app-service", "lody-client-sdk"),
        ("lody-client-sdk", "reqwest"),
        ("lody-app-service", "loro-repo-engine"),
    ] {
        let mut linked = model.clone();
        linked
            .normal_deps
            .entry(source.to_string())
            .or_default()
            .push(edge(target));
        let violations = validate_architecture_dag(&linked);
        assert!(
            violations.contains(&format!(
                "hexagonal boundary violation: {source} -> {target}"
            )),
            "{source} linked {target}: {violations:?}"
        );
    }

    model
        .normal_deps
        .insert("lody-ports".to_string(), vec![edge("helper")]);
    for target in ["tokio", "rusqlite", "loro-repo-engine", "web-sys"] {
        model
            .normal_deps
            .insert("helper".to_string(), vec![edge(target)]);
        let violations = validate_architecture_dag(&model);
        for layer in PORTABLE_APP_LAYERS.into_iter().chain(["lody-app-protocol"]) {
            assert!(
                violations.contains(&format!(
                    "rule 3d violation: {layer} transitive tree must not contain {target}"
                )),
                "{layer} linked {target} through the protocol: {violations:?}"
            );
        }
    }
}

#[test]
fn negative_rule_4_rejects_lody_backend_outside_l3_assembly_roots() {
    for internal_pkg in [
        "lody-core",
        "lody-client",
        "lody-engine",
        "lody-runtime",
        "lody-app-protocol",
    ] {
        let mut model = DagModel::default();
        model.workspace_names.insert(internal_pkg.to_string());
        model.workspace_names.insert("lody-backend".to_string());
        model.normal_deps.insert(
            internal_pkg.to_string(),
            vec![DepEdge {
                target: "lody-backend".to_string(),
                optional: false,
            }],
        );
        let violations = validate_architecture_dag(&model);
        assert!(
            violations
                .iter()
                .any(|v| v.contains("rule 4 violation") && v.contains(internal_pkg)),
            "expected rule 4 rejection for {internal_pkg} -> lody-backend, got: {violations:?}"
        );
    }

    // Both bins/lody and bins/lody-app-server must keep lody-backend optional under connected feature
    // and must not enable connected/lody-backend in default features.
    for bin_pkg in ["lody", "lody-app-server"] {
        let mut non_optional_bin = DagModel::default();
        non_optional_bin.workspace_names.insert(bin_pkg.to_string());
        non_optional_bin
            .workspace_names
            .insert("lody-backend".to_string());
        non_optional_bin.normal_deps.insert(
            bin_pkg.to_string(),
            vec![DepEdge {
                target: "lody-backend".to_string(),
                optional: false,
            }],
        );
        let violations = validate_architecture_dag(&non_optional_bin);
        assert!(
            violations
                .iter()
                .any(|v| v.contains(bin_pkg) && v.contains("optional")),
            "expected rule 4 rejection for non-optional {bin_pkg} -> lody-backend, got: {violations:?}"
        );

        let mut default_connected = DagModel::default();
        default_connected
            .workspace_names
            .insert(bin_pkg.to_string());
        default_connected
            .default_features
            .insert(bin_pkg.to_string(), vec!["connected".to_string()]);
        let default_violations = validate_architecture_dag(&default_connected);
        assert!(
            default_violations
                .iter()
                .any(|v| v.contains(bin_pkg) && v.contains("default features")),
            "expected rule 4 rejection for {bin_pkg} default=[connected], got: {default_violations:?}"
        );
    }
}

#[test]
fn negative_rule_5_rejects_missing_forbid_unsafe_code_outside_mobile_uniffi() {
    let violations = validate_forbid_unsafe_code(&[
        WorkspaceCrateSafety {
            name: "lody-mobile-uniffi".to_string(),
            manifest_has_forbid_unsafe: false,
            root_source_has_forbid_unsafe: false,
            requires_root_attribute: false,
            win_pipe_acl_narrow_ok: false,
        },
        WorkspaceCrateSafety {
            name: "lody-win-pipe-acl".to_string(),
            manifest_has_forbid_unsafe: false,
            root_source_has_forbid_unsafe: false,
            requires_root_attribute: false,
            win_pipe_acl_narrow_ok: false,
        },
        WorkspaceCrateSafety {
            name: "lody-client".to_string(),
            manifest_has_forbid_unsafe: true,
            root_source_has_forbid_unsafe: false,
            requires_root_attribute: true,
            win_pipe_acl_narrow_ok: false,
        },
        WorkspaceCrateSafety {
            name: "lody-core".to_string(),
            manifest_has_forbid_unsafe: false,
            root_source_has_forbid_unsafe: true,
            requires_root_attribute: true,
            win_pipe_acl_narrow_ok: false,
        },
    ]);

    assert!(
        !violations.iter().any(|v| v.contains("lody-mobile-uniffi")),
        "lody-mobile-uniffi must be exempted from forbid(unsafe_code)"
    );
    assert!(
        violations.iter().any(|v| v.contains("lody-win-pipe-acl")),
        "lody-win-pipe-acl missing narrow cfg(windows) safety must be rejected"
    );
    assert!(
        violations.iter().any(|v| v.contains("lody-client")),
        "missing #![forbid(unsafe_code)] in lody-client must be rejected"
    );
    assert!(
        violations.iter().any(|v| v.contains("lody-core")),
        "missing workspace lint inheritance in lody-core must be rejected"
    );
}

#[test]
fn workspace_sources_respect_file_line_ceiling() {
    let root = workspace_root();
    let mut violations = Vec::new();

    for (_, file) in production_src_files(&root) {
        let content = fs::read_to_string(&file).expect("read rs file");
        let lines: Vec<&str> = content.lines().collect();
        if lines.len() > MAX_LINES_PER_FILE {
            violations.push(format!(
                "file exceeds {MAX_LINES_PER_FILE} lines ({}): {}",
                lines.len(),
                file.display()
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "Source hygiene violations:\n{}",
        violations.join("\n")
    );
}

#[test]
fn library_crates_never_write_directly_to_stdout_or_stderr() {
    let root = workspace_root();
    let mut violations = Vec::new();

    for (crate_name, file) in production_src_files(&root) {
        if matches!(crate_name.as_str(), "lody" | "lody-app-server")
            || file
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                == Some("bin")
        {
            continue;
        }
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_comments_preserve_newlines(&strip_cfg_test_items(&content));
        for pat in detect_direct_stdio_macros(&prod) {
            violations.push(format!(
                "direct stdio macro {pat} in library crate {crate_name} at {}",
                file.display(),
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "Direct stdio violations:\n{}",
        violations.join("\n")
    );
}

#[test]
fn side_effect_and_swallow_ratchet_never_regresses() {
    let root = workspace_root();
    let allowed_clock_files = [
        root.join("crates/runtime/src/system_effects.rs"),
        root.join("crates/lody-mobile-uniffi/src/system_clock.rs"),
    ];
    let mut totals = SideEffectCounts::default();
    let mut entry_json_macros = 0usize;
    let mut clock_violations = Vec::new();

    for (crate_name, file) in production_src_files(&root) {
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_comments_preserve_newlines(&strip_cfg_test_items(&content));
        let counts = SideEffectCounts::from_code(&prod);
        if (counts.system_time_now > 0 || counts.instant_now > 0)
            && !allowed_clock_files.contains(&file)
        {
            clock_violations.push(format!(
                "direct clock call outside system_effects.rs in {} (SystemTime::now={}, Instant::now={})",
                file.display(),
                counts.system_time_now,
                counts.instant_now,
            ));
        }
        totals.system_time_now += counts.system_time_now;
        totals.instant_now += counts.instant_now;
        totals.let_underscore += counts.let_underscore;
        totals.ok_swallow += counts.ok_swallow;
        totals.err_brace_swallow += counts.err_brace_swallow;
        totals.map_err_to_string += counts.map_err_to_string;
        totals.prod_unwrap += counts.prod_unwrap;
        totals.prod_expect += counts.prod_expect;
        if crate_name == "entry" {
            entry_json_macros += counts.json_macros;
        }
    }

    assert!(
        clock_violations.is_empty(),
        "Clock isolation violations:\n{}",
        clock_violations.join("\n")
    );
    assert!(
        totals.system_time_now <= MAX_PRODUCTION_SYSTEM_TIME_NOW,
        "SystemTime::now ratchet exceeded: {} > {MAX_PRODUCTION_SYSTEM_TIME_NOW}",
        totals.system_time_now
    );
    assert!(
        totals.instant_now <= MAX_PRODUCTION_INSTANT_NOW,
        "Instant::now ratchet exceeded: {} > {MAX_PRODUCTION_INSTANT_NOW}",
        totals.instant_now
    );
    assert!(
        totals.let_underscore == MAX_PRODUCTION_LET_UNDERSCORE,
        "let _ = swallow ratchet exceeded: {} > {MAX_PRODUCTION_LET_UNDERSCORE}",
        totals.let_underscore
    );
    assert!(
        totals.ok_swallow <= MAX_PRODUCTION_OK_SWALLOW,
        ".ok(); swallow ratchet exceeded: {} > {MAX_PRODUCTION_OK_SWALLOW}",
        totals.ok_swallow
    );
    assert!(
        totals.err_brace_swallow <= MAX_PRODUCTION_ERR_BRACE_SWALLOW,
        "Err(_) => {{}} swallow ratchet exceeded: {} > {MAX_PRODUCTION_ERR_BRACE_SWALLOW}",
        totals.err_brace_swallow
    );
    assert!(
        totals.map_err_to_string <= MAX_PRODUCTION_MAP_ERR_TO_STRING,
        ".map_err(|e| e.to_string()) ratchet exceeded: {} > {MAX_PRODUCTION_MAP_ERR_TO_STRING}",
        totals.map_err_to_string
    );
    assert!(
        totals.prod_unwrap == MAX_PRODUCTION_UNWRAP,
        "production .unwrap() ratchet exceeded: {} > {MAX_PRODUCTION_UNWRAP}",
        totals.prod_unwrap
    );
    assert!(
        totals.prod_expect <= MAX_PRODUCTION_EXPECT,
        "production .expect() ratchet exceeded: {} > {MAX_PRODUCTION_EXPECT}",
        totals.prod_expect
    );
    assert!(
        entry_json_macros <= MAX_ENTRY_JSON_MACROS,
        "crates/entry json! ratchet exceeded: {entry_json_macros} > {MAX_ENTRY_JSON_MACROS}"
    );
}

#[test]
fn tracing_subscriber_initialization_is_isolated_to_telemetry_crate() {
    let root = workspace_root();
    let mut violations = Vec::new();

    for (crate_name, file) in production_src_files(&root) {
        if crate_name == "telemetry" {
            continue;
        }
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_comments_preserve_newlines(&strip_cfg_test_items(&content));
        for pat in detect_tracing_subscriber_init(&prod) {
            violations.push(format!(
                "tracing subscriber init pattern '{pat}' outside crates/telemetry in {}",
                file.display(),
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "Observability isolation violations:\n{}",
        violations.join("\n")
    );
}

fn detects_kernel_session_step_usage(code_without_tests_or_comments: &str) -> bool {
    if code_without_tests_or_comments.contains("lody_kernel::step(")
        || code_without_tests_or_comments.contains("lody_kernel::session::step(")
        || code_without_tests_or_comments.contains("kernel::session::step(")
        || code_without_tests_or_comments.contains("session::step(")
    {
        return true;
    }
    let imports_kernel_step = code_without_tests_or_comments.contains("lody_kernel")
        && code_without_tests_or_comments.split(';').any(|stmt| {
            let compact: String = stmt.chars().filter(|c| !c.is_whitespace()).collect();
            compact.contains("use")
                && compact.contains("lody_kernel::")
                && (compact.ends_with("::step")
                    || compact.contains(",step,")
                    || compact.contains("{step,")
                    || compact.contains(",step}")
                    || compact.contains("{step}")
                    || compact.contains("::stepas"))
        });
    imports_kernel_step && code_without_tests_or_comments.contains("step(")
}

#[test]
fn i5_kernel_session_step_is_only_driven_by_actor_and_loro_session_runner() {
    let root = workspace_root();
    let allowed = BTreeSet::from([
        root.join("crates/runtime/src/actor.rs"),
        root.join("crates/runtime/src/loro_session_runner.rs"),
    ]);
    let mut callers = BTreeSet::new();

    for (crate_name, file) in production_src_files(&root) {
        if crate_name == "kernel" {
            continue;
        }
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_comments_preserve_newlines(&strip_cfg_test_items(&content));
        if detects_kernel_session_step_usage(&prod) {
            callers.insert(file);
        }
    }

    assert_eq!(
        callers, allowed,
        "I-5 violation: kernel::session::step() callers must equal actor.rs + loro_session_runner.rs"
    );
    assert!(detects_kernel_session_step_usage(
        "use lody_kernel::{SessionState, step}; fn bad() { step(s, e); }"
    ));
    assert!(detects_kernel_session_step_usage(
        "fn bad() { lody_kernel::session::step(s, e); }"
    ));
    assert!(!detects_kernel_session_step_usage(
        "fn ok() { other_machine.step(1); }"
    ));
}

#[test]
fn i6_error_message_string_matching_ratchet_never_regresses() {
    let root = workspace_root();
    let required_crates = ["runtime", "lody-app-server", "lody-client", "engine"];
    let mut scanned_crates: BTreeSet<String> = BTreeSet::new();
    let mut counts_by_crate: BTreeMap<String, usize> = BTreeMap::new();

    let mut eq_counts_by_crate: BTreeMap<String, usize> = BTreeMap::new();

    for (crate_name, file) in production_src_files(&root) {
        scanned_crates.insert(crate_name.clone());
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_comments_preserve_newlines(&strip_cfg_test_items(&content));
        let count = count_i6_error_message_matches(&prod);
        if count > 0 {
            *counts_by_crate.entry(crate_name.clone()).or_insert(0) += count;
        }
        if required_crates.contains(&crate_name.as_str()) {
            let eq_count = count_i6_error_message_eq_literals(&prod);
            if eq_count > 0 {
                *eq_counts_by_crate.entry(crate_name).or_insert(0) += eq_count;
            }
        }
    }

    for crate_name in required_crates {
        assert!(
            scanned_crates.contains(crate_name),
            "I-6 gate must cover crate '{crate_name}' (scanned: {scanned_crates:?})"
        );
    }

    assert!(
        counts_by_crate.is_empty(),
        "I-6 violation: production code must have {MAX_RUNTIME_MESSAGE_MATCHING} .message string matches, found: {counts_by_crate:?}"
    );
    assert!(
        eq_counts_by_crate.is_empty(),
        "I-6 violation: {required_crates:?} production code must have 0 .message == \"...\" matches, found: {eq_counts_by_crate:?}"
    );
    assert_eq!(
        count_i6_error_message_eq_literals("if err.message == \"boom\" {}"),
        1
    );
    assert_eq!(
        count_i6_error_message_matches("if err.message().ends_with(\"boom\") {}"),
        1
    );
}

fn validate_no_test_utils_in_prod_manifest(metadata: &Metadata) -> Vec<String> {
    let workspace_members: BTreeSet<&PackageId> = metadata.workspace_members.iter().collect();
    let mut violations = Vec::new();

    for pkg in &metadata.packages {
        if !workspace_members.contains(&pkg.id) {
            continue;
        }
        let is_lody_sim = pkg.name == "lody-sim";
        for dep in &pkg.dependencies {
            let enables_test_utils = dep
                .features
                .iter()
                .any(|f| f == "test-utils" || f == "test_utils");
            if !enables_test_utils {
                continue;
            }
            let allowed = is_lody_sim && dep.kind == DependencyKind::Development;
            if !allowed {
                violations.push(format!(
                    "I-13 violation: {} ({:?}) enables test-utils on {}",
                    pkg.name, dep.kind, dep.name
                ));
            }
        }
        if !is_lody_sim {
            for (feat, targets) in &pkg.features {
                if feat == "test-utils"
                    || feat == "test_utils"
                    || targets
                        .iter()
                        .any(|t| t.contains("test-utils") || t.contains("test_utils"))
                {
                    violations.push(format!(
                        "I-13 violation: {} feature '{}' references test-utils ({targets:?})",
                        pkg.name, feat
                    ));
                }
            }
        }
    }
    violations
}

#[test]
fn i13_production_normal_dependency_graph_never_enables_test_utils() {
    let root = workspace_root();
    let manifest = root.join("Cargo.toml");
    let metadata = MetadataCommand::new()
        .manifest_path(&manifest)
        .other_options(["--locked".to_string()])
        .exec()
        .expect("cargo metadata --locked");

    let mut violations = validate_no_test_utils_in_prod_manifest(&metadata);

    let output = std::process::Command::new(env!("CARGO"))
        .args([
            "tree",
            "--manifest-path",
            manifest.to_str().expect("manifest utf8"),
            "--locked",
            "--edges",
            "normal",
            "-f",
            "{p} [{f}]",
        ])
        .output()
        .expect("run cargo tree --edges normal");
    assert!(
        output.status.success(),
        "cargo tree --edges normal failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let tree_stdout = String::from_utf8_lossy(&output.stdout);
    for line in tree_stdout.lines() {
        let lower = line.to_ascii_lowercase();
        if lower.contains("test-utils") || lower.contains("test_utils") {
            violations.push(format!(
                "I-13 violation in normal edge dependency tree: {line}"
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "test-utils leakage violations:\n{}",
        violations.join("\n")
    );

    let mut synthetic = metadata;
    if let Some(client_pkg) = synthetic
        .packages
        .iter_mut()
        .find(|p| p.name == "lody-client")
        && let Some(first_dep) = client_pkg.dependencies.first_mut()
    {
        first_dep.kind = DependencyKind::Normal;
        first_dep.features.push("test-utils".to_string());
        let neg = validate_no_test_utils_in_prod_manifest(&synthetic);
        assert!(
            neg.iter().any(|v| v.contains("lody-client")),
            "expected I-13 rejection for synthetic production test-utils feature, got: {neg:?}"
        );
    }
}

fn validate_member_lint_manifest(
    dir_name: &str,
    manifest_path: &Path,
    manifest_text: &str,
) -> Vec<String> {
    let mut violations = Vec::new();
    if matches!(dir_name, "lody-win-pipe-acl" | "lody-mobile-uniffi") {
        for required in [
            "unused_must_use = \"deny\"",
            "await_holding_lock = \"deny\"",
            "await_holding_refcell_ref = \"deny\"",
            "dbg_macro = \"deny\"",
            "large_futures = \"warn\"",
            "let_underscore_must_use = \"deny\"",
            "result_large_err = \"warn\"",
            "todo = \"deny\"",
            "unimplemented = \"deny\"",
        ] {
            if !manifest_text.contains(required) {
                violations.push(format!(
                    "{} missing required lint '{required}'",
                    manifest_path.display()
                ));
            }
        }
        return violations;
    }

    let has_workspace_lints = manifest_text
        .split("[lints]")
        .nth(1)
        .is_some_and(|section| {
            let next_header = section.find("\n[").unwrap_or(section.len());
            section[..next_header].contains("workspace = true")
        });
    if !has_workspace_lints {
        violations.push(format!(
            "{} must declare [lints] workspace = true",
            manifest_path.display()
        ));
    }
    violations
}

#[test]
fn all_workspace_members_inherit_workspace_lints() {
    let root = workspace_root();
    let root_manifest = fs::read_to_string(root.join("Cargo.toml")).expect("read root Cargo.toml");
    assert!(
        root_manifest.contains("await_holding_lock = \"deny\""),
        "root Cargo.toml must deny await_holding_lock"
    );

    let mut violations = Vec::new();
    for group in ["crates", "bins"] {
        let base = root.join(group);
        let Ok(entries) = fs::read_dir(&base) else {
            continue;
        };
        for entry in entries.flatten() {
            let pkg_dir = entry.path();
            let manifest_path = pkg_dir.join("Cargo.toml");
            if !pkg_dir.is_dir() || !manifest_path.exists() {
                continue;
            }
            let dir_name = pkg_dir
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or_default();
            let manifest_text = fs::read_to_string(&manifest_path).expect("read member Cargo.toml");
            violations.extend(validate_member_lint_manifest(
                dir_name,
                &manifest_path,
                &manifest_text,
            ));
        }
    }

    assert!(
        violations.is_empty(),
        "Workspace lint inheritance violations:\n{}",
        violations.join("\n")
    );
}

#[test]
fn negative_member_lints_rejects_missing_await_holding_lock_on_custom_lint_crates() {
    for crate_dir in ["lody-mobile-uniffi", "lody-win-pipe-acl"] {
        let missing_lock_lint = r#"
[lints.rust]
unused_must_use = "deny"

[lints.clippy]
await_holding_refcell_ref = "deny"
dbg_macro = "deny"
large_futures = "warn"
let_underscore_must_use = "deny"
result_large_err = "warn"
todo = "deny"
unimplemented = "deny"
"#;
        let violations =
            validate_member_lint_manifest(crate_dir, Path::new("Cargo.toml"), missing_lock_lint);
        assert!(
            violations
                .iter()
                .any(|v| v.contains("await_holding_lock = \"deny\"")),
            "expected rejection for {crate_dir} missing await_holding_lock, got: {violations:?}"
        );
    }
}

#[test]
fn multiline_and_comment_bypass_pattern_gates_catch_split_calls_without_string_false_positives() {
    let i6_multiline = r#"
fn bad(err: &MyErr) -> bool {
    err
        .message()
        /* split */
        .contains(
            "needle"
        )
        || err
            .message
            .starts_with("prefix")
        || err
            .message()
            .strip_prefix("x")
            .is_some()
}
"#;
    let i6_cleaned = strip_comments_preserve_newlines(&strip_cfg_test_items(i6_multiline));
    assert_eq!(count_i6_error_message_matches(&i6_cleaned), 3);

    let i6_strings_only = r##"
fn ok() -> &'static str {
    let a = "err.message().contains(\"x\")";
    let b = r#"err.message.starts_with("y")"#;
    // err.message().strip_prefix("z")
    a
}
"##;
    let i6_strings_cleaned =
        strip_comments_preserve_newlines(&strip_cfg_test_items(i6_strings_only));
    assert_eq!(count_i6_error_message_matches(&i6_strings_cleaned), 0);

    let swallow_multiline = r#"
fn bad_swallows() {
    let _
        = std::time::SystemTime
            ::now();
    let _t = std::time::Instant
        ::now();
    foo()
        .ok()
        ;
    match bar() {
        Ok(v) => drop(v),
        Err(_) => {
        }
    }
    baz()
        .map_err(|err|
            err.to_string()
        )
        .unwrap();
    qux()
        .expect(
            "boom"
        );
}
"#;
    let swallow_cleaned =
        strip_comments_preserve_newlines(&strip_cfg_test_items(swallow_multiline));
    let counts = SideEffectCounts::from_code(&swallow_cleaned);
    assert_eq!(counts.system_time_now, 1);
    assert_eq!(counts.instant_now, 1);
    assert_eq!(counts.let_underscore, 1);
    assert_eq!(counts.ok_swallow, 1);
    assert_eq!(counts.err_brace_swallow, 1);
    assert_eq!(counts.map_err_to_string, 1);
    assert_eq!(counts.prod_unwrap, 1);
    assert_eq!(counts.prod_expect, 1);

    let stdio_multiline = r#"
fn noisy() {
    println!
        ("hi");
    fingerprint!("safe");
}
"#;
    let stdio_cleaned = strip_comments_preserve_newlines(&strip_cfg_test_items(stdio_multiline));
    assert_eq!(
        detect_direct_stdio_macros(&stdio_cleaned),
        vec!["println!("]
    );

    let tracing_multiline = r#"
fn bad_init(sub: Sub) {
    sub
        .try_init()
        .ok();
}
"#;
    let tracing_cleaned =
        strip_comments_preserve_newlines(&strip_cfg_test_items(tracing_multiline));
    assert_eq!(
        detect_tracing_subscriber_init(&tracing_cleaned),
        vec![".try_init("]
    );
}

#[test]
fn strip_cfg_test_items_preserves_production_code_after_test_items() {
    let sample = r##"
#[cfg(test)]
use some_crate::TestHelper;

fn prod_before() {
    let s = "#[cfg(test)] mod fake {}";
}

#[cfg(test)]
mod tests {
    fn helper() {
        let braces = "}}";
        let _ = 1;
    }
}

#[cfg(test)]
pub(crate) fn test_only_method() -> usize {
    1.unwrap()
}

fn prod_after() -> usize {
    42
}
"##;
    let stripped = strip_cfg_test_items(sample);
    assert!(stripped.contains("fn prod_before()"));
    assert!(stripped.contains("fn prod_after() -> usize"));
    assert!(stripped.contains("#[cfg(test)] mod fake {}"));
    assert!(!stripped.contains("TestHelper"));
    assert!(!stripped.contains("let _ = 1"));
    assert!(!stripped.contains("1.unwrap()"));
    assert_eq!(stripped.lines().count(), sample.lines().count());
}

fn count_enum_variants(source: &str, enum_name: &str) -> Result<usize, String> {
    let cleaned = strip_comments_preserve_newlines(source);
    let needle = format!("pub enum {enum_name}");
    let mut search_from = 0usize;
    let body_start = loop {
        let Some(rel) = cleaned[search_from..].find(&needle) else {
            return Err(format!("could not find `pub enum {enum_name}`"));
        };
        let after_name = search_from + rel + needle.len();
        let next_char = cleaned[after_name..].chars().next();
        if next_char.is_some_and(is_ascii_ident_char) {
            search_from = after_name;
            continue;
        }
        let Some(open_rel) = cleaned[after_name..].find('{') else {
            return Err(format!("could not find opening brace for `{enum_name}`"));
        };
        break after_name + open_rel + 1;
    };

    let mut idx = body_start;
    let mut brace_depth = 1usize;
    let mut paren_depth = 0usize;
    let mut angle_depth = 0usize;
    let mut variant_start = body_start;
    let mut count = 0usize;

    let count_segment = |segment: &str| -> bool {
        let mut rest = segment.trim();
        while let Some(attr_end) = parse_attribute_end(rest, 0) {
            rest = rest[attr_end..].trim();
        }
        !rest.is_empty()
    };

    while idx < cleaned.len() && brace_depth > 0 {
        if let Some(next) = try_skip_token(&cleaned, idx) {
            idx = next;
            continue;
        }
        let Some(ch) = cleaned[idx..].chars().next() else {
            break;
        };
        match ch {
            '{' => brace_depth += 1,
            '}' => {
                brace_depth -= 1;
                if brace_depth == 0 {
                    if count_segment(&cleaned[variant_start..idx]) {
                        count += 1;
                    }
                    return Ok(count);
                }
            }
            '(' => paren_depth += 1,
            ')' => paren_depth = paren_depth.saturating_sub(1),
            '<' => angle_depth += 1,
            '>' => angle_depth = angle_depth.saturating_sub(1),
            ',' if brace_depth == 1 && paren_depth == 0 && angle_depth == 0 => {
                if count_segment(&cleaned[variant_start..idx]) {
                    count += 1;
                }
                variant_start = idx + 1;
            }
            _ => {}
        }
        idx += ch.len_utf8();
    }

    Err(format!("unterminated `pub enum {enum_name}`"))
}

fn app_server_next_prod_loc(root: &Path) -> usize {
    let next_dir = root.join("bins/lody-app-server/src/next");
    let mut files = Vec::new();
    collect_rs_files(&next_dir, &mut files);
    let test_modules = cfg_test_path_modules(&files);
    files
        .into_iter()
        .filter(|file| {
            file.file_name().and_then(|n| n.to_str()) != Some("test_support.rs")
                && !test_modules.contains(&fs::canonicalize(file).unwrap_or_else(|_| file.clone()))
        })
        .map(|file| {
            let content = fs::read_to_string(&file).expect("read next rs file");
            strip_cfg_test_items(&content)
                .lines()
                .filter(|line| !line.trim().is_empty())
                .count()
        })
        .sum()
}

#[test]
fn desktop_next_action_variants_never_grow() {
    let root = workspace_root();
    let path = root.join("crates/lody-app-protocol/src/next.rs");
    let content = fs::read_to_string(&path).expect("read lody-app-protocol/src/next.rs");
    let variant_count =
        count_enum_variants(&content, "DesktopNextAction").expect("parse DesktopNextAction enum");
    assert!(
        variant_count <= MAX_DESKTOP_NEXT_ACTION_VARIANTS,
        "DesktopNextAction ratchet exceeded: {variant_count} > {MAX_DESKTOP_NEXT_ACTION_VARIANTS}. \
         Do not add new DesktopNextAction variants; add canonical typed methods to METHOD_CATALOG in lody-app-protocol instead."
    );
}

fn app_server_router_helpers_prod_loc(root: &Path) -> usize {
    let src_dir = root.join("bins/lody-app-server/src");
    let mut files = Vec::new();
    if let Ok(entries) = fs::read_dir(&src_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
                continue;
            };
            if path.is_file() && name.starts_with("router_helpers") && name.ends_with(".rs") {
                files.push(path);
            }
        }
    }
    let ws_dir = src_dir.join("router_helpers_workspace");
    if ws_dir.is_dir() {
        collect_rs_files(&ws_dir, &mut files);
    }
    let test_modules = cfg_test_path_modules(&files);
    files
        .into_iter()
        .filter(|file| {
            !test_modules.contains(&fs::canonicalize(file).unwrap_or_else(|_| file.clone()))
        })
        .map(|file| {
            let content = fs::read_to_string(&file).expect("read router_helpers rs file");
            strip_cfg_test_items(&content)
                .lines()
                .filter(|line| !line.trim().is_empty())
                .count()
        })
        .sum()
}

#[test]
fn app_server_next_prod_loc_never_grows() {
    let root = workspace_root();
    let loc = app_server_next_prod_loc(&root);
    assert!(
        loc <= MAX_APP_SERVER_NEXT_PROD_LOC,
        "bins/lody-app-server/src/next production LOC ratchet exceeded: {loc} > {MAX_APP_SERVER_NEXT_PROD_LOC}. \
         Do not grow bins/lody-app-server/src/next; move domain logic into lody-app-service, lody-mobile-projection, or lody-client instead."
    );
}

#[test]
fn app_server_router_helpers_prod_loc_does_not_exceed_ratchet() {
    let root = workspace_root();
    let loc = app_server_router_helpers_prod_loc(&root);
    assert!(
        loc <= MAX_APP_SERVER_ROUTER_HELPERS_PROD_LOC,
        "bins/lody-app-server/src/router_helpers production LOC ratchet exceeded: {loc} > {MAX_APP_SERVER_ROUTER_HELPERS_PROD_LOC}. \
         Do not grow router_helpers; move domain logic into lody-app-service, lody-mobile-projection, or lody-client instead."
    );
}

#[test]
fn panic_safety_deny_attributes_stay_enabled() {
    let root = workspace_root();
    let required_lints = [
        "clippy::unwrap_used",
        "clippy::expect_used",
        "clippy::panic",
        "clippy::unreachable",
        "clippy::todo",
        "clippy::unimplemented",
        "clippy::indexing_slicing",
        "clippy::string_slice",
        "clippy::get_unwrap",
        "clippy::unwrap_in_result",
        "clippy::panic_in_result_fn",
    ];
    for rel in [
        "bins/lody-app-server/src/lib.rs",
        "bins/lody-app-server/src/main.rs",
        "crates/lody-client/src/lib.rs",
    ] {
        let content = fs::read_to_string(root.join(rel))
            .unwrap_or_else(|e| panic!("failed to read {rel}: {e}"));
        let compact: String = content.chars().filter(|c| !c.is_whitespace()).collect();
        assert!(
            compact.contains("#![cfg_attr(not(test),deny("),
            "{rel} must keep #![cfg_attr(not(test), deny(...))] for panic-safety lints"
        );
        for lint in required_lints {
            assert!(
                compact.contains(lint),
                "{rel} is missing required panic-safety deny lint {lint}"
            );
        }
    }
}
