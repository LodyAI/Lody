#[cfg(test)]
mod suite {
    use super::super::super::access::SplitSearchSessions;
    use super::super::super::evict_workspace_search_and_drop_ns;
    use super::super::super::roost_search_index::stop_workspace_worker;
    use super::super::super::search_cache::{
        self, CacheStamp, SEARCHABLE_SESSIONS_CACHE_TTL_MS, SearchModeKey, build_cached_sessions,
        clear_all_searchable_sessions_caches, clear_searchable_sessions_cache,
    };
    use super::super::super::test_support::{TestAccess, TestHarness, spawn_drain_repo_client};
    use super::super::*;

    fn unique_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "lody-search-cache-{label}-{}",
            crate::util::random_uuid_v4().expect("uuid")
        ));
        std::fs::create_dir_all(&dir).expect("mkdir");
        dir
    }

    fn sample_split(legacy: &[&str], roost: &[&str]) -> SplitSearchSessions {
        SplitSearchSessions {
            legacy: legacy.iter().map(|s| (*s).to_owned()).collect(),
            roost: roost.iter().map(|s| (*s).to_owned()).collect(),
            roost_times: HashMap::new(),
        }
    }

    #[test]
    fn cache_validates_tx_id_access_gen_mode_and_ttl() {
        let dir = unique_dir("validate");
        let ws = "ws-cache-validate";
        let mode = SearchModeKey::PlaintextCloud {
            account_id: "acct-1".to_owned(),
        };
        let ep = search_cache::current_epoch(&dir, ws);
        let sessions = build_cached_sessions(sample_split(&["l2", "l1"], &["r1"]));
        assert!(search_cache::store_if_current(
            &dir,
            ws,
            CacheStamp {
                expected_epoch: ep,
                mode_key: mode.clone(),
                access_gen: 5,
                meta_room_tx_id: 10,
                now_ms: 1_000,
            },
            sessions
        ));

        let hit = search_cache::lookup(&dir, ws, &mode, 5, 10, 1_500).expect("cache hit");
        assert_eq!(
            hit.legacy_rooms_sorted.as_slice(),
            &["session-l1".to_owned(), "session-l2".to_owned()]
        );
        assert!(hit.split.roost.contains("r1"));

        // Any `:meta` room_tx_id bump (delete, privacy change, visibility field) misses immediately.
        assert!(search_cache::lookup(&dir, ws, &mode, 5, 11, 1_500).is_none());
        // Any access generation bump (revoke, account switch, policy change) misses immediately.
        assert!(search_cache::lookup(&dir, ws, &mode, 6, 10, 1_500).is_none());
        // Any mode / account / ledger change misses immediately.
        let other_acct = SearchModeKey::PlaintextCloud {
            account_id: "acct-2".to_owned(),
        };
        assert!(search_cache::lookup(&dir, ws, &other_acct, 5, 10, 1_500).is_none());
        // TTL expiry misses.
        assert!(
            search_cache::lookup(
                &dir,
                ws,
                &mode,
                5,
                10,
                1_000 + SEARCHABLE_SESSIONS_CACHE_TTL_MS
            )
            .is_none()
        );

        drop(std::fs::remove_dir_all(&dir));
    }

    #[test]
    fn clear_cache_epoch_fence_rejects_stale_inflight_store() {
        let dir = unique_dir("fence");
        let ws = "ws-cache-fence";
        let mode = SearchModeKey::LocalOnly;

        let stale_ep = search_cache::current_epoch(&dir, ws);
        // Concurrent invalidation (delete/lock/revocation) happens while scan is in flight.
        clear_searchable_sessions_cache(&dir, ws);

        let stored = search_cache::store_if_current(
            &dir,
            ws,
            CacheStamp {
                expected_epoch: stale_ep,
                mode_key: mode.clone(),
                access_gen: 1,
                meta_room_tx_id: 10,
                now_ms: 1_000,
            },
            build_cached_sessions(sample_split(&["s1"], &[])),
        );
        assert!(!stored, "stale in-flight scan must not repopulate cache");
        assert!(!search_cache::has_cached_entry(&dir, ws));
        assert!(search_cache::lookup(&dir, ws, &mode, 1, 10, 1_000).is_none());

        let fresh_ep = search_cache::current_epoch(&dir, ws);
        assert!(search_cache::store_if_current(
            &dir,
            ws,
            CacheStamp {
                expected_epoch: fresh_ep,
                mode_key: mode.clone(),
                access_gen: 1,
                meta_room_tx_id: 10,
                now_ms: 1_000,
            },
            build_cached_sessions(sample_split(&["s2"], &[])),
        ));
        assert!(search_cache::has_cached_entry(&dir, ws));
        drop(std::fs::remove_dir_all(&dir));
    }

    #[tokio::test]
    async fn encrypted_lock_revocation_and_ledger_advance_clear_cache_immediately() {
        let base_dir = unique_dir("e2ee");
        let search_dir = base_dir.join("native-repo").join("v1");
        std::fs::create_dir_all(&search_dir).expect("mkdir");
        let ws = "ws-e2ee-cache";
        let mode = SearchModeKey::Encrypted {
            account_id: "acct-1".to_owned(),
            membership_id: Some("mem-1".to_owned()),
            ledger_head_hex: Some("aa".to_owned()),
        };

        let ep = search_cache::current_epoch(&search_dir, ws);
        assert!(search_cache::store_if_current(
            &search_dir,
            ws,
            CacheStamp {
                expected_epoch: ep,
                mode_key: mode.clone(),
                access_gen: 1,
                meta_room_tx_id: 4,
                now_ms: 1_000,
            },
            build_cached_sessions(sample_split(&[], &["enc-1"])),
        ));
        assert!(search_cache::has_cached_entry(&search_dir, ws));

        // Ledger head advance misses immediately.
        let advanced = SearchModeKey::Encrypted {
            account_id: "acct-1".to_owned(),
            membership_id: Some("mem-1".to_owned()),
            ledger_head_hex: Some("bb".to_owned()),
        };
        assert!(search_cache::lookup(&search_dir, ws, &advanced, 1, 4, 1_000).is_none());

        // Lock (stop_workspace_worker) clears immediately.
        stop_workspace_worker(&search_dir, ws);
        assert!(!search_cache::has_cached_entry(&search_dir, ws));

        // Re-populate and verify revocation eviction clears immediately.
        let ep2 = search_cache::current_epoch(&search_dir, ws);
        assert!(search_cache::store_if_current(
            &search_dir,
            ws,
            CacheStamp {
                expected_epoch: ep2,
                mode_key: mode.clone(),
                access_gen: 1,
                meta_room_tx_id: 4,
                now_ms: 1_000,
            },
            build_cached_sessions(sample_split(&[], &["enc-1"])),
        ));
        assert!(search_cache::has_cached_entry(&search_dir, ws));
        let (repo, drain) = spawn_drain_repo_client(16 * 1024);
        evict_workspace_search_and_drop_ns(Some(&base_dir), repo, ws.to_owned(), true, 1);
        assert!(!search_cache::has_cached_entry(&search_dir, ws));

        // Re-populate and verify clear_all_searchable_sessions_caches clears everything.
        let ep3 = search_cache::current_epoch(&search_dir, ws);
        assert!(search_cache::store_if_current(
            &search_dir,
            ws,
            CacheStamp {
                expected_epoch: ep3,
                mode_key: mode,
                access_gen: 1,
                meta_room_tx_id: 4,
                now_ms: 1_000,
            },
            build_cached_sessions(sample_split(&[], &["enc-1"])),
        ));
        clear_all_searchable_sessions_caches(&search_dir);
        assert!(!search_cache::has_cached_entry(&search_dir, ws));

        drain.abort();
        drop(std::fs::remove_dir_all(&base_dir));
    }

    #[tokio::test]
    async fn filter_authorized_groups_preserves_order_and_drops_revoked_without_leaking() {
        let harness = TestHarness::new().await;
        let total = 25usize;
        let mut allowed = HashSet::new();
        for i in 0..total {
            let sid = format!("s-{i:02}");
            harness.seed_searchable_message(
                &sid,
                &format!("m-{i:02}"),
                "user",
                "sharedtoken",
                1000 + i as u64,
            );
            allowed.insert(sid);
        }
        let access = Arc::new(TestAccess::allowing("user-1", allowed, true));
        let window = harness.window_with_access(Arc::clone(&access));

        // First search returns all 25 sessions.
        let first = window
            .execute(
                "searchConversations",
                json!({
                    "workspaceId": harness.ws_id(),
                    "query": "sharedtoken",
                    "limit": 50,
                }),
            )
            .await
            .expect("first search");
        let first_groups = first["groups"].as_array().expect("groups");
        assert_eq!(first_groups.len(), total);
        let expected_order: Vec<String> = first_groups
            .iter()
            .filter_map(|g| g["sessionId"].as_str().map(ToOwned::to_owned))
            .collect();

        // Revoke permission / delete / mark private to another user across batch boundaries (>16).
        let revoked = ["s-00", "s-07", "s-16", "s-24"];
        for sid in revoked {
            access.revoke_read_on_recheck(sid);
        }
        let after = window
            .execute(
                "searchConversations",
                json!({
                    "workspaceId": harness.ws_id(),
                    "query": "sharedtoken",
                    "limit": 50,
                }),
            )
            .await
            .expect("search after revoke");
        let raw_json = serde_json::to_string(&after).expect("json");
        let after_groups = after["groups"].as_array().expect("groups");
        assert_eq!(after_groups.len(), total - revoked.len());
        let actual_order: Vec<String> = after_groups
            .iter()
            .filter_map(|g| g["sessionId"].as_str().map(ToOwned::to_owned))
            .collect();
        let filtered_expected: Vec<String> = expected_order
            .into_iter()
            .filter(|sid| !revoked.contains(&sid.as_str()))
            .collect();
        assert_eq!(actual_order, filtered_expected);
        for sid in revoked {
            assert!(
                !raw_json.contains(sid),
                "revoked session {sid} leaked into response payload"
            );
        }
    }
}
