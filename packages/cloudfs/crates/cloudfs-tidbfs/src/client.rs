//! TiDB Cloud Filesystem (Drive9) HTTP data-plane client implementing [`FsStore`] and [`BatchStore`].

use crate::config::TiDbFsConfig;
use crate::wire::{
    WireBatchReadSmallRequest, WireBatchReadSmallResponse, WireBatchStatRequest,
    WireBatchStatResponse, WireBatchWriteEntry, WireBatchWriteRequest, WireBatchWriteResponse,
    WireListResponse, WireSearchItem, WireWriteResponse, classify_http_error, encoded_fs_path,
    insert_source_path_header, parse_header_bool, parse_header_i64, parse_header_u64,
    parse_mtime_ms, rebase_remote_path,
};
use async_trait::async_trait;
use base64::Engine as _;
use bytes::Bytes;
use cloudfs_core::{
    BatchReadItem, BatchStatItem, BatchStore, BatchWriteItem, BatchWriteResult, ByteStream,
    CloudFsError, CloudFsResult, CredentialProvider, FileContent, FileEntry, FileKind, FileStat,
    FindQuery, FsCredential, FsStore, SearchHit, SearchQuery, StoreCapabilities, VolumePath,
    WriteOptions, WriteResult, is_secure_credential_origin, sha256_hex,
};
use futures_util::{TryStreamExt, stream};
use reqwest::header::{
    AUTHORIZATION, CONTENT_LENGTH, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue, RETRY_AFTER,
};
use reqwest::{Method, StatusCode};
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
        config.target.validate()?;
        let (endpoint, root_prefix) = config.endpoint_and_prefix()?;
        let endpoint = endpoint.clone();
        let root_prefix = root_prefix.clone();
        let base_url = endpoint.as_str().trim_end_matches('/').to_owned();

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
            .get_token(&self.config.target, self.config.access)
            .await?;
        let mut guard = self.cached_credential.write().await;
        *guard = Some(fresh.clone());
        Ok(fresh)
    }

    async fn refresh_credential_once(&self) -> CloudFsResult<FsCredential> {
        let fresh = self
            .credentials
            .refresh_token(&self.config.target, self.config.access)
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
    fn capabilities(&self) -> StoreCapabilities {
        StoreCapabilities {
            semantic_search: true,
            structured_find: true,
            batch_ops: true,
            cas_revisions: true,
            tags_and_descriptions: true,
            streaming_uploads: true,
        }
    }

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
            parse_header_i64(headers, "x-dat9-revision")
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
        let revision = parse_header_i64(resp.headers(), "x-dat9-revision");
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
        if path.is_root() {
            return Err(CloudFsError::InvalidPath {
                path: String::new(),
                reason: "cannot write file at volume root".to_owned(),
            });
        }
        let size_bytes = data.len() as u64;
        // Drive9 `IsLargeFile` triggers multipart uploads at `size >= inline_threshold_bytes`.
        if size_bytes >= self.config.inline_threshold_bytes {
            let full = self.resolve_remote(path)?;
            let byte_stream = Box::pin(stream::once(async move { Ok(data) }));
            return self
                .upload_stream_v2(path, &full, byte_stream, size_bytes, opts)
                .await;
        }
        let full = self.resolve_remote(path)?;
        let url = self.fs_url(&full);

        let mut extra_headers: Vec<(HeaderName, HeaderValue)> = Vec::new();
        extra_headers.push((
            CONTENT_TYPE,
            HeaderValue::from_static("application/octet-stream"),
        ));
        if let Some(expected_rev) = opts.expected_revision {
            if expected_rev < 0 {
                return Err(CloudFsError::InvalidArgument {
                    reason: format!("expected_revision must be >= 0, got {expected_rev}"),
                });
            }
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

        let header_rev = parse_header_i64(resp.headers(), "x-dat9-revision");
        let body_rev = resp
            .json::<WireWriteResponse>()
            .await
            .ok()
            .and_then(|b| b.revision);

        Ok(WriteResult {
            path: path.clone(),
            size_bytes,
            revision: body_rev.or(header_rev).unwrap_or(0),
            updated_at_ms: None,
            // TiDB FS PUT responses do not echo a server-verified digest; leave `None` so
            // callers requiring checksum verification read back from the target store.
            sha256: None,
        })
    }

    async fn write_stream(
        &self,
        path: &VolumePath,
        mut stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        if path.is_root() {
            return Err(CloudFsError::InvalidPath {
                path: String::new(),
                reason: "cannot write file at volume root".to_owned(),
            });
        }
        if size_bytes < self.config.inline_threshold_bytes {
            let mut buf = bytes::BytesMut::with_capacity(size_bytes as usize);
            while let Some(chunk) = stream.try_next().await? {
                buf.extend_from_slice(&chunk);
            }
            if buf.len() as u64 != size_bytes {
                return Err(CloudFsError::InvalidArgument {
                    reason: format!(
                        "stream size mismatch on `{path}`: expected {size_bytes}, received {}",
                        buf.len()
                    ),
                });
            }
            return self.write(path, buf.freeze(), opts).await;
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
        if from.is_root() || to.is_root() {
            return Err(CloudFsError::InvalidPath {
                path: String::new(),
                reason: "cannot rename volume root".to_owned(),
            });
        }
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
        let url = format!("{}?rename=1", self.fs_url(&full_to));
        let mut src_headers = HeaderMap::new();
        insert_source_path_header(
            &mut src_headers,
            HeaderName::from_static("x-dat9-rename-source"),
            &full_from,
        )?;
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

    async fn copy(&self, from: &VolumePath, to: &VolumePath) -> CloudFsResult<()> {
        let full_from = self.resolve_remote(from)?;
        let full_to = self.resolve_remote(to)?;
        let url = format!("{}?copy=1", self.fs_url(&full_to));
        let mut src_headers = HeaderMap::new();
        insert_source_path_header(
            &mut src_headers,
            HeaderName::from_static("x-dat9-copy-source"),
            &full_from,
        )?;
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

    async fn delete(
        &self,
        path: &VolumePath,
        expected_revision: Option<i64>,
    ) -> CloudFsResult<bool> {
        if path.is_root() {
            return Err(CloudFsError::InvalidPath {
                path: String::new(),
                reason: "cannot delete volume root".to_owned(),
            });
        }
        let full = self.resolve_remote(path)?;
        let (url, rev_header) = match expected_revision {
            Some(rev) if rev > 0 => {
                let hv = HeaderValue::from_str(&rev.to_string()).map_err(|err| {
                    CloudFsError::InvalidArgument {
                        reason: format!("invalid revision header: {err}"),
                    }
                })?;
                (format!("{}?kind=file", self.fs_url(&full)), Some(hv))
            }
            Some(other) => {
                return Err(CloudFsError::InvalidArgument {
                    reason: format!("delete expected_revision must be > 0, got {other}"),
                });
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

        for attempt in 0..=REMOVE_ALL_MAX_RETRIES {
            let credential = self.get_credential().await?;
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

            if resp.status() == StatusCode::UNAUTHORIZED {
                drop(resp.bytes().await);
                let refreshed = self.refresh_credential_once().await?;
                let retry_headers = self.build_base_headers(&refreshed)?;
                let retry_resp = self
                    .http
                    .request(Method::DELETE, &url)
                    .headers(retry_headers)
                    .timeout(self.config.request_timeout)
                    .send()
                    .await
                    .map_err(|err| CloudFsError::Unavailable {
                        message: format!(
                            "recursive delete `{path}` retry transport error: {}",
                            err.without_url()
                        ),
                    })?;
                if retry_resp.status().is_success() || retry_resp.status() == StatusCode::NOT_FOUND
                {
                    return Ok(());
                }
                return Err(classify_http_error(retry_resp, Some(path.as_str())).await);
            }

            if resp.status().is_success() || resp.status() == StatusCode::NOT_FOUND {
                return Ok(());
            }

            if resp.status() == StatusCode::SERVICE_UNAVAILABLE && attempt < REMOVE_ALL_MAX_RETRIES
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
                continue;
            }

            return Err(classify_http_error(resp, Some(path.as_str())).await);
        }

        Err(CloudFsError::Unavailable {
            message: format!("recursive delete `{path}` exhausted 503 retries"),
        })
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

#[async_trait]
impl BatchStore for TiDbFsStore {
    async fn batch_stat(&self, paths: &[VolumePath]) -> CloudFsResult<Vec<BatchStatItem>> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let wire_paths = paths
            .iter()
            .map(|p| Ok(self.resolve_remote(p)?.to_remote_absolute()))
            .collect::<CloudFsResult<Vec<_>>>()?;
        let payload =
            serde_json::to_vec(&WireBatchStatRequest { paths: wire_paths }).map_err(|err| {
                CloudFsError::InvalidArgument {
                    reason: format!("serialize batch-stat: {err}"),
                }
            })?;
        let url = format!("{}/v1/fs:batch-stat", self.base_url);
        let resp = self
            .send_with_auth_retry(None, |http, mut headers| {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                http.request(Method::POST, &url)
                    .headers(headers)
                    .body(payload.clone())
            })
            .await?;
        let parsed: WireBatchStatResponse =
            resp.json().await.map_err(|err| CloudFsError::Unavailable {
                message: format!("decode batch-stat response: {err}"),
            })?;

        let mut out = Vec::with_capacity(parsed.results.len());
        for entry in parsed.results {
            let rel = rebase_remote_path(&entry.path, &self.root_prefix)?;
            let stat = (entry.status == StatusCode::OK.as_u16()).then(|| FileStat {
                path: rel.clone(),
                kind: if entry.is_dir {
                    FileKind::Directory
                } else {
                    FileKind::File
                },
                size_bytes: u64::try_from(entry.size).unwrap_or(0),
                revision: if entry.is_dir { None } else { entry.revision },
                updated_at_ms: entry.mtime.map(|m| {
                    if m.abs() < 10_000_000_000 {
                        m * 1000
                    } else {
                        m
                    }
                }),
                sha256: None,
                tags: BTreeMap::new(),
                description: None,
            });
            out.push(BatchStatItem {
                path: rel,
                status: entry.status,
                stat,
                error: entry.error,
            });
        }
        Ok(out)
    }

    async fn batch_read_small(
        &self,
        paths: &[VolumePath],
        max_bytes: Option<u64>,
    ) -> CloudFsResult<Vec<BatchReadItem>> {
        if paths.is_empty() {
            return Ok(Vec::new());
        }
        let wire_paths = paths
            .iter()
            .map(|p| Ok(self.resolve_remote(p)?.to_remote_absolute()))
            .collect::<CloudFsResult<Vec<_>>>()?;
        let payload = serde_json::to_vec(&WireBatchReadSmallRequest {
            paths: wire_paths,
            max_bytes,
        })
        .map_err(|err| CloudFsError::InvalidArgument {
            reason: format!("serialize batch-read-small: {err}"),
        })?;
        let url = format!("{}/v1/fs:batch-read-small", self.base_url);
        let resp = self
            .send_with_auth_retry(None, |http, mut headers| {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                http.request(Method::POST, &url)
                    .headers(headers)
                    .body(payload.clone())
            })
            .await?;
        let parsed: WireBatchReadSmallResponse =
            resp.json().await.map_err(|err| CloudFsError::Unavailable {
                message: format!("decode batch-read-small response: {err}"),
            })?;

        let mut out = Vec::with_capacity(parsed.results.len());
        for entry in parsed.results {
            let rel = rebase_remote_path(&entry.path, &self.root_prefix)?;
            let bytes = if entry.status == StatusCode::OK.as_u16() {
                match entry.data {
                    Some(b64) => Some(Bytes::from(
                        base64::engine::general_purpose::STANDARD
                            .decode(b64)
                            .map_err(|err| CloudFsError::Unavailable {
                                message: format!("decode base64 content for `{rel}`: {err}"),
                            })?,
                    )),
                    // Go's `json:"data,omitempty"` omits `data` for valid 0-byte files.
                    None if entry.size == 0 => Some(Bytes::new()),
                    None => {
                        return Err(CloudFsError::Unavailable {
                            message: format!(
                                "batch-read-small returned status 200 without data for `{rel}` (size={})",
                                entry.size
                            ),
                        });
                    }
                }
            } else {
                None
            };
            out.push(BatchReadItem {
                path: rel,
                status: entry.status,
                bytes,
                revision: entry.revision,
                error: entry.error,
            });
        }
        Ok(out)
    }

    async fn batch_write(&self, items: &[BatchWriteItem]) -> CloudFsResult<Vec<BatchWriteResult>> {
        if items.is_empty() {
            return Ok(Vec::new());
        }
        let mut wire_items = Vec::with_capacity(items.len());
        for item in items {
            let full = self.resolve_remote(&item.path)?;
            wire_items.push(WireBatchWriteEntry {
                path: full.to_remote_absolute(),
                data: base64::engine::general_purpose::STANDARD.encode(&item.data),
                expected_revision: item.expected_revision.unwrap_or(-1),
            });
        }
        let payload =
            serde_json::to_vec(&WireBatchWriteRequest { items: wire_items }).map_err(|err| {
                CloudFsError::InvalidArgument {
                    reason: format!("serialize batch-write: {err}"),
                }
            })?;
        let url = format!("{}/v1/fs:batch-write", self.base_url);
        let resp = self
            .send_with_auth_retry(None, |http, mut headers| {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                http.request(Method::POST, &url)
                    .headers(headers)
                    .body(payload.clone())
            })
            .await?;
        let parsed: WireBatchWriteResponse =
            resp.json().await.map_err(|err| CloudFsError::Unavailable {
                message: format!("decode batch-write response: {err}"),
            })?;

        let mut out = Vec::with_capacity(parsed.results.len());
        for entry in parsed.results {
            let rel = rebase_remote_path(&entry.path, &self.root_prefix)?;
            out.push(BatchWriteResult {
                path: rel,
                status: entry.status,
                revision: entry.revision,
                error: entry.error,
            });
        }
        Ok(out)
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
            revision: item.revision,
            updated_at_ms: item.mtime.map(|m| {
                if m.abs() < 10_000_000_000 {
                    m * 1000
                } else {
                    m
                }
            }),
        });
    }
    Ok(out)
}
