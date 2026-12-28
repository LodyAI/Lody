#!/usr/bin/env bash
set -euo pipefail

archive_path="${1:-${RUNNER_TEMP}/Lody.xcarchive}"
app="${archive_path}/Products/Applications/Lody.app"

if [[ ! -d "${app}" ]]; then
  echo "Missing archived native iOS app at ${app}"
  exit 1
fi

: "${IOS_BUNDLE_ID:?IOS_BUNDLE_ID is required}"
: "${MOBILE_VERSION_NAME:?MOBILE_VERSION_NAME is required}"
: "${MOBILE_BUILD_NUMBER:?MOBILE_BUILD_NUMBER is required}"

# The Rust SDK links statically. A valid extension layout alone cannot prove it shipped.
bash apps/mobile/ios/.github/scripts/verify-rust-link.sh "$(dirname "$archive_path")/Lody-arm64.map"

actual_bundle_id="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "${app}/Info.plist")"
if [[ "${actual_bundle_id}" != "${IOS_BUNDLE_ID}" ]]; then
  echo "Expected CFBundleIdentifier=${IOS_BUNDLE_ID}, got ${actual_bundle_id}"
  exit 1
fi

expected_extensions=(
  "LodyShare.appex"
  "LodyNotificationService.appex"
  "LodyLiveActivityWidget.appex"
)
for ext in "${expected_extensions[@]}"; do
  if [[ ! -d "${app}/PlugIns/${ext}" ]]; then
    echo "Missing archived native iOS extension: ${app}/PlugIns/${ext}"
    exit 1
  fi
done

for bundle in "${app}" "${app}"/PlugIns/*.appex; do
  actual_version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${bundle}/Info.plist")"
  actual_build="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "${bundle}/Info.plist")"
  if [[ "${actual_version}" != "${MOBILE_VERSION_NAME}" ]]; then
    echo "Bundle ${bundle} expected CFBundleShortVersionString=${MOBILE_VERSION_NAME}, got ${actual_version}"
    exit 1
  fi
  if [[ "${actual_build}" != "${MOBILE_BUILD_NUMBER}" ]]; then
    echo "Bundle ${bundle} expected CFBundleVersion=${MOBILE_BUILD_NUMBER}, got ${actual_build}"
    exit 1
  fi
done

if [[ "${VERIFY_ASSOCIATED_DOMAINS:-1}" == "1" ]]; then
  verify_dir="$(mktemp -d "${RUNNER_TEMP:-/tmp}/ios-native-archive-verify.XXXXXX")"
  trap 'rm -rf "${verify_dir}"' EXIT

  app_ent="${verify_dir}/app-entitlements.plist"
  codesign -d --entitlements - --xml "${app}" 2>/dev/null > "${app_ent}"
  associated_domains="$(/usr/libexec/PlistBuddy -c 'Print com.apple.developer.associated-domains' "${app_ent}" 2>/dev/null || true)"
  if ! grep -qF 'webcredentials:lody.ai' <<< "${associated_domains}"; then
    echo "Archived Lody.app missing webcredentials:lody.ai in com.apple.developer.associated-domains"
    exit 1
  fi

  for ext in "${expected_extensions[@]}"; do
    ext_path="${app}/PlugIns/${ext}"
    ext_ent="${verify_dir}/${ext}-entitlements.plist"
    codesign -d --entitlements - --xml "${ext_path}" 2>/dev/null > "${ext_ent}"
    if /usr/libexec/PlistBuddy -c 'Print com.apple.developer.associated-domains' "${ext_ent}" >/dev/null 2>&1; then
      echo "Extension ${ext} unexpectedly received com.apple.developer.associated-domains"
      exit 1
    fi
  done
fi

echo "Verified native iOS archive (${IOS_BUNDLE_ID} ${MOBILE_VERSION_NAME} build ${MOBILE_BUILD_NUMBER})"
