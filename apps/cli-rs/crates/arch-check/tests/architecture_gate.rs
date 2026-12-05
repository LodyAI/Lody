#![forbid(unsafe_code)]

use cargo_metadata::{DependencyKind, MetadataCommand};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

const MAX_LINES_PER_FILE: usize = 3000;
const MAX_PRODUCTION_SYSTEM_TIME_NOW: usize = 2;
const MAX_PRODUCTION_INSTANT_NOW: usize = 2;
const MAX_PRODUCTION_LET_UNDERSCORE: usize = 0;
const MAX_PRODUCTION_UNWRAP: usize = 0;
const MAX_PRODUCTION_EXPECT: usize = 42;
const MAX_ENTRY_JSON_MACROS: usize = 230;

fn workspace_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("workspace root")
        .to_path_buf()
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
            for file in files {
                results.push((name.to_string(), file));
            }
        }
    }
    results.sort_by(|a, b| a.1.cmp(&b.1));
    results
}

fn strip_cfg_test_tail(content: &str) -> &str {
    content
        .find("#[cfg(test)]")
        .map_or(content, |idx| &content[..idx])
}

#[test]
fn crate_dependency_dag_matches_hexagonal_rules() {
    let root = workspace_root();
    let manifest = root.join("Cargo.toml");
    let metadata = MetadataCommand::new()
        .manifest_path(&manifest)
        .no_deps()
        .exec()
        .expect("cargo metadata");

    let workspace_names: BTreeSet<String> = metadata
        .packages
        .iter()
        .map(|p| p.name.to_string())
        .collect();

    let mut allowed_internal: BTreeMap<&str, BTreeSet<&str>> = BTreeMap::new();
    allowed_internal.insert("lody-kernel", BTreeSet::new());
    allowed_internal.insert("lody-ports", BTreeSet::new());
    allowed_internal.insert("lody-env", BTreeSet::new());
    allowed_internal.insert("lody-telemetry", BTreeSet::new());
    allowed_internal.insert("lody-wire", BTreeSet::from(["lody-ports"]));
    allowed_internal.insert(
        "lody-app",
        BTreeSet::from(["lody-kernel", "lody-ports", "lody-telemetry"]),
    );
    allowed_internal.insert(
        "lody-runtime",
        BTreeSet::from(["lody-app", "lody-kernel", "lody-ports", "lody-telemetry"]),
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
    for leaf in [
        "lody-sqlite",
        "lody-acp",
        "lody-sandbox",
        "lody-worktree",
        "lody-engine",
        "lody-backend",
    ] {
        allowed_internal.insert(leaf, BTreeSet::from(["lody-ports", "lody-telemetry"]));
    }

    let forbidden_io_deps = BTreeSet::from([
        "tokio",
        "reqwest",
        "rusqlite",
        "axum",
        "portable-pty",
        "rquickjs",
    ]);

    let mut violations = Vec::new();
    for pkg in &metadata.packages {
        let pkg_name = pkg.name.as_str();
        for dep in &pkg.dependencies {
            if dep.kind != DependencyKind::Normal {
                continue;
            }
            let dep_name = dep.name.as_str();
            if dep_name == "lody-backend" && pkg_name != "lody" {
                violations.push(format!("{pkg_name} must never depend on lody-backend"));
            }
            if dep_name == "lody-backend" && pkg_name == "lody" && !dep.optional {
                violations.push("bins/lody must keep lody-backend optional under connected feature".to_string());
            }
            if let Some(allowed) = allowed_internal.get(pkg_name)
                && workspace_names.contains(dep_name)
                && !allowed.contains(dep_name)
            {
                violations.push(format!(
                    "hexagonal boundary violation: {pkg_name} -> {dep_name}"
                ));
            }
            if matches!(
                pkg_name,
                "lody-kernel" | "lody-ports" | "lody-env" | "lody-wire"
            ) && forbidden_io_deps.contains(dep_name)
            {
                violations.push(format!(
                    "purity violation: {pkg_name} must not depend on IO/async crate {dep_name}"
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
fn workspace_sources_have_zero_comments_and_respect_file_line_ceiling() {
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
        for (idx, line) in lines.iter().enumerate() {
            let trimmed = line.trim_start();
            if trimmed.starts_with("//") || trimmed.starts_with("/*") {
                violations.push(format!(
                    "comment forbidden at {}:{}: {}",
                    file.display(),
                    idx + 1,
                    trimmed
                ));
            }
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
        if crate_name == "lody"
            || file
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                == Some("bin")
        {
            continue;
        }
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_cfg_test_tail(&content);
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
    let mut prod_unwrap = 0usize;
    let mut prod_expect = 0usize;
    let mut entry_json_macros = 0usize;
    let mut clock_violations = Vec::new();

    for (crate_name, file) in production_src_files(&root) {
        let content = fs::read_to_string(&file).expect("read rs file");
        let prod = strip_cfg_test_tail(&content);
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
        let prod = strip_cfg_test_tail(&content);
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
