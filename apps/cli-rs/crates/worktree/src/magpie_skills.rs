//! Magpie Codex skill directory resolution matching `apps/cli/src/agent/magpie-profile.ts`
//! and `packages/shared/src/magpie-import.ts`.

use lody_ports::{PortError, PortErrorKind, PortResult};
use sha2::{Digest, Sha256};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub(crate) const MAGPIE_CODEX_SKILLS: [&str; 2] = ["magpie-skills", "magpie-setup"];
const MAX_GATEWAY_URL_LEN: usize = 256;

fn sha256_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for b in digest {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Validates and normalizes a Magpie loopback HTTP gateway URL to its origin
/// (`http://127.0.0.1[:port]`, `http://localhost[:port]`, `http://[::1][:port]`).
pub(crate) fn normalize_magpie_gateway(raw: &str) -> PortResult<String> {
    if raw.len() > MAX_GATEWAY_URL_LEN {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Invalid magpieGatewayUrl",
        ));
    }
    let Some(rest) = raw.strip_prefix("http://") else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Magpie requires a local HTTP gateway",
        ));
    };
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest.contains(['/', '?', '#', '@']) {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Magpie requires a local HTTP gateway",
        ));
    }
    let (host, port_part) = if let Some(after_v6) = rest.strip_prefix("[::1]") {
        ("[::1]", after_v6)
    } else if let Some(after_v4) = rest.strip_prefix("127.0.0.1") {
        ("127.0.0.1", after_v4)
    } else if let Some(after_lh) = rest.strip_prefix("localhost") {
        ("localhost", after_lh)
    } else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Magpie requires a local HTTP gateway",
        ));
    };

    let origin = if port_part.is_empty() {
        format!("http://{host}")
    } else if let Some(digits) = port_part.strip_prefix(':') {
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return Err(PortError::new(
                PortErrorKind::InvalidInput,
                "Magpie requires a local HTTP gateway",
            ));
        }
        let port: u16 = digits.parse().map_err(|_| {
            PortError::new(
                PortErrorKind::InvalidInput,
                "Magpie requires a local HTTP gateway",
            )
        })?;
        if port == 80 {
            format!("http://{host}")
        } else {
            format!("http://{host}:{port}")
        }
    } else {
        return Err(PortError::new(
            PortErrorKind::InvalidInput,
            "Magpie requires a local HTTP gateway",
        ));
    };
    Ok(origin)
}

/// Resolves the `(rel_dir, host_path)` pairs for `magpie-skills` and `magpie-setup`,
/// preferring an existing entry in `<data_dir>/magpie/<sha256[:24]>/codex/skills/<name>`
/// over the native `<home>/.codex/skills/<name>`.
pub(crate) fn magpie_codex_skill_targets(
    home_real: &Path,
    data_dir: &Path,
    gateway: &str,
) -> PortResult<Vec<(String, PathBuf)>> {
    let normalized = normalize_magpie_gateway(gateway)?;
    let hash = sha256_hex(normalized.as_bytes());
    let key = &hash[..24];
    let profile_skills = data_dir
        .join("magpie")
        .join(key)
        .join("codex")
        .join("skills");
    let writable = match fs::symlink_metadata(&profile_skills) {
        Ok(meta) => meta.is_dir(),
        Err(err) if err.kind() == io::ErrorKind::NotFound => true,
        Err(_) => false,
    };

    let mut targets = Vec::with_capacity(MAGPIE_CODEX_SKILLS.len());
    for name in MAGPIE_CODEX_SKILLS {
        let destination = profile_skills.join(name);
        let existing = fs::symlink_metadata(&destination).is_ok();
        if existing || writable {
            let target_path = if existing {
                destination
            } else {
                home_real.join(".codex").join("skills").join(name)
            };
            targets.push((format!(".codex/skills/{name}"), target_path));
        }
    }
    Ok(targets)
}
