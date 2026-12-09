#!/usr/bin/env bash
# Portable launcher for the Fineleaf Antigravity sidecar.
# Auto-detects the enclosing Fineleaf repository (even when symlinked) and a
# Node.js >= 24 runtime without hardcoded paths.
set -euo pipefail

SIDECAR_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
ENCLOSING_ROOT="$(cd -P "${SIDECAR_DIR}/../../../.." 2>/dev/null && pwd -P || true)"

read_json_field() {
  local file="$1"
  local key="$2"
  [[ -f "${file}" ]] || return 0
  if command -v python3 >/dev/null 2>&1; then
    python3 -c 'import json,sys
try:
  d=json.load(open(sys.argv[1], encoding="utf-8"))
  v=d.get(sys.argv[2], "")
  if isinstance(v, (str, int)): print(v)
except Exception:
  pass' "${file}" "${key}"
  elif command -v node >/dev/null 2>&1; then
    node -e 'try{const d=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const v=d[process.argv[2]];if(v!=null)console.log(v);}catch{}' "${file}" "${key}"
  fi
}

CONFIG_CANDIDATES=(
  "${SIDECAR_DIR}/config.local.json"
)
if [[ -n "${ANTIGRAVITY_EXECUTABLE_DATA_DIR:-}" ]]; then
  CONFIG_CANDIDATES+=("${ANTIGRAVITY_EXECUTABLE_DATA_DIR}/config.json")
fi
CONFIG_CANDIDATES+=("${XDG_CONFIG_HOME:-${HOME}/.config}/fineleaf-antigravity/config.json")

CFG_FINELEAF_DIR=""
CFG_NODE_BIN=""
for cfg in "${CONFIG_CANDIDATES[@]}"; do
  if [[ -f "${cfg}" ]]; then
    [[ -z "${CFG_FINELEAF_DIR}" ]] && CFG_FINELEAF_DIR="$(read_json_field "${cfg}" fineleafDir)"
    [[ -z "${CFG_NODE_BIN}" ]] && CFG_NODE_BIN="$(read_json_field "${cfg}" nodeBin)"
  fi
done

FINELEAF_DIR="${FINELEAF_DIR:-${CFG_FINELEAF_DIR}}"
if [[ -z "${FINELEAF_DIR}" && -n "${ENCLOSING_ROOT}" && -f "${ENCLOSING_ROOT}/src/core/app.mjs" && -f "${ENCLOSING_ROOT}/public/app.js" ]]; then
  FINELEAF_DIR="${ENCLOSING_ROOT}"
fi
export FINELEAF_DIR

is_node24() {
  local bin="$1"
  [[ -n "${bin}" && -x "${bin}" ]] || return 1
  local major
  major="$("${bin}" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
  [[ "${major}" -ge 24 ]]
}

NODE_BIN=""
CANDIDATE_NODES=(
  "${FINELEAF_NODE_BIN:-}"
  "${CFG_NODE_BIN:-}"
)
if [[ -n "${FINELEAF_DIR}" ]]; then
  CANDIDATE_NODES+=("${FINELEAF_DIR}/.runtime/node/bin/node")
fi
if command -v node >/dev/null 2>&1; then
  CANDIDATE_NODES+=("$(command -v node)")
fi
for extra in \
  "${HOME}/.volta/bin/node" \
  "${HOME}/.fnm/current/bin/node" \
  /usr/local/bin/node \
  /opt/homebrew/bin/node; do
  CANDIDATE_NODES+=("${extra}")
done
if [[ -d "${HOME}/.nvm/versions/node" ]]; then
  while IFS= read -r nvm_node; do
    CANDIDATE_NODES+=("${nvm_node}")
  done < <(find "${HOME}/.nvm/versions/node" -maxdepth 3 -path '*/bin/node' 2>/dev/null | sort -r)
fi

for cand in "${CANDIDATE_NODES[@]}"; do
  if is_node24 "${cand}"; then
    NODE_BIN="${cand}"
    break
  fi
done

if [[ -z "${NODE_BIN}" ]]; then
  echo "[fineleaf-sidecar] ERROR: Node.js >= 24 is required (for built-in node:sqlite)." >&2
  echo "[fineleaf-sidecar] Set FINELEAF_NODE_BIN or run integrations/antigravity/scripts/setup.sh --node-bin /path/to/node." >&2
  exit 1
fi

# Auto-build (or refresh) classic IIFE bundles when esbuild is installed.
if [[ -n "${FINELEAF_DIR}" && -f "${FINELEAF_DIR}/public/app.js" && -d "${SIDECAR_DIR}/node_modules/esbuild" ]]; then
  APP_BUNDLE="${SIDECAR_DIR}/dist/app.bundle.js"
  WORKER_BUNDLE="${SIDECAR_DIR}/dist/pdf-worker.bundle.js"
  NEED_BUILD=0
  if [[ ! -f "${APP_BUNDLE}" || ! -f "${WORKER_BUNDLE}" ]]; then
    NEED_BUILD=1
  elif [[ -n "$(find "${FINELEAF_DIR}/public" "${FINELEAF_DIR}/src/core" -maxdepth 2 \( -name '*.js' -o -name '*.mjs' -o -name '*.json' \) -newer "${APP_BUNDLE}" -print -quit 2>/dev/null)" ]]; then
    NEED_BUILD=1
  fi
  if [[ "${NEED_BUILD}" -eq 1 ]]; then
    "${NODE_BIN}" "${SIDECAR_DIR}/build-bundle.mjs" --fineleaf-dir "${FINELEAF_DIR}" --out-dir "${SIDECAR_DIR}/dist"
  fi
fi

exec "${NODE_BIN}" "${SIDECAR_DIR}/server.mjs"
