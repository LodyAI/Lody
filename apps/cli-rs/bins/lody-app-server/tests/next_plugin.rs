//! Cross-module integration test for the trusted zero-IO plugin pilot:
//! P1 (`lody_app_service::plugin`) -> P3 (`lody_app_service::plugin_tools`)
//! -> isolated QuickJS sandbox (`lody_sandbox::plugin`).

#![cfg(feature = "desktop-next")]

use lody_app_protocol::next::{Error, MachineId, SessionId, TurnId, WorkspaceId};
use lody_app_service::plugin::{
    ActionMode, ActionSpec, Approval, BoundAction, HOST_API_VERSION, InvokeRequest, Manifest,
    PluginHost, PluginOutcome, PluginService, Principal, ReceiptState,
};
use lody_app_service::plugin_tools::{
    FrozenToolset, InstallGeneration, InstalledPackage, PackageId, PackageKey, PackageTrust,
    SkipReason, ToolAccess, ToolCall, ToolRequirement, ToolSpec, TurnContext, authorize_call,
    freeze_turn_tools,
};
use lody_ports::{PortErrorKind, VirtualClock};
use lody_sandbox::plugin::{
    PluginCallContext, PluginInvocation, PluginSandbox, TrustedPluginPackage, pilot_package,
};
use serde_json::{Value, json};
use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

const DIGEST_V1: [u8; 32] = [0xaa; 32];
const DIGEST_V2: [u8; 32] = [0xbb; 32];
const NOW_MS: u64 = 1_700_000_000_000;

fn hex_digest(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[usize::from(b >> 4)] as char);
        out.push(HEX[usize::from(b & 0x0f)] as char);
    }
    out
}

fn principal(user: &str) -> Principal {
    Principal {
        user_id: user.to_owned(),
        workspace_id: "ws-local".to_owned(),
    }
}

fn turn_ctx(p: &Principal, granted_access: ToolAccess) -> TurnContext {
    TurnContext {
        principal_id: p.user_id.clone(),
        workspace_id: WorkspaceId(p.workspace_id.clone()),
        machine_id: MachineId("m-local".to_owned()),
        session_id: SessionId("s-pilot".to_owned()),
        turn_id: TurnId("t-pilot".to_owned()),
        granted_access,
    }
}

fn spec(name: &str, schema_version: u16) -> (ActionSpec, ToolSpec) {
    (
        ActionSpec {
            id: name.to_owned(),
            version: schema_version,
            mode: ActionMode::ReadOnly,
        },
        ToolSpec {
            name: name.to_owned(),
            schema_version,
            required: ToolAccess::READ,
            optional: ToolAccess::empty(),
        },
    )
}

fn req(op: &str, action: &str, version: u16, payload: Value) -> InvokeRequest {
    InvokeRequest {
        operation_id: op.to_owned(),
        action: action.to_owned(),
        action_version: version,
        payload: serde_json::to_vec(&payload).expect("encode payload"),
    }
}

fn tool_req(tool: &str, schema_version: u16) -> ToolRequirement {
    ToolRequirement {
        package_id: PackageId(pilot_package().plugin_id().to_owned()),
        tool_name: tool.to_owned(),
        schema_version,
    }
}

fn pkg_key(generation: u64, version: &str, digest: [u8; 32]) -> PackageKey {
    PackageKey {
        package_id: PackageId(pilot_package().plugin_id().to_owned()),
        version: version.to_owned(),
        digest: hex_digest(&digest),
        install_generation: InstallGeneration(generation),
    }
}

struct Bundle {
    manifest: Manifest,
    approval: Approval,
    live: Vec<InstalledPackage>,
    frozen: FrozenToolset,
    ctx: TurnContext,
}

fn bundle(p: &Principal, generation: u64, ver: &str, digest: [u8; 32], allowed: &[&str]) -> Bundle {
    let (a1, t1) = spec("summarizeText", 1);
    let (a2, t2) = spec("capabilities", 1);
    let pkg = pilot_package();
    let live = vec![InstalledPackage {
        key: pkg_key(generation, ver, digest),
        trust: PackageTrust::TrustedPilot,
        active: true,
        manifest_caps: ToolAccess::READ,
        host_caps: ToolAccess::READ,
        tools: vec![t1, t2],
    }];
    let ctx = turn_ctx(p, ToolAccess::READ);
    let reqs: Vec<ToolRequirement> = allowed.iter().map(|t| tool_req(t, 1)).collect();
    let frozen = freeze_turn_tools(ctx.clone(), &live, &reqs).expect("freeze tools");
    Bundle {
        manifest: Manifest {
            plugin_id: pkg.plugin_id().to_owned(),
            publisher: "lody-trusted-pilot".to_owned(),
            version: ver.to_owned(),
            digest,
            host_api_version: HOST_API_VERSION,
            trusted_test: true,
            actions: vec![a1, a2],
        },
        approval: Approval {
            plugin_id: pkg.plugin_id().to_owned(),
            digest,
            allowed_actions: allowed.iter().map(|s| (*s).to_owned()).collect(),
        },
        live,
        frozen,
        ctx,
    }
}

struct QuickJsPilotService {
    package: &'static TrustedPluginPackage,
    sandbox: PluginSandbox,
    ctx: TurnContext,
    frozen: FrozenToolset,
    live: Vec<InstalledPackage>,
    exec_count: Arc<AtomicUsize>,
}

impl QuickJsPilotService {
    fn new(b: &Bundle, exec_count: Arc<AtomicUsize>) -> Self {
        Self {
            package: pilot_package(),
            sandbox: PluginSandbox::new(Arc::new(VirtualClock::default())),
            ctx: b.ctx.clone(),
            frozen: b.frozen.clone(),
            live: b.live.clone(),
            exec_count,
        }
    }
}

impl PluginService for QuickJsPilotService {
    fn invoke(&mut self, action: &BoundAction, payload: &[u8]) -> Result<PluginOutcome, Error> {
        let call = ToolCall {
            caller: self.ctx.clone(),
            package_key: pkg_key(action.generation, self.package.version(), action.digest),
            tool_name: action.action.clone(),
            schema_version: action.action_version,
            required_access: ToolAccess::READ,
        };
        authorize_call(&self.frozen, &self.live, &call)?;
        let value = self
            .sandbox
            .invoke(
                self.package,
                &PluginInvocation {
                    action: action.action.clone(),
                    payload: serde_json::from_slice(payload).map_err(|_| Error::InvalidRequest)?,
                    context: PluginCallContext {
                        workspace_id: self.ctx.workspace_id.0.clone(),
                        user_id: self.ctx.principal_id.clone(),
                        now_epoch_ms: NOW_MS,
                    },
                },
            )
            .map_err(|e| match e.kind {
                PortErrorKind::Forbidden => Error::Unauthorized,
                PortErrorKind::InvalidInput => Error::InvalidRequest,
                _ => Error::Unconfirmed,
            })?;
        self.exec_count.fetch_add(1, Ordering::SeqCst);
        Ok(PluginOutcome::Completed(
            serde_json::to_vec(&value).map_err(|_| Error::Unconfirmed)?,
        ))
    }
}

fn completed_json(state: ReceiptState) -> Value {
    let ReceiptState::Completed(bytes) = state else {
        panic!("expected completed receipt, got {state:?}");
    };
    serde_json::from_slice(&bytes).expect("decode output")
}

#[test]
fn pilot_runs_summarize_and_capabilities_without_replay() {
    let me = principal("u-alice");
    let count = Arc::new(AtomicUsize::new(0));
    let b = bundle(&me, 1, "1.0.0", DIGEST_V1, &["summarizeText"]);
    let mut host = PluginHost::new(me.clone(), HOST_API_VERSION).expect("host");
    host.activate(
        &me,
        b.manifest.clone(),
        b.approval.clone(),
        QuickJsPilotService::new(&b, Arc::clone(&count)),
    )
    .expect("activate");

    let text = json!({ "text": "hello world\nsecond line" });
    let r = host
        .invoke(&me, req("op-1", "summarizeText", 1, text))
        .expect("summarizeText");
    assert_eq!(r.generation, 1);
    assert_eq!(
        completed_json(r.state),
        json!({
            "pluginId": "lody.pilot.summary", "version": "1.0.0",
            "charCount": 23, "lineCount": 2, "wordCount": 4, "nowEpochMs": NOW_MS,
        })
    );
    assert_eq!(
        host.invoke(&me, req("op-1", "summarizeText", 1, json!({}))),
        Err(Error::Stale)
    );
    assert_eq!(count.load(Ordering::SeqCst), 1);

    let cb = bundle(&me, 1, "1.0.0", DIGEST_V1, &["capabilities"]);
    let mut ch = PluginHost::new(me.clone(), HOST_API_VERSION).expect("caps host");
    ch.activate(
        &me,
        cb.manifest.clone(),
        cb.approval.clone(),
        QuickJsPilotService::new(&cb, Arc::new(AtomicUsize::new(0))),
    )
    .expect("activate caps");
    let caps = completed_json(
        ch.invoke(&me, req("op-c", "capabilities", 1, json!({})))
            .expect("caps")
            .state,
    );
    assert_eq!(
        (
            &caps["io"],
            &caps["hasFetch"],
            &caps["hasRequire"],
            &caps["hasProcess"]
        ),
        (&json!("none"), &json!(false), &json!(false), &json!(false))
    );
}

#[test]
fn rejects_version_mismatch_auth_empty_approval_swap_and_revocation() {
    let (me, bob) = (principal("u-alice"), principal("u-bob"));
    let count = Arc::new(AtomicUsize::new(0));
    let v1 = bundle(&me, 1, "1.0.0", DIGEST_V1, &["summarizeText"]);

    let mismatch =
        freeze_turn_tools(v1.ctx.clone(), &v1.live, &[tool_req("summarizeText", 2)]).expect("skip");
    assert!(mismatch.tools().is_empty());
    assert_eq!(mismatch.skipped()[0].reason, SkipReason::SchemaMismatch);

    let mut host = PluginHost::new(me.clone(), HOST_API_VERSION).expect("host");
    host.activate(
        &me,
        v1.manifest.clone(),
        v1.approval.clone(),
        QuickJsPilotService::new(&v1, Arc::clone(&count)),
    )
    .expect("activate v1");

    assert_eq!(
        host.invoke(&me, req("op-v", "summarizeText", 2, json!({}))),
        Err(Error::Stale)
    );
    assert_eq!(
        host.invoke(&me, req("op-u", "capabilities", 1, json!({}))),
        Err(Error::Unauthorized)
    );
    assert_eq!(
        host.invoke(&bob, req("op-b", "summarizeText", 1, json!({}))),
        Err(Error::Unauthorized)
    );

    let mut empty = v1.approval.clone();
    empty.digest = DIGEST_V2;
    empty.allowed_actions.clear();
    let mut m2 = v1.manifest.clone();
    (m2.version, m2.digest) = ("2.0.0".to_owned(), DIGEST_V2);
    assert_eq!(
        host.activate(
            &me,
            m2.clone(),
            empty,
            QuickJsPilotService::new(&v1, Arc::clone(&count))
        ),
        Err(Error::InvalidRequest)
    );
    assert_eq!(
        host.active_info(&me).unwrap(),
        Some((1, "1.0.0", &DIGEST_V1))
    );

    let v2 = bundle(&me, 2, "2.0.0", DIGEST_V2, &["summarizeText"]);
    let g1_call = ToolCall {
        caller: v1.ctx.clone(),
        package_key: pkg_key(1, "1.0.0", DIGEST_V1),
        tool_name: "summarizeText".to_owned(),
        schema_version: 1,
        required_access: ToolAccess::READ,
    };
    assert_eq!(
        authorize_call(&v1.frozen, &v2.live, &g1_call),
        Err(Error::Stale)
    );
    let mut denied = g1_call;
    denied.caller.granted_access = ToolAccess::empty();
    assert_eq!(
        authorize_call(&v1.frozen, &v1.live, &denied),
        Err(Error::Unauthorized)
    );

    // Swap P1 to v2 with stale P3 frozen toolset -> blocked before QuickJS runs.
    let mut stale_svc = QuickJsPilotService::new(&v1, Arc::clone(&count));
    stale_svc.live = v2.live;
    assert_eq!(
        host.activate(&me, m2, v2.approval, stale_svc)
            .expect("gen2"),
        2
    );
    assert_eq!(
        host.invoke(&me, req("op-s", "summarizeText", 1, json!({}))),
        Err(Error::Stale)
    );
    assert_eq!(count.load(Ordering::SeqCst), 0);

    host.revoke(&me).expect("revoke");
    assert_eq!(host.active_info(&me), Err(Error::Unauthorized));
    assert_eq!(host.receipt(&me, "op-s"), Err(Error::Unauthorized));
}
