use super::*;
use crate::desktop_workspace::visibility::{
    ChildSessionPlacement, MemberReadGrant, SessionImportFence, SessionProject,
    is_contained_session, is_session_read_shared, is_session_visible_to_user,
    is_usable_shared_machine_view, local_project_visibility_key, session_read_grants_from_sharing,
};
use crate::e2ee::{
    ClientE2eeEngine, DesktopEncryptedMachineSharing, DesktopEncryptedSessionGrant,
    DesktopEncryptedWorkspaceState,
};
use crate::host_bridge::ClientHostBridge;
use crate::port::{ClientReply, ClientStartConfig, LodyClientPort, WorkspaceRolePolicy};
use crate::rooms::wire_value_from_json;
use async_trait::async_trait;
use lody_core::{
    AuthAndAccessPort, BackendCapabilities, BackendNetworkPolicy, LodyControlBackend,
    MachineSessionReadGrants, MemberReadSharedSession, ServerId, ServerProfile, StreamsTokenPort,
    VisibleLocalProjectRecord, VisibleMachineRecord, WellKnownDiscoveryDoc,
    WorkspaceVisibilityFacts, WorkspaceVisibilityPort,
};
use lody_ports::{
    CapabilitySet, ClockPort, MachineAccessCheck, MachineAccessDecision, MachineId,
    PlatformCapability, PortError, PortErrorKind, PortResult, StreamsSyncToken, UserId,
    VirtualClock, WorkspaceId, WorkspaceSecurityMode,
};
use loro_repo_client::loro_repo_types::{
    ClientEnvelope, ClientRequest, FlockReadPage, FlockStateEntry, RpcResult, ServerMessage, TxId,
    WireValue, decode_json_body, encode_length_prefixed,
};
use loro_repo_client::{ClientOptions, FramedStreamTransport, RepoClient};
use parking_lot::RwLock;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

fn set(items: &[&str]) -> HashSet<String> {
    items.iter().map(|s| (*s).to_owned()).collect()
}

fn session(id: &str, machine_id: Option<&str>, user_id: Option<&str>) -> SessionMachineRecord {
    SessionMachineRecord {
        id: Some(id.to_owned()),
        machine_id: machine_id.map(ToOwned::to_owned),
        user_id: user_id.map(ToOwned::to_owned),
        ..SessionMachineRecord::default()
    }
}

fn filter_sessions_by_visibility<'a>(
    sessions: &'a [SessionMachineRecord],
    machines: &HashSet<String>,
    projects: &HashSet<String>,
    options: &SessionVisibilityOptions<'_>,
) -> Vec<&'a SessionMachineRecord> {
    sessions
        .iter()
        .filter(|session| {
            resolve_session_visibility_state(session, machines, projects, options)
                == SessionVisibilityState::Visible
        })
        .collect()
}

fn local_project(project_id: &str) -> Option<SessionProject> {
    Some(SessionProject {
        kind: Some("local".to_owned()),
        local_project_id: Some(project_id.to_owned()),
    })
}

#[test]
fn pure_rules_owner_and_machine_owner_visibility_and_editability() {
    let mine_remote = session("mine-remote", Some("m2"), Some("me"));
    let mine_local = session("mine-local", Some("m1"), Some("me"));
    let teammate_on_my_machine = session("teammate-on-my-machine", Some("m1"), Some("teammate"));
    let teammate_remote = session("teammate-remote", Some("m2"), Some("teammate"));
    let all = vec![
        mine_remote.clone(),
        mine_local.clone(),
        teammate_on_my_machine.clone(),
        teammate_remote,
    ];
    let owned = set(&["m1"]);
    let visible = filter_sessions_by_visibility(
        &all,
        &HashSet::new(),
        &HashSet::new(),
        &SessionVisibilityOptions {
            current_user_id: Some("me"),
            owned_machine_ids: Some(&owned),
            ..SessionVisibilityOptions::default()
        },
    );
    let ids: Vec<&str> = visible.iter().filter_map(|s| s.id.as_deref()).collect();
    assert_eq!(
        ids,
        vec!["mine-remote", "mine-local", "teammate-on-my-machine"]
    );

    // Machine owner can edit teammate's session on owned machine even with empty visible set.
    assert!(is_session_editable_to_user(
        &teammate_on_my_machine,
        &HashSet::new(),
        &HashSet::new(),
        Some("me"),
        Some(&owned),
        None,
    ));
    // Assigned owner can read without machine access, but never edit.
    assert!(is_session_visible_to_user(
        &mine_remote,
        &HashSet::new(),
        &HashSet::new(),
        Some("me"),
        None,
        None,
    ));
    assert!(!is_session_editable_to_user(
        &mine_remote,
        &HashSet::new(),
        &HashSet::new(),
        Some("me"),
        None,
        None,
    ));
}

#[test]
fn pure_rules_local_projects_and_revoked_machine_access() {
    let mut s = session("s1", Some("m1"), Some("user-2"));
    s.project = local_project("p1");

    // Machine visible, project not visible -> hidden & not editable.
    assert!(!is_session_visible_to_user(
        &s,
        &set(&["m1"]),
        &HashSet::new(),
        Some("user-1"),
        None,
        None,
    ));
    // Both machine and local project visible -> visible & editable.
    let project_keys = set(&[&local_project_visibility_key("m1", "p1")]);
    assert!(is_session_editable_to_user(
        &s,
        &set(&["m1"]),
        &project_keys,
        Some("user-1"),
        None,
        None,
    ));
    // Machine access revoked while stale project key remains -> hidden.
    assert!(
        filter_sessions_by_visibility(
            std::slice::from_ref(&s),
            &HashSet::new(),
            &project_keys,
            &SessionVisibilityOptions::default(),
        )
        .is_empty()
    );
    // Open local project machine (shared cloud machine) grants access only when machine is visible.
    let open_machines = set(&["m1"]);
    assert!(is_session_editable_to_user(
        &s,
        &set(&["m1"]),
        &HashSet::new(),
        Some("user-1"),
        None,
        Some(&open_machines),
    ));
    assert!(!is_session_editable_to_user(
        &s,
        &HashSet::new(),
        &HashSet::new(),
        Some("user-1"),
        None,
        Some(&open_machines),
    ));
    // Machine owner retains visibility to transferred local-project history after project removal.
    assert!(is_session_visible_to_user(
        &s,
        &set(&["m1"]),
        &HashSet::new(),
        Some("user-1"),
        Some(&set(&["m1"])),
        None,
    ));
}

#[test]
fn pure_rules_loading_state_fails_closed_for_lists() {
    let mut s1 = session("s1", Some("m1"), None);
    s1.project = local_project("p1");
    let s2 = session("s2", Some("m2"), None);
    let opts = SessionVisibilityOptions {
        machine_visibility_loading: true,
        ..SessionVisibilityOptions::default()
    };
    assert_eq!(
        resolve_session_visibility_state(&s2, &HashSet::new(), &HashSet::new(), &opts),
        SessionVisibilityState::Loading
    );
    assert!(
        filter_sessions_by_visibility(&[s1.clone(), s2], &HashSet::new(), &HashSet::new(), &opts)
            .is_empty()
    );
    // Already-admitted session stays visible during loading.
    let project_keys = set(&[&local_project_visibility_key("m1", "p1")]);
    assert_eq!(
        filter_sessions_by_visibility(&[s1], &set(&["m1"]), &project_keys, &opts).len(),
        1
    );
}

#[test]
fn pure_rules_read_grants_and_direct_containment_only() {
    let root = session("root", Some("m1"), Some("owner"));
    let mut child = session("child", Some("m1"), None);
    child.parent_session_id = Some("root".to_owned());

    let mut side_child = child.clone();
    side_child.child_session_placement = ChildSessionPlacement::SidePanel;

    let mut sidebar_child = child.clone();
    sidebar_child.child_session_placement = ChildSessionPlacement::Other;

    let mut cross_machine = child.clone();
    cross_machine.machine_id = Some("m2".to_owned());

    let mut opened_only = session("opened", Some("m1"), None);
    opened_only.opened_by_session_id = Some("root".to_owned());

    let mut nested_root = root.clone();
    nested_root.parent_session_id = Some("grandparent".to_owned());

    let records = HashMap::from([("root".to_owned(), root.clone())]);
    let views = HashMap::from([(
        "m1".to_owned(),
        SessionReadGrants {
            machine_id: "m1".to_owned(),
            read_shared_session_ids: vec!["root".to_owned()],
            member_read_shared_sessions: Vec::new(),
        },
    )]);

    assert!(is_contained_session(&child, &root));
    assert!(is_contained_session(&side_child, &root));
    assert!(!is_contained_session(&sidebar_child, &root));
    assert!(!is_contained_session(&cross_machine, &root));
    assert!(!is_contained_session(&child, &nested_root));

    assert!(is_session_read_shared(
        &root,
        Some(&views),
        Some(&records),
        None
    ));
    assert!(is_session_read_shared(
        &child,
        Some(&views),
        Some(&records),
        None
    ));
    assert!(is_session_read_shared(
        &side_child,
        Some(&views),
        Some(&records),
        None
    ));
    assert!(!is_session_read_shared(
        &sidebar_child,
        Some(&views),
        Some(&records),
        None
    ));
    assert!(!is_session_read_shared(
        &cross_machine,
        Some(&views),
        Some(&records),
        None
    ));
    assert!(!is_session_read_shared(
        &opened_only,
        Some(&views),
        Some(&records),
        None
    ));

    // Substituted machineId on view is rejected.
    let bad_views = HashMap::from([(
        "m1".to_owned(),
        SessionReadGrants {
            machine_id: "m2".to_owned(),
            read_shared_session_ids: vec!["root".to_owned()],
            member_read_shared_sessions: Vec::new(),
        },
    )]);
    assert!(!is_session_read_shared(
        &root,
        Some(&bad_views),
        Some(&records),
        None
    ));

    // Personal member grant applies only to that userId.
    let member_views = HashMap::from([(
        "m1".to_owned(),
        SessionReadGrants {
            machine_id: "m1".to_owned(),
            read_shared_session_ids: Vec::new(),
            member_read_shared_sessions: vec![MemberReadGrant {
                session_id: "root".to_owned(),
                user_id: "reader".to_owned(),
            }],
        },
    )]);
    assert!(is_session_read_shared(
        &root,
        Some(&member_views),
        Some(&records),
        Some("reader"),
    ));
    assert!(is_session_read_shared(
        &child,
        Some(&member_views),
        Some(&records),
        Some("reader"),
    ));
    assert!(!is_session_read_shared(
        &root,
        Some(&member_views),
        Some(&records),
        Some("other"),
    ));
}

#[test]
fn pure_rules_imported_conversations_and_sharing_views() {
    let mut imported = session("imported", Some("other-machine"), Some("original-author"));
    imported.import_fence = Some(SessionImportFence {
        workspace_id: Some("ws_b".to_owned()),
    });

    assert_eq!(
        resolve_session_visibility_state(
            &imported,
            &HashSet::new(),
            &HashSet::new(),
            &SessionVisibilityOptions {
                current_user_id: Some("teammate"),
                workspace_id: Some("ws_b"),
                ..SessionVisibilityOptions::default()
            },
        ),
        SessionVisibilityState::Visible
    );
    // Different workspace -> hidden.
    assert_eq!(
        resolve_session_visibility_state(
            &imported,
            &HashSet::new(),
            &HashSet::new(),
            &SessionVisibilityOptions {
                current_user_id: Some("teammate"),
                workspace_id: Some("ws_a"),
                ..SessionVisibilityOptions::default()
            },
        ),
        SessionVisibilityState::Hidden
    );
    // Never editable.
    assert!(!is_session_editable_to_user(
        &imported,
        &HashSet::new(),
        &HashSet::new(),
        Some("teammate"),
        None,
        None,
    ));

    let view = DesktopEncryptedMachineSharing {
        machine_id: "m1".to_owned(),
        owner_membership_id: "owner".to_owned(),
        shared_with_team: true,
        projects: vec!["p1".to_owned()],
        sessions: vec![
            DesktopEncryptedSessionGrant {
                session_id: "s-team".to_owned(),
                member_user_id: None,
            },
            DesktopEncryptedSessionGrant {
                session_id: "s-member".to_owned(),
                member_user_id: Some("u1".to_owned()),
            },
        ],
        denied_reason: None,
        removed: false,
        unavailable: false,
    };
    assert!(is_usable_shared_machine_view("m1", &view));
    assert!(!is_usable_shared_machine_view("m2", &view));
    let grants = session_read_grants_from_sharing(&view);
    assert_eq!(grants.read_shared_session_ids, vec!["s-team"]);
    assert_eq!(
        grants.member_read_shared_sessions,
        vec![MemberReadGrant {
            session_id: "s-member".to_owned(),
            user_id: "u1".to_owned(),
        }]
    );

    let removed = DesktopEncryptedMachineSharing {
        removed: true,
        ..view.clone()
    };
    assert!(!is_usable_shared_machine_view("m1", &removed));
    let removed_grants = session_read_grants_from_sharing(&removed);
    assert!(removed_grants.read_shared_session_ids.is_empty());
    assert!(removed_grants.member_read_shared_sessions.is_empty());

    let unavailable = DesktopEncryptedMachineSharing {
        unavailable: true,
        ..view
    };
    assert!(!is_usable_shared_machine_view("m1", &unavailable));
    assert!(
        session_read_grants_from_sharing(&unavailable)
            .read_shared_session_ids
            .is_empty()
    );
}

#[test]
fn pure_rules_assert_native_write_allowed_prioritizes_upgrade_required() {
    let err = assert_native_write_allowed(false, false, true, true)
        .expect_err("upgrade_required precedes read-only and local ledger exemption");
    assert_eq!(err.message, "e2ee_upgrade_required");

    let guest =
        assert_native_write_allowed(false, false, false, false).expect_err("guest write denied");
    assert_eq!(guest.message, "native_doc_write_denied");

    assert!(assert_native_write_allowed(false, false, false, true).is_ok());
    assert!(assert_native_write_allowed(true, true, true, false).is_ok());
}

// ---------------------------------------------------------------------------
// Integration harness for DesktopWindow access methods
// ---------------------------------------------------------------------------

struct TestTempDir(PathBuf);

impl TestTempDir {
    fn new(label: &str) -> Self {
        static SEQ: AtomicUsize = AtomicUsize::new(1);
        let dir = std::env::temp_dir().join(format!(
            "lody-access-test-{label}-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        Self(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestTempDir {
    fn drop(&mut self) {
        drop(std::fs::remove_dir_all(&self.0));
    }
}

fn to_wire_value(v: &Value) -> WireValue {
    wire_value_from_json(v).expect("json -> wire")
}

fn meta_entries_from_rows(rows: &BTreeMap<String, Value>) -> Vec<FlockStateEntry> {
    let mut entries = Vec::new();
    for (doc_id, meta) in rows {
        entries.push(FlockStateEntry {
            key: vec![to_wire_value(&json!("e")), to_wire_value(&json!(doc_id))],
            value: to_wire_value(&json!(true)),
            deleted: false,
        });
        if let Some(obj) = meta.as_object() {
            for (k, v) in obj {
                entries.push(FlockStateEntry {
                    key: vec![
                        to_wire_value(&json!("m")),
                        to_wire_value(&json!(doc_id)),
                        to_wire_value(&json!(k)),
                    ],
                    value: to_wire_value(v),
                    deleted: false,
                });
            }
        }
    }
    entries
}

fn spawn_fake_meta_repo(rows: Arc<RwLock<BTreeMap<String, Value>>>) -> Arc<RepoClient> {
    let (client_io, server_io) = duplex(128 * 1024);
    let (mut reader, mut writer) = tokio::io::split(server_io);
    drop(tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            let data = match env.request {
                ClientRequest::FlockScanPage { query, .. } => {
                    let all = meta_entries_from_rows(&rows.read());
                    let filtered: Vec<FlockStateEntry> = if let Some(prefix) = query.prefix {
                        all.into_iter()
                            .filter(|entry| {
                                entry.key.len() >= prefix.len()
                                    && entry.key.iter().zip(prefix.iter()).all(|(a, b)| a == b)
                            })
                            .collect()
                    } else {
                        all
                    };
                    RpcResult::FlockPage {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        page: FlockReadPage {
                            examined_rows: filtered.len(),
                            examined_bytes: 0,
                            entries: filtered,
                            cursor: None,
                            eof: true,
                        },
                    }
                }
                ClientRequest::FlockReadMany { selectors, .. } => {
                    let all = meta_entries_from_rows(&rows.read());
                    let results = selectors
                        .into_iter()
                        .map(|sel| match sel {
                            loro_repo_client::loro_repo_types::FlockReadSelector::Key { key } => {
                                all.iter().filter(|e| e.key == key).cloned().collect()
                            }
                            loro_repo_client::loro_repo_types::FlockReadSelector::Prefix {
                                prefix,
                            } => all
                                .iter()
                                .filter(|e| {
                                    e.key.len() >= prefix.len()
                                        && e.key.iter().zip(prefix.iter()).all(|(a, b)| a == b)
                                })
                                .cloned()
                                .collect(),
                        })
                        .collect();
                    RpcResult::FlockReadMany {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        results,
                        read_set: "1".to_string(),
                    }
                }
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    entries: Vec::new(),
                },
                ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                    statuses: Vec::new(),
                },
                _ => RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg)
                && writer.write_all(&frame).await.is_err()
            {
                break;
            }
        }
    }));
    RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    )
}

fn synthetic_meta_rows() -> BTreeMap<String, Value> {
    BTreeMap::from([
        ("machine-a".to_owned(), json!({ "id": "a" })),
        // Forged ownerUserId on machine-b must never grant ownership in E2EE.
        (
            "machine-b".to_owned(),
            json!({ "id": "b", "ownerUserId": "me" }),
        ),
        (
            "session-mine".to_owned(),
            json!({ "machineId": "a", "userId": "automation" }),
        ),
        (
            "session-private".to_owned(),
            json!({ "machineId": "b", "userId": "other" }),
        ),
        (
            "session-granted".to_owned(),
            json!({ "machineId": "b", "userId": "other" }),
        ),
        (
            "session-side".to_owned(),
            json!({
                "machineId": "b",
                "userId": "other",
                "parentSessionId": "granted",
                "childSessionPlacement": "side-panel"
            }),
        ),
        (
            "session-assigned".to_owned(),
            json!({ "machineId": "b", "userId": "me" }),
        ),
        (
            "session-project".to_owned(),
            json!({
                "machineId": "b",
                "userId": "other",
                "project": { "kind": "local", "localProjectId": "p1" }
            }),
        ),
    ])
}

struct MockControlBackend {
    profile: ServerProfile,
    current_user: RwLock<PortResult<Option<UserId>>>,
    cached_user: RwLock<Option<UserId>>,
    visibility: RwLock<PortResult<WorkspaceVisibilityFacts>>,
    visibility_calls: AtomicUsize,
}

impl MockControlBackend {
    fn cloud(user_id: Option<&str>, facts: WorkspaceVisibilityFacts) -> Self {
        let profile = ServerProfile {
            server_id: ServerId::official_cloud(),
            server_origin: "https://api.lody.ai".to_owned(),
            discovery: WellKnownDiscoveryDoc {
                schema_version: 1,
                instance_id: "inst-access-test".to_owned(),
                control_api_url: "https://api.lody.ai/api".to_owned(),
                auth_issuer_url: "https://api.lody.ai".to_owned(),
                site_origin: None,
                auth_methods: Vec::new(),
                streams_sync_url: None,
                blob_service_url: None,
                artifact_mirror_url: None,
                preview_tunnel_url: None,
                iroh_relays: None,
                capabilities: BackendCapabilities {
                    features: CapabilitySet::new([PlatformCapability::CloudSync]),
                    rpc_secret_v2: false,
                },
            },
            network: BackendNetworkPolicy::default(),
        };
        let uid = user_id.map(|u| UserId(u.to_owned()));
        Self {
            profile,
            current_user: RwLock::new(Ok(uid.clone())),
            cached_user: RwLock::new(uid),
            visibility: RwLock::new(Ok(facts)),
            visibility_calls: AtomicUsize::new(0),
        }
    }

    fn cloud_with_streams_url(
        user_id: Option<&str>,
        facts: WorkspaceVisibilityFacts,
        streams_url: &str,
    ) -> Self {
        let mut backend = Self::cloud(user_id, facts);
        backend.profile.discovery.streams_sync_url = Some(streams_url.to_owned());
        backend
    }

    fn local_only() -> Self {
        let mut backend = Self::cloud(None, WorkspaceVisibilityFacts::default());
        backend.profile.discovery.capabilities = BackendCapabilities::local_only();
        backend
    }
}

#[async_trait]
impl AuthAndAccessPort for MockControlBackend {
    async fn verify_machine_access(
        &self,
        _check: &MachineAccessCheck,
    ) -> PortResult<MachineAccessDecision> {
        Ok(MachineAccessDecision::Allowed)
    }

    async fn register_machine(
        &self,
        _workspace_id: &WorkspaceId,
        _machine_id: &MachineId,
    ) -> PortResult<()> {
        Ok(())
    }

    async fn current_user_id(&self) -> PortResult<Option<UserId>> {
        self.current_user.read().clone()
    }

    fn cached_user_id(&self) -> Option<UserId> {
        self.cached_user.read().clone()
    }
}

#[async_trait]
impl StreamsTokenPort for MockControlBackend {
    async fn mint_streams_sync_token(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<StreamsSyncToken> {
        if let Some(url) = &self.profile.discovery.streams_sync_url {
            return Ok(StreamsSyncToken {
                token: "test-streams-token".to_owned(),
                expires_at_epoch_ms: 1_800_000_000_000,
                sync_url: url.clone(),
            });
        }
        Err(PortError::capability_unavailable("offline"))
    }
}

#[async_trait]
impl WorkspaceVisibilityPort for MockControlBackend {
    async fn fetch_workspace_visibility(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<WorkspaceVisibilityFacts> {
        self.visibility_calls.fetch_add(1, Ordering::SeqCst);
        self.visibility.read().clone()
    }
}

impl LodyControlBackend for MockControlBackend {
    fn profile(&self) -> &ServerProfile {
        &self.profile
    }
    fn auth_and_access(&self) -> &dyn AuthAndAccessPort {
        self
    }
    fn streams_tokens(&self) -> &dyn StreamsTokenPort {
        self
    }
    fn workspace_visibility(&self) -> Option<&dyn WorkspaceVisibilityPort> {
        self.profile
            .supports(PlatformCapability::CloudSync)
            .then_some(self)
    }
}

struct StubHostBridge;

#[async_trait]
impl ClientHostBridge for StubHostBridge {
    async fn current_auth_token(&self, _server_id: &ServerId) -> PortResult<Option<String>> {
        Ok(None)
    }
}

struct MockE2eeEngine {
    modes: RwLock<BTreeMap<WorkspaceId, WorkspaceSecurityMode>>,
    workspace_state: RwLock<DesktopEncryptedWorkspaceState>,
    workspace_state_err: RwLock<Option<PortError>>,
    state_v2_override: RwLock<Option<PortResult<Option<crate::e2ee::E2eeStateV2>>>>,
    views: RwLock<HashMap<String, DesktopEncryptedMachineSharing>>,
    read_calls: RwLock<Vec<String>>,
    verified_role: RwLock<Option<crate::e2ee::VerifiedWorkspaceRole>>,
}

impl MockE2eeEngine {
    fn new(
        ws: &WorkspaceId,
        mode: WorkspaceSecurityMode,
        workspace_state: DesktopEncryptedWorkspaceState,
    ) -> Self {
        let mut modes = BTreeMap::new();
        modes.insert(ws.clone(), mode);
        Self {
            modes: RwLock::new(modes),
            workspace_state: RwLock::new(workspace_state),
            workspace_state_err: RwLock::new(None),
            state_v2_override: RwLock::new(None),
            views: RwLock::new(HashMap::new()),
            read_calls: RwLock::new(Vec::new()),
            verified_role: RwLock::new(None),
        }
    }

    fn set_workspace_state_err(&self, err: Option<PortError>) {
        *self.workspace_state_err.write() = err;
    }

    fn set_state_v2_override(&self, val: Option<PortResult<Option<crate::e2ee::E2eeStateV2>>>) {
        *self.state_v2_override.write() = val;
    }

    fn set_verified_role(&self, role: Option<crate::e2ee::VerifiedWorkspaceRole>) {
        *self.verified_role.write() = role;
    }

    fn set_view(&self, view: DesktopEncryptedMachineSharing) {
        self.views.write().insert(view.machine_id.clone(), view);
    }
}

#[async_trait]
impl ClientE2eeEngine for MockE2eeEngine {
    fn pinned_mode(&self, workspace_id: &WorkspaceId) -> Option<WorkspaceSecurityMode> {
        self.modes.read().get(workspace_id).cloned()
    }

    fn verify_and_pin_mode(
        &self,
        workspace_id: &WorkspaceId,
        next_mode: &WorkspaceSecurityMode,
    ) -> PortResult<()> {
        self.modes
            .write()
            .insert(workspace_id.clone(), next_mode.clone());
        Ok(())
    }

    async fn seal_outbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        plaintext: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(plaintext.to_vec())
    }

    async fn open_inbound_bytes(
        &self,
        _workspace_id: &WorkspaceId,
        payload: &[u8],
    ) -> PortResult<Vec<u8>> {
        Ok(payload.to_vec())
    }

    async fn execute_e2ee_command(
        &self,
        _workspace_id: &WorkspaceId,
        _action: &str,
        payload: Value,
    ) -> PortResult<ClientReply> {
        let shared = payload["session"]
            .as_str()
            .is_some_and(|id| id.ends_with("shared"));
        if payload["op"] != "role" || !shared {
            return Err(PortError::new(PortErrorKind::Conflict, "no private key"));
        }
        Ok(ClientReply::Accepted)
    }

    async fn desktop_encrypted_workspace_state(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> PortResult<DesktopEncryptedWorkspaceState> {
        if let Some(err) = self.workspace_state_err.read().clone() {
            return Err(err);
        }
        Ok(self.workspace_state.read().clone())
    }

    async fn desktop_read_machine_sharing_cached(
        &self,
        _workspace_id: &WorkspaceId,
        machine_id: &str,
    ) -> PortResult<DesktopEncryptedMachineSharing> {
        self.read_calls.write().push(machine_id.to_owned());
        Ok(self
            .views
            .read()
            .get(machine_id)
            .cloned()
            .unwrap_or_else(|| default_e2ee_view(machine_id)))
    }

    async fn state_v2(
        &self,
        workspace_id: &WorkspaceId,
    ) -> PortResult<Option<crate::e2ee::E2eeStateV2>> {
        if let Some(res) = self.state_v2_override.read().clone() {
            return res;
        }
        match self.modes.read().get(workspace_id) {
            Some(WorkspaceSecurityMode::Encrypted { genesis_hash }) => {
                Ok(Some(crate::e2ee::E2eeStateV2::Unlocked {
                    workspace_id: workspace_id.clone(),
                    genesis_hash: genesis_hash.clone(),
                    epoch: Some(1),
                    can_seal_writes: true,
                    installed_epochs: vec![1],
                    write_grace_deadline_ms: None,
                }))
            }
            Some(WorkspaceSecurityMode::Plaintext) => {
                Ok(Some(crate::e2ee::E2eeStateV2::Plaintext {
                    workspace_id: workspace_id.clone(),
                }))
            }
            _ => Ok(None),
        }
    }

    async fn verified_encrypted_member_role(
        &self,
        _workspace_id: &WorkspaceId,
    ) -> Option<crate::e2ee::VerifiedWorkspaceRole> {
        *self.verified_role.read()
    }
}

fn default_e2ee_view(machine_id: &str) -> DesktopEncryptedMachineSharing {
    DesktopEncryptedMachineSharing {
        machine_id: machine_id.to_owned(),
        owner_membership_id: if machine_id == "a" { "mine" } else { "theirs" }.to_owned(),
        shared_with_team: false,
        projects: Vec::new(),
        sessions: Vec::new(),
        denied_reason: None,
        removed: false,
        unavailable: false,
    }
}

async fn make_window(
    ws: &WorkspaceId,
    backend: Arc<MockControlBackend>,
    e2ee: Arc<MockE2eeEngine>,
    clock: Arc<VirtualClock>,
    data_dir: PathBuf,
    rows: BTreeMap<String, Value>,
) -> (Arc<LodyClientRuntime>, DesktopWindow) {
    let repo = spawn_fake_meta_repo(Arc::new(RwLock::new(rows)));
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee,
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: data_dir,
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start runtime");
    drop(
        runtime
            .attach_workspace(ws, None)
            .await
            .expect("attach workspace"),
    );
    let window = DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {}));
    (runtime, window)
}

#[tokio::test]
async fn encrypted_workspace_enforces_owner_grants_shared_projects_guest_removed_and_dedupes() {
    let ws = WorkspaceId("ws-e2ee".to_owned());
    let tmp = TestTempDir::new("e2ee");
    let clock = Arc::new(VirtualClock::new(10_000));
    let backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some("mine".to_owned()),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-1".to_owned()),
        },
    ));
    e2ee.set_view(DesktopEncryptedMachineSharing {
        sessions: vec![DesktopEncryptedSessionGrant {
            session_id: "granted".to_owned(),
            member_user_id: None,
        }],
        ..default_e2ee_view("b")
    });

    let (_rt, window) = make_window(
        &ws,
        Arc::clone(&backend),
        Arc::clone(&e2ee),
        Arc::clone(&clock),
        tmp.path().to_path_buf(),
        synthetic_meta_rows(),
    )
    .await;

    // Owner machine, assigned session, read-granted root & side-panel child, preview-comment, non-session doc.
    window
        .authorize_session(&ws, "session-mine", SessionAccess::Read)
        .await
        .expect("owner read");
    window
        .authorize_session(&ws, "session-mine", SessionAccess::Write)
        .await
        .expect("owner write");
    window
        .authorize_session(&ws, "session-assigned", SessionAccess::Read)
        .await
        .expect("assigned read");
    assert_eq!(
        window
            .authorize_session(&ws, "session-assigned", SessionAccess::Write)
            .await
            .expect_err("assigned cannot write")
            .message,
        "native_doc_write_denied"
    );
    assert_eq!(
        window
            .authorize_session(&ws, "session-private", SessionAccess::Read)
            .await
            .expect_err("private denied")
            .message,
        "native_doc_read_denied"
    );
    assert_eq!(
        window
            .authorize_session(&ws, "session-missing", SessionAccess::Read)
            .await
            .expect_err("missing denied")
            .message,
        "native_doc_read_denied"
    );
    window
        .authorize_session(&ws, "session-granted", SessionAccess::Read)
        .await
        .expect("granted read");
    window
        .authorize_session(&ws, "session-side", SessionAccess::Read)
        .await
        .expect("side-panel child inherits root grant");
    assert_eq!(
        window
            .authorize_session(&ws, "session-granted", SessionAccess::Write)
            .await
            .expect_err("read grant cannot write")
            .message,
        "native_doc_write_denied"
    );
    window
        .authorize_session(&ws, "preview-comment-mine", SessionAccess::Write)
        .await
        .expect("preview comment follows owner session");
    window
        .authorize_session(&ws, "preview-comment-granted", SessionAccess::Read)
        .await
        .expect("preview comment follows read grant");
    assert_eq!(
        window
            .authorize_session(&ws, "preview-comment-granted", SessionAccess::Write)
            .await
            .expect_err("preview comment write denied on read grant")
            .message,
        "native_doc_write_denied"
    );
    assert_eq!(
        window
            .authorize_session(&ws, "preview-comment-private", SessionAccess::Read)
            .await
            .expect_err("preview comment private denied")
            .message,
        "native_doc_read_denied"
    );
    window
        .authorize_session(&ws, "schedule-anything", SessionAccess::Read)
        .await
        .expect("non-session doc passes");

    // Readable list & per-machine cache deduplication (cached from above, zero extra fetches!).
    e2ee.read_calls.write().clear();
    let readable = window
        .readable_session_ids(&ws)
        .await
        .expect("readable ids");
    assert_eq!(readable, set(&["mine", "assigned", "granted", "side"]));
    assert!(
        e2ee.read_calls.read().is_empty(),
        "cached machine sharing views should not re-fetch within TTL when ledger head is unchanged"
    );

    // Ledger head advance invalidates cache and refreshes once per unique machine.
    e2ee.workspace_state.write().ledger_head_hex = Some("head-2".to_owned());
    e2ee.set_view(DesktopEncryptedMachineSharing {
        shared_with_team: true,
        projects: vec!["p1".to_owned()],
        sessions: vec![DesktopEncryptedSessionGrant {
            session_id: "granted".to_owned(),
            member_user_id: None,
        }],
        ..default_e2ee_view("b")
    });
    let readable_shared = window
        .readable_session_ids(&ws)
        .await
        .expect("readable shared");
    assert_eq!(
        readable_shared,
        set(&["mine", "assigned", "granted", "side", "private", "project"])
    );
    let mut calls = e2ee.read_calls.read().clone();
    calls.sort();
    assert_eq!(calls, vec!["a", "b"]);

    // Removed machine denies even owner.
    e2ee.workspace_state.write().ledger_head_hex = Some("head-3".to_owned());
    e2ee.set_view(DesktopEncryptedMachineSharing {
        removed: true,
        ..default_e2ee_view("a")
    });
    assert_eq!(
        window
            .authorize_session(&ws, "session-mine", SessionAccess::Read)
            .await
            .expect_err("removed owner machine denied")
            .message,
        "native_doc_read_denied"
    );

    // Guest seat denies workspace write and session write.
    e2ee.workspace_state.write().may_write = false;
    assert_eq!(
        window
            .authorize_workspace_write(&ws)
            .await
            .expect_err("guest workspace write denied")
            .message,
        "native_doc_write_denied"
    );

    // upgrade_required takes precedence over Guest read-only denial.
    e2ee.workspace_state.write().upgrade_required = true;
    assert_eq!(
        window
            .authorize_workspace_write(&ws)
            .await
            .expect_err("upgrade required precedes guest")
            .message,
        "e2ee_upgrade_required"
    );
    assert_eq!(
        window
            .authorize_session(&ws, "session-mine", SessionAccess::Write)
            .await
            .expect_err("upgrade required on session write")
            .message,
        "e2ee_upgrade_required"
    );
}

/// Domain assumption: a private conversation belongs to the membership named in its id. Its
/// machine's owner and a session row that claims another user get no access.
#[tokio::test]
async fn private_conversation_opens_only_for_its_owner_and_audience() {
    let ws = WorkspaceId("ws-private".to_owned());
    let tmp = TestTempDir::new("private");
    let (mine, theirs) = ("1".repeat(32), "2".repeat(32));
    let own = format!("ps1_{mine}-own");
    let hidden = format!("ps1_{theirs}-hidden");
    let shared = format!("ps1_{theirs}-shared");
    let mut rows = synthetic_meta_rows();
    rows.insert(
        format!("session-{own}"),
        json!({ "machineId": "b", "userId": "other" }),
    );
    for id in [&hidden, &shared] {
        rows.insert(
            format!("session-{id}"),
            json!({ "machineId": "a", "userId": "me" }),
        );
    }
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some(mine.clone()),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-1".to_owned()),
        },
    ));
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: mine,
        ..default_e2ee_view("a")
    });
    let (_rt, window) = make_window(
        &ws,
        Arc::new(MockControlBackend::cloud(
            Some("me"),
            WorkspaceVisibilityFacts::default(),
        )),
        e2ee,
        Arc::new(VirtualClock::new(10_000)),
        tmp.path().to_path_buf(),
        rows,
    )
    .await;

    for (id, may_read, may_write) in [
        (&own, true, true),
        (&hidden, false, false),
        (&shared, true, false),
    ] {
        let doc = format!("session-{id}");
        let read = window
            .authorize_session(&ws, &doc, SessionAccess::Read)
            .await;
        let write = window
            .authorize_session(&ws, &doc, SessionAccess::Write)
            .await;
        assert_eq!((read.is_ok(), write.is_ok()), (may_read, may_write), "{id}");
    }
    let listed = window.readable_session_ids(&ws).await.expect("list");
    assert!(listed.contains(&own) && !listed.contains(&hidden));
}

#[tokio::test]
async fn plaintext_cloud_workspace_caching_offline_fallback_and_account_change() {
    let ws = WorkspaceId("ws-cloud".to_owned());
    let tmp = TestTempDir::new("e2ee");
    let clock = Arc::new(VirtualClock::new(100_000));
    let facts = WorkspaceVisibilityFacts {
        machines: vec![
            VisibleMachineRecord {
                machine_id: "a".to_owned(),
                owner_user_id: "me".to_owned(),
                shared_with_team: false,
                updated_at: 1,
            },
            VisibleMachineRecord {
                machine_id: "b".to_owned(),
                owner_user_id: "svc_ws_ws-cloud".to_owned(),
                shared_with_team: true,
                updated_at: 42,
            },
        ],
        local_projects: Vec::new(),
        session_access: vec![MachineSessionReadGrants {
            machine_id: "b".to_owned(),
            read_shared_session_ids: vec!["granted".to_owned()],
            member_read_shared_sessions: Vec::new(),
        }],
    };
    let backend = Arc::new(MockControlBackend::cloud(Some("me"), facts));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Plaintext,
        DesktopEncryptedWorkspaceState {
            membership_id: None,
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: None,
        },
    ));
    let (rt, window) = make_window(
        &ws,
        Arc::clone(&backend),
        Arc::clone(&e2ee),
        Arc::clone(&clock),
        tmp.path().to_path_buf(),
        synthetic_meta_rows(),
    )
    .await;

    let mut changes = window.subscribe_access_changes();
    let initial_seq = *changes.borrow();

    // Shared cloud machine (svc_ws_ws-cloud) admits local-project sessions without project keys.
    window
        .authorize_session(&ws, "session-project", SessionAccess::Write)
        .await
        .expect("shared cloud machine writes local project");
    window
        .authorize_session(&ws, "session-mine", SessionAccess::Read)
        .await
        .expect("owner read");
    assert_eq!(
        backend.visibility_calls.load(Ordering::SeqCst),
        1,
        "second call within 15s TTL hits cache"
    );

    // Advance past 15s TTL and simulate transient offline error -> falls back to saved facts.
    clock.advance_ms(VISIBILITY_CACHE_TTL_MS + 1);
    *backend.visibility.write() = Err(PortError::new(
        PortErrorKind::Unavailable,
        "network unreachable",
    ));
    window
        .authorize_session(&ws, "session-mine", SessionAccess::Read)
        .await
        .expect("offline fallback uses cached/saved facts");
    assert_eq!(backend.visibility_calls.load(Ordering::SeqCst), 2);

    // Fresh DesktopWindow (empty in-memory cache) still uses persisted disk facts for the same account.
    let fresh_window = DesktopWindow::new(Arc::clone(&rt), Arc::new(|_| {}));
    fresh_window
        .authorize_session(&ws, "session-mine", SessionAccess::Read)
        .await
        .expect("fresh window falls back to persisted offline facts");

    // Wrong account while offline has NO saved facts -> denies & bumps change signal.
    *backend.current_user.write() = Ok(Some(UserId("other-account".to_owned())));
    *backend.cached_user.write() = Some(UserId("other-account".to_owned()));
    assert_eq!(
        window
            .authorize_session(&ws, "session-mine", SessionAccess::Read)
            .await
            .expect_err("wrong account with no saved facts must deny")
            .message,
        "native_doc_read_denied"
    );
    assert!(
        *changes.borrow_and_update() > initial_seq,
        "account switch must bump access change signal"
    );

    // Sign-out denies everything.
    *backend.current_user.write() = Ok(None);
    *backend.cached_user.write() = None;
    assert_eq!(
        window
            .authorize_workspace_write(&ws)
            .await
            .expect_err("signed-out write denied")
            .message,
        "native_doc_write_denied"
    );

    // Guest read-only role denies workspace write while signed in.
    *backend.current_user.write() = Ok(Some(UserId("me".to_owned())));
    *backend.cached_user.write() = Some(UserId("me".to_owned()));
    rt.set_workspace_role_policy(&ws, WorkspaceRolePolicy::ReadOnlyRole);
    assert_eq!(
        window
            .authorize_workspace_write(&ws)
            .await
            .expect_err("read-only role denies workspace write")
            .message,
        "native_doc_write_denied"
    );
}

#[tokio::test]
async fn local_only_workspace_allows_all_reads_and_writes() {
    let ws = WorkspaceId("lw_local_1".to_owned());
    let tmp = TestTempDir::new("e2ee");
    let clock = Arc::new(VirtualClock::new(1_000));
    let backend = Arc::new(MockControlBackend::local_only());
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Plaintext,
        DesktopEncryptedWorkspaceState {
            membership_id: None,
            may_write: false,
            upgrade_required: false,
            ledger_head_hex: None,
        },
    ));
    let (_rt, window) = make_window(
        &ws,
        backend,
        e2ee,
        clock,
        tmp.path().to_path_buf(),
        synthetic_meta_rows(),
    )
    .await;

    window
        .authorize_workspace_write(&ws)
        .await
        .expect("local workspace write allowed");
    window
        .authorize_session(&ws, "session-private", SessionAccess::Write)
        .await
        .expect("local session write allowed");
    let readable = window
        .readable_session_ids(&ws)
        .await
        .expect("local readable ids");
    assert_eq!(
        readable,
        set(&["mine", "private", "granted", "side", "assigned", "project"])
    );
}

#[tokio::test]
async fn plaintext_cloud_list_shows_own_and_granted_sessions_with_their_side_panels() {
    let ws = WorkspaceId("ws-bulk".to_owned());
    let tmp = TestTempDir::new("e2ee");
    let clock = Arc::new(VirtualClock::new(50_000));
    let facts = WorkspaceVisibilityFacts {
        machines: Vec::new(),
        local_projects: vec![VisibleLocalProjectRecord {
            machine_id: "b".to_owned(),
            local_project_id: "p1".to_owned(),
        }],
        session_access: vec![MachineSessionReadGrants {
            machine_id: "b".to_owned(),
            read_shared_session_ids: Vec::new(),
            member_read_shared_sessions: vec![MemberReadSharedSession {
                session_id: "granted".to_owned(),
                user_id: "me".to_owned(),
            }],
        }],
    };
    let backend = Arc::new(MockControlBackend::cloud(Some("me"), facts));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Plaintext,
        DesktopEncryptedWorkspaceState {
            membership_id: None,
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: None,
        },
    ));
    let (_rt, window) = make_window(
        &ws,
        backend,
        e2ee,
        clock,
        tmp.path().to_path_buf(),
        synthetic_meta_rows(),
    )
    .await;

    // "project" stays hidden: its project is visible but its machine is not.
    let readable = window
        .readable_session_ids(&ws)
        .await
        .expect("readable ids");
    assert_eq!(readable, set(&["granted", "side", "assigned"]));
}

#[tokio::test]
async fn desktop_meta_delete_doc_enforces_permanent_session_delete_permission() {
    let ws = WorkspaceId("ws-desktop-del".to_owned());
    let tmp = TestTempDir::new("desktop-del");
    let clock = Arc::new(VirtualClock::new(60_000));
    let backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "aa".repeat(32),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some("mine".to_owned()),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("bb".repeat(32)),
        },
    ));
    e2ee.set_verified_role(Some(crate::e2ee::VerifiedWorkspaceRole::Member));
    let repo = spawn_fake_meta_repo(Arc::new(RwLock::new(synthetic_meta_rows())));
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee.clone(),
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    drop(
        runtime
            .attach_workspace(&ws, None)
            .await
            .expect("attach workspace"),
    );
    let window = Arc::new(DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {})));

    // Member cannot delete another user's session ("hidden", owned by "other" on machine "b").
    let err = window
        .execute(
            "commit",
            json!({
                "workspaceId": ws.0,
                "command": { "kind": "delete-doc", "docId": "session-hidden" }
            }),
        )
        .await
        .expect_err("member must not delete another user's session via desktop meta.commit");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "session_delete_denied");

    // Verified encrypted admin CAN delete another user's session without machine access.
    e2ee.set_verified_role(Some(crate::e2ee::VerifiedWorkspaceRole::Admin));
    let res = window
        .execute(
            "commit",
            json!({
                "workspaceId": ws.0,
                "command": { "kind": "delete-doc", "docId": "session-hidden" }
            }),
        )
        .await
        .expect("verified encrypted admin may delete without machine access");
    assert_eq!(res["outcome"], json!("committed"));
}

#[tokio::test]
async fn desktop_meta_delete_doc_on_already_deleted_session_is_noop() {
    let ws = WorkspaceId("ws-desktop-noop".to_owned());
    let tmp = TestTempDir::new("desktop-noop");
    let clock = Arc::new(VirtualClock::new(61_000));
    let backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Plaintext,
        DesktopEncryptedWorkspaceState {
            membership_id: None,
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: None,
        },
    ));
    let mut rows = BTreeMap::new();
    rows.insert(
        "session-already-gone".to_owned(),
        json!({ "userId": "other", "machineId": "b" }),
    );
    // Custom fake repo where `["e", "session-already-gone"]` is already `false`.
    let (client_io, server_io) = duplex(128 * 1024);
    let (mut reader, mut writer) = tokio::io::split(server_io);
    drop(tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            let data = match env.request {
                ClientRequest::FlockScanPage { .. } => RpcResult::FlockPage {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    page: FlockReadPage {
                        examined_rows: 1,
                        examined_bytes: 0,
                        entries: vec![FlockStateEntry {
                            key: vec![
                                to_wire_value(&json!("e")),
                                to_wire_value(&json!("session-already-gone")),
                            ],
                            value: to_wire_value(&json!(false)),
                            deleted: false,
                        }],
                        cursor: None,
                        eof: true,
                    },
                },
                ClientRequest::FlockReadMany { selectors, .. } => {
                    let results = selectors
                        .into_iter()
                        .map(|_| {
                            vec![FlockStateEntry {
                                key: vec![
                                    to_wire_value(&json!("e")),
                                    to_wire_value(&json!("session-already-gone")),
                                ],
                                value: to_wire_value(&json!(false)),
                                deleted: false,
                            }]
                        })
                        .collect();
                    RpcResult::FlockReadMany {
                        tx_id: TxId(1),
                        room_tx_id: TxId(1),
                        results,
                        read_set: "1".to_string(),
                    }
                }
                ClientRequest::FlockScan { .. } => RpcResult::FlockEntries {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    entries: Vec::new(),
                },
                ClientRequest::GetRemoteStatus { .. } => RpcResult::RemoteStatusSnapshot {
                    statuses: Vec::new(),
                },
                _ => RpcResult::Ack {
                    tx_id: TxId(1),
                    room_tx_id: TxId(1),
                    receiving_held: false,
                },
            };
            let msg = ServerMessage::Ok {
                req_id: env.req_id,
                data,
            };
            if let Ok(frame) = encode_length_prefixed(&msg)
                && writer.write_all(&frame).await.is_err()
            {
                break;
            }
        }
    }));
    let repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee,
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: false,
        })
        .await
        .expect("start runtime");
    drop(
        runtime
            .attach_workspace(&ws, None)
            .await
            .expect("attach workspace"),
    );
    let window = Arc::new(DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {})));

    let res = window
        .execute(
            "commit",
            json!({
                "workspaceId": ws.0,
                "command": { "kind": "delete-doc", "docId": "session-already-gone" }
            }),
        )
        .await
        .expect("deleting an already-deleted session must remain a successful no-op");
    assert_eq!(res["outcome"], json!("committed"));
}

#[tokio::test]
async fn client_execute_enforces_session_history_workspace_private_guest_and_extended_auth() {
    use crate::desktop_workspace::ClientReplyFilter;
    use crate::port::{ClientCommand, ClientReply};
    use lody_ports::SessionId;

    let ws = WorkspaceId("ws-client-auth".to_owned());
    let tmp = TestTempDir::new("client-auth");
    let clock = Arc::new(VirtualClock::new(20_000));
    let alice_member = "1".repeat(32);
    let bob_member = "2".repeat(32);
    let private_own = format!("ps1_{bob_member}-own");
    let private_theirs = format!("ps1_{alice_member}-secret");
    let private_shared = format!("ps1_{alice_member}-shared");
    let mut rows = synthetic_meta_rows();
    rows.insert(
        format!("session-{private_own}"),
        json!({ "machineId": "b", "userId": "other" }),
    );
    rows.insert(
        format!("session-{private_theirs}"),
        json!({ "machineId": "a", "userId": "me" }),
    );
    rows.insert(
        format!("session-{private_shared}"),
        json!({ "machineId": "a", "userId": "me" }),
    );
    rows.insert(
        "session-unbound-open".to_owned(),
        json!({ "title": "No machine" }),
    );
    rows.insert(
        "session-unbound-alice".to_owned(),
        json!({ "userId": "alice", "title": "Alice unbound" }),
    );

    let backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some(bob_member.clone()),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-client-1".to_owned()),
        },
    ));
    // Bob owns machine "b", does NOT own machine "a" (Alice's unshared machine).
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: bob_member.clone(),
        ..default_e2ee_view("b")
    });
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: alice_member.clone(),
        ..default_e2ee_view("a")
    });

    // Attach via connect_workspace/open_namespace path without requiring desktopWorkspace.available.
    let repo = spawn_fake_meta_repo(Arc::new(RwLock::new(rows)));
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee.clone(),
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start runtime");
    let window = DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {}));

    // Session reads on Alice's unshared session ("mine" is on machine "a") fail closed.
    for action in ["get", "read_meta", "read_presence", "subscribe", "watch"] {
        let err = window
            .authorize_client_command(&ClientCommand::Session {
                action: action.to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("mine".to_owned())),
                turn_id: None,
                payload: json!({}),
            })
            .await
            .expect_err(&format!("session/{action} must deny unshared read"));
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_read_denied", "session/{action}");
    }

    // session_id passed inside payload.sessionId is extracted identically.
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: None,
            turn_id: None,
            payload: json!({ "sessionId": "mine" }),
        })
        .await
        .expect_err("payload.sessionId must also be authorized");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "native_doc_read_denied");

    // Prefix confusion ("comment-foo" -> "session-comment-foo") must fail closed.
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("comment-foo".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("session-comment-* prefix must be denied");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "native_doc_read_denied");

    // History reads on Alice's unshared session fail closed.
    for action in ["read", "read_turns", "list", "read_turn", "search"] {
        let err = window
            .authorize_client_command(&ClientCommand::History {
                action: action.to_owned(),
                workspace_id: ws.clone(),
                session_id: SessionId("mine".to_owned()),
                payload: json!({ "turnId": "t1", "query": "secret" }),
            })
            .await
            .expect_err(&format!("history/{action} must deny unshared read"));
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_read_denied", "history/{action}");
    }

    // Session writes on Alice's unshared session fail closed.
    for action in [
        "send_message",
        "enqueue_message",
        "queue",
        "promote_queued_message",
        "set_queue_paused",
        "pause_queue",
        "resume_queue",
        "steer",
        "cancel",
        "stop",
        "resolve_permission",
        "rename",
        "archive",
        "set_presence",
        "publish_share",
        "associate_pr",
    ] {
        let err = window
            .authorize_client_command(&ClientCommand::Session {
                action: action.to_owned(),
                workspace_id: ws.clone(),
                session_id: Some(SessionId("mine".to_owned())),
                turn_id: None,
                payload: json!({}),
            })
            .await
            .expect_err(&format!("session/{action} must deny unshared write"));
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_write_denied", "session/{action}");
    }

    // History writes on Alice's unshared session fail closed.
    for action in ["append_turn", "create_turn", "seal_turn"] {
        let err = window
            .authorize_client_command(&ClientCommand::History {
                action: action.to_owned(),
                workspace_id: ws.clone(),
                session_id: SessionId("mine".to_owned()),
                payload: json!({}),
            })
            .await
            .expect_err(&format!("history/{action} must deny unshared write"));
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_write_denied", "history/{action}");
    }

    // session/create on unshared machine or existing unshared session fails closed.
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "create".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("new-on-alice-machine".to_owned())),
            turn_id: None,
            payload: json!({ "machineId": "a" }),
        })
        .await
        .expect_err("create on unshared machine must deny");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "native_doc_write_denied");

    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "create".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("mine".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("create targeting existing unshared session must deny");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "native_doc_write_denied");

    // Private sessions: non-owner denied read/write/create/delete; owner allowed; shared audience read-only.
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(private_theirs.clone())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("non-owner cannot read private session");
    assert_eq!(err.message, "native_doc_read_denied");
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "delete".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(private_theirs.clone())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("non-owner cannot delete private session");
    assert_eq!(err.message, "native_doc_write_denied");
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "create".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(format!("ps1_{alice_member}-spoof"))),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("non-owner cannot create private session under another owner");
    assert_eq!(err.message, "native_doc_write_denied");
    window
        .authorize_client_command(&ClientCommand::Session {
            action: "send_message".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(private_own.clone())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("owner can write own private session");
    window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(private_shared.clone())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("audience can read shared private session");
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "rename".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId(private_shared)),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("audience cannot write shared private session");
    assert_eq!(err.message, "native_doc_write_denied");

    // Unknown actions fail closed.
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "mystery_action".to_owned(),
            workspace_id: ws.clone(),
            session_id: None,
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("unknown session action must fail closed");
    assert_eq!(err.kind, PortErrorKind::Forbidden);

    // Extended aliases enforce the same rules.
    for cmd in [
        ClientCommand::Extended {
            namespace: "message".to_owned(),
            action: "send".to_owned(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0, "sessionId": "mine" }),
        },
        ClientCommand::Extended {
            namespace: "preview".to_owned(),
            action: "comments_add".to_owned(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0, "targetId": "mine" }),
        },
        ClientCommand::Extended {
            namespace: "runtime".to_owned(),
            action: "renameSession".to_owned(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0, "sessionId": "mine", "title": "x" }),
        },
        ClientCommand::Extended {
            namespace: "runtime".to_owned(),
            action: "sendTurn".to_owned(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0, "sessionId": "mine" }),
        },
    ] {
        let err = window
            .authorize_client_command(&cmd)
            .await
            .expect_err("extended write alias must deny unshared session");
        assert_eq!(err.kind, PortErrorKind::Forbidden);
        assert_eq!(err.message, "native_doc_write_denied");
    }
    let err = window
        .authorize_client_command(&ClientCommand::Extended {
            namespace: "runtime".to_owned(),
            action: "openSession".to_owned(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0, "sessionId": "mine" }),
        })
        .await
        .expect_err("extended runtime openSession must deny unshared session");
    assert_eq!(err.message, "native_doc_read_denied");

    // Unbound-machine sessions: ownerless is allowed for unlocked member, other user's denied.
    window
        .authorize_client_command(&ClientCommand::Session {
            action: "send_message".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("unbound-open".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect("unbound ownerless session allowed");
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "get".to_owned(),
            workspace_id: ws.clone(),
            session_id: Some(SessionId("unbound-alice".to_owned())),
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("unbound session owned by another user denied");
    assert_eq!(err.message, "native_doc_read_denied");

    // Reply filtering strips unshared/private sessions and preserves Bob's + unbound-open.
    let filter = window
        .authorize_client_command(&ClientCommand::Extended {
            namespace: "catalog".to_owned(),
            action: "sessions".to_owned(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0 }),
        })
        .await
        .expect("catalog/sessions allowed with filter");
    assert_eq!(
        filter,
        ClientReplyFilter::FilterSessions {
            workspace_id: ws.clone()
        }
    );
    let filtered = window
        .filter_client_reply(
            filter,
            ClientReply::Json {
                schema_version: 1,
                data: json!({
                    "sessions": [
                        { "id": "mine" },
                        { "id": "private" },
                        { "id": private_theirs },
                        { "id": private_own },
                        { "id": "unbound-open" },
                        { "id": "unbound-alice" }
                    ]
                }),
            },
        )
        .await
        .expect("filter sessions reply");
    let ClientReply::Json { data, .. } = filtered else {
        panic!("expected json reply");
    };
    let ids: HashSet<String> = data["sessions"]
        .as_array()
        .expect("sessions array")
        .iter()
        .filter_map(|s| s["id"].as_str().map(ToOwned::to_owned))
        .collect();
    assert_eq!(ids, set(&["private", &private_own, "unbound-open"]));

    // Extended search query filters groups & sessionMatches.
    let search_filter = window
        .authorize_client_command(&ClientCommand::Extended {
            namespace: "search".to_owned(),
            action: "query".to_owned(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0, "query": "hi" }),
        })
        .await
        .expect("search/query allowed with filter");
    let filtered_search = window
        .filter_client_reply(
            search_filter,
            ClientReply::Json {
                schema_version: 1,
                data: json!({
                    "sessionMatches": ["mine", "private"],
                    "groups": [
                        { "room": { "id": "session-mine" } },
                        { "room": { "id": "session-private" } },
                        { "room": { "id": "preview-comment-mine" } },
                        { "room": { "id": format!("{}:sh:mine", ws.0) } },
                        { "room": { "id": "schedule-1" } },
                        { "missing": true }
                    ]
                }),
            },
        )
        .await
        .expect("filter search reply");
    let ClientReply::Json { data, .. } = filtered_search else {
        panic!("expected json search reply");
    };
    assert_eq!(data["sessionMatches"], json!(["private"]));
    let room_ids: Vec<&str> = data["groups"]
        .as_array()
        .expect("groups array")
        .iter()
        .filter_map(|g| g["room"]["id"].as_str())
        .collect();
    assert_eq!(room_ids, vec!["session-private", "schedule-1"]);

    // Guest member (may_write = false) denied workspace/project/schedule/automation mutations.
    e2ee.workspace_state.write().may_write = false;
    for cmd in [
        ClientCommand::Workspace {
            action: "set_pin_section".to_owned(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "sectionId": "s1" }),
        },
        ClientCommand::Project {
            action: "upsert".to_owned(),
            workspace_id: ws.clone(),
            local_project_id: None,
            payload: json!({ "projectId": "p1" }),
        },
        ClientCommand::Schedule {
            action: "upsert".to_owned(),
            workspace_id: ws.clone(),
            schedule_id: Some("sch1".to_owned()),
            payload: json!({}),
        },
        ClientCommand::Automation {
            action: "upsert".to_owned(),
            workspace_id: ws.clone(),
            automation_id: Some("a1".to_owned()),
            payload: json!({}),
        },
        ClientCommand::Extended {
            namespace: "settings".to_owned(),
            action: "set".to_owned(),
            schema_version: 1,
            payload: json!({ "workspaceId": ws.0, "key": "k", "value": true }),
        },
    ] {
        let err = window
            .authorize_client_command(&cmd)
            .await
            .expect_err("guest mutation must deny");
        assert_eq!(err.message, "native_doc_write_denied");
    }

    // upgrade_required precedes guest denial on writes and denies reads.
    e2ee.workspace_state.write().upgrade_required = true;
    let err = window
        .authorize_client_command(&ClientCommand::Workspace {
            action: "set_pin_section".to_owned(),
            workspace_id: Some(ws.clone()),
            payload: json!({ "sectionId": "s1" }),
        })
        .await
        .expect_err("upgrade_required must block write");
    assert_eq!(err.message, "e2ee_upgrade_required");
    let err = window
        .authorize_client_command(&ClientCommand::Session {
            action: "list".to_owned(),
            workspace_id: ws,
            session_id: None,
            turn_id: None,
            payload: json!({}),
        })
        .await
        .expect_err("upgrade_required must block read");
    assert_eq!(err.message, "e2ee_upgrade_required");
}

#[tokio::test]
async fn client_execute_review_adversarial_runtime_and_cas_retry() {
    use crate::port::ClientCommand;
    use lody_ports::SessionId;

    let tmp = TestTempDir::new("review-adv");
    let ws = WorkspaceId("ws-review-adv".to_owned());
    let alice_member = "a".repeat(32);
    let bob_member = "b".repeat(32);
    let clock = Arc::new(VirtualClock::new(1_760_000_000_000));

    let mut rows = BTreeMap::new();
    rows.insert("machine-shared".to_owned(), json!({ "id": "shared" }));
    rows.insert("machine-alice".to_owned(), json!({ "id": "alice-m" }));
    rows.insert(
        "session-alice-hidden".to_owned(),
        json!({ "machineId": "alice-m", "userId": "alice", "title": "Secret" }),
    );
    rows.insert(
        "session-bob-shared".to_owned(),
        json!({ "machineId": "shared", "userId": "me", "title": "Shared" }),
    );
    rows.insert(
        "session-parent-shared".to_owned(),
        json!({ "machineId": "shared", "userId": "me", "title": "Parent" }),
    );
    rows.insert(
        "session-child-hidden".to_owned(),
        json!({
            "machineId": "alice-m",
            "userId": "alice",
            "title": "Hidden Child",
            "openedBySessionId": "parent-shared",
            "openedByRootSessionId": "parent-shared",
        }),
    );
    rows.insert(
        "session-group-seed".to_owned(),
        json!({
            "machineId": "shared",
            "userId": "alice",
            "projectRun": { "id": "grp-secret", "kind": "group" },
            "project": { "kind": "local", "localProjectId": "proj-secret" },
        }),
    );
    let rows_arc = Arc::new(RwLock::new(rows));

    let backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let e2ee = Arc::new(MockE2eeEngine::new(
        &ws,
        WorkspaceSecurityMode::Encrypted {
            genesis_hash: "a".repeat(64),
        },
        DesktopEncryptedWorkspaceState {
            membership_id: Some(bob_member.clone()),
            may_write: true,
            upgrade_required: false,
            ledger_head_hex: Some("head-review-1".to_owned()),
        },
    ));
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: alice_member.clone(),
        shared_with_team: true,
        projects: vec!["proj-shared".to_owned()],
        ..default_e2ee_view("shared")
    });
    e2ee.set_view(DesktopEncryptedMachineSharing {
        owner_membership_id: alice_member,
        shared_with_team: false,
        ..default_e2ee_view("alice-m")
    });

    let repo = spawn_fake_meta_repo(Arc::clone(&rows_arc));
    let profile = backend.profile().clone();
    let runtime = Arc::new(LodyClientRuntime::new(
        repo,
        backend,
        Arc::new(StubHostBridge),
        e2ee.clone(),
        clock as Arc<dyn ClockPort>,
    ));
    runtime
        .start(ClientStartConfig {
            server_profile: profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start runtime");
    let window = DesktopWindow::new(Arc::clone(&runtime), Arc::new(|_| {}));

    // Item 3: runtime/createSession resolves projectId (machine:local, local:, group:).
    for (label, project_id) in [
        ("machine:local secret", "shared:local:proj-secret"),
        ("local secret", "local:proj-secret"),
        ("group secret", "group:grp-secret"),
    ] {
        let err = window
            .authorize_client_command(&ClientCommand::Extended {
                namespace: "runtime".to_owned(),
                action: "createSession".to_owned(),
                schema_version: 1,
                payload: json!({
                    "workspaceId": ws.0,
                    "machineId": "shared",
                    "agentConfigId": "cfg-1",
                    "projectId": project_id,
                }),
            })
            .await
            .expect_err(&format!("createSession must deny {label}"));
        assert_eq!(err.kind, PortErrorKind::Forbidden, "{label}");
        assert_eq!(err.message, "native_doc_write_denied", "{label}");
    }
    window
        .authorize_client_command(&ClientCommand::Extended {
            namespace: "runtime".to_owned(),
            action: "createSession".to_owned(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "machineId": "shared",
                "agentConfigId": "cfg-1",
                "projectId": "shared:local:proj-shared",
            }),
        })
        .await
        .expect("createSession on shared local project allowed");

    // Item 6: statusViewCommand checks target session and includeOpened descendants.
    for (label, command) in [
        (
            "snooze hidden",
            json!({ "type": "snooze", "sessionId": "alice-hidden", "until": 9999999.0, "includeOpened": false }),
        ),
        (
            "settle hidden",
            json!({ "type": "settle", "sessionId": "alice-hidden", "includeOpened": false }),
        ),
        (
            "moveToFocus hidden",
            json!({ "type": "moveToFocus", "sessionId": "alice-hidden", "includeOpened": false }),
        ),
        (
            "setPinned hidden",
            json!({ "type": "setPinned", "sessionId": "alice-hidden", "pinned": true }),
        ),
        (
            "move hidden",
            json!({ "type": "move", "sessionId": "alice-hidden", "to": { "area": "focus" } }),
        ),
        (
            "settle includeOpened hidden child",
            json!({ "type": "settle", "sessionId": "parent-shared", "includeOpened": true }),
        ),
    ] {
        let err = window
            .authorize_client_command(&ClientCommand::Extended {
                namespace: "runtime".to_owned(),
                action: "statusViewCommand".to_owned(),
                schema_version: 1,
                payload: json!({ "workspaceId": ws.0, "command": command }),
            })
            .await
            .expect_err(&format!("statusViewCommand must deny {label}"));
        assert_eq!(err.message, "native_doc_write_denied", "{label}");
    }
    for command in [
        json!({ "type": "createSection", "sectionId": "sec-1", "name": "Team" }),
        json!({ "type": "deleteSection", "sectionId": "sec-1" }),
    ] {
        window
            .authorize_client_command(&ClientCommand::Extended {
                namespace: "runtime".to_owned(),
                action: "statusViewCommand".to_owned(),
                schema_version: 1,
                payload: json!({ "workspaceId": ws.0, "command": command }),
            })
            .await
            .expect("member section command allowed");
    }

    // Item 7: restoreSessions filters ids, current, and reserved instead of rejecting the batch.
    let filtered_restore = window
        .filter_restore_sessions_payload(
            &ws,
            &json!({
                "workspaceId": ws.0,
                "ids": ["bob-shared", "alice-hidden"],
                "current": "alice-hidden",
                "reserved": ["bob-shared", "alice-hidden"]
            }),
        )
        .await
        .expect("restoreSessions filters out hidden sessions");
    assert_eq!(filtered_restore["ids"], json!(["bob-shared"]));
    assert_eq!(filtered_restore["reserved"], json!(["bob-shared"]));
    assert!(filtered_restore["current"].is_null());

    // Item 8: setParentConversation checks parentConversationId (not parentSessionId).
    let err = window
        .authorize_client_command(&ClientCommand::Extended {
            namespace: "runtime".to_owned(),
            action: "setParentConversation".to_owned(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "sessionId": "bob-shared",
                "parentConversationId": "alice-hidden",
            }),
        })
        .await
        .expect_err("setParentConversation must deny hidden parentConversationId");
    assert_eq!(err.message, "native_doc_read_denied");

    // Smaller item #2: client|mobile diagnostics and remote_status require workspace read auth.
    e2ee.workspace_state.write().upgrade_required = true;
    for namespace in ["client", "mobile"] {
        for action in ["diagnostics", "remote_status"] {
            let err = window
                .authorize_client_command(&ClientCommand::Extended {
                    namespace: namespace.to_owned(),
                    action: action.to_owned(),
                    schema_version: 1,
                    payload: json!({ "workspaceId": ws.0 }),
                })
                .await
                .expect_err(&format!("{namespace}/{action} must deny upgrade_required"));
            assert_eq!(err.message, "e2ee_upgrade_required");
        }
    }
    e2ee.workspace_state.write().upgrade_required = false;

    // Guest denied section mutations.
    e2ee.workspace_state.write().may_write = false;
    let err = window
        .authorize_client_command(&ClientCommand::Extended {
            namespace: "runtime".to_owned(),
            action: "statusViewCommand".to_owned(),
            schema_version: 1,
            payload: json!({
                "workspaceId": ws.0,
                "command": { "type": "createSection", "sectionId": "sec-g", "name": "No" },
            }),
        })
        .await
        .expect_err("guest cannot createSection");
    assert_eq!(err.message, "native_doc_write_denied");
    e2ee.workspace_state.write().may_write = true;

    // Item 2: CAS retry re-authorizes against refreshed Meta when session appears concurrently.
    let cas_rows = Arc::new(RwLock::new(BTreeMap::from([(
        "machine-alice".to_owned(),
        json!({ "id": "alice-m" }),
    )])));
    let cas_tx = Arc::new(std::sync::atomic::AtomicU64::new(1));
    let (client_io, server_io) = duplex(128 * 1024);
    let (mut reader, mut writer) = tokio::io::split(server_io);
    let cas_rows_srv = Arc::clone(&cas_rows);
    let cas_tx_srv = Arc::clone(&cas_tx);
    drop(tokio::spawn(async move {
        let mut len_buf = [0u8; 4];
        while reader.read_exact(&mut len_buf).await.is_ok() {
            let len = u32::from_be_bytes(len_buf) as usize;
            let mut body = vec![0u8; len];
            if reader.read_exact(&mut body).await.is_err() {
                break;
            }
            let Ok(env) = decode_json_body::<ClientEnvelope>(&body) else {
                break;
            };
            let msg = match env.request {
                ClientRequest::FlockScanPage { query, .. } => {
                    let tx = cas_tx_srv.load(std::sync::atomic::Ordering::SeqCst);
                    let all = meta_entries_from_rows(&cas_rows_srv.read());
                    let filtered: Vec<FlockStateEntry> = if let Some(prefix) = query.prefix {
                        all.into_iter()
                            .filter(|entry| {
                                entry.key.len() >= prefix.len()
                                    && entry.key.iter().zip(prefix.iter()).all(|(a, b)| a == b)
                            })
                            .collect()
                    } else {
                        all
                    };
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockPage {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            page: FlockReadPage {
                                examined_rows: filtered.len(),
                                examined_bytes: 0,
                                entries: filtered,
                                cursor: None,
                                eof: true,
                            },
                        },
                    }
                }
                ClientRequest::FlockReadMany { selectors, .. } => {
                    let tx = cas_tx_srv.load(std::sync::atomic::Ordering::SeqCst);
                    let all = meta_entries_from_rows(&cas_rows_srv.read());
                    let results = selectors
                        .into_iter()
                        .map(|sel| match sel {
                            loro_repo_client::loro_repo_types::FlockReadSelector::Key { key } => {
                                all.iter().filter(|e| e.key == key).cloned().collect()
                            }
                            loro_repo_client::loro_repo_types::FlockReadSelector::Prefix {
                                prefix,
                            } => all
                                .iter()
                                .filter(|e| {
                                    e.key.len() >= prefix.len()
                                        && e.key.iter().zip(prefix.iter()).all(|(a, b)| a == b)
                                })
                                .cloned()
                                .collect(),
                        })
                        .collect();
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::FlockReadMany {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            results,
                            read_set: tx.to_string(),
                        },
                    }
                }
                ClientRequest::FlockBatch { precondition, .. } => {
                    let current = cas_tx_srv.load(std::sync::atomic::Ordering::SeqCst);
                    let mismatch = match precondition {
                        Some(loro_repo_client::loro_repo_types::WritePrecondition::Cas {
                            expected_room_tx_id,
                        }) if expected_room_tx_id.0 != current => Some(expected_room_tx_id),
                        _ => None,
                    };
                    if let Some(expected) = mismatch {
                        ServerMessage::Err {
                            req_id: env.req_id,
                            error:
                                loro_repo_client::loro_repo_types::RepoError::PreconditionFailed {
                                    expected,
                                    actual: TxId(current),
                                },
                        }
                    } else {
                        let next = cas_tx_srv.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                        ServerMessage::Ok {
                            req_id: env.req_id,
                            data: RpcResult::Ack {
                                tx_id: TxId(next),
                                room_tx_id: TxId(next),
                                receiving_held: false,
                            },
                        }
                    }
                }
                _ => {
                    let tx = cas_tx_srv.load(std::sync::atomic::Ordering::SeqCst);
                    ServerMessage::Ok {
                        req_id: env.req_id,
                        data: RpcResult::Ack {
                            tx_id: TxId(tx),
                            room_tx_id: TxId(tx),
                            receiving_held: false,
                        },
                    }
                }
            };
            if let Ok(frame) = encode_length_prefixed(&msg)
                && writer.write_all(&frame).await.is_err()
            {
                break;
            }
        }
    }));
    let cas_repo = RepoClient::new(
        Box::new(FramedStreamTransport::new(client_io)),
        ClientOptions::default(),
    );
    let cas_backend = Arc::new(MockControlBackend::cloud(
        Some("me"),
        WorkspaceVisibilityFacts::default(),
    ));
    let cas_profile = cas_backend.profile().clone();
    let cas_runtime = Arc::new(LodyClientRuntime::new(
        cas_repo,
        cas_backend,
        Arc::new(StubHostBridge),
        e2ee,
        Arc::new(VirtualClock::new(1_760_000_000_000)) as Arc<dyn ClockPort>,
    ));
    cas_runtime
        .start(ClientStartConfig {
            server_profile: cas_profile,
            base_data_dir: tmp.path().to_path_buf(),
            initial_workspace_id: None,
            read_only_offline: true,
        })
        .await
        .expect("start cas runtime");
    let cas_window = DesktopWindow::new(Arc::clone(&cas_runtime), Arc::new(|_| {}));
    let cas_ns = cas_runtime.open_namespace(&ws).await.expect("open cas ns");
    let cas_sid = SessionId("race-target".to_owned());
    let cas_payload = json!({ "title": "race-inject", "extraField": "injected" });
    let err = crate::commands::session_queue::run_session_create_meta_cas_retry_for_test(
        &cas_runtime,
        &ws,
        &cas_ns,
        &cas_sid,
        &cas_payload,
        || {
            cas_rows.write().insert(
                "session-race-target".to_owned(),
                json!({ "machineId": "alice-m", "userId": "alice" }),
            );
            cas_tx.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        },
        |existing| {
            let w = &cas_window;
            let ws_ref = &ws;
            let sid_ref = &cas_sid;
            let payload_ref = &cas_payload;
            async move {
                w.authorize_client_session_create_against_meta(
                    ws_ref,
                    Some(sid_ref),
                    payload_ref,
                    existing.as_ref(),
                )
                .await
            }
        },
    )
    .await
    .expect_err("CAS retry must re-authorize and reject after Alice session appears");
    assert_eq!(err.kind, PortErrorKind::Forbidden);
    assert_eq!(err.message, "native_doc_write_denied");
    let final_row = cas_rows
        .read()
        .get("session-race-target")
        .cloned()
        .expect("alice row preserved");
    assert!(
        final_row.get("extraField").is_none(),
        "extraField must not be injected: {final_row:?}"
    );
}

#[cfg(test)]
#[path = "client_auth_tests.rs"]
mod client_auth_tests;
