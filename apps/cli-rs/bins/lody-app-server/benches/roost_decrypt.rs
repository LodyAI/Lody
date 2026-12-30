//! `cargo bench -p lody-app-server --bench roost_decrypt`
//!
//! Measure the app-server hub after workspace unlock, one signed content-v1
//! envelope per Roost message. Fixture creation, sealing and assertions are
//! outside the timer. Also measure a separate pull into an empty SQLite store
//! via in-memory Streams, followed by a complete history read.
use lody_engine::LoroEngineHub;
use lody_ports::{ClockPort, MACHINE_WRITER_ID, MachineId};
use loro_repo_engine::crypto::{
    pack_sealed_upload, prepare_roost_batch_seal_request, unpack_open_request,
    unwrap_opened_plaintext,
};
use loro_repo_engine::{ContentProtector, KeyEpoch, PayloadKind, RoomKey, RoomKind};
use loro_roost::sync::{ExplicitSync, PullOptions, RemoteId, WorkScope};
use loro_roost::{Identity, OwnerId, Store, SystemClock, Write};
use serde_json::json;
use std::sync::Arc;

const NS: &str = "bench-workspace";
const COUNT: usize = 2000;

fn message(i: usize) -> serde_json::Value {
    let id = format!("message-{i}");
    json!({
        "lodyHistory": { "version": "1", "kind": "message", "businessId": id, "segmentId": "primary" },
        "content": {
            "id": id, "role": "assistant", "userTurnId": "first",
            "timestamp": "2026-01-01T00:00:00.000Z",
            "items": [{ "type": "text", "text": format!("Independent encrypted message {i}. {}", "x".repeat(256)) }],
            "finished": true, "fileDiff": []
        },
        "attachments": []
    })
}

// Obtain raw sync frames from Roost itself. A single write batch avoids
// thousands of setup transactions. Each frame is then sealed independently.
fn messages(room: &RoomKey) -> Vec<Vec<u8>> {
    let storage = Arc::new(loro_repo_engine::MemRoostStorage::new());
    let owner = [0x33; 32];
    let store = Store::open(
        storage.clone(),
        Arc::new(move |_: &str, id: &OwnerId| *id == owner),
        Arc::new(SystemClock),
        1,
    )
    .expect("Roost");
    let stream = store.stream(&room.id).expect("stream");
    let writer = stream.writer(Identity::from_owner(owner)).expect("writer");
    let writes: Vec<_> = (0..COUNT)
        .map(|i| Write::Create {
            parents: vec![],
            content: message(i),
        })
        .collect();
    writer.write_batch(&writes).expect("messages");
    let scope = WorkScope::logical(RemoteId([1; 16]), &room.id);
    let batch = ExplicitSync::new(storage)
        .pull_pending_batch(&stream, &scope, &PullOptions::default())
        .expect("outbox")
        .expect("pending messages");
    assert_eq!(batch.items.len(), COUNT);
    batch.items
}

fn open(
    protector: &dyn ContentProtector,
    room: &RoomKey,
    wires: &[Vec<u8>],
    batched: bool,
) -> (Vec<Vec<u8>>, usize) {
    let mut batch_items = 0;
    let mut result = Vec::with_capacity(wires.len());
    // Use the same maximum chunk size as the inbound Roost sync loop.
    for chunk in wires.chunks(512) {
        let requests: Vec<_> = chunk
            .iter()
            .map(|wire| {
                unpack_open_request(NS, room, None, wire)
                    .expect("valid LSCE frame")
                    .0
            })
            .collect();
        let batch = batched.then(|| protector.open_batch(&requests)).flatten();
        let bodies = match batch {
            Some(bodies) => {
                batch_items += bodies.len();
                bodies
            }
            None => requests.iter().map(|req| protector.open(req)).collect(),
        };
        for body in bodies {
            let mut items = unwrap_opened_plaintext(
                PayloadKind::UpdateBatch,
                &body.expect("authenticated frame"),
            )
            .expect("valid batch");
            assert_eq!(items.len(), 1);
            result.push(items.pop().expect("one message"));
        }
    }
    (result, batch_items)
}

fn measure(
    clock: &dyn ClockPort,
    receiver: &dyn ContentProtector,
    room: &RoomKey,
    wires: &[Vec<u8>],
    expected: &[Vec<u8>],
) {
    // Interleave four serial controls with twenty catch-up runs on identical input.
    let mut samples = Vec::new();
    for pass in 0..24 {
        let batched = pass % 6 != 5;
        let start = clock.now_monotonic_ms();
        let (got, batch_items) = open(receiver, room, wires, batched);
        let ms = clock.now_monotonic_ms().elapsed_since(start);
        assert!(got == expected, "wrong turn bytes or order");
        if batched {
            samples.push(ms);
        }
        println!(
            "messages={} batched={batched} pass={pass} batch_items={batch_items} verified={} elapsed_ms={ms}",
            wires.len(),
            got.len()
        );
    }
    samples.sort_unstable();
    let percentile = |pct: usize| samples[(samples.len() * pct).div_ceil(100) - 1];
    println!(
        "messages={} batched_samples={} p50_ms={} p95_ms={} max_ms={}",
        wires.len(),
        samples.len(),
        percentile(50),
        percentile(95),
        percentile(100)
    );
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let dir = tempfile::tempdir().expect("benchmark directory");
    let sender = LoroEngineHub::open_dir(dir.path().join("sender"), MachineId("sender".into()))
        .expect("sender");
    let receiver =
        LoroEngineHub::open_dir(dir.path().join("receiver"), MachineId("receiver".into()))
            .expect("receiver");
    for hub in [&sender, &receiver] {
        hub.keyring()
            .configure_namespace_v1(NS, [0x11; 32])
            .expect("namespace");
        hub.keyring()
            .install_epoch_key(NS, KeyEpoch(1), [0x22; 32])
            .expect("epoch");
    }
    let key = sender
        .keyring()
        .configure_writer_device_signer(NS, MACHINE_WRITER_ID, [0x33; 32], &[0x44; 48])
        .expect("sender device");
    receiver
        .keyring()
        .admit_device_pubkey(NS, [0x33; 32], key)
        .expect("admitted peer");
    let room = RoomKey::new(RoomKind::RoostStream, format!("{NS}:sh:bench"));
    let sender = sender.content_protector();
    let protector = receiver.content_protector();
    let expected = messages(&room);
    let wires: Vec<_> = expected
        .iter()
        .map(|msg| {
            let req = prepare_roost_batch_seal_request(NS, &room, std::slice::from_ref(msg))
                .expect("seal request");
            let frame = sender.seal(&req).expect("seal");
            pack_sealed_upload(room.kind, PayloadKind::UpdateBatch, None, &frame).expect("LSCE")
        })
        .collect();
    println!(
        "messages={} plaintext_bytes={} wire_bytes={} available_cpus={}",
        wires.len(),
        expected.iter().map(Vec::len).sum::<usize>(),
        wires.iter().map(Vec::len).sum::<usize>(),
        std::thread::available_parallelism().map_or(1, usize::from)
    );
    let clock = lody_runtime::SystemClock::new();
    for count in [COUNT, 20] {
        measure(
            &clock,
            &*protector,
            &room,
            &wires[..count],
            &expected[..count],
        );
    }
    pull(&clock, &receiver, &room, &wires).await;
}

async fn pull(clock: &dyn ClockPort, replica: &LoroEngineHub, room: &RoomKey, wires: &[Vec<u8>]) {
    use loro_repo_engine::{
        ClientRequest, EncryptionPolicy, RemoteConfig, RpcResult, SimStreamsCloud, StreamRouteRule,
        StreamsBackend,
    };

    let cloud = SimStreamsCloud::new();
    let base = "http://sim.test";
    let bucket = format!("{base}/ds/lody-ec");
    let url = format!("{bucket}/{NS}%3Ash%3Abench");
    cloud.ensure_bucket(&bucket, None).await.expect("bucket");
    cloud.ensure_stream(&url, None, None).await.expect("stream");
    cloud
        .append_batch(&url, &wires.concat(), None, None)
        .await
        .expect("seed");
    // The hub has only opened envelopes so far. Use its own empty SQLite
    // namespace and substitute only the remote Streams transport.
    replica.engine().set_streams_backend(cloud);
    replica
        .execute(ClientRequest::ConfigureRemote {
            namespace: NS.into(),
            remote: RemoteConfig {
                remote_id: "cloud".into(),
                base_url: base.into(),
                encrypted: true,
                space: Some(NS.into()),
                bucket: Some("lody-ec".into()),
                aad_domain: None,
                auth_token: None,
                paused: false,
                snapshot_zstd: false,
                shard_urls: None,
                routes: vec![StreamRouteRule {
                    kind: RoomKind::RoostStream,
                    match_exact: Some(room.id.clone()),
                    strip_prefix: None,
                    stream_id: room.id.clone(),
                    ttl_seconds: None,
                    bucket: None,
                    skip: false,
                    tail: None,
                    reject_rest_contains: None,
                }],
            },
        })
        .expect("configured");
    replica
        .execute(ClientRequest::CreateRoom {
            namespace: NS.into(),
            room: room.clone(),
            encryption: EncryptionPolicy::Encrypted,
            root_containers: Default::default(),
            doc_schema: None,
        })
        .expect("create room");
    let start = clock.now_monotonic_ms();
    let report = replica
        .engine()
        .execute_async(ClientRequest::SyncRooms {
            namespace: NS.into(),
            remote_id: None,
            rooms: vec![room.clone()],
            pull_only: true,
        })
        .await
        .expect("initial pull");
    let synced = clock.now_monotonic_ms().elapsed_since(start);

    assert!(
        matches!(
            report,
            RpcResult::SyncReport {
                pulled_frames: COUNT,
                blocked_rooms: 0,
                receiving_held: false,
                ..
            }
        ),
        "sync failed: {report:?}"
    );
    let RpcResult::RoostTurns { turns, .. } = replica
        .execute(ClientRequest::RoostReadTurns {
            namespace: NS.into(),
            room: room.clone(),
            limit: COUNT,
        })
        .expect("read history")
    else {
        panic!("unexpected history response")
    };
    let total = clock.now_monotonic_ms().elapsed_since(start);
    let history = serde_json::to_value(turns).expect("readable history");
    let rows = history.as_array().expect("turn array");
    assert_eq!(rows.len(), COUNT);
    for (i, row) in rows.iter().enumerate() {
        assert_eq!(row["content"], message(i), "message {i} changed");
    }
    println!(
        "empty_replica={} sync_ms={} sync_and_read_ms={}",
        rows.len(),
        synced,
        total
    );
}
