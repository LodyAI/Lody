//! TiDB Cloud Filesystem (Drive9) HTTP data-plane client implementing [`FsStore`].

use crate::config::TiDbFsConfig;
use crate::wire::{
    WireListResponse, WireSearchItem, WireWriteResponse, classify_http_error, encoded_fs_path,
    insert_source_path_header, normalize_epoch_ms, parse_header_bool, parse_header_revision,
    parse_header_u64, parse_mtime_ms, rebase_remote_path,
};
use async_trait::async_trait;
use bytes::Bytes;
use cloudfs_core::{
    ByteStream, CloudFsError, CloudFsResult, CredentialProvider, FileContent, FileEntry, FileKind,
    FileStat, FindQuery, FsCredential, FsStore, Revision, SearchHit, SearchQuery, VolumePath,
    VolumeTarget, WriteOptions, WriteResult, collect_sized_stream, ensure_non_root,
    is_secure_credential_origin, sha256_hex,
};
use futures_util::{TryStreamExt, stream};
use reqwest::header::{
    AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, RETRY_AFTER,
};
use reqwest::{Method, StatusCode};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::RwLock;
use url::Url;

const LIST_PAGE_SIZE: usize = 10_000;
const REMOVE_ALL_MAX_RETRIES: u32 = 4;
const REMOVE_ALL_MAX_RETRY_DELAY_SECS: u64 = 60;

/// Pure Rust HTTP data-plane store backed by a managed TiDB Cloud Filesystem regional endpoint.
pub struct TiDbFsStore {
    config: TiDbFsConfig,
    volume_target: VolumeTarget,
    base_url: String,
    endpoint: Url,
    root_prefix: VolumePath,
    credentials: Arc<dyn CredentialProvider>,
    cached_credential: RwLock<Option<FsCredential>>,
    http: reqwest::Client,
}

impl std::fmt::Debug for TiDbFsStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TiDbFsStore")
            .field("base_url", &self.base_url)
            .field("root_prefix", &self.root_prefix)
            .field("access", &self.config.access)
            .finish()
    }
}

impl TiDbFsStore {
    /// Creates a new TiDB Cloud Filesystem data-plane store.
    pub fn new(
        config: TiDbFsConfig,
        credentials: Arc<dyn CredentialProvider>,
    ) -> CloudFsResult<Self> {
        let endpoint = config.target.endpoint().clone();
        let root_prefix = config.target.root_prefix().clone();
        let base_url = endpoint.as_str().trim_end_matches('/').to_owned();
        let volume_target = VolumeTarget::TiDbFs(config.target.clone());

        let http = match config.http_client.clone() {
            Some(client) => client,
            None => reqwest::Client::builder()
                .connect_timeout(config.connect_timeout)
                .read_timeout(config.stream_idle_timeout)
                .build()
                .map_err(|err| CloudFsError::Unavailable {
                    message: format!("build reqwest client: {err}"),
                })?,
        };

        Ok(Self {
            config,
            volume_target,
            base_url,
            endpoint,
            root_prefix,
            credentials,
            cached_credential: RwLock::new(None),
            http,
        })
    }

    pub(crate) fn base_url_str(&self) -> &str {
        &self.base_url
    }

    pub(crate) fn http_client(&self) -> &reqwest::Client {
        &self.http
    }

    fn resolve_remote(&self, rel: &VolumePath) -> CloudFsResult<VolumePath> {
        self.root_prefix.join(rel)
    }

    fn fs_url(&self, full_path: &VolumePath) -> String {
        format!("{}/v1/fs{}", self.base_url, encoded_fs_path(full_path))
    }

    async fn get_credential(&self) -> CloudFsResult<FsCredential> {
        if let Some(cred) = self.cached_credential.read().await.clone() {
            return Ok(cred);
        }
        let fresh = self
            .credentials
            .get_token(&self.volume_target, self.config.access)
            .await?;
        let mut guard = self.cached_credential.write().await;
        *guard = Some(fresh.clone());
        Ok(fresh)
    }

    async fn refresh_credential_once(&self) -> CloudFsResult<FsCredential> {
        let fresh = self
            .credentials
            .refresh_token(&self.volume_target, self.config.access)
            .await?;
        let mut guard = self.cached_credential.write().await;
        *guard = Some(fresh.clone());
        Ok(fresh)
    }

    fn build_base_headers(&self, credential: &FsCredential) -> CloudFsResult<HeaderMap> {
        let mut headers = HeaderMap::new();
        if is_secure_credential_origin(&self.endpoint) && !credential.token.is_empty() {
            let bearer = format!("Bearer {}", credential.token.expose_secret());
            let hv = HeaderValue::from_str(&bearer).map_err(|_| CloudFsError::InvalidArgument {
                reason: "credential token contains invalid HTTP header bytes".to_owned(),
            })?;
            headers.insert(AUTHORIZATION, hv);
        }
        if let Some(ref actor) = self.config.actor_id
            && let Ok(hv) = HeaderValue::from_str(actor)
        {
            headers.insert(HeaderName::from_static("x-dat9-actor"), hv);
        }
        Ok(headers)
    }

    /// Executes an authenticated metadata/small-file request with `request_timeout`,
    /// refreshing the token at most once on HTTP 401.
    pub(crate) async fn send_with_auth_retry<F>(
        &self,
        path_hint: Option<&str>,
        build_req: F,
    ) -> CloudFsResult<reqwest::Response>
    where
        F: FnMut(&reqwest::Client, HeaderMap) -> reqwest::RequestBuilder,
    {
        self.send_auth_request(path_hint, Some(self.config.request_timeout), build_req)
            .await
    }

    /// Sends an authenticated JSON POST request and deserializes the response body.
    pub(crate) async fn post_json<Req: Serialize, Resp: DeserializeOwned>(
        &self,
        path_hint: Option<&str>,
        url: &str,
        body: &Req,
        label: &str,
    ) -> CloudFsResult<Resp> {
        let payload = serde_json::to_vec(body).map_err(|err| CloudFsError::InvalidArgument {
            reason: format!("serialize {label}: {err}"),
        })?;
        let resp = self
            .send_with_auth_retry(path_hint, |http, mut headers| {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                http.request(Method::POST, url)
                    .headers(headers)
                    .body(payload.clone())
            })
            .await?;
        resp.json().await.map_err(|err| CloudFsError::Unavailable {
            message: format!("decode {label} response: {}", err.without_url()),
        })
    }

    async fn post_with_source_header(
        &self,
        to: &VolumePath,
        full_from: &VolumePath,
        full_to: &VolumePath,
        query_flag: &str,
        header_name: HeaderName,
    ) -> CloudFsResult<()> {
        let url = format!("{}?{query_flag}=1", self.fs_url(full_to));
        let mut src_headers = HeaderMap::new();
        insert_source_path_header(&mut src_headers, header_name, full_from)?;
        let _ = self
            .send_with_auth_retry(Some(to.as_str()), |http, mut headers| {
                for (k, v) in &src_headers {
                    headers.insert(k.clone(), v.clone());
                }
                http.request(Method::POST, &url).headers(headers)
            })
            .await?;
        Ok(())
    }

    async fn send_auth_request<F>(
        &self,
        path_hint: Option<&str>,
        total_timeout: Option<Duration>,
        mut build_req: F,
    ) -> CloudFsResult<reqwest::Response>
    where
        F: FnMut(&reqwest::Client, HeaderMap) -> reqwest::RequestBuilder,
    {
        let mut credential = self.get_credential().await?;

        for attempt in 0..2u8 {
            let headers = self.build_base_headers(&credential)?;
            let mut req = build_req(&self.http, headers);
            if let Some(timeout) = total_timeout {
                req = req.timeout(timeout);
            }
            let resp = req.send().await.map_err(|err| CloudFsError::Unavailable {
                message: format!("HTTP transport error: {}", err.without_url()),
            })?;

            if resp.status() == StatusCode::UNAUTHORIZED && attempt == 0 {
                drop(resp.bytes().await);
                credential = self.refresh_credential_once().await?;
                continue;
            }

            if !resp.status().is_success() {
                return Err(classify_http_error(resp, path_hint).await);
            }

            return Ok(resp);
        }

        Err(CloudFsError::TokenExpired {
            message: "authentication failed after single token refresh".to_owned(),
        })
    }

    async fn list_page(
        &self,
        rel_dir: &VolumePath,
        full_dir: &VolumePath,
        after: &str,
        limit: usize,
    ) -> CloudFsResult<WireListResponse> {
        let mut url = format!("{}?list=1", self.fs_url(full_dir));
        if limit > 0 {
            url.push_str(&format!("&limit={limit}"));
            if !after.is_empty() {
                url.push_str("&after=");
                url.extend(percent_encoding::utf8_percent_encode(
                    after,
                    percent_encoding::NON_ALPHANUMERIC,
                ));
            }
        }
        let resp = self
            .send_with_auth_retry(Some(rel_dir.as_str()), |http, headers| {
                http.request(Method::GET, &url).headers(headers)
            })
            .await?;
        resp.json().await.map_err(|err| CloudFsError::Unavailable {
            message: format!("decode list response: {err}"),
        })
    }

    async fn list_pages(
        &self,
        rel_dir: &VolumePath,
        full_dir: &VolumePath,
        start_cursor: &str,
    ) -> CloudFsResult<Vec<FileEntry>> {
        let mut entries = Vec::new();
        let mut seen = HashSet::new();
        let mut cursor = start_cursor.to_owned();
        if !cursor.is_empty() {
            seen.insert(cursor.clone());
        }

        loop {
            let page = self
                .list_page(rel_dir, full_dir, &cursor, LIST_PAGE_SIZE)
                .await?;
            entries.extend(map_wire_entries(rel_dir, page.entries)?);
            if page.next.is_empty() {
                return Ok(entries);
            }
            if !seen.insert(page.next.clone()) {
                return Err(CloudFsError::Unavailable {
                    message: format!(
                        "list `{rel_dir}` repeated pagination cursor `{}`",
                        page.next
                    ),
                });
            }
            cursor = page.next;
        }
    }
}

#[async_trait]
impl FsStore for TiDbFsStore {
    async fn stat(&self, path: &VolumePath) -> CloudFsResult<FileStat> {
        let full = self.resolve_remote(path)?;
        let url = self.fs_url(&full);
        let resp = self
            .send_with_auth_retry(Some(path.as_str()), |http, headers| {
                http.request(Method::HEAD, &url).headers(headers)
            })
            .await?;
        let headers = resp.headers();
        let is_dir = parse_header_bool(headers, "x-dat9-isdir");
        let size_bytes = parse_header_u64(headers, CONTENT_LENGTH.as_str()).unwrap_or(0);
        let revision = if is_dir {
            None
        } else {
            parse_header_revision(headers, "x-dat9-revision")
        };
        let updated_at_ms =
            parse_mtime_ms(headers.get("x-dat9-mtime").and_then(|v| v.to_str().ok()));

        Ok(FileStat {
            path: path.clone(),
            kind: if is_dir {
                FileKind::Directory
            } else {
                FileKind::File
            },
            size_bytes: if is_dir { 0 } else { size_bytes },
            revision,
            etag: None,
            updated_at_ms,
            sha256: None,
            tags: BTreeMap::new(),
            description: None,
        })
    }

    async fn list(&self, prefix: &VolumePath) -> CloudFsResult<Vec<FileEntry>> {
        let full = self.resolve_remote(prefix)?;
        let first = match self.list_page(prefix, &full, "", 0).await {
            Ok(page) => page,
            Err(CloudFsError::PayloadTooLarge { .. }) => {
                return self.list_pages(prefix, &full, "").await;
            }
            Err(err) => return Err(err),
        };
        let mut entries = map_wire_entries(prefix, first.entries)?;
        if !first.next.is_empty() {
            entries.extend(self.list_pages(prefix, &full, &first.next).await?);
        }
        entries.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(entries)
    }

    async fn read(&self, path: &VolumePath) -> CloudFsResult<FileContent> {
        let full = self.resolve_remote(path)?;
        let url = self.fs_url(&full);
        let resp = self
            .send_with_auth_retry(Some(path.as_str()), |http, headers| {
                http.request(Method::GET, &url).headers(headers)
            })
            .await?;
        let revision = parse_header_revision(resp.headers(), "x-dat9-revision");
        let updated_at_ms = parse_mtime_ms(
            resp.headers()
                .get("x-dat9-mtime")
                .and_then(|v| v.to_str().ok()),
        );
        let bytes = resp
            .bytes()
            .await
            .map_err(|err| CloudFsError::Unavailable {
                message: format!("read response body for `{path}`: {}", err.without_url()),
            })?;
        let sha = sha256_hex(&bytes);
        Ok(FileContent {
            stat: FileStat {
                path: path.clone(),
                kind: FileKind::File,
                size_bytes: bytes.len() as u64,
                revision,
                etag: None,
                updated_at_ms,
                sha256: Some(sha),
                tags: BTreeMap::new(),
                description: None,
            },
            bytes,
        })
    }

    async fn read_stream(&self, path: &VolumePath) -> CloudFsResult<ByteStream> {
        let full = self.resolve_remote(path)?;
        let url = self.fs_url(&full);
        // Streaming downloads rely on the client's `connect_timeout` and `stream_idle_timeout`
        // rather than a fixed total `request_timeout` so healthy large downloads never time out.
        let resp = self
            .send_auth_request(Some(path.as_str()), None, |http, headers| {
                http.request(Method::GET, &url).headers(headers)
            })
            .await?;
        let label = path.to_string();
        let stream = resp
            .bytes_stream()
            .map_err(move |err| CloudFsError::Unavailable {
                message: format!("stream read `{label}`: {}", err.without_url()),
            });
        Ok(Box::pin(stream))
    }

    async fn write(
        &self,
        path: &VolumePath,
        data: Bytes,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        ensure_non_root(path, "write")?;
        let size_bytes = data.len() as u64;
        let full = self.resolve_remote(path)?;
        // Drive9 `IsLargeFile` triggers multipart uploads at `size >= inline_threshold_bytes`.
        if size_bytes >= self.config.inline_threshold_bytes {
            let byte_stream = Box::pin(stream::once(async move { Ok(data) }));
            return self
                .upload_stream_v2(path, &full, byte_stream, size_bytes, opts)
                .await;
        }
        let url = self.fs_url(&full);

        let mut extra_headers: Vec<(HeaderName, HeaderValue)> = Vec::new();
        extra_headers.push((
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        ));
        if let Some(expected_rev) = opts.condition.to_wire_expected_revision()? {
            let hv = HeaderValue::from_str(&expected_rev.to_string()).map_err(|err| {
                CloudFsError::InvalidArgument {
                    reason: format!("invalid revision header: {err}"),
                }
            })?;
            extra_headers.push((HeaderName::from_static("x-dat9-expected-revision"), hv));
        }
        if let Some(ref desc) = opts.description {
            let hv = HeaderValue::from_str(desc).map_err(|err| CloudFsError::InvalidArgument {
                reason: format!("description contains invalid header chars: {err}"),
            })?;
            extra_headers.push((HeaderName::from_static("x-dat9-description"), hv));
        }
        for (k, v) in &opts.tags {
            let hv = HeaderValue::from_str(&format!("{k}={v}")).map_err(|err| {
                CloudFsError::InvalidArgument {
                    reason: format!("tag `{k}` contains invalid header chars: {err}"),
                }
            })?;
            extra_headers.push((HeaderName::from_static("x-dat9-tag"), hv));
        }

        let resp = self
            .send_with_auth_retry(Some(path.as_str()), |http, mut headers| {
                for (name, val) in &extra_headers {
                    headers.append(name.clone(), val.clone());
                }
                http.request(Method::PUT, &url)
                    .headers(headers)
                    .body(data.clone())
            })
            .await?;

        // Drive9 returns 202 Accepted when the server's inline threshold is lower than ours
        // and expects the client to switch to `/v2/uploads/*` multipart upload instead.
        if resp.status() == StatusCode::ACCEPTED {
            drop(resp.bytes().await);
            let byte_stream = Box::pin(stream::once(async move { Ok(data) }));
            return self
                .upload_stream_v2(path, &full, byte_stream, size_bytes, opts)
                .await;
        }

        let header_rev = parse_header_revision(resp.headers(), "x-dat9-revision");
        let body_rev = resp
            .json::<WireWriteResponse>()
            .await
            .ok()
            .and_then(|b| b.revision)
            .and_then(Revision::from_i64);

        Ok(WriteResult {
            path: path.clone(),
            size_bytes,
            revision: body_rev.or(header_rev),
            etag: None,
            updated_at_ms: None,
            // TiDB FS PUT responses do not echo a server-verified digest; leave `None` so
            // callers requiring checksum verification read back from the target store.
            sha256: None,
        })
    }

    async fn write_stream(
        &self,
        path: &VolumePath,
        stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        ensure_non_root(path, "write")?;
        if size_bytes < self.config.inline_threshold_bytes {
            let data = collect_sized_stream(stream, size_bytes, path).await?;
            return self.write(path, data, opts).await;
        }

        let full = self.resolve_remote(path)?;
        self.upload_stream_v2(path, &full, stream, size_bytes, opts)
            .await
    }

    async fn mkdir(&self, path: &VolumePath) -> CloudFsResult<()> {
        if path.is_root() {
            return Ok(());
        }
        let full = self.resolve_remote(path)?;
        let url = format!("{}?mkdir=1", self.fs_url(&full));
        let _ = self
            .send_with_auth_retry(Some(path.as_str()), |http, headers| {
                http.request(Method::POST, &url).headers(headers)
            })
            .await?;
        Ok(())
    }

    async fn rename(
        &self,
        from: &VolumePath,
        to: &VolumePath,
        overwrite: bool,
    ) -> CloudFsResult<()> {
        ensure_non_root(from, "rename")?;
        ensure_non_root(to, "rename")?;
        if !overwrite {
            match self.stat(to).await {
                Ok(_) => {
                    return Err(CloudFsError::AlreadyExists {
                        path: to.to_string(),
                    });
                }
                Err(err) if err.is_not_found() => {}
                Err(err) => return Err(err),
            }
        }
        let full_from = self.resolve_remote(from)?;
        let full_to = self.resolve_remote(to)?;
        self.post_with_source_header(
            to,
            &full_from,
            &full_to,
            "rename",
            HeaderName::from_static("x-dat9-rename-source"),
        )
        .await
    }

    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
        ensure_non_root(from, "copy")?;
        ensure_non_root(to, "copy")?;
        let full_from = self.resolve_remote(from)?;
        let full_to = self.resolve_remote(to)?;
        self.post_with_source_header(
            to,
            &full_from,
            &full_to,
            "copy",
            HeaderName::from_static("x-dat9-copy-source"),
        )
        .await
    }

    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<Revision>,
    ) -> CloudFsResult<bool> {
        ensure_non_root(path, "delete")?;
        let full = self.resolve_remote(path)?;
        let (url, rev_header) = match expected_revision {
            Some(rev) => {
                let hv = HeaderValue::from_str(&rev.get().to_string()).map_err(|err| {
                    CloudFsError::InvalidArgument {
                        reason: format!("invalid revision header: {err}"),
                    }
                })?;
                (format!("{}?kind=file", self.fs_url(&full)), Some(hv))
            }
            None => (self.fs_url(&full), None),
        };

        match self
            .send_with_auth_retry(Some(path.as_str()), |http, mut headers| {
                if let Some(ref hv) = rev_header {
                    headers.insert(
                        HeaderName::from_static("x-dat9-expected-revision"),
                        hv.clone(),
                    );
                }
                http.request(Method::DELETE, &url).headers(headers)
            })
            .await
        {
            Ok(_) => Ok(true),
            Err(CloudFsError::NotFound { .. }) if expected_revision.is_none() => Ok(false),
            Err(err) => Err(err),
        }
    }

    async fn remove_all(&self, path: &VolumePath) -> CloudFsResult<()> {
        let full = self.resolve_remote(path)?;
        let url = format!("{}?recursive=1", self.fs_url(&full));
        let mut backoff = Duration::from_secs(1);
        let mut credential = self.get_credential().await?;
        let mut refreshed_auth = false;
        let mut service_unavailable_retries = 0u32;

        loop {
            let headers = self.build_base_headers(&credential)?;
            let resp = self
                .http
                .request(Method::DELETE, &url)
                .headers(headers)
                .timeout(self.config.request_timeout)
                .send()
                .await
                .map_err(|err| CloudFsError::Unavailable {
                    message: format!(
                        "recursive delete `{path}` transport error: {}",
                        err.without_url()
                    ),
                })?;

            if resp.status() == StatusCode::UNAUTHORIZED && !refreshed_auth {
                drop(resp.bytes().await);
                credential = self.refresh_credential_once().await?;
                refreshed_auth = true;
                continue;
            }

            if resp.status().is_success() || resp.status() == StatusCode::NOT_FOUND {
                return Ok(());
            }

            if resp.status() == StatusCode::SERVICE_UNAVAILABLE
                && service_unavailable_retries < REMOVE_ALL_MAX_RETRIES
            {
                let delay = resp
                    .headers()
                    .get(RETRY_AFTER)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|s| s.trim().parse::<u64>().ok())
                    .map(|secs| Duration::from_secs(secs.min(REMOVE_ALL_MAX_RETRY_DELAY_SECS)))
                    .unwrap_or(backoff);
                drop(resp.bytes().await);
                tokio::time::sleep(delay).await;
                backoff = (backoff * 2).min(Duration::from_secs(REMOVE_ALL_MAX_RETRY_DELAY_SECS));
                service_unavailable_retries += 1;
                continue;
            }

            return Err(classify_http_error(resp, Some(path.as_str())).await);
        }
    }

    async fn search(&self, query: SearchQuery) -> CloudFsResult<Vec<SearchHit>> {
        let full_prefix = self.resolve_remote(&query.prefix)?;
        let encoded_q: String =
            percent_encoding::utf8_percent_encode(&query.query, percent_encoding::NON_ALPHANUMERIC)
                .collect();
        let mut url = format!("{}?grep={encoded_q}", self.fs_url(&full_prefix));
        if let Some(limit) = query.limit {
            url.push_str(&format!("&limit={limit}"));
        }
        let resp = self
            .send_with_auth_retry(Some(query.prefix.as_str()), |http, headers| {
                http.request(Method::GET, &url).headers(headers)
            })
            .await?;
        let parsed: Vec<WireSearchItem> = resp
            .json::<Option<Vec<WireSearchItem>>>()
            .await
            .map_err(|err| CloudFsError::Unavailable {
                message: format!("decode search response: {}", err.without_url()),
            })?
            .unwrap_or_default();

        let mut hits = Vec::with_capacity(parsed.len());
        for item in parsed {
            if let Ok(rel) = rebase_remote_path(&item.path, &self.root_prefix) {
                hits.push(SearchHit {
                    path: rel,
                    score: item.score,
                    size_bytes: u64::try_from(item.size_bytes).ok(),
                    snippet: item.snippet,
                });
            }
        }
        Ok(hits)
    }

    async fn find(&self, query: FindQuery) -> CloudFsResult<Vec<FileEntry>> {
        let full_prefix = self.resolve_remote(&query.prefix)?;
        let mut params = vec![("find".to_owned(), String::new())];
        if let Some(ref name) = query.name_glob {
            params.push(("name".to_owned(), name.clone()));
        }
        if let Some((ref k, ref v)) = query.tag {
            params.push(("tag".to_owned(), format!("{k}={v}")));
        }
        if let Some(min) = query.min_size_bytes {
            params.push(("minsize".to_owned(), min.to_string()));
        }
        if let Some(max) = query.max_size_bytes {
            params.push(("maxsize".to_owned(), max.to_string()));
        }

        let qs = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(params)
            .finish();
        let url = format!("{}?{qs}", self.fs_url(&full_prefix));
        let resp = self
            .send_with_auth_retry(Some(query.prefix.as_str()), |http, headers| {
                http.request(Method::GET, &url).headers(headers)
            })
            .await?;
        let parsed: Vec<WireSearchItem> = resp
            .json::<Option<Vec<WireSearchItem>>>()
            .await
            .map_err(|err| CloudFsError::Unavailable {
                message: format!("decode find response: {}", err.without_url()),
            })?
            .unwrap_or_default();

        let mut entries = Vec::with_capacity(parsed.len());
        for item in parsed {
            if let Ok(rel) = rebase_remote_path(&item.path, &self.root_prefix) {
                entries.push(FileEntry {
                    path: rel,
                    kind: FileKind::File,
                    size_bytes: u64::try_from(item.size_bytes).unwrap_or(0),
                    revision: None,
                    updated_at_ms: None,
                });
            }
        }
        Ok(entries)
    }
}

fn map_wire_entries(
    parent_rel: &VolumePath,
    wire: Vec<crate::wire::WireFileInfo>,
) -> CloudFsResult<Vec<FileEntry>> {
    let mut out = Vec::with_capacity(wire.len());
    for item in wire {
        let name = item.name.trim_matches('/');
        if name.is_empty() {
            continue;
        }
        let child = parent_rel.join_segment(name)?;
        out.push(FileEntry {
            path: child,
            kind: if item.is_dir {
                FileKind::Directory
            } else {
                FileKind::File
            },
            size_bytes: u64::try_from(item.size).unwrap_or(0),
            revision: if item.is_dir {
                None
            } else {
                item.revision.and_then(Revision::from_i64)
            },
            updated_at_ms: item.mtime.map(normalize_epoch_ms),
        });
    }
    Ok(out)
}
