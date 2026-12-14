#![forbid(unsafe_code)]

use cargo_metadata::{CargoOpt, DependencyKind, Metadata, MetadataCommand, PackageId};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_LINES_PER_FILE: usize = 3000;
const MAX_PRODUCTION_SYSTEM_TIME_NOW: usize = 1;
const MAX_PRODUCTION_INSTANT_NOW: usize = 1;
const MAX_PRODUCTION_LET_UNDERSCORE: usize = 0;
const MAX_PRODUCTION_OK_SWALLOW: usize = 16;
const MAX_PRODUCTION_ERR_BRACE_SWALLOW: usize = 1;
const MAX_PRODUCTION_MAP_ERR_TO_STRING: usize = 2;
const MAX_PRODUCTION_UNWRAP: usize = 0;
const MAX_PRODUCTION_EXPECT: usize = 38;
const MAX_ENTRY_JSON_MACROS: usize = 233;
const MAX_RUNTIME_MESSAGE_MATCHING: usize = 0;

const DAEMON_CRATES: [&str; 8] = [
    "lody-daemon",
    "lody-kernel",
    "lody-app",
    "lody-runtime",
    "lody-sqlite",
    "lody-sandbox",
    "lody-worktree",
    "lody-entry",
];

const L3_ASSEMBLY_ROOTS: [&str; 3] = ["lody", "lody-app-server", "lody-mobile-uniffi"];
const TEST_OR_CONFORMANCE_CRATES: [&str; 3] = ["lody-conformance", "lody-sim", "lody-arch-check"];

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
    workspace_pkg_ids: BTreeMap<String, String>,
    resolved_id_to_name: BTreeMap<String, String>,
    resolved_normal_by_id: BTreeMap<String, Vec<String>>,
}

impl DagModel {
    fn from_metadata(metadata: &Metadata) -> Self {
        let mut id_to_name: BTreeMap<&PackageId, String> = BTreeMap::new();
        let mut workspace_names = BTreeSet::new();
        let mut workspace_pkg_ids = BTreeMap::new();
        let mut resolved_id_to_name = BTreeMap::new();
        let workspace_members: BTreeSet<&PackageId> = metadata.workspace_members.iter().collect();

        for pkg in &metadata.packages {
            id_to_name.insert(&pkg.id, pkg.name.to_string());
            resolved_id_to_name.insert(pkg.id.repr.clone(), pkg.name.to_string());
            if workspace_members.contains(&pkg.id) {
                workspace_names.insert(pkg.name.to_string());
                workspace_pkg_ids.insert(pkg.name.to_string(), pkg.id.repr.clone());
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
    allowed_internal.insert("lody-wire", BTreeSet::from(["lody-ports"]));
    allowed_internal.insert("lody-app-protocol", BTreeSet::from(["lody-ports"]));
    allowed_internal.insert("lody-win-pipe-acl", BTreeSet::new());
    allowed_internal.insert(
        "lody-core",
        BTreeSet::from(["lody-ports", "lody-telemetry"]),
    );
    allowed_internal.insert(
        "lody-client",
        BTreeSet::from(["lody-core", "lody-ports", "lody-telemetry"]),
    );
    allowed_internal.insert(
        "lody-mobile-uniffi",
        BTreeSet::from(["lody-client", "lody-core", "lody-ports", "lody-telemetry"]),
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
            "lody-kernel",
            "lody-ports",
            "lody-telemetry",
        ]),
    );
    allowed_internal.insert(
        "lody-entry",
        BTreeSet::from([
            "lody-app",
            "lody-ports",
            "lody-env",
            "lody-telemetry",
            "lody-wire",
        ]),
    );
    allowed_internal.insert(
        "lody-agent",
        BTreeSet::from(["lody-ports", "lody-telemetry"]),
    );
    for leaf in [
        "lody-sqlite",
        "lody-sandbox",
        "lody-worktree",
        "lody-engine",
    ] {
        allowed_internal.insert(leaf, BTreeSet::from(["lody-ports", "lody-telemetry"]));
    }
    allowed_internal.insert(
        "lody-backend",
        BTreeSet::from(["lody-core", "lody-ports", "lody-telemetry"]),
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
        if !model.workspace_names.contains(pkg_name)
            && pkg_name != "lody-agent"
            && pkg_name != "lody-daemon"
        {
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
                if dep_name == "lody-backend" && pkg_name == "lody" && !edge.optional {
                    violations.push(
                        "rule 4 violation: bins/lody must keep lody-backend optional under connected feature"
                            .to_string(),
                    );
                }
            }

            if let Some(allowed) = allowed_internal.get(pkg_name.as_str())
                && model.workspace_names.contains(dep_name)
                && !allowed.contains(dep_name)
            {
                violations.push(format!(
                    "hexagonal boundary violation: {pkg_name} -> {dep_name}"
                ));
            }

            if matches!(
                pkg_name.as_str(),
                "lody-kernel" | "lody-ports" | "lody-env" | "lody-wire" | "lody-app-protocol"
            ) && forbidden_io_deps.contains(dep_name)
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
                    "lody-win-pipe-acl" | "portable-pty" | "rquickjs" | "axum" | "native-tls"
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

    // Rule 3a: `lody-daemon` and its internal crates must not depend on `lody-client`.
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
                        | "lody-daemon"
                        | "lody-kernel"
                        | "lody-app"
                        | "lody-runtime"
                        | "lody-sqlite"
                        | "lody-sandbox"
                        | "lody-worktree"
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

fn try_skip_string_or_char(content: &str, idx: usize) -> Option<usize> {
    let bytes = content.as_bytes();
    if let Some(end) = try_skip_raw_string(bytes, idx) {
        return Some(end);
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
                return Some(cur + 1);
            }
            cur += 1;
        }
        return Some(bytes.len());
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
                return Some(cur + 1);
            }
        } else if let Some(ch) = content[after..].chars().next()
            && ch != '\''
            && ch != '\n'
        {
            let next_idx = after + ch.len_utf8();
            if bytes.get(next_idx) == Some(&b'\'') {
                return Some(next_idx + 1);
            }
        }
    }
    None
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

#[test]
fn crate_dependency_dag_matches_four_layer_and_hexagonal_rules() {
    let metadata = load_workspace_metadata();
    let model = DagModel::from_metadata(&metadata);
    let violations = validate_architecture_dag(&model);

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
        "lody-daemon",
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
            "lody-daemon",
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
fn negative_rule_4_rejects_lody_backend_outside_l3_assembly_roots() {
    for internal_pkg in [
        "lody-core",
        "lody-client",
        "lody-daemon",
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

    // bins/lody must keep lody-backend optional under connected feature.
    let mut non_optional_lody = DagModel::default();
    non_optional_lody.workspace_names.insert("lody".to_string());
    non_optional_lody
        .workspace_names
        .insert("lody-backend".to_string());
    non_optional_lody.normal_deps.insert(
        "lody".to_string(),
        vec![DepEdge {
            target: "lody-backend".to_string(),
            optional: false,
        }],
    );
    let violations = validate_architecture_dag(&non_optional_lody);
    assert!(
        violations.iter().any(|v| v.contains("optional")),
        "expected rule 4 rejection for non-optional lody -> lody-backend, got: {violations:?}"
    );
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
    let forbidden = ["println!(", "print!(", "eprintln!(", "eprint!("];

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
        let prod = strip_cfg_test_items(&content);
        for (idx, line) in prod.lines().enumerate() {
            for pat in forbidden {
                if line.contains(pat) {
                    violations.push(format!(
                        "direct stdio macro {pat} in library crate {crate_name} at {}:{}",
                        file.display(),
                        idx + 1
                    ));
                }
            }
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
    let allowed_clock_file = root.join("crates/runtime/src/system_effects.rs");
    let mut system_time_now = 0usize;
    let mut instant_now = 0usize;
    let mut let_underscore = 0usize;
    let mut ok_swallow = 0usize;
    let mut err_brace_swallow = 0usize;
    let mut map_err_to_string = 0usize;
    let mut prod_unwrap = 0usize;
    let mut prod_expect = 0usize;
    let mut entry_json_macros = 0usize;
    let mut clock_violations = Vec::new();

    for (crate_name, file) in production_src_files(&root) {
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_comments_preserve_newlines(&strip_cfg_test_items(&content));
        let file_system_time = prod.matches("SystemTime::now").count();
        let file_instant = prod.matches("Instant::now").count();
        if (file_system_time > 0 || file_instant > 0) && file != allowed_clock_file {
            clock_violations.push(format!(
                "direct clock call outside system_effects.rs in {} (SystemTime::now={file_system_time}, Instant::now={file_instant})",
                file.display()
            ));
        }
        system_time_now += file_system_time;
        instant_now += file_instant;
        let_underscore += prod.matches("let _ =").count();
        ok_swallow += prod.matches(".ok();").count();
        err_brace_swallow += prod.matches("Err(_) => {}").count();
        map_err_to_string += prod.matches(".map_err(|e| e.to_string())").count();
        prod_unwrap += prod.matches(".unwrap()").count();
        prod_expect += prod.matches(".expect(").count();
        if crate_name == "entry" {
            entry_json_macros += prod.matches("json!(").count();
        }
    }

    assert!(
        clock_violations.is_empty(),
        "Clock isolation violations:\n{}",
        clock_violations.join("\n")
    );
    assert!(
        system_time_now <= MAX_PRODUCTION_SYSTEM_TIME_NOW,
        "SystemTime::now ratchet exceeded: {system_time_now} > {MAX_PRODUCTION_SYSTEM_TIME_NOW}"
    );
    assert!(
        instant_now <= MAX_PRODUCTION_INSTANT_NOW,
        "Instant::now ratchet exceeded: {instant_now} > {MAX_PRODUCTION_INSTANT_NOW}"
    );
    assert!(
        let_underscore == MAX_PRODUCTION_LET_UNDERSCORE,
        "let _ = swallow ratchet exceeded: {let_underscore} > {MAX_PRODUCTION_LET_UNDERSCORE}"
    );
    assert!(
        ok_swallow <= MAX_PRODUCTION_OK_SWALLOW,
        ".ok(); swallow ratchet exceeded: {ok_swallow} > {MAX_PRODUCTION_OK_SWALLOW}"
    );
    assert!(
        err_brace_swallow <= MAX_PRODUCTION_ERR_BRACE_SWALLOW,
        "Err(_) => {{}} swallow ratchet exceeded: {err_brace_swallow} > {MAX_PRODUCTION_ERR_BRACE_SWALLOW}"
    );
    assert!(
        map_err_to_string <= MAX_PRODUCTION_MAP_ERR_TO_STRING,
        ".map_err(|e| e.to_string()) ratchet exceeded: {map_err_to_string} > {MAX_PRODUCTION_MAP_ERR_TO_STRING}"
    );
    assert!(
        prod_unwrap == MAX_PRODUCTION_UNWRAP,
        "production .unwrap() ratchet exceeded: {prod_unwrap} > {MAX_PRODUCTION_UNWRAP}"
    );
    assert!(
        prod_expect <= MAX_PRODUCTION_EXPECT,
        "production .expect() ratchet exceeded: {prod_expect} > {MAX_PRODUCTION_EXPECT}"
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
    let forbidden = ["tracing_subscriber", "set_global_default", ".try_init("];

    for (crate_name, file) in production_src_files(&root) {
        if crate_name == "telemetry" {
            continue;
        }
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_cfg_test_items(&content);
        for (idx, line) in prod.lines().enumerate() {
            for pat in forbidden {
                if line.contains(pat) {
                    violations.push(format!(
                        "tracing subscriber init pattern '{pat}' outside crates/telemetry in {}:{}",
                        file.display(),
                        idx + 1
                    ));
                }
            }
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
    let patterns = [
        ".message.contains(",
        ".message.starts_with(",
        ".message.strip_prefix(",
        ".message().contains(",
        ".message().starts_with(",
        ".message().strip_prefix(",
    ];
    let mut counts_by_crate: BTreeMap<String, usize> = BTreeMap::new();

    for (crate_name, file) in production_src_files(&root) {
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_comments_preserve_newlines(&strip_cfg_test_items(&content));
        let count: usize = patterns.iter().map(|pat| prod.matches(pat).count()).sum();
        if count > 0 {
            *counts_by_crate.entry(crate_name).or_insert(0) += count;
        }
    }

    assert!(
        counts_by_crate.is_empty(),
        "I-6 violation: production code must have {MAX_RUNTIME_MESSAGE_MATCHING} .message string matches, found: {counts_by_crate:?}"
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
            if matches!(dir_name, "lody-win-pipe-acl" | "lody-mobile-uniffi") {
                for required in [
                    "unused_must_use = \"deny\"",
                    "dbg_macro = \"deny\"",
                    "let_underscore_must_use = \"deny\"",
                    "todo = \"deny\"",
                ] {
                    if !manifest_text.contains(required) {
                        violations.push(format!(
                            "{} missing required lint '{required}'",
                            manifest_path.display()
                        ));
                    }
                }
                continue;
            }
            let has_workspace_lints =
                manifest_text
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
        }
    }

    assert!(
        violations.is_empty(),
        "Workspace lint inheritance violations:\n{}",
        violations.join("\n")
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
