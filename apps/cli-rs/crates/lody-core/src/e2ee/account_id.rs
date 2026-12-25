//! Canonical Crockford Base32 `accountId` <-> packed 32-byte ledger `userId` codec, matching
//! `packages/e2ee-core` byte-for-byte (length byte followed by 5-bit big-endian digits).

use lody_ports::{PortError, PortErrorKind, PortResult};
use loro_e2ee_core::protocol::ledger::UserId as LedgerUserId;

/// Lowercase Crockford Base32 alphabet used by Convex account IDs.
pub const ACCOUNT_ID_ALPHABET: &[u8; 32] = b"0123456789abcdefghjkmnpqrstvwxyz";
/// Maximum account ID length that fits the packed 31-byte ledger payload.
pub const ACCOUNT_ID_MAX_CHARS: usize = 49;

/// Decodes the canonical packed 32-byte ledger user ID to its account ID.
pub fn account_id_from_ledger_user_id(user_id: &LedgerUserId) -> Option<String> {
    let char_len = usize::from(user_id[0]);
    if char_len == 0 || char_len > ACCOUNT_ID_MAX_CHARS {
        return None;
    }
    let payload = &user_id[1..];
    let total_bits = char_len * 5;
    for bit_idx in total_bits..(payload.len() * 8) {
        let byte_idx = bit_idx / 8;
        let bit_in_byte = 7 - bit_idx % 8;
        if payload[byte_idx] & (1 << bit_in_byte) != 0 {
            return None;
        }
    }
    let mut output = String::with_capacity(char_len);
    for index in 0..char_len {
        let mut digit = 0usize;
        for offset in 0..5 {
            let bit_idx = index * 5 + offset;
            let byte_idx = bit_idx / 8;
            let bit_in_byte = 7 - bit_idx % 8;
            digit = (digit << 1) | usize::from((payload[byte_idx] >> bit_in_byte) & 1);
        }
        output.push(char::from(ACCOUNT_ID_ALPHABET[digit]));
    }
    (encode_account_id_bytes(&output).as_ref() == Some(user_id)).then_some(output)
}

/// Encodes a lowercase Crockford Base32 account ID into the canonical ledger representation.
pub fn ledger_user_id_from_account_id(account_id: &str) -> PortResult<LedgerUserId> {
    encode_account_id_bytes(account_id).ok_or_else(|| {
        PortError::new(
            PortErrorKind::InvalidInput,
            "accountUserId must be 1..=49 lowercase Crockford base32 characters",
        )
    })
}

/// Packs a lowercase Crockford Base32 account ID; `None` when it is not canonical.
pub fn encode_account_id_bytes(account_id: &str) -> Option<LedgerUserId> {
    let raw = account_id.as_bytes();
    if raw.is_empty() || raw.len() > ACCOUNT_ID_MAX_CHARS {
        return None;
    }
    let mut output = [0u8; 32];
    output[0] = u8::try_from(raw.len()).ok()?;
    for (index, character) in raw.iter().enumerate() {
        let digit = ACCOUNT_ID_ALPHABET
            .iter()
            .position(|candidate| candidate == character)?;
        for offset in 0..5 {
            let bit_idx = index * 5 + offset;
            if (digit >> (4 - offset)) & 1 != 0 {
                output[1 + bit_idx / 8] |= 1 << (7 - bit_idx % 8);
            }
        }
    }
    Some(output)
}
