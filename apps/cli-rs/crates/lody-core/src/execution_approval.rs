//! Owner-approval content hashing and user-facing messages for shared execution
//! surfaces in encrypted workspaces (stdio MCP servers and worktree scripts).
//!
//! Byte-for-byte parity with `apps/cli/src/lib/execution-approval.ts` so an
//! approval granted in either TypeScript or Rust mode validates identically.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::cmp::Ordering;
use std::collections::BTreeMap;

pub const KIND_MCP_STDIO: &str = "mcp-stdio";
pub const KIND_WORKTREE_SETUP: &str = "worktree-setup";
pub const KIND_WORKTREE_CLEANUP: &str = "worktree-cleanup";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorktreeScriptPhase {
    Setup,
    Cleanup,
}

impl WorktreeScriptPhase {
    pub fn kind(self) -> &'static str {
        match self {
            Self::Setup => KIND_WORKTREE_SETUP,
            Self::Cleanup => KIND_WORKTREE_CLEANUP,
        }
    }
}

/// Exactly what a machine would run, shown to its owner in Settings > Machines.
/// Environment values are never included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionApprovalItem {
    pub hash: String,
    pub kind: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_names: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scripts: Option<BTreeMap<String, String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

/// Compares strings in JavaScript UTF-16 code-unit order (`a < b ? -1 : a > b ? 1 : 0`).
fn cmp_js_utf16(a: &str, b: &str) -> Ordering {
    a.encode_utf16().cmp(b.encode_utf16())
}

fn sha256_hex(input: &str) -> String {
    hex::encode(Sha256::digest(input.as_bytes()))
}

fn serialize_json_str(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_owned())
}

/// Computes the approval item and content hash for a shared stdio MCP server.
///
/// Matches TS `stdioApprovalItem`:
/// - `env` entries are sorted by key in JS UTF-16 code-unit order and hashed as `[key, value]` pairs.
/// - `args` preserves its original order.
/// - `envPassthrough` is sorted in JS UTF-16 code-unit order.
/// - `envNames` is `[...sortedEnvKeys, ...sortedPassthrough]` (values are never included).
pub fn stdio_approval_item(
    id: &str,
    command: &str,
    args: &[String],
    env: &BTreeMap<String, String>,
    env_passthrough: &[String],
) -> ExecutionApprovalItem {
    let mut env_entries: Vec<(&str, &str)> =
        env.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
    env_entries.sort_by(|(a, _), (b, _)| cmp_js_utf16(a, b));

    let mut passthrough: Vec<&str> = env_passthrough.iter().map(String::as_str).collect();
    passthrough.sort_by(|a, b| cmp_js_utf16(a, b));

    let env_json: Vec<Value> = env_entries.iter().map(|(k, v)| json!([k, v])).collect();
    let payload = serde_json::to_string(&json!([
        KIND_MCP_STDIO,
        id,
        command,
        args,
        env_json,
        passthrough
    ]))
    .unwrap_or_default();

    let mut env_names = Vec::with_capacity(env_entries.len() + passthrough.len());
    env_names.extend(env_entries.iter().map(|(k, _)| (*k).to_owned()));
    env_names.extend(passthrough.iter().map(|k| (*k).to_owned()));

    ExecutionApprovalItem {
        hash: sha256_hex(&payload),
        kind: KIND_MCP_STDIO.to_owned(),
        id: id.to_owned(),
        command: Some(command.to_owned()),
        args: Some(args.to_vec()),
        env_names: Some(env_names),
        scripts: None,
        timeout_ms: None,
    }
}

/// Computes the approval item and content hash for a shared worktree setup or cleanup script.
///
/// Matches TS `scriptApprovalItem`:
/// - `scripts` object keys are serialized in JS UTF-16 code-unit order.
/// - `timeoutMs` hashes as `null` when `None`, and is omitted from the item JSON.
pub fn script_approval_item(
    phase: WorktreeScriptPhase,
    repo_full_name: &str,
    scripts: &BTreeMap<String, String>,
    timeout_ms: Option<u64>,
) -> ExecutionApprovalItem {
    let mut sorted_scripts: Vec<(&str, &str)> = scripts
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    sorted_scripts.sort_by(|(a, _), (b, _)| cmp_js_utf16(a, b));

    let kind = phase.kind();
    let mut payload = String::new();
    payload.push('[');
    payload.push_str(&serialize_json_str(kind));
    payload.push(',');
    payload.push_str(&serialize_json_str(repo_full_name));
    payload.push(',');
    payload.push('{');
    for (idx, (key, value)) in sorted_scripts.iter().enumerate() {
        if idx > 0 {
            payload.push(',');
        }
        payload.push_str(&serialize_json_str(key));
        payload.push(':');
        payload.push_str(&serialize_json_str(value));
    }
    payload.push('}');
    payload.push(',');
    match timeout_ms {
        Some(ms) => payload.push_str(&ms.to_string()),
        None => payload.push_str("null"),
    }
    payload.push(']');

    ExecutionApprovalItem {
        hash: sha256_hex(&payload),
        kind: kind.to_owned(),
        id: repo_full_name.to_owned(),
        command: None,
        args: None,
        env_names: None,
        scripts: Some(scripts.clone()),
        timeout_ms,
    }
}

/// User-facing reason text matching TS `needsOwnerApproval(item)`.
pub fn needs_owner_approval(item: &ExecutionApprovalItem, hostname: &str) -> String {
    if item.kind == KIND_MCP_STDIO {
        format!(
            "MCP server {} was not run on {hostname}. Its owner approves the exact content in Settings > Machines.",
            item.id
        )
    } else {
        let phase = item
            .kind
            .strip_prefix("worktree-")
            .unwrap_or(item.kind.as_str());
        format!(
            "The {phase} script of {} was not run on {hostname}. Its owner approves the exact content in Settings > Machines.",
            item.id
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect()
    }

    fn strs(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_owned()).collect()
    }

    /// Golden fixtures generated directly from `apps/cli/src/lib/execution-approval.ts`
    /// (`stdioApprovalItem`, `scriptApprovalItem`, `needsOwnerApproval`).
    #[test]
    fn hashes_and_items_match_typescript_fixtures_byte_for_byte() {
        let minimal = stdio_approval_item("srv-min", "npx", &[], &BTreeMap::new(), &[]);
        assert_eq!(
            minimal.hash,
            "ea00e6904edf9e37ead633a3274c0f400bbe9ebd94bf5d04d850462254efd8dd"
        );
        assert_eq!(
            serde_json::to_value(&minimal).unwrap(),
            json!({
                "hash": "ea00e6904edf9e37ead633a3274c0f400bbe9ebd94bf5d04d850462254efd8dd",
                "kind": "mcp-stdio",
                "id": "srv-min",
                "command": "npx",
                "args": [],
                "envNames": []
            })
        );

        let full = stdio_approval_item(
            "srv-full",
            "${MCP_BIN}/server",
            &strs(&["--z", "--a", "path/with/slash", "quote\"back\\slash"]),
            &map(&[
                ("Z_KEY", "z-secret"),
                ("a_key", "a-val\nline2"),
                ("API_KEY", "${SECRET_TOKEN}"),
                ("0_NUM", "zero"),
                ("OVERRIDE", "explicit"),
            ]),
            &strs(&["PATH", "HOME", "OVERRIDE", "ALPHA"]),
        );
        assert_eq!(
            full.hash,
            "ebafe034c7b5e338f765e4130ccd9411e44c53937c3819e76a031650e5e3e15e"
        );
        assert_eq!(
            full.env_names.as_deref(),
            Some(
                strs(&[
                    "0_NUM", "API_KEY", "OVERRIDE", "Z_KEY", "a_key", "ALPHA", "HOME", "OVERRIDE",
                    "PATH"
                ])
                .as_slice()
            )
        );
        let full_json = serde_json::to_string(&full).unwrap();
        assert!(!full_json.contains("z-secret"));
        assert!(!full_json.contains("${SECRET_TOKEN}"));

        // Changing a single env value produces a different hash.
        let full_changed = stdio_approval_item(
            "srv-full",
            "${MCP_BIN}/server",
            &strs(&["--z", "--a", "path/with/slash", "quote\"back\\slash"]),
            &map(&[
                ("Z_KEY", "z-secret-changed"),
                ("a_key", "a-val\nline2"),
                ("API_KEY", "${SECRET_TOKEN}"),
                ("0_NUM", "zero"),
                ("OVERRIDE", "explicit"),
            ]),
            &strs(&["PATH", "HOME", "OVERRIDE", "ALPHA"]),
        );
        assert_ne!(full_changed.hash, full.hash);

        // JS UTF-16 code-unit sort order (U+1F600 surrogate 0xD83D < U+FF01 0xFF01).
        let utf16 = stdio_approval_item(
            "srv-u16",
            "tool",
            &[],
            &map(&[("\u{FF01}", "fullwidth-bang"), ("\u{1F600}", "grinning")]),
            &strs(&["\u{FF01}", "\u{1F600}"]),
        );
        assert_eq!(
            utf16.hash,
            "098319105f7d1fcd674f706c6c62374557aaf135aee4d2a787dc775491a51d8a"
        );
        assert_eq!(
            utf16.env_names.as_deref(),
            Some(strs(&["\u{1F600}", "\u{FF01}", "\u{1F600}", "\u{FF01}"]).as_slice())
        );

        let setup_no_timeout = script_approval_item(
            WorktreeScriptPhase::Setup,
            "acme/widget",
            &map(&[
                ("powershell", "Write-Host \"hi\""),
                ("bash", "pnpm install\necho done"),
            ]),
            None,
        );
        assert_eq!(
            setup_no_timeout.hash,
            "6e07b55caa5dd711f254dc6ac5726a97ddf62c4ba39cb91d98b046a72abca5a3"
        );
        let setup_no_timeout_json = serde_json::to_value(&setup_no_timeout).unwrap();
        assert!(setup_no_timeout_json.get("timeoutMs").is_none());

        let setup_with_timeout = script_approval_item(
            WorktreeScriptPhase::Setup,
            "acme/widget",
            &map(&[("bash", "npm ci")]),
            Some(60_000),
        );
        assert_eq!(
            setup_with_timeout.hash,
            "968c25636505a7c1452b35bbe9ac762fb720e8172ff4e908cd217911be2d5767"
        );
        assert_eq!(
            serde_json::to_value(&setup_with_timeout).unwrap()["timeoutMs"],
            60_000
        );

        let cleanup_with_timeout = script_approval_item(
            WorktreeScriptPhase::Cleanup,
            "acme/widget",
            &map(&[
                ("powershell", "Remove-Item -Recurse .cache"),
                ("bash", "rm -rf .cache/tmp\\dir"),
            ]),
            Some(120_000),
        );
        assert_eq!(
            cleanup_with_timeout.hash,
            "9a418d4408e3313a523fcde83b8cea4f35ed1fba4afcf60bda8def62140dda16"
        );

        let cleanup_empty = script_approval_item(
            WorktreeScriptPhase::Cleanup,
            "org/empty-repo",
            &BTreeMap::new(),
            None,
        );
        assert_eq!(
            cleanup_empty.hash,
            "bbc26d5a1dd9a2c720d688529b930504376ff2dff39a922ff5101e79904caa0c"
        );

        assert_eq!(
            needs_owner_approval(&minimal, "workstation.local"),
            "MCP server srv-min was not run on workstation.local. Its owner approves the exact content in Settings > Machines."
        );
        assert_eq!(
            needs_owner_approval(&setup_no_timeout, "workstation.local"),
            "The setup script of acme/widget was not run on workstation.local. Its owner approves the exact content in Settings > Machines."
        );
        assert_eq!(
            needs_owner_approval(&cleanup_with_timeout, "workstation.local"),
            "The cleanup script of acme/widget was not run on workstation.local. Its owner approves the exact content in Settings > Machines."
        );
    }
}
