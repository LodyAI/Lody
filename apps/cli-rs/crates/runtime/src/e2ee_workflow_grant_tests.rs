use super::*;
use crate::e2ee_gateway::{
    E2eeLedgerDeviceRecord, E2eeRemoteRpcGateway, E2eeWorkspaceTrustPort, E2eeWorkspaceTrustState,
    InMemoryE2eeWorkspaceTrust,
};
use crate::sorbet_bridge::DaemonStoreMirrorSink;
use crate::workspace::FleetWorkspaceTable;
use lody_agent::UnavailableSorbetControl;
use lody_core::e2ee::ledger_authority::{AUTHORITY_TTL_MS, LatestReadOutcome, OUTAGE_RETRY_MS};
use lody_engine::{LoroEngineHub, RepoEngineClient};
use lody_ports::{
    ClockPort, DataPlaneSyncPort, EnginePort, MachineId, UserId, VirtualClock, WorkspaceId,
};
use loro_e2ee_core::profile::ProtocolProfile;
use parking_lot::RwLock;
use std::sync::Arc;
use zeroize::Zeroizing;

// Real `manage-workflow-grant` frame sealed by TypeScript `makeE2eeRpcNative().prepareFeature`
// (`packages/loro-streams-rpc/tests/fixtures/e2ee-native-fixture.ts`, `phone` -> `owner`)
// and verified by TypeScript `openDeclaredWorkflowGrant`.
const TS_WORKSPACE_ID: &str = "synthetic-workspace";
const TS_MACHINE_ID: &str = "fixture-machine";
const TS_PLUGIN_ID: &str = "demo-workflow";
const TS_MACHINE_DIGEST: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TS_PROJECT_ID: &str = "proj-1";
const TS_ROLE_ID: &str = "plugin:demo-workflow:reviewer";
const TS_GENESIS_HEX: &str = "56d817e3532a20c85a35be8f8ba1668a7de17d229c0b56c9280e060d6b3c2ad2";
const TS_EPOCH_KEY_HEX: &str = "202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f";
const TS_SIGNER_DEVICE_ID_HEX: &str =
    "34a2ac9d5007ce11234b0ab1e9826687f0778ad4e7a4c99b070b5b46d4a084ad";
const TS_SIGNER_PUBKEY_HEX: &str = "046166a7f27c6e5be1349a991537a06d6a19151321a72254ce7ebd1f3461b310c38cc3ca8d7874e099ec9d2c570b82e6c19759731068e399dae405beca1393dd5ec59d3a5a408795814e80a4ba94d9da944e3fb9351bff21e5cc376963cdf6e763";
const TS_MACHINE_DEVICE_ID_HEX: &str =
    "9bb97e88926f7825316cd48ba58698587f2e4e76d52b1ff805ca697871b73b55";
const TS_MACHINE_TRANSPORT_KEY_HEX: &str =
    "43a72e714401762df66b68c26dfbdf2682aaec9f2474eca4613e424a0fbafd3c";
const TS_PACKED_SIGNATURE_HEX: &str = "000003b20100000000000034a2ac9d5007ce11234b0ab1e9826687f0778ad4e7a4c99b070b5b46d4a084ad70a789d8b8d6d9c3d0bbf2757d9b331eb1f292295df3533885dac867fc5bdc6d3348da885042eda9298f9b1e2916fed6841bb278ba3e07faa111e888adff23cdb3cd505c375c8e56a4d0ae3da0a3d5075c3bf55a852d08ca42dd64a930616afe9056568f83df746e6365c0d35d147ca4b967e1aec0447db85c89e025fcc14fc7f0c9f47da5d1082cee6ca8cc45dfffe4ea001ec1dda9427540862f6e31e53aad345c96c0f4424eb2e7ba11f6997a25871b5b535d489d7c4cd39091b3ffc326bfa411e0b7b6e3aad36951b391142594d79202b3a20b08a37a0ca9d2d4f2a6bbe1619c7d353e653693c06ae057eae9b625e38961ae10f15ca91da641059b71b055c42dc9b8fd4807118d7ef822aad1532c706d779d070a793565b406f3de270f9e9e51372bc059f53203fca468a17ff8d0523942a485ef107466f8686a50bcd99f0aed8bf245033aca530bf1314ca2c9b18f8261a6d8448d9f4050f2117392ec1e921d0a640d74b5e8aa5ec335edcbfd3280442778f32dd68d494dc6d53b11de7c2d458043730b48dd8b61d651dd79d9b1e5bad6f81b6600b0b047d8471de854a162c02a3f525aa5b4208d4fae69789486aea2deab28b36967c0f8687d5fe13743b11934b06f055e00d4871ea7d2c38103494e41fbdb74be3a29d4815d466414715698b539f0db1039cfb02c05601e25d61f1584fe0f1c98c051f3ebef2c613d4df576951712d157426a298cd0c9e4f278161345a2c74280eba2180f9e532849a4e60843af73f9f5f8d17a3aa375f2e5f179a6f85a9c59f11b7465782372f48918cf46e0dac6f90b16811a4180d7b0ba170a0a3c9381253c6e11f597e6ce23fb2d1a9c440bf19224e173e62b3095c9742d646a9456c1a5dd01e0f6ecb06918c134f7b325e3c6093c3cb0f3e0d69b5fe0edc5b5644c8c6b8b3859162b0bc80b13311d8bc4cb25b02ccb0397349b1631a6bdd0c96758cc477c4bcf88b8aa5abfbabd51d806a5abb2e6f6003c0e43c300d2b73b96bf05478b855f9ea2d4345497d4652b160d77d5bed65a2c5aaf8f0e8d629ac2d494df2eefc8a053e26f0237e5128d323ba7684f87a435179cb10b6a788e30c4e255ad3b14fb61aa8a40f57d598d68682bba22b7bd3fc863d16ec55503b91e252ee30017dc5e7bf8497723fb200e608a5b68e99d3a9eff1ef080a55dbc22bb9fb1d301146ba013cbd5660c1ab17e57bfa49e533760b35c085dfede9ee7157b1d356027b63ff05572e8af4f0027ef4379f53f223327b163a3975c";

fn hex_32(raw: &str) -> [u8; 32] {
    hex::decode(raw)
        .expect("valid hex")
        .try_into()
        .expect("32 bytes")
}

fn setup_ts_trust() -> Arc<InMemoryE2eeWorkspaceTrust> {
    setup_ts_trust_at(Arc::new(VirtualClock::new(1_760_000_000_000)))
}

fn setup_ts_trust_at(clock: Arc<dyn ClockPort>) -> Arc<InMemoryE2eeWorkspaceTrust> {
    let ws = WorkspaceId(TS_WORKSPACE_ID.to_string());
    let trust = Arc::new(InMemoryE2eeWorkspaceTrust::with_clock(clock));
    trust.set_workspace_trust(E2eeWorkspaceTrustState {
        workspace_id: ws.clone(),
        genesis: hex_32(TS_GENESIS_HEX),
        owner_membership_id: "0a".repeat(16),
        generation: TS_MACHINE_DEVICE_ID_HEX.to_string(),
        protocol_profile: ProtocolProfile::lody_v1(),
    });
    trust.insert_epoch_key(ws.clone(), 0, Zeroizing::new(hex_32(TS_EPOCH_KEY_HEX)));
    trust.set_local_machine_device_id(ws.clone(), hex_32(TS_MACHINE_DEVICE_ID_HEX));
    trust.set_device_transport_key_hex(
        ws.clone(),
        hex_32(TS_MACHINE_DEVICE_ID_HEX),
        TS_MACHINE_TRANSPORT_KEY_HEX.to_string(),
    );
    trust.upsert_device(
        ws,
        E2eeLedgerDeviceRecord {
            device_id: hex_32(TS_SIGNER_DEVICE_ID_HEX),
            membership_id: "0a".repeat(16),
            user_id: UserId("owner-user-1".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: hex::decode(TS_SIGNER_PUBKEY_HEX).expect("signer pubkey"),
        },
    );
    trust
}

fn base_check(ws: &WorkspaceId) -> DeclaredWorkflowGrantCheck<'_> {
    DeclaredWorkflowGrantCheck {
        workspace_id: ws,
        machine_id: TS_MACHINE_ID,
        plugin_id: TS_PLUGIN_ID,
        installation_id: "inst-1",
        machine_digest: TS_MACHINE_DIGEST,
        project_id: TS_PROJECT_ID,
        role_id: TS_ROLE_ID,
        signature: TS_PACKED_SIGNATURE_HEX,
    }
}

fn grant_matches(
    trust: &InMemoryE2eeWorkspaceTrust,
    check: &DeclaredWorkflowGrantCheck<'_>,
) -> bool {
    matching_grant(trust, check).is_some()
}

#[test]
fn verifies_real_ts_prepare_feature_grant_and_fails_closed_on_mismatches_and_revocation() {
    let ws = WorkspaceId(TS_WORKSPACE_ID.to_string());
    let trust = setup_ts_trust();
    let check = base_check(&ws);

    assert!(
        grant_matches(trust.as_ref(), &check),
        "real TS prepareFeature grant must verify"
    );

    // Every field mismatch fails closed.
    let wrong_ws = WorkspaceId("other-ws".to_string());
    assert!(!grant_matches(
        trust.as_ref(),
        &DeclaredWorkflowGrantCheck {
            workspace_id: &wrong_ws,
            ..base_check(&ws)
        }
    ));
    assert!(!grant_matches(
        trust.as_ref(),
        &DeclaredWorkflowGrantCheck {
            machine_id: "other-machine",
            ..base_check(&ws)
        }
    ));
    assert!(!grant_matches(
        trust.as_ref(),
        &DeclaredWorkflowGrantCheck {
            plugin_id: "other-plugin",
            ..base_check(&ws)
        }
    ));
    assert!(!grant_matches(
        trust.as_ref(),
        &DeclaredWorkflowGrantCheck {
            machine_digest: &"b".repeat(64),
            ..base_check(&ws)
        }
    ));
    assert!(!grant_matches(
        trust.as_ref(),
        &DeclaredWorkflowGrantCheck {
            project_id: "proj-other",
            ..base_check(&ws)
        }
    ));
    assert!(!grant_matches(
        trust.as_ref(),
        &DeclaredWorkflowGrantCheck {
            role_id: "plugin:demo-workflow:other",
            ..base_check(&ws)
        }
    ));

    // Target device mismatch against this machine's own transport key fails closed.
    trust.set_device_transport_key_hex(
        ws.clone(),
        hex_32(TS_MACHINE_DEVICE_ID_HEX),
        "ff".repeat(32),
    );
    assert!(!grant_matches(trust.as_ref(), &check));
    trust.set_device_transport_key_hex(
        ws.clone(),
        hex_32(TS_MACHINE_DEVICE_ID_HEX),
        TS_MACHINE_TRANSPORT_KEY_HEX.to_string(),
    );
    assert!(grant_matches(trust.as_ref(), &check));

    // Rotation required fails closed immediately (no positive caching).
    trust.set_rotation_required(ws.clone(), true);
    assert!(!grant_matches(trust.as_ref(), &check));
    trust.set_rotation_required(ws.clone(), false);
    assert!(grant_matches(trust.as_ref(), &check));

    // Non-owner / non-personal device fails closed.
    trust.upsert_device(
        ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: hex_32(TS_SIGNER_DEVICE_ID_HEX),
            membership_id: "0a".repeat(16),
            user_id: UserId("owner-user-1".to_string()),
            is_owner: false,
            is_recovery: false,
            revoked: false,
            signing_public_key: hex::decode(TS_SIGNER_PUBKEY_HEX).expect("signer pubkey"),
        },
    );
    assert!(!grant_matches(trust.as_ref(), &check));

    // Revoked signer device fails closed immediately.
    trust.upsert_device(
        ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: hex_32(TS_SIGNER_DEVICE_ID_HEX),
            membership_id: "0a".repeat(16),
            user_id: UserId("owner-user-1".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: true,
            signing_public_key: hex::decode(TS_SIGNER_PUBKEY_HEX).expect("signer pubkey"),
        },
    );
    assert!(!grant_matches(trust.as_ref(), &check));

    // Removed member / membership mismatch fails closed.
    trust.upsert_device(
        ws.clone(),
        E2eeLedgerDeviceRecord {
            device_id: hex_32(TS_SIGNER_DEVICE_ID_HEX),
            membership_id: "0b".repeat(16),
            user_id: UserId("other-user".to_string()),
            is_owner: true,
            is_recovery: false,
            revoked: false,
            signing_public_key: hex::decode(TS_SIGNER_PUBKEY_HEX).expect("signer pubkey"),
        },
    );
    assert!(!grant_matches(trust.as_ref(), &check));
}

/// A gateway over a new store, whose workspaces are plaintext until configured.
fn gateway_over_store(
    dir: &std::path::Path,
    clock: Arc<dyn ClockPort>,
    trust: Arc<InMemoryE2eeWorkspaceTrust>,
) -> (Arc<LoroEngineHub>, E2eeRemoteRpcGateway) {
    let machine = MachineId(TS_MACHINE_ID.to_string());
    let hub = LoroEngineHub::open_dir(dir, machine.clone()).expect("open hub");
    let engine: Arc<dyn EnginePort> = Arc::new(RepoEngineClient::new(Arc::clone(&hub)));
    let data_plane = Arc::new(RwLock::new(Some(
        Arc::clone(&hub) as Arc<dyn DataPlaneSyncPort>
    )));
    let mirror_sink = Arc::new(DaemonStoreMirrorSink::new(
        machine.clone(),
        Arc::clone(&clock),
        Arc::new(RwLock::new(FleetWorkspaceTable::default())),
        Arc::clone(&data_plane),
        Arc::new(RwLock::new(None)),
    ));
    let gateway = E2eeRemoteRpcGateway::new(
        machine,
        clock,
        engine,
        data_plane,
        trust as Arc<dyn E2eeWorkspaceTrustPort>,
        Arc::new(UnavailableSorbetControl),
        mirror_sink,
    );
    (hub, gateway)
}

#[tokio::test]
async fn gateway_verification_fails_closed_on_unknown_and_plaintext_security_modes() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId(TS_WORKSPACE_ID.to_string());
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let (hub, gateway) =
        gateway_over_store(tmp.path(), Arc::clone(&clock), setup_ts_trust_at(clock));
    let check = base_check(&ws);

    // Plaintext security mode (unconfigured workspace on LoroEngineHub) must fail closed.
    assert!(
        !verify_declared_workflow_grant_via_gateway(&gateway, &check)
            .await
            .unwrap()
    );

    // Encrypted security mode with matching trust verifies.
    hub.configure_workspace_e2ee(&ws, hex_32(TS_GENESIS_HEX), hex_32(TS_EPOCH_KEY_HEX), &[])
        .expect("configure e2ee");
    assert!(
        verify_declared_workflow_grant_via_gateway(&gateway, &check)
            .await
            .unwrap()
    );

    // Missing trust port (empty in-memory trust) fails closed even when security mode is Encrypted.
    gateway.set_trust_port(Arc::new(InMemoryE2eeWorkspaceTrust::new()));
    assert!(
        !verify_declared_workflow_grant_via_gateway(&gateway, &check)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn a_stored_grant_needs_a_recent_ledger_read_and_has_no_outage_window() {
    let tmp = tempfile::tempdir().expect("tempdir");
    let ws = WorkspaceId(TS_WORKSPACE_ID.to_string());
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));
    let trust = setup_ts_trust_at(Arc::clone(&clock) as Arc<dyn ClockPort>);
    let (hub, gateway) = gateway_over_store(
        tmp.path(),
        Arc::clone(&clock) as Arc<dyn ClockPort>,
        Arc::clone(&trust),
    );
    hub.configure_workspace_e2ee(&ws, hex_32(TS_GENESIS_HEX), hex_32(TS_EPOCH_KEY_HEX), &[])
        .expect("configure e2ee");
    let check = base_check(&ws);
    assert!(
        verify_declared_workflow_grant_via_gateway(&gateway, &check)
            .await
            .unwrap()
    );

    trust.set_latest_read_outcome(LatestReadOutcome::Unanswered);
    clock.advance_ms(AUTHORITY_TTL_MS - 1);
    assert!(
        verify_declared_workflow_grant_via_gateway(&gateway, &check)
            .await
            .unwrap()
    );
    clock.advance_ms(1);
    assert!(
        !verify_declared_workflow_grant_via_gateway(&gateway, &check)
            .await
            .unwrap()
    );

    trust.set_latest_read_outcome(LatestReadOutcome::Confirmed);
    clock.advance_ms(OUTAGE_RETRY_MS);
    assert!(
        verify_declared_workflow_grant_via_gateway(&gateway, &check)
            .await
            .unwrap()
    );
}

struct UnknownModeEngine;
impl EnginePort for UnknownModeEngine {
    fn is_connected(&self) -> bool {
        true
    }

    fn read_workspace_security_mode(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<lody_ports::WorkspaceSecurityMode> {
        Ok(lody_ports::WorkspaceSecurityMode::Unknown)
    }

    fn read_session_meta(
        &self,
        _: &WorkspaceId,
        _: &lody_ports::SessionId,
    ) -> PortResult<Option<lody_ports::SessionMetaSnapshot>> {
        Ok(None)
    }

    fn upsert_session_meta(&self, _: &lody_ports::SessionMetaSnapshot) -> PortResult<()> {
        Ok(())
    }

    fn promote_next_queued_draft(
        &self,
        _: &WorkspaceId,
        _: &lody_ports::SessionId,
    ) -> PortResult<Option<lody_ports::QueuedDraftItem>> {
        Ok(None)
    }

    fn set_message_queue_paused(
        &self,
        _: &WorkspaceId,
        _: &lody_ports::SessionId,
        _: bool,
    ) -> PortResult<()> {
        Ok(())
    }

    fn install_workspace_epoch_keys(
        &self,
        _: &WorkspaceId,
        _: &[lody_ports::EpochKeyMaterial],
    ) -> PortResult<()> {
        Ok(())
    }
}

#[tokio::test]
async fn gateway_verification_fails_closed_on_unknown_security_mode() {
    let ws = WorkspaceId(TS_WORKSPACE_ID.to_string());
    let machine = MachineId(TS_MACHINE_ID.to_string());
    let clock: Arc<dyn ClockPort> = Arc::new(VirtualClock::new(1_760_000_000_000));
    let data_plane = Arc::new(RwLock::new(None));
    let mirror_sink = Arc::new(DaemonStoreMirrorSink::new(
        machine.clone(),
        Arc::clone(&clock),
        Arc::new(RwLock::new(FleetWorkspaceTable::default())),
        Arc::clone(&data_plane),
        Arc::new(RwLock::new(None)),
    ));
    let gateway = E2eeRemoteRpcGateway::new(
        machine,
        clock,
        Arc::new(UnknownModeEngine),
        data_plane,
        setup_ts_trust() as Arc<dyn E2eeWorkspaceTrustPort>,
        Arc::new(UnavailableSorbetControl),
        mirror_sink,
    );
    assert!(
        !verify_declared_workflow_grant_via_gateway(&gateway, &base_check(&ws))
            .await
            .unwrap()
    );
}
