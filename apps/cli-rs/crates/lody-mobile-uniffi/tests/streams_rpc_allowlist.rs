//! Static guard: every Streams feature RPC the Rust client admits must exist in the
//! production `packages/loro-streams-rpc` method enum. The live round trip runs in `selfhost_e2e`.
use lody_client::streams_remote_rpc::FEATURE_METHODS;
use std::collections::BTreeSet;

#[test]
fn all_admitted_methods_are_in_the_production_enum() {
    let ts = include_str!("../../../../../packages/loro-streams-rpc/src/rpc.ts");
    let body = ts
        .split_once("export const LoroStreamsRpcMethodSchema = z.enum([")
        .unwrap()
        .1
        .split_once("]);")
        .unwrap()
        .0;
    let allowed = body
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with("//"))
        .map(|line| line.trim_end_matches(',').trim_matches(['\'', '"']))
        .collect::<BTreeSet<_>>();
    assert!(FEATURE_METHODS.contains(&"session/edit-and-resend"));
    for &method in FEATURE_METHODS {
        assert!(
            allowed.contains(method),
            "{method} is not a production Streams RPC"
        );
    }
}
