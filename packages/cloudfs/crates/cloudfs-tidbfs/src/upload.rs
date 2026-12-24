//! Tiered streaming upload over TiDB Cloud Filesystem `/v2/uploads/*` multipart API.

use crate::client::TiDbFsStore;
use crate::wire::{
    WireCompletePart, WirePresignBatchResponse, WirePresignedPart, WireUploadInitiateV2Request,
    WireUploadPlanV2, WireWriteResponse, classify_http_error,
};
use bytes::BytesMut;
use cloudfs_core::{
    ByteStream, CloudFsError, CloudFsResult, VolumePath, WriteOptions, WriteResult,
};
use futures_util::TryStreamExt;
use reqwest::Method;
use reqwest::header::{CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde_json::json;

const PRESIGN_BATCH_WINDOW: i32 = 8;

impl TiDbFsStore {
    /// Streams a file larger than `inline_threshold_bytes` through Drive9's `/v2/uploads/*`
    /// presigned multipart pipeline, aborting the server-side upload on failure.
    pub(crate) async fn upload_stream_v2(
        &self,
        rel_path: &VolumePath,
        full_path: &VolumePath,
        mut stream: ByteStream,
        size_bytes: u64,
        opts: WriteOptions,
    ) -> CloudFsResult<WriteResult> {
        let total_size = i64::try_from(size_bytes).map_err(|_| CloudFsError::PayloadTooLarge {
            path: Some(rel_path.to_string()),
            message: format!("upload size {size_bytes} exceeds i64::MAX"),
        })?;

        let init_req = WireUploadInitiateV2Request {
            path: full_path.to_remote_absolute(),
            total_size,
            expected_revision: opts.expected_revision,
            description: opts.description,
        };
        let init_body =
            serde_json::to_vec(&init_req).map_err(|err| CloudFsError::InvalidArgument {
                reason: format!("serialize upload initiate payload: {err}"),
            })?;

        let init_url = format!("{}/v2/uploads/initiate", self.base_url_str());
        let resp = self
            .send_with_auth_retry(Some(rel_path.as_str()), |http, mut headers| {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                http.request(Method::POST, &init_url)
                    .headers(headers)
                    .body(init_body.clone())
            })
            .await?;

        let plan: WireUploadPlanV2 =
            resp.json().await.map_err(|err| CloudFsError::Unavailable {
                message: format!("decode upload initiate response: {err}"),
            })?;

        let part_size =
            usize::try_from(plan.part_size.max(1)).map_err(|_| CloudFsError::Unavailable {
                message: format!("invalid server part_size: {}", plan.part_size),
            })?;

        let upload_outcome = self
            .stream_and_put_parts(
                rel_path,
                &plan.upload_id,
                part_size,
                plan.total_parts,
                &mut stream,
                size_bytes,
            )
            .await;

        let completed_parts = match upload_outcome {
            Ok(res) => res,
            Err(err) => {
                self.abort_upload_v2_best_effort(&plan.upload_id).await;
                return Err(err);
            }
        };

        let mut complete_payload = json!({ "parts": completed_parts });
        if !opts.tags.is_empty() {
            complete_payload["tags"] = json!(opts.tags);
        }
        let complete_body =
            serde_json::to_vec(&complete_payload).map_err(|err| CloudFsError::InvalidArgument {
                reason: format!("serialize upload complete payload: {err}"),
            })?;

        let complete_url = format!(
            "{}/v2/uploads/{}/complete",
            self.base_url_str(),
            plan.upload_id
        );
        let resp = match self
            .send_with_auth_retry(Some(rel_path.as_str()), |http, mut headers| {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                http.request(Method::POST, &complete_url)
                    .headers(headers)
                    .body(complete_body.clone())
            })
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                self.abort_upload_v2_best_effort(&plan.upload_id).await;
                return Err(err);
            }
        };

        let body: WireWriteResponse = resp
            .json()
            .await
            .unwrap_or(WireWriteResponse { revision: None });
        Ok(WriteResult {
            path: rel_path.clone(),
            size_bytes,
            revision: body.revision.unwrap_or(0),
            updated_at_ms: None,
            // Server does not return a server-computed SHA-256 on v2 upload complete.
            sha256: None,
        })
    }

    async fn stream_and_put_parts(
        &self,
        rel_path: &VolumePath,
        upload_id: &str,
        part_size: usize,
        total_parts: i32,
        stream: &mut ByteStream,
        expected_total_size: u64,
    ) -> CloudFsResult<Vec<WireCompletePart>> {
        let mut completed = Vec::with_capacity(total_parts.max(0) as usize);
        let mut pending = BytesMut::new();
        let mut total_read = 0u64;
        let mut part_num = 1i32;
        let mut presigned_queue: Vec<WirePresignedPart> = Vec::new();
        let mut next_presign_start = 1i32;

        while part_num <= total_parts {
            if presigned_queue.is_empty() && next_presign_start <= total_parts {
                let end = (next_presign_start + PRESIGN_BATCH_WINDOW - 1).min(total_parts);
                let mut batch = self
                    .presign_batch_v2(rel_path, upload_id, next_presign_start, end)
                    .await?;
                batch.sort_by_key(|p| p.number);
                batch.reverse();
                presigned_queue = batch;
                next_presign_start = end + 1;
            }

            let part_spec = presigned_queue
                .pop()
                .ok_or_else(|| CloudFsError::Unavailable {
                    message: format!("missing presigned part URL for part {part_num}"),
                })?;
            let target_len = usize::try_from(part_spec.size.max(0)).unwrap_or(part_size);

            while pending.len() < target_len {
                match stream.try_next().await? {
                    Some(chunk) => {
                        total_read = total_read.saturating_add(chunk.len() as u64);
                        pending.extend_from_slice(&chunk);
                    }
                    None => break,
                }
            }

            if pending.len() < target_len {
                return Err(CloudFsError::InvalidArgument {
                    reason: format!(
                        "stream ended early on `{rel_path}`: expected {expected_total_size} bytes, read {total_read}"
                    ),
                });
            }

            let part_bytes = pending.split_to(target_len).freeze();
            let etag = self
                .put_presigned_part_v2(rel_path, upload_id, &part_spec, part_bytes)
                .await?;
            completed.push(WireCompletePart {
                number: part_spec.number,
                etag,
            });
            part_num += 1;
        }

        // Drain any unexpected trailing bytes to catch caller size-contract mismatches.
        while let Some(extra) = stream.try_next().await? {
            if !extra.is_empty() {
                total_read = total_read.saturating_add(extra.len() as u64);
            }
        }
        if !pending.is_empty() || total_read != expected_total_size {
            return Err(CloudFsError::InvalidArgument {
                reason: format!(
                    "stream size mismatch on `{rel_path}`: expected {expected_total_size} bytes, read {total_read}"
                ),
            });
        }

        Ok(completed)
    }

    async fn presign_batch_v2(
        &self,
        rel_path: &VolumePath,
        upload_id: &str,
        start: i32,
        end: i32,
    ) -> CloudFsResult<Vec<WirePresignedPart>> {
        let entries: Vec<_> = (start..=end).map(|n| json!({ "part_number": n })).collect();
        let body = serde_json::to_vec(&json!({ "parts": entries })).map_err(|err| {
            CloudFsError::InvalidArgument {
                reason: format!("serialize presign-batch request: {err}"),
            }
        })?;
        let url = format!(
            "{}/v2/uploads/{upload_id}/presign-batch",
            self.base_url_str()
        );
        let resp = self
            .send_with_auth_retry(Some(rel_path.as_str()), |http, mut headers| {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                http.request(Method::POST, &url)
                    .headers(headers)
                    .body(body.clone())
            })
            .await?;
        let parsed: WirePresignBatchResponse =
            resp.json().await.map_err(|err| CloudFsError::Unavailable {
                message: format!("decode presign-batch response: {err}"),
            })?;
        Ok(parsed.parts)
    }

    async fn presign_single_part_v2(
        &self,
        rel_path: &VolumePath,
        upload_id: &str,
        part_number: i32,
    ) -> CloudFsResult<WirePresignedPart> {
        let body = serde_json::to_vec(&json!({ "part_number": part_number })).map_err(|err| {
            CloudFsError::InvalidArgument {
                reason: format!("serialize presign request: {err}"),
            }
        })?;
        let url = format!("{}/v2/uploads/{upload_id}/presign", self.base_url_str());
        let resp = self
            .send_with_auth_retry(Some(rel_path.as_str()), |http, mut headers| {
                headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
                http.request(Method::POST, &url)
                    .headers(headers)
                    .body(body.clone())
            })
            .await?;
        resp.json().await.map_err(|err| CloudFsError::Unavailable {
            message: format!("decode presign response: {err}"),
        })
    }

    async fn put_presigned_part_v2(
        &self,
        rel_path: &VolumePath,
        upload_id: &str,
        part: &WirePresignedPart,
        data: bytes::Bytes,
    ) -> CloudFsResult<String> {
        let send_put = |target: &WirePresignedPart, payload: bytes::Bytes| {
            let mut headers = HeaderMap::new();
            if let Some(ref map) = target.headers {
                for (k, v) in map {
                    if k.eq_ignore_ascii_case("host") {
                        continue;
                    }
                    if let (Ok(name), Some(val_str)) =
                        (HeaderName::from_bytes(k.as_bytes()), v.as_str())
                        && let Ok(hv) = HeaderValue::from_str(val_str)
                    {
                        headers.insert(name, hv);
                    }
                }
            }
            self.http_client()
                .put(&target.url)
                .headers(headers)
                .body(payload)
        };

        let resp =
            send_put(part, data.clone())
                .send()
                .await
                .map_err(|err| CloudFsError::Unavailable {
                    message: format!("upload part {} failed: {}", part.number, err.without_url()),
                })?;

        let resp = if resp.status() == reqwest::StatusCode::FORBIDDEN {
            // Presigned S3 URL expired mid-stream: re-presign this single part once.
            let fresh = self
                .presign_single_part_v2(rel_path, upload_id, part.number)
                .await?;
            send_put(&fresh, data)
                .send()
                .await
                .map_err(|err| CloudFsError::Unavailable {
                    message: format!(
                        "re-signed part {} failed: {}",
                        part.number,
                        err.without_url()
                    ),
                })?
        } else {
            resp
        };

        if !resp.status().is_success() {
            return Err(classify_http_error(resp, Some(rel_path.as_str())).await);
        }

        Ok(resp
            .headers()
            .get("etag")
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned())
    }

    async fn abort_upload_v2_best_effort(&self, upload_id: &str) {
        let url = format!("{}/v2/uploads/{upload_id}/abort", self.base_url_str());
        let res = self
            .send_with_auth_retry(None, |http, headers| {
                http.request(Method::POST, &url).headers(headers)
            })
            .await;
        if let Err(err) = res {
            tracing::debug!(upload_id, error = %err, "best-effort v2 upload abort failed");
        }
    }
}
