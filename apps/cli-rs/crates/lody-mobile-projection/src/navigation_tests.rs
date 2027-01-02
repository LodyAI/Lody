use super::*;
use serde_json::json;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
const HOUR_MS: u64 = 60 * 60 * 1000;
// Fixed deterministic clock: 2026-06-15T01:00:00Z (Monday morning in UTC and Asia/Shanghai, Sunday evening in America/New_York).
const NOW_MS: u64 = 1_781_485_200_000;

fn meta(id: &str) -> NavSessionMeta {
    NavSessionMeta {
        id: id.to_string(),
        title: format!("Session {id}"),
        machine_id: "m-local".to_string(),
        user_id: Some("u-me".to_string()),
        owner_name: Some("Me".to_string()),
        status: "idle".to_string(),
        created_at: NOW_MS - 30 * DAY_MS,
        last_message_at: Some(NOW_MS - HOUR_MS),
        last_read_at: Some(NOW_MS),
        ..NavSessionMeta::default()
    }
}

fn machines() -> BTreeMap<String, NavigationMachineInfo> {
    let mut map = BTreeMap::new();
    map.insert(
        "m-local".to_string(),
        NavigationMachineInfo {
            name: Some("My Mac".to_string()),
            is_local: true,
            is_owned_by_current_user: true,
            is_offline: false,
        },
    );
    map.insert(
        "m-owned".to_string(),
        NavigationMachineInfo {
            name: Some("My Linux".to_string()),
            is_local: false,
            is_owned_by_current_user: true,
            is_offline: false,
        },
    );
    map.insert(
        "m-team".to_string(),
        NavigationMachineInfo {
            name: Some("Team Box".to_string()),
            is_local: false,
            is_owned_by_current_user: false,
            is_offline: true,
        },
    );
    map
}

fn input<'a>(
    sessions: &'a [NavSessionMeta],
    pin_sections: &'a [PinSection],
    machines: &'a BTreeMap<String, NavigationMachineInfo>,
) -> NavigationProjectionInput<'a> {
    NavigationProjectionInput {
        sessions,
        pin_sections,
        sections_loaded: true,
        machines,
        current_user_id: Some("u-me"),
        can_manage_workspace: true,
        can_prefer: true,
        now_ms: NOW_MS,
    }
}

fn active_list(group_by: NavigationGroupBy, zone: &str) -> NavigationList {
    NavigationList::Active {
        scope: NavigationScope::Team,
        owners: None,
        machines: None,
        projects: None,
        group_by,
        zone: zone.to_string(),
        search: None,
    }
}

#[test]
fn status_view_places_pins_followers_woken_idle_later_and_settled_placeholders() {
    let sections = vec![PinSection {
        id: "sec-a".to_string(),
        name: "Urgent".to_string(),
        order_key: "80".to_string(),
    }];
    let m = machines();

    let mut pinned = meta("p-1");
    pinned.is_pinned = true;
    pinned.pin_section_id = Some("sec-a".to_string());
    pinned.order_key = Some("80".to_string());

    let mut pinned_child = meta("p-child");
    pinned_child.opened_by_session_id = Some("p-1".to_string());

    let mut focus_woken = meta("f-woken");
    focus_woken.snoozed_until = Some(NOW_MS - 2 * HOUR_MS);
    focus_woken.last_read_at = Some(NOW_MS - 4 * HOUR_MS);
    focus_woken.order_key = Some("80".to_string());

    let mut focus_idle = meta("f-idle");
    focus_idle.last_message_at = Some(NOW_MS - 8 * DAY_MS);
    focus_idle.last_read_at = Some(NOW_MS - 8 * DAY_MS);
    focus_idle.order_key = Some("90".to_string());

    // Parent in Later with one following child in Later and one waiting child standing apart in Focus.
    let mut later_parent = meta("l-parent");
    later_parent.snoozed_until = Some(NOW_MS + 3 * HOUR_MS);

    let mut later_follower = meta("l-follow");
    later_follower.opened_by_session_id = Some("l-parent".to_string());

    let mut waiting_child = meta("l-wait");
    waiting_child.opened_by_session_id = Some("l-parent".to_string());
    waiting_child.status = "waiting_permission".to_string();

    // Two settled children under unsettled parent `l-parent` (at different settle times), plus one standalone settled row.
    let mut settled_c1 = meta("s-c1");
    settled_c1.opened_by_session_id = Some("l-parent".to_string());
    settled_c1.settled_at = Some(NOW_MS - 100);
    settled_c1.last_message_at = Some(NOW_MS - 200);

    let mut settled_standalone = meta("s-mid");
    settled_standalone.settled_at = Some(NOW_MS - 300);
    settled_standalone.last_message_at = Some(NOW_MS - 400);

    let mut settled_c2 = meta("s-c2");
    settled_c2.opened_by_session_id = Some("l-parent".to_string());
    settled_c2.settled_at = Some(NOW_MS - 500);
    settled_c2.last_message_at = Some(NOW_MS - 600);

    let sessions = vec![
        pinned,
        pinned_child,
        focus_woken,
        focus_idle,
        later_parent,
        later_follower,
        waiting_child,
        settled_c1,
        settled_standalone,
        settled_c2,
    ];
    let proj = NavigationProjection::build(
        &input(&sessions, &sections, &m),
        &active_list(NavigationGroupBy::Status, "UTC"),
    )
    .expect("build status projection");

    let groups = proj.page_groups(None, None, 20).expect("groups");
    let group_keys: Vec<&str> = groups.items.iter().map(|g| g.item.key.as_str()).collect();
    assert_eq!(
        group_keys,
        vec!["pinSection:sec-a", "focus", "later", "settled"]
    );

    // Pinned section keeps owner + follower nested.
    let sec = proj.group("pinSection:sec-a").expect("pin section");
    assert_eq!(sec.count, 2);
    let sec_roots = proj
        .page_roots("pinSection:sec-a", proj.layout_revision, None, None, 10)
        .expect("sec roots");
    assert_eq!(sec_roots.items.len(), 1);
    assert_eq!(sec_roots.items[0].item.id, "p-1");
    assert_eq!(sec_roots.items[0].item.child_count, Some(1));
    let sec_kids = proj
        .page_children("p-1", proj.layout_revision, None, None, 10)
        .expect("sec kids");
    assert_eq!(sec_kids.items.len(), 1);
    assert_eq!(sec_kids.items[0].item.id, "p-child");
    assert_eq!(sec_kids.items[0].item.follows_parent, Some(true));

    // Focus contains woken, idle, and the waiting child standing apart from Later parent.
    let focus_group = proj.group("focus").expect("focus");
    assert_eq!(focus_group.has_waiting_permission, Some(true));
    assert_eq!(focus_group.collapsed_by_default, Some(false));
    let focus_roots = proj
        .page_roots("focus", proj.layout_revision, None, None, 10)
        .expect("focus roots");
    let woken = focus_roots
        .items
        .iter()
        .find(|r| r.item.id == "f-woken")
        .unwrap();
    assert_eq!(woken.item.woken, Some(true));
    assert_eq!(woken.item.idle, Some(false));
    let idle = focus_roots
        .items
        .iter()
        .find(|r| r.item.id == "f-idle")
        .unwrap();
    assert_eq!(idle.item.idle, Some(true));
    let waiting = focus_roots
        .items
        .iter()
        .find(|r| r.item.id == "l-wait")
        .unwrap();
    assert_eq!(waiting.item.is_waiting_permission, Some(true));
    assert_eq!(waiting.item.follows_parent, Some(true));

    // Later collapses by default and carries follower under parent.
    let later_group = proj.group("later").expect("later");
    assert_eq!(later_group.collapsed_by_default, Some(true));
    assert_eq!(later_group.count, 2);
    let later_kids = proj
        .page_children("l-parent", proj.layout_revision, None, None, 10)
        .expect("later kids");
    assert_eq!(later_kids.items[0].item.id, "l-follow");

    // Settled groups consecutive rows for `l-parent` behind ONE placeholder,
    // excludes placeholder from count (3 real rows, NOT 4!), and paginates cleanly.
    let settled_group = proj.group("settled").expect("settled");
    assert_eq!(settled_group.collapsed_by_default, Some(true));
    assert_eq!(settled_group.count, 3);
    assert_eq!(settled_group.count_kind, NavCountKind::Exact);

    let p1 = proj
        .page_roots("settled", proj.layout_revision, None, None, 2)
        .expect("settled page 1");
    assert_eq!(p1.items.len(), 2);
    assert_eq!(p1.items[0].cursor, "p:l-parent");
    assert_eq!(
        p1.items[0].item.placeholder_for_id.as_deref(),
        Some("l-parent")
    );
    assert_eq!(p1.items[0].item.child_count, Some(2));
    assert_eq!(p1.items[1].cursor, "s:l-parent:s-c1");
    assert_eq!(
        p1.items[1].item.placeholder_parent_row_id.as_deref(),
        Some("l-parent")
    );
    assert!(p1.has_after);

    let p2 = proj
        .page_roots(
            "settled",
            proj.layout_revision,
            None,
            p1.after.as_deref(),
            2,
        )
        .expect("settled page 2");
    assert_eq!(p2.items.len(), 2);
    assert_eq!(p2.items[0].cursor, "s:l-parent:s-c2");
    assert_eq!(p2.items[1].cursor, "r:s-mid");
    assert!(!p2.has_after);

    // O(1) locate distinguishes real parent in Later from Settled placeholder.
    let loc_parent = proj
        .locate("l-parent", Some(proj.layout_revision))
        .expect("locate")
        .expect("present");
    assert_eq!(loc_parent.group_key, "later");
    assert_eq!(loc_parent.parent_id, None);
    assert_eq!(loc_parent.is_placeholder, None);

    let loc_ph = proj
        .locate("placeholder:l-parent", Some(proj.layout_revision))
        .expect("locate placeholder")
        .expect("present");
    assert_eq!(loc_ph.group_key, "settled");
    assert_eq!(loc_ph.is_placeholder, Some(true));

    let loc_child = proj
        .locate("p-child", Some(proj.layout_revision))
        .expect("locate child")
        .expect("present");
    assert_eq!(loc_child.group_key, "pinSection:sec-a");
    assert_eq!(loc_child.parent_id.as_deref(), Some("p-1"));

    // Stale layout revision is rejected explicitly.
    assert_eq!(
        proj.page_roots("settled", proj.layout_revision + 1, None, None, 10),
        Err(Error::Stale)
    );
    assert_eq!(
        proj.locate("l-parent", Some(proj.layout_revision + 1)),
        Err(Error::Stale)
    );
}

#[test]
fn recent_project_local_time_archive_and_filters_match_spec() {
    let m = machines();

    let mut repo = meta("r-1");
    repo.repo_full_name = Some("lody/app".to_string());
    repo.repo_provider = Some(NavGitHostKind::Github);
    repo.last_message_at = Some(NOW_MS - 30 * 60 * 1000); // 2026-06-15 00:30 UTC (today UTC & Shanghai, Sunday NY)

    let mut local = meta("lp-1");
    local.local_project_id = Some("proj-1".to_string());
    local.project_name = Some("Local App".to_string());
    local.project_path = Some("/Users/dev/local-app".to_string());
    local.machine_id = "m-local".to_string();
    local.last_message_at = Some(NOW_MS - 2 * HOUR_MS); // 2026-06-14 23:00 UTC (yesterday UTC, today Shanghai)

    let mut owned = meta("lp-owned");
    owned.local_project_id = Some("proj-2".to_string());
    owned.project_name = Some("Owned App".to_string());
    owned.machine_id = "m-owned".to_string();
    owned.last_message_at = Some(NOW_MS - 3 * HOUR_MS);

    let mut team = meta("lp-team");
    team.user_id = Some("u-other".to_string());
    team.owner_name = Some("Bob".to_string());
    team.local_project_id = Some("proj-3".to_string());
    team.project_name = Some("Team App".to_string());
    team.machine_id = "m-team".to_string();
    team.last_message_at = Some(NOW_MS - 40 * DAY_MS);

    let mut chat = meta("c-1");
    chat.branch_name = Some("feat/nav".to_string());
    chat.last_message_at = None;
    chat.created_at = 0;

    let mut arch_a = meta("a-1");
    arch_a.archived = true;
    arch_a.title = "Zebra".to_string();
    arch_a.repo_full_name = Some("lody/app".to_string());
    arch_a.last_message_at = Some(NOW_MS - HOUR_MS);

    let mut arch_b = meta("a-2");
    arch_b.archived = true;
    arch_b.title = "alpha".to_string();
    arch_b.repo_full_name = Some("lody/other".to_string());
    arch_b.last_message_at = Some(NOW_MS - 5 * HOUR_MS);

    let sessions = vec![repo, local, owned, team, chat, arch_a, arch_b];

    // Recent orders descending by activity and excludes archived rows.
    let recent = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &active_list(NavigationGroupBy::Recent, "UTC"),
    )
    .expect("recent");
    let rr = recent
        .page_roots("recent", recent.layout_revision, None, None, 10)
        .unwrap();
    let rids: Vec<&str> = rr.items.iter().map(|r| r.item.id.as_str()).collect();
    assert_eq!(rids, vec!["r-1", "lp-1", "lp-owned", "lp-team", "c-1"]);

    // Project orders local -> owned -> team and chats last.
    let project = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &active_list(NavigationGroupBy::Project, "UTC"),
    )
    .expect("project");
    let pg: Vec<&str> = project
        .page_groups(None, None, 10)
        .unwrap()
        .items
        .into_iter()
        .map(|g| g.item.key)
        .collect::<Vec<_>>()
        .leak()
        .iter()
        .map(|s| s.as_str())
        .collect();
    assert_eq!(
        pg,
        vec![
            "repo:lody/app",
            "localProject:m-local:proj-1",
            "localProject:m-owned:proj-2",
            "localProject:m-team:proj-3",
            "chats",
        ]
    );

    // LocalTime honors IANA timezone boundaries (2026-06-14 23:00 UTC is 2026-06-15 07:00 in Asia/Shanghai = today).
    let lt_utc = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &active_list(NavigationGroupBy::LocalTime, "UTC"),
    )
    .expect("lt utc");
    assert_eq!(
        lt_utc.locate("lp-1", None).unwrap().unwrap().group_key,
        DATE_BUCKET_YESTERDAY
    );
    assert_eq!(
        lt_utc.locate("c-1", None).unwrap().unwrap().group_key,
        DATE_BUCKET_UNKNOWN
    );
    let lt_sh = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &active_list(NavigationGroupBy::LocalTime, "Asia/Shanghai"),
    )
    .expect("lt sh");
    assert_eq!(
        lt_sh.locate("lp-1", None).unwrap().unwrap().group_key,
        DATE_BUCKET_TODAY
    );
    assert_eq!(
        NavigationProjection::build(
            &input(&sessions, &[], &m),
            &active_list(NavigationGroupBy::LocalTime, "Mars/Olympus_Mons"),
        )
        .unwrap_err(),
        Error::InvalidRequest
    );

    // Empty set filter matches nothing; explicit owners overrides Mine.
    let empty_set = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &NavigationList::Active {
            scope: NavigationScope::Team,
            owners: Some(vec![]),
            machines: None,
            projects: None,
            group_by: NavigationGroupBy::Recent,
            zone: "UTC".to_string(),
            search: None,
        },
    )
    .expect("empty set");
    assert_eq!(empty_set.group("recent").unwrap().count, 0);

    let override_mine = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &NavigationList::Active {
            scope: NavigationScope::Mine,
            owners: Some(vec!["u-other".to_string()]),
            machines: None,
            projects: None,
            group_by: NavigationGroupBy::Recent,
            zone: "UTC".to_string(),
            search: Some("team-box".replace('-', " ").to_string()),
        },
    )
    .expect("override mine");
    assert_eq!(override_mine.group("recent").unwrap().count, 1);

    // Archive supports UpdatedDesc, UpdatedAsc, TitleAsc, and project_group filtering.
    for (sort, expected) in [
        (ArchiveSort::UpdatedDesc, vec!["a-1", "a-2"]),
        (ArchiveSort::UpdatedAsc, vec!["a-2", "a-1"]),
        (ArchiveSort::TitleAsc, vec!["a-2", "a-1"]),
    ] {
        let arch = NavigationProjection::build(
            &input(&sessions, &[], &m),
            &NavigationList::Archive {
                scope: NavigationScope::Team,
                project_group: "all".to_string(),
                search: None,
                sort,
            },
        )
        .expect("archive");
        let ids: Vec<String> = arch
            .page_roots("archive", arch.layout_revision, None, None, 10)
            .unwrap()
            .items
            .into_iter()
            .map(|r| r.item.id)
            .collect();
        assert_eq!(ids, expected);
    }
}

#[test]
fn layout_revision_stays_stable_on_content_updates_and_bumps_on_structural_change() {
    let m = machines();
    let list = active_list(NavigationGroupBy::Status, "UTC");

    let mut a = meta("a");
    a.order_key = Some("80".to_string());
    let mut b = meta("b");
    b.order_key = Some("90".to_string());
    let s1 = vec![a.clone(), b.clone()];
    let p1 = NavigationProjection::build(&input(&s1, &[], &m), &list).unwrap();

    // Pure content updates (title, unread, working, diff_stats, pr) must keep layout_revision identical.
    let mut a2 = a.clone();
    a2.title = "Renamed A".to_string();
    a2.last_read_at = Some(0);
    a2.status = "running".to_string();
    a2.diff_stats = Some(NavDiffStats {
        added_lines: 50,
        deleted_lines: 10,
    });
    a2.pr = Some(NavPrSummary {
        status: Some(NavPrStatus::Open),
        ..NavPrSummary::default()
    });
    let s2 = vec![a2.clone(), b.clone()];
    let p2 = NavigationProjection::build(&input(&s2, &[], &m), &list)
        .unwrap()
        .with_previous_revision(Some((p1.layout_hash, p1.layout_revision)));
    assert_eq!(p2.layout_hash, p1.layout_hash);
    assert_eq!(p2.layout_revision, p1.layout_revision);

    // Structural change (reordering A after B) MUST bump layout_revision.
    let mut a3 = a2.clone();
    a3.order_key = Some("A0".to_string());
    let s3 = vec![a3, b.clone()];
    let p3 = NavigationProjection::build(&input(&s3, &[], &m), &list)
        .unwrap()
        .with_previous_revision(Some((p2.layout_hash, p2.layout_revision)));
    assert_ne!(p3.layout_hash, p2.layout_hash);
    assert_eq!(p3.layout_revision, p2.layout_revision + 1);

    // Moving back to original order (A -> B -> A) still bumps monotonically with previous revision.
    let p4 = NavigationProjection::build(&input(&s1, &[], &m), &list)
        .unwrap()
        .with_previous_revision(Some((p3.layout_hash, p3.layout_revision)));
    assert_eq!(p4.layout_hash, p1.layout_hash);
    assert_eq!(p4.layout_revision, p3.layout_revision + 1);
}

#[test]
fn tab_folding_and_from_meta_map_rfc3339_timestamps() {
    let m = machines();
    let root_json = json!({
        "machineId": "m-local",
        "userId": "u-me",
        "title": "Root",
        "historyBackend": "roost",
        "status": { "type": "idle" },
        "createdAt": "2026-06-01T00:00:00.000Z",
        "lastMessageAt": "2026-06-14T12:00:00.000Z",
        "unreadMessageAt": "2026-06-14T12:00:00.000Z",
        "lastReadAt": "2026-06-14T11:00:00.000Z",
        "project": { "kind": "github", "repoFullName": "lody/app" },
        "pullRequests": [{ "status": "open", "ci": "s", "merge": "c", "number": 9, "url": "https://github.com/lody/app/pull/9" }],
        "diff": { "add": 12, "del": 3 }
    });
    let tab_json = json!({
        "machineId": "m-local",
        "userId": "u-me",
        "title": "Tab",
        "parentSessionId": "root",
        "status": "requestPermission",
        "lastMessageAt": "2026-06-15T00:30:00.000Z",
        "unreadMessageAt": "2026-06-15T00:30:00.000Z"
    });
    let side_panel_json = json!({
        "machineId": "m-local",
        "userId": "u-me",
        "title": "Side",
        "parentSessionId": "root",
        "childSessionPlacement": "side-panel",
        "status": "running",
        "lastMessageAt": "2026-06-14T13:00:00.000Z",
        "lastReadAt": "2026-06-14T13:00:00.000Z"
    });

    let root = NavSessionMeta::from_meta_map("root", root_json.as_object().unwrap()).unwrap();
    let tab = NavSessionMeta::from_meta_map("tab-1", tab_json.as_object().unwrap()).unwrap();
    let side =
        NavSessionMeta::from_meta_map("tab-side", side_panel_json.as_object().unwrap()).unwrap();
    let sessions = vec![root, tab, side];

    let proj = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &active_list(NavigationGroupBy::Status, "UTC"),
    )
    .unwrap();
    let roots = proj
        .page_roots("focus", proj.layout_revision, None, None, 10)
        .unwrap();
    assert_eq!(roots.items.len(), 1);
    let r = &roots.items[0].item;
    assert_eq!(r.id, "root");
    assert_eq!(r.has_unread_messages, Some(true));
    // Side-panel running tab does NOT flip root to working, so waiting tab surfaces!
    assert_eq!(r.is_working, Some(false));
    assert_eq!(r.is_waiting_permission, Some(true));
    let ts = r.tab_summary.unwrap();
    assert_eq!(ts.count, 2);
    assert_eq!(ts.waiting_permission_count, Some(1));
    assert_eq!(ts.working_count, Some(1));
    assert_eq!(ts.unread_count, Some(1));
}

#[test]
fn ten_thousand_session_projection_pages_and_locates_accurately() {
    let m = machines();
    let mut sessions = Vec::with_capacity(10_000);
    for i in 0..10_000_u64 {
        let mut s = meta(&format!("s-{i:05}"));
        s.last_message_at = Some(NOW_MS - (i + 1) * 1_000);
        if i % 10 == 0 {
            s.settled_at = Some(NOW_MS);
        } else if i % 7 == 0 {
            s.snoozed_until = Some(NOW_MS + HOUR_MS + i * 1_000);
        }
        sessions.push(s);
    }

    let proj = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &active_list(NavigationGroupBy::Status, "UTC"),
    )
    .expect("10k status projection");

    let focus = proj.group("focus").unwrap().count;
    let later = proj.group("later").unwrap().count;
    let settled = proj.group("settled").unwrap().count;
    assert_eq!(focus + later + settled, 10_000);

    let first_page = proj
        .page_roots("focus", proj.layout_revision, None, None, 128)
        .unwrap();
    assert_eq!(first_page.items.len(), 128);
    assert!(first_page.has_after);
    let second_page = proj
        .page_roots(
            "focus",
            proj.layout_revision,
            None,
            first_page.after.as_deref(),
            128,
        )
        .unwrap();
    assert_eq!(second_page.items.len(), 128);
    assert_ne!(first_page.items[0].item.id, second_page.items[0].item.id);

    let located = proj
        .locate("s-09990", Some(proj.layout_revision))
        .unwrap()
        .unwrap();
    assert_eq!(located.group_key, "settled");
}

#[test]
fn bot_sessions_leave_active_navigation_but_stay_in_the_archive() {
    let m = machines();
    let human = NavSessionMeta::from_meta_map(
        "s-human",
        json!({
            "machineId": "m-local",
            "title": "Human task",
            "userId": "u-me",
            "status": "idle",
            "createdAt": NOW_MS - HOUR_MS,
            "lastMessageAt": NOW_MS - 1_000,
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();
    let bot_active = NavSessionMeta::from_meta_map(
        "s-bot-chat",
        json!({
            "machineId": "m-local",
            "title": "Primary Bot",
            "userId": "u-me",
            "status": "idle",
            "bot": { "version": 1, "botId": "bot:primary:ws_1:u-me" },
            "createdAt": NOW_MS - HOUR_MS,
            "lastMessageAt": NOW_MS - 500,
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();
    let bot_archived = NavSessionMeta::from_meta_map(
        "s-bot-archived",
        json!({
            "machineId": "m-local",
            "title": "Old Bot",
            "userId": "u-me",
            "status": "idle",
            "isArchived": true,
            "bot": { "version": 1, "botId": "bot:primary:ws_1:u-me" },
            "createdAt": NOW_MS - DAY_MS,
            "lastMessageAt": NOW_MS - HOUR_MS,
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();
    let bot_collab_archived = NavSessionMeta::from_meta_map(
        "s-bot-collab-archived",
        json!({
            "machineId": "m-local",
            "title": "Request from Alice",
            "userId": "u-me",
            "status": "idle",
            "isArchived": true,
            "bot": {
                "version": 1,
                "botId": "bot:primary:ws_1:u-me",
                "contextKind": "collab_request",
                "contextKey": "collab_request:req_1"
            },
            "createdAt": NOW_MS - DAY_MS,
            "lastMessageAt": NOW_MS - HOUR_MS,
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();
    let colleague_bot_archived = NavSessionMeta::from_meta_map(
        "s-colleague-bot-archived",
        json!({
            "machineId": "m-remote",
            "title": "Request from Bob",
            "userId": "u-colleague",
            "status": "idle",
            "isArchived": true,
            "bot": {
                "version": 1,
                "botId": "bot:primary:ws_1:u-colleague",
                "contextKind": "collab_request",
                "contextKey": "collab_request:req_2"
            },
            "createdAt": NOW_MS - DAY_MS,
            "lastMessageAt": NOW_MS - HOUR_MS,
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();

    assert!(!human.is_bot_session);
    assert!(bot_active.is_bot_session);
    assert!(bot_archived.is_bot_session);
    assert!(bot_collab_archived.is_bot_session);
    assert!(colleague_bot_archived.is_bot_session);

    let sessions = vec![
        human,
        bot_active,
        bot_archived,
        bot_collab_archived,
        colleague_bot_archived,
    ];
    let active = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &active_list(NavigationGroupBy::Status, "UTC"),
    )
    .unwrap();
    assert!(active.locate("s-human", None).unwrap().is_some());
    assert!(active.locate("s-bot-chat", None).unwrap().is_none());

    let archive = NavigationProjection::build(
        &input(&sessions, &[], &m),
        &NavigationList::Archive {
            scope: NavigationScope::Team,
            project_group: String::new(),
            search: None,
            sort: ArchiveSort::UpdatedDesc,
        },
    )
    .unwrap();
    assert!(archive.locate("s-bot-archived", None).unwrap().is_some());
    assert!(
        archive
            .locate("s-bot-collab-archived", None)
            .unwrap()
            .is_some()
    );
    assert!(
        archive
            .locate("s-colleague-bot-archived", None)
            .unwrap()
            .is_none()
    );
    assert!(archive.locate("s-bot-chat", None).unwrap().is_none());
}

#[test]
fn nav_pr_summary_reads_pull_request_state_unlinks_lifecycle_and_url_number() {
    let unlinked_url = "https://github.com/acme/web/pull/10";
    let active_url = "https://github.com/acme/web/pull/42";
    let meta_row = NavSessionMeta::from_meta_map(
        "s-pr-state",
        json!({
            "machineId": "m-local",
            "title": "PR checks",
            "userId": "u-me",
            "status": "idle",
            "createdAt": NOW_MS - HOUR_MS,
            "lastMessageAt": NOW_MS - 1_000,
            "pullRequests": [
                { "url": unlinked_url, "status": "open" },
                { "url": active_url, "status": "open" }
            ],
            "pullRequestState": {
                active_url: { "s": "f", "m": "c" }
            },
            "prLink:https://github.com/acme/web/pull/10": { "k": "u", "o": "u", "t": 100 }
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();

    let pr = meta_row.pr.expect("active PR summary");
    assert_eq!(pr.url.as_deref(), Some(active_url));
    assert_eq!(pr.number, Some(42));
    assert_eq!(pr.status, Some(NavPrStatus::Open));
    assert_eq!(pr.ci_state, Some(NavPrCiState::Failure));
    assert_eq!(pr.readiness, Some(NavPrReadiness::Ready));

    // Merge queue (`m: "q"`) surfaces Queued while open, but merged lifecycle wins.
    let queued_row = NavSessionMeta::from_meta_map(
        "s-pr-queued",
        json!({
            "machineId": "m-local",
            "title": "Queued PR",
            "userId": "u-me",
            "status": "idle",
            "createdAt": NOW_MS - HOUR_MS,
            "lastMessageAt": NOW_MS - 1_000,
            "pullRequests": [{ "url": active_url, "status": "open" }],
            "pullRequestState": { active_url: { "s": "s", "m": "q" } }
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();
    let qpr = queued_row.pr.expect("queued PR");
    assert_eq!(qpr.status, Some(NavPrStatus::Queued));
    assert_eq!(qpr.ci_state, Some(NavPrCiState::Success));

    let merged_override = NavSessionMeta::from_meta_map(
        "s-pr-merged",
        json!({
            "machineId": "m-local",
            "title": "Merged PR",
            "userId": "u-me",
            "status": "idle",
            "createdAt": NOW_MS - HOUR_MS,
            "lastMessageAt": NOW_MS - 1_000,
            "pullRequests": [{ "url": active_url, "status": "open" }],
            "pullRequestState": { active_url: { "s": "s", "m": "q" } },
            "prLifecycle:webhook:https://github.com/acme/web/pull/42": { "s": "merged", "u": 500 }
        })
        .as_object()
        .unwrap(),
    )
    .unwrap();
    let mpr = merged_override.pr.expect("merged PR");
    assert_eq!(mpr.status, Some(NavPrStatus::Merged));
}
