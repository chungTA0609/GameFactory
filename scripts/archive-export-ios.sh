#!/usr/bin/env bash
# Optional macOS Xcode Archive & Approval-Gated Signed IPA Export Script (FCT-P2-05).
# Enforces the exact same human release signing gate as Android (FCT-P2-03).
# NEVER uploads automatically to App Store Connect.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo '{"status":"DEFERRED_PLATFORM_UNAVAILABLE","reason":"Xcode archive and IPA signing require macOS + Xcode + Apple provisioning; Android MVP is unaffected."}'
  exit 0
fi

XCODE_DIR="${1:-}"
ARCHIVE_PATH="${2:-./artifacts/ios/Unity-iPhone.xcarchive}"
IPA_OUT_DIR="${3:-./artifacts/ios/ipa}"
EXPORT_OPTIONS_PLIST="${4:-}"
RELEASE_APPROVAL_JSON="${5:-}"

if ! command -v xcodebuild >/dev/null 2>&1; then
  echo '{"status":"DEFERRED_PLATFORM_UNAVAILABLE","reason":"xcodebuild is not installed on this macOS runner."}'
  exit 0
fi

if [[ -z "${XCODE_DIR}" || ! -d "${XCODE_DIR}/Unity-iPhone.xcodeproj" ]]; then
  echo "BLOCKED: Unity-iPhone.xcodeproj not found in '${XCODE_DIR}'." >&2
  exit 2
fi

mkdir -p "$(dirname "${ARCHIVE_PATH}")"

# Step 1: Unsigned Xcode archive (signing is strictly behind the Human Release Signing Gate).
xcodebuild archive \
  -project "${XCODE_DIR}/Unity-iPhone.xcodeproj" \
  -scheme Unity-iPhone \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath "${ARCHIVE_PATH}" \
  CODE_SIGNING_ALLOWED=NO

# Step 2: Enforce explicit human release approval before signed IPA export.
if [[ -z "${RELEASE_APPROVAL_JSON}" || ! -f "${RELEASE_APPROVAL_JSON}" ]]; then
  echo "BLOCKED: Unsigned archive succeeded at '${ARCHIVE_PATH}', but signed IPA export requires an explicit human ReleaseApprovalRecord JSON (FCT-P2-03)." >&2
  exit 2
fi

if [[ -z "${EXPORT_OPTIONS_PLIST}" || ! -f "${EXPORT_OPTIONS_PLIST}" ]]; then
  echo "BLOCKED: Valid ExportOptions.plist is required for IPA export." >&2
  exit 2
fi

if ! grep -q '"decision"[[:space:]]*:[[:space:]]*"approved"' "${RELEASE_APPROVAL_JSON}"; then
  echo "BLOCKED: Release approval JSON does not contain decision=\"approved\"." >&2
  exit 2
fi

if grep -q '"identityAssuranceLevel"[[:space:]]*:[[:space:]]*"trusted_local_cli_unauthenticated"' "${RELEASE_APPROVAL_JSON}"; then
  echo "BLOCKED: Release approval uses unauthenticated local CLI identity; verified CI OIDC or signed approver identity is required for iOS release signing." >&2
  exit 2
fi

mkdir -p "${IPA_OUT_DIR}"

# Step 3: Export signed IPA (NEVER uploads to App Store Connect).
xcodebuild -exportArchive \
  -archivePath "${ARCHIVE_PATH}" \
  -exportPath "${IPA_OUT_DIR}" \
  -exportOptionsPlist "${EXPORT_OPTIONS_PLIST}"

IPA_FILE="$(find "${IPA_OUT_DIR}" -maxdepth 1 -name '*.ipa' | head -n 1)"
if [[ -z "${IPA_FILE}" || ! -s "${IPA_FILE}" ]]; then
  echo "FAIL: xcodebuild -exportArchive completed, but no non-empty .ipa artifact was produced." >&2
  exit 1
fi

IPA_SHA256="$(shasum -a 256 "${IPA_FILE}" | awk '{print $1}')"
echo "{\"status\":\"PASS\",\"ipaPath\":\"${IPA_FILE}\",\"sha256\":\"${IPA_SHA256}\",\"published\":false,\"publishAuthorizationRequired\":true}"
