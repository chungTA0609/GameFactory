#!/usr/bin/env bash
# Optional macOS Unity iOS Xcode Project Export Script (FCT-P2-05).
# Conditional: cleanly reports DEFERRED_PLATFORM_UNAVAILABLE when run off macOS.
# Never blocks Android MVP builds.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo '{"status":"DEFERRED_PLATFORM_UNAVAILABLE","reason":"Unity iOS export + Xcode archive require a macOS runner; Android MVP is unaffected."}'
  exit 0
fi

UNITY_EXE="${UNITY_EXECUTABLE_PATH:-}"
UNITY_PROJECT_PATH="${1:-}"
SPEC_REVISION="${2:-}"
SNAPSHOT_HASH="${3:-}"
EXPORT_DIR="${4:-./artifacts/ios-xcode}"

if [[ -z "${UNITY_EXE}" || ! -x "${UNITY_EXE}" ]]; then
  echo "BLOCKED: UNITY_EXECUTABLE_PATH is unset or not executable on macOS." >&2
  exit 2
fi

if [[ -z "${UNITY_PROJECT_PATH}" || ! -f "${UNITY_PROJECT_PATH}/ProjectSettings/ProjectVersion.txt" ]]; then
  echo "BLOCKED: Valid Unity project path with ProjectSettings/ProjectVersion.txt is required." >&2
  exit 2
fi

if [[ -z "${SPEC_REVISION}" || ! "${SNAPSHOT_HASH}" =~ ^[a-f0-9]{64}$ ]]; then
  echo "BLOCKED: Exact immutable SPEC_REVISION and 64-hex SNAPSHOT_HASH are required." >&2
  exit 2
fi

INVOCATION_ID="$(uuidgen)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

JOB_FILE="${TMP_DIR}/job.json"
RESULT_FILE="${TMP_DIR}/result.json"
LOG_FILE="${TMP_DIR}/unity-ios-export.log"

EXPECTED_VERSION="$(sed -n 's/^m_EditorVersion:[[:space:]]*\([^[:space:]]*\).*/\1/p' "${UNITY_PROJECT_PATH}/ProjectSettings/ProjectVersion.txt" | head -n 1)"

cat > "${JOB_FILE}" <<EOF
{
  "schemaVersion": "1.0",
  "invocationId": "${INVOCATION_ID}",
  "operation": "export_ios",
  "expectedProjectVersion": "${EXPECTED_VERSION}",
  "exportIos": {
    "outputDirectory": "${EXPORT_DIR}",
    "scenes": [],
    "development": true,
    "allowOverwrite": true
  }
}
EOF

"${UNITY_EXE}" \
  -batchmode \
  -quit \
  -nographics \
  -projectPath "${UNITY_PROJECT_PATH}" \
  -executeMethod FactoryBuilder.ExportIos \
  -factoryInvocationId "${INVOCATION_ID}" \
  -factoryJobFile "${JOB_FILE}" \
  -factoryResultFile "${RESULT_FILE}" \
  -logFile "${LOG_FILE}"

cat "${RESULT_FILE}"
