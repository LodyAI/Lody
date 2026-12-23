//! Assumptions of `specs/e2ee/execution-freshness-outage.md` at the gate every remote request
//! passes. The clock arithmetic itself is covered in `lody-core`.

use super::e2ee_authority_gate::remote_authority_access;
use super::tests::{TestContext, publish_active_v4, setup_gateway};
use super::*;
use lody_ports::VirtualClock;

const MINUTE: u64 = 60_000;
const HOUR: u64 = 60 * MINUTE;

struct Fixture {
    ctx: TestContext,
    request_seq: std::sync::atomic::AtomicU64,
}

impl Fixture {
    /// The team may use this machine, and the latest ledger has just been read for both members.
    async fn new() -> Self {
        let ctx = setup_gateway();
        ctx.trust
            .set_local_machine_device_id(ctx.ws.clone(), ctx.owner.device_id);
        publish_active_v4(
            &ctx,
            &MachineSharingScope {
                workspace_id: ctx.ws.clone(),
                genesis_hash: hex::encode(ctx.genesis),
                machine_id: ctx.machine.clone(),
                owner_membership_id: ctx.owner_mem.clone(),
                generation: ctx.generation.clone(),
            },
            true,
            true,
        );
        let fx = Self {
            ctx,
            request_seq: Default::default(),
        };
        assert!(fx.owner_reads().await && fx.shared_member_reads().await);
        fx
    }

    fn latest_read_ends(&self, outcome: LatestReadOutcome) {
        self.ctx.trust.set_latest_read_outcome(outcome);
    }

    fn advance(&self, ms: u64) {
        self.ctx.clock.advance_ms(ms);
    }

    fn ping(&self, device_id: [u8; 32]) -> RemoteE2eeRpcEnvelope {
        let seq = self.request_seq.fetch_add(1, Ordering::SeqCst);
        RemoteE2eeRpcEnvelope {
            workspace_id: self.ctx.ws.clone(),
            machine_id: self.ctx.machine.clone(),
            request_id: format!("req-{seq}"),
            method: "machine/ping".to_string(),
            params: json!({}),
            requester_device_id_hex: hex::encode(device_id),
            e2ee_intent: None,
        }
    }

    async fn reads(&self, device_id: [u8; 32]) -> PortResult<()> {
        self.ctx
            .gateway
            .authorize_request_async(&self.ping(device_id))
            .await
            .map(drop)
    }

    async fn owner_reads(&self) -> bool {
        self.reads(self.ctx.owner.device_id).await.is_ok()
    }

    async fn shared_member_reads(&self) -> bool {
        self.reads(self.ctx.member.device_id).await.is_ok()
    }

    async fn admit(&self, access: AuthorityAccess) -> PortResult<AdmittedRemoteDevice> {
        self.ctx
            .gateway
            .admit_remote_device(
                &self.ctx.ws,
                &hex::encode(self.ctx.genesis),
                &self.ctx.owner.device_id,
                access,
            )
            .await
    }

    async fn owner_turn(&self) -> Result<MachineExecutionAllowReason, MachineAuthFailure> {
        let ctx = &self.ctx;
        let state = ctx.trust.workspace_trust(&ctx.ws).unwrap().unwrap();
        let device = ctx
            .trust
            .resolve_device(&ctx.ws, &ctx.owner.device_id)
            .unwrap()
            .unwrap();
        ctx.gateway
            .authorize_turn_signer(&ctx.ws, &state, &device, None)
            .await
    }

    /// Every way the owner's execution reaches the gate, which must all agree.
    async fn owner_executes(&self) -> bool {
        let ctx = &self.ctx;
        let user = UserId("u-owner".to_string());
        let device_hex = hex::encode(ctx.owner.device_id);
        let session = SessionId("missing".to_string());
        let preview = ctx
            .gateway
            .verify_encrypted_session_preview_access_async(
                &ctx.ws,
                &device_hex,
                &user,
                &session,
                None,
            )
            .await
            .unwrap();
        let cached_preview = ctx
            .gateway
            .verify_encrypted_session_preview_access_cached(
                &ctx.ws,
                &device_hex,
                &user,
                &session,
                None,
            )
            .unwrap()
            == Some(true);
        let schedule = ctx
            .gateway
            .authorize_schedule_signer(
                &ctx.ws,
                &hex::encode(ctx.genesis),
                &ctx.owner.device_id,
                None,
            )
            .await
            .is_ok();
        let turn = self.owner_turn().await.is_ok();
        let direct = self.admit(AuthorityAccess::Execute).await.is_ok();
        assert_eq!(
            [preview, cached_preview, schedule, turn],
            [direct; 4],
            "preview, cached preview, schedule, turn"
        );
        direct
    }

    fn owner_commits(&self) -> bool {
        let ctx = &self.ctx;
        ctx.gateway
            .owner_write_still_admitted(&ctx.ws, ctx.genesis, &ctx.owner.device_id)
    }
}

#[tokio::test]
async fn during_an_outage_each_member_stops_at_their_own_limit() {
    let fx = Fixture::new().await;
    fx.latest_read_ends(LatestReadOutcome::Unanswered);

    fx.advance(15 * MINUTE - 1);
    assert!(fx.shared_member_reads().await);
    fx.advance(1);
    let refused = fx.reads(fx.ctx.member.device_id).await.unwrap_err();
    assert_eq!(refused.kind, PortErrorKind::Unauthorized);
    assert!(refused.message.starts_with("e2ee_access_unconfirmed"));
    assert!(fx.owner_reads().await && fx.owner_executes().await);

    fx.advance(4 * HOUR - 15 * MINUTE - 1);
    assert!(fx.owner_executes().await && fx.owner_commits());
    fx.advance(1);
    assert!(!fx.owner_executes().await && !fx.owner_commits());
    assert_eq!(
        fx.owner_turn().await.err(),
        Some(MachineAuthFailure::Unavailable),
        "a turn waits; it is not failed"
    );

    fx.advance(20 * HOUR - 1);
    assert!(fx.owner_reads().await);
    fx.advance(1);
    assert!(!fx.owner_reads().await);
}

#[tokio::test]
async fn an_unanswered_read_is_retried_after_a_minute_and_success_restores_access() {
    let fx = Fixture::new().await;
    fx.latest_read_ends(LatestReadOutcome::Unanswered);
    fx.advance(15 * MINUTE);
    assert!(!fx.shared_member_reads().await);

    fx.latest_read_ends(LatestReadOutcome::Confirmed);
    fx.advance(MINUTE - 1);
    assert!(!fx.shared_member_reads().await);
    fx.advance(1);
    assert!(fx.shared_member_reads().await);
}

#[tokio::test]
async fn a_refused_read_ends_the_owners_window_at_once() {
    let fx = Fixture::new().await;
    fx.latest_read_ends(LatestReadOutcome::Unanswered);
    fx.advance(HOUR);
    assert!(fx.owner_executes().await);

    fx.latest_read_ends(LatestReadOutcome::Refused);
    fx.advance(MINUTE);
    assert!(!fx.owner_executes().await);
    fx.latest_read_ends(LatestReadOutcome::Unanswered);
    assert!(!fx.owner_reads().await, "a later outage does not reopen it");
}

#[tokio::test]
async fn a_known_revocation_wins_over_every_window() {
    let fx = Fixture::new().await;
    let revoke = || {
        let mut device = fx
            .ctx
            .trust
            .resolve_device(&fx.ctx.ws, &fx.ctx.owner.device_id)
            .unwrap()
            .unwrap();
        device.revoked = true;
        fx.ctx.trust.upsert_device(fx.ctx.ws.clone(), device);
    };
    fx.latest_read_ends(LatestReadOutcome::Unanswered);
    fx.advance(HOUR);
    let admitted = fx.admit(AuthorityAccess::Execute).await.unwrap();
    revoke();
    assert!(!fx.owner_executes().await);
    assert_eq!(
        fx.reads(fx.ctx.owner.device_id).await.unwrap_err().kind,
        PortErrorKind::Forbidden
    );
    assert!(
        fx.ctx.gateway.confirm_reply(&admitted).await.is_err(),
        "work admitted before the revocation gets no reply"
    );
    assert_eq!(
        fx.owner_turn().await.err(),
        Some(MachineAuthFailure::SenderNotAuthorized)
    );
}

#[tokio::test]
async fn a_restarted_machine_needs_a_successful_read_first() {
    let ctx = setup_gateway();
    ctx.trust
        .set_local_machine_device_id(ctx.ws.clone(), ctx.owner.device_id);
    let fx = Fixture {
        ctx,
        request_seq: Default::default(),
    };
    fx.latest_read_ends(LatestReadOutcome::Unanswered);
    assert!(!fx.owner_reads().await && !fx.owner_executes().await);
    fx.latest_read_ends(LatestReadOutcome::Confirmed);
    assert!(fx.owner_reads().await && fx.owner_executes().await);
}

/// Work that takes `duration_ms` of virtual time.
struct SlowExecutor {
    clock: Arc<VirtualClock>,
    duration_ms: u64,
    ran: AtomicBool,
}

#[async_trait]
impl E2eeBusinessRpcExecutor for SlowExecutor {
    async fn execute(
        &self,
        _principal: &VerifiedPrincipal,
        _workspace_id: &WorkspaceId,
        _method: &str,
        _params: &Value,
    ) -> PortResult<Value> {
        self.clock.advance_ms(self.duration_ms);
        self.ran.store(true, Ordering::SeqCst);
        Ok(json!({ "private": true }))
    }
}

#[tokio::test]
async fn a_result_finished_after_the_limit_is_not_sent() {
    let fx = Fixture::new().await;
    fx.latest_read_ends(LatestReadOutcome::Unanswered);
    fx.advance(23 * HOUR);
    let executor = Arc::new(SlowExecutor {
        clock: Arc::clone(&fx.ctx.clock),
        duration_ms: HOUR,
        ran: AtomicBool::new(false),
    });
    fx.ctx
        .gateway
        .set_business_rpc_executor(Arc::clone(&executor) as Arc<dyn E2eeBusinessRpcExecutor>);
    let request = RemoteE2eeRpcEnvelope {
        method: "machine/status".to_string(),
        ..fx.ping(fx.ctx.owner.device_id)
    };
    let withheld = fx.ctx.gateway.authorize_and_execute_async(request).await;
    assert!(executor.ran.load(Ordering::SeqCst));
    assert_eq!(withheld.unwrap_err().kind, PortErrorKind::Unauthorized);
}

#[tokio::test]
async fn only_a_read_may_reply_under_newer_authority() {
    let fx = Fixture::new().await;
    let read = fx.admit(AuthorityAccess::Read).await.unwrap();
    let write = fx.admit(AuthorityAccess::Execute).await.unwrap();
    fx.advance(15 * MINUTE);
    assert!(fx.ctx.gateway.confirm_reply(&read).await.is_ok());
    assert!(fx.ctx.gateway.confirm_reply(&write).await.is_err());
}

#[test]
fn only_machine_and_history_reads_use_the_read_limit() {
    let session = json!({ "sessionId": "s1" });
    for (method, params, access) in [
        ("machine/ping", json!({}), AuthorityAccess::Read),
        (
            "session/preview-status",
            session.clone(),
            AuthorityAccess::Execute,
        ),
        ("code-collab/save-text", session, AuthorityAccess::Execute),
        ("plugin/query", json!({}), AuthorityAccess::Fresh),
        ("unknown/method", json!({}), AuthorityAccess::Execute),
    ] {
        assert_eq!(remote_authority_access(method, &params), access, "{method}");
    }
}
