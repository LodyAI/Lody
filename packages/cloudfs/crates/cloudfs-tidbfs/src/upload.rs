//! Tiered streaming upload over TiDB Cloud Filesystem `/v2/uploads/*` multipart API.

use crate::client::TiDbFsStore;
use crate::wire::{
    WireCompletePart, WirePresignBatchResponse, WirePresignedPart, WireUploadInitiateV2Request,
    WireUploadPlanV2, WireWriteResponse, classify_http_error,
};
use bytes::BytesMut;
use cloudfs_core::{
    ByteStream, CloudFsError, CloudFsResult, Revision, VolumePath, WriteOptions, WriteResult,
};
use futures_util::TryStreamExt;
use reqwest::Method;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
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
            expected_revision: opts.condition.to_wire_expected_revision()?,
            description: opts.description,
        };
        let init_url = format!("{}/v2/uploads/initiate", self.base_url_str());
        let plan: WireUploadPlanV2 = self
            .post_json(
                Some(rel_path.as_str()),
                &init_url,
                &init_req,
                "upload initiate",
            )
            .await?;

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
        let complete_url = format!(
            "{}/v2/uploads/{}/complete",
            self.base_url_str(),
            plan.upload_id
        );
        let body: WireWriteResponse = match self
            .post_json(
                Some(rel_path.as_str()),
                &complete_url,
                &complete_payload,
                "upload complete",
            )
            .await
        {
            Ok(body) => body,
            Err(err) => {
                self.abort_upload_v2_best_effort(&plan.upload_id).await;
                return Err(err);
            }
        };

        Ok(WriteResult {
            path: rel_path.clone(),
            size_bytes,
            revision: body.revision.and_then(Revision::from_i64),
            etag: None,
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
        let url = format!(
            "{}/v2/uploads/{upload_id}/presign-batch",
            self.base_url_str()
        );
        let parsed: WirePresignBatchResponse = self
            .post_json(
                Some(rel_path.as_str()),
                &url,
                &json!({ "parts": entries }),
                "presign-batch",
            )
            .await?;
        Ok(parsed.parts)
    }

    async fn presign_single_part_v2(
        &self,
        rel_path: &VolumePath,
        upload_id: &str,
        part_number: i32,
    ) -> CloudFsResult<WirePresignedPart> {
        let url = format!("{}/v2/uploads/{upload_id}/presign", self.base_url_str());
        self.post_json(
            Some(rel_path.as_str()),
            &url,
            &json!({ "part_number": part_number }),
            "presign",
        )
        .await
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
