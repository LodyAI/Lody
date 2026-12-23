//! Wire form of a Flock version vector.

use flock::{Hlc, VersionVector as FlockVersionVector};
use lody_ports::{PortError, PortErrorKind, PortResult};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WireFlockHlc {
    physical_time: i64,
    logical_counter: i64,
}

pub(crate) fn encode_flock_vv(vv: &FlockVersionVector) -> PortResult<String> {
    let mut wire = BTreeMap::new();
    for (peer, hlc) in vv {
        wire.insert(
            peer.clone(),
            WireFlockHlc {
                physical_time: hlc.physical_time,
                logical_counter: hlc.logical_counter,
            },
        );
    }
    serde_json::to_string(&wire).map_err(|e| PortError::new(PortErrorKind::Internal, e.to_string()))
}

pub(crate) fn decode_flock_vv(raw: Option<&str>) -> Option<FlockVersionVector> {
    let text = raw?.trim();
    if text.is_empty() {
        return None;
    }
    let parsed: BTreeMap<String, WireFlockHlc> = serde_json::from_str(text).ok()?;
    let mut out = FlockVersionVector::new();
    for (peer, hlc) in parsed {
        out.insert(
            peer,
            Hlc {
                physical_time: hlc.physical_time,
                logical_counter: hlc.logical_counter,
            },
        );
    }
    Some(out)
}
