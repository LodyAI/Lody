use super::*;
use async_trait::async_trait;
use tokio::sync::broadcast;

/// Counts how often each document is held, as the real bridge does.
#[derive(Default)]
struct CountingBridge(Mutex<HashMap<String, i64>>);

impl CountingBridge {
    fn holds(&self, key: &str) -> i64 {
        self.0.lock().get(key).copied().unwrap_or(0)
    }
}

#[async_trait]
impl ExternalDocBridgePort for CountingBridge {
    async fn open_doc(&self, key: &str) -> PortResult<Vec<u8>> {
        *self.0.lock().entry(key.to_owned()).or_default() += 1;
        Ok(Vec::new())
    }

    async fn apply_local_update(&self, _: &str, _: Vec<u8>) -> PortResult<()> {
        Ok(())
    }

    async fn subscribe_updates(&self, _: &str) -> PortResult<broadcast::Receiver<Vec<u8>>> {
        Ok(broadcast::channel(1).1)
    }

    async fn close_doc(&self, key: &str) -> PortResult<()> {
        *self.0.lock().entry(key.to_owned()).or_default() -= 1;
        Ok(())
    }
}

/// Domain assumption: a window that crashes or loses its connection stops holding its documents,
/// and never closes a document another window still shows.
#[tokio::test]
async fn a_window_that_disconnects_releases_only_its_own_documents() -> PortResult<()> {
    let bridge = CountingBridge::default();
    let (crashed, open) = (
        ConnectionSubscriptions::new(),
        ConnectionSubscriptions::new(),
    );
    crashed.open_doc(&bridge, "ws:today").await?;
    crashed.open_doc(&bridge, "ws:today").await?;
    crashed.open_doc(&bridge, "ws:notes").await?;
    open.open_doc(&bridge, "ws:today").await?;

    crashed.close_doc(&bridge, "ws:notes").await?;
    crashed.close_doc(&bridge, "ws:notes").await?;
    crashed.abort_all();
    crashed.release_docs(&bridge).await;

    assert_eq!(bridge.holds("ws:notes"), 0);
    assert_eq!(
        bridge.holds("ws:today"),
        1,
        "the other window still shows it"
    );
    open.close_doc(&bridge, "ws:today").await?;
    assert_eq!(bridge.holds("ws:today"), 0);
    Ok(())
}
