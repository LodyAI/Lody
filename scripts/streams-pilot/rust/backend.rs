// The raw backend uses reqwest 0.13 while the repo engine uses 0.12. They share
// url::Url, http 1.x and exactly one grant-driven routing state through the patched SDK.
use std::time::Duration;

pub(crate) fn configure_grant(
    owner_id: &str,
    gateway_base_url: &str,
    shard_host_suffix: Option<&str>,
    route_candidates: &[String],
    ttl: Duration,
) {
    loro_streams_client::pilot::configure_grant(
        owner_id,
        gateway_base_url,
        shard_host_suffix,
        route_candidates,
        ttl,
    );
}

pub(crate) fn release_grant(owner_id: &str) {
    loro_streams_client::pilot::release_grant(owner_id);
}

pub(crate) trait SendStream {
    async fn send_stream(self) -> reqwest::Result<reqwest::Response>;
}

impl SendStream for reqwest::RequestBuilder {
    async fn send_stream(self) -> reqwest::Result<reqwest::Response> {
        let (client, request) = self.build_split();
        let mut request = request?;
        loro_streams_client::pilot::wait_cold_start(request.url()).await;
        let post = request.method() == reqwest::Method::POST;
        let route = loro_streams_client::pilot::Route::start(request.url_mut(), post);
        let started = std::time::Instant::now();
        let result = client.execute(request).await;
        match &result {
            Ok(response) => {
                route.response(response.status(), response.headers(), started.elapsed())
            }
            Err(e) if e.is_timeout() || e.is_connect() || e.is_request() => route.fail(),
            _ => {}
        }
        result
    }
}
