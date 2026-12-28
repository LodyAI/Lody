#!/usr/bin/env bash

set -euo pipefail

required_envs=(
  "R2_ACCOUNT_ID"
  "R2_BUCKET"
  "R2_ELECTRON_UPDATE_PREFIX"
)
for key in "${required_envs[@]}"; do
  if [[ -z "${!key:-}" ]]; then
    echo "R2 configuration is incomplete: missing ${key}"
    exit 1
  fi
done

endpoint_url="https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com"
prefix="${R2_ELECTRON_UPDATE_PREFIX#/}"
prefix="${prefix%/}"

# Mutable installer aliases use a short edge-cacheable TTL so fallback downloads
# do not bypass CDN caches (no-cache causes Cloudflare DYNAMIC/REVALIDATED origin
# hits on large installers). version.json remains no-cache so new releases become
# immediately visible to clients and site-docs.
alias_cache_control="public, max-age=300, stale-while-revalidate=86400"
metadata_cache_control="no-cache"
retry_base_seconds="${R2_UPLOAD_RETRY_BASE_SECONDS:-5}"

# Extract version from whichever metadata YAML is present.
metadata_file=""
for f in electron-release-assets/latest-mac.yml \
         electron-release-assets/latest.yml \
         electron-release-assets/next-mac.yml \
         electron-release-assets/next.yml; do
  if [[ -f "$f" ]]; then
    metadata_file="$f"
    break
  fi
done

if [[ -z "$metadata_file" ]]; then
  echo "No metadata file found – skipping download aliases"
  exit 0
fi

version=$(grep '^version:' "$metadata_file" | head -1 \
  | sed 's/^version:[[:space:]]*//' | sed "s/^['\"]//" | sed "s/['\"]$//")
release_date=$(grep '^releaseDate:' "$metadata_file" | head -1 \
  | sed 's/^releaseDate:[[:space:]]*//' | sed "s/^['\"]//" | sed "s/['\"]$//")

if [[ -z "$version" ]]; then
  echo "Failed to extract version from ${metadata_file}" >&2
  exit 1
fi

echo "Creating download aliases for v${version} (${release_date})"

rm -rf -- download-aliases
mkdir -p download-aliases

# Create fixed-name copies by replacing the version segment, and record
# alias -> versioned filename so the website and edge redirects can point
# directly to the immutable versioned objects.
shopt -s nullglob
downloads_json=""
for file in electron-release-assets/Lody-*.{dmg,exe,AppImage,deb,snap}; do
  filename=$(basename "$file")
  alias_name="${filename/Lody-${version}-/Lody-latest-}"
  cp "$file" "download-aliases/${alias_name}"
  if [[ "$alias_name" != "$filename" ]]; then
    if [[ -n "$downloads_json" ]]; then
      downloads_json+=","
    fi
    downloads_json+="\"${alias_name}\":\"${filename}\""
  fi
done

# Generate version.json
files_json="["
first=true
for f in download-aliases/Lody-*; do
  fname=$(basename "$f")
  if [[ "$first" == "true" ]]; then
    first=false
  else
    files_json+=","
  fi
  files_json+="\"${fname}\""
done
files_json+="]"

cat > download-aliases/version.json <<VEOF
{
  "version": "${version}",
  "releaseDate": "${release_date}",
  "files": ${files_json},
  "downloads": {${downloads_json}}
}
VEOF

echo "Download aliases:"
ls -la download-aliases/

s3_cp_with_retry() {
  local attempt=1
  local max_attempts=3
  while true; do
    if aws s3 cp "$@"; then
      return 0
    fi
    local status=$?
    if (( attempt >= max_attempts )); then
      return "${status}"
    fi
    local delay=$(( attempt * retry_base_seconds ))
    echo "aws s3 cp failed (attempt ${attempt}/${max_attempts}, exit ${status}); retrying in ${delay}s..." >&2
    if (( delay > 0 )); then
      sleep "${delay}"
    fi
    attempt=$(( attempt + 1 ))
  done
}

object_key_for() {
  local filename="$1"
  if [[ -n "${prefix}" ]]; then
    printf '%s/%s' "${prefix}" "${filename}"
  else
    printf '%s' "${filename}"
  fi
}

# Upload binary installer aliases before publishing version.json so the manifest
# never advertises aliases that have not finished uploading.
for file in download-aliases/Lody-*; do
  filename=$(basename "$file")
  object_key="$(object_key_for "${filename}")"
  s3_cp_with_retry "$file" "s3://${R2_BUCKET}/${object_key}" \
    --endpoint-url "${endpoint_url}" \
    --no-progress \
    --cache-control "${alias_cache_control}"
done

version_key="$(object_key_for "version.json")"
s3_cp_with_retry download-aliases/version.json "s3://${R2_BUCKET}/${version_key}" \
  --endpoint-url "${endpoint_url}" \
  --no-progress \
  --cache-control "${metadata_cache_control}" \
  --content-type application/json
