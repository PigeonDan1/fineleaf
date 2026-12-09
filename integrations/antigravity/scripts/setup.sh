#!/usr/bin/env bash
# Build the Antigravity classic sidecar bundles directly from this Fineleaf
# checkout (or an explicit --fineleaf-dir) and optionally write local config.
#
# Usage:
#   ./integrations/antigravity/scripts/setup.sh \
#     [--fineleaf-dir /path/to/fineleaf] \
#     [--node-bin /path/to/node] \
#     [--cli-port 3456] \
#     [--config-scope local|xdg]
set -euo pipefail

PLUGIN_ROOT="$(cd -P "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
SIDECAR_DIR="${PLUGIN_ROOT}/sidecars/fineleaf"
ENCLOSING_ROOT="$(cd -P "${PLUGIN_ROOT}/../.." 2>/dev/null && pwd -P || true)"

FINELEAF_DIR=""
NODE_BIN=""
CLI_PORT=""
CONFIG_SCOPE="local"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --fineleaf-dir) FINELEAF_DIR="$2"; shift 2 ;;
    --node-bin)     NODE_BIN="$2"; shift 2 ;;
    --cli-port)     CLI_PORT="$2"; shift 2 ;;
    --config-scope) CONFIG_SCOPE="$2"; shift 2 ;;
    -h|--help)
      sed -n '2,10p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [[ -z "${FINELEAF_DIR}" && -n "${ENCLOSING_ROOT}" && -f "${ENCLOSING_ROOT}/src/core/app.mjs" && -f "${ENCLOSING_ROOT}/public/app.js" ]]; then
  FINELEAF_DIR="${ENCLOSING_ROOT}"
fi

if [[ -z "${FINELEAF_DIR}" ]]; then
  echo "Error: Could not auto-detect Fineleaf root. Pass --fineleaf-dir <path>." >&2
  exit 1
fi

FINELEAF_DIR="$(cd -P "${FINELEAF_DIR}" && pwd -P)"
if [[ ! -f "${FINELEAF_DIR}/src/core/app.mjs" || ! -f "${FINELEAF_DIR}/public/app.js" ]]; then
  echo "Error: ${FINELEAF_DIR} does not look like a Fineleaf checkout." >&2
  exit 1
fi

is_node24() {
  local bin="$1"
  [[ -n "${bin}" && -x "${bin}" ]] || return 1
  local major
  major="$("${bin}" -p 'Number(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
  [[ "${major}" -ge 24 ]]
}

if [[ -z "${NODE_BIN}" ]]; then
  for cand in \
    "${FINELEAF_DIR}/.runtime/node/bin/node" \
    "$(command -v node 2>/dev/null || true)" \
    "${HOME}/.volta/bin/node" \
    "${HOME}/.fnm/current/bin/node" \
    /usr/local/bin/node \
    /opt/homebrew/bin/node; do
    if is_node24 "${cand}"; then
      NODE_BIN="${cand}"
      break
    fi
  done
fi

if ! is_node24 "${NODE_BIN}"; then
  echo "Error: Node.js >= 24 is required. Pass --node-bin /path/to/node." >&2
  exit 1
fi

NODE_DIR="$(dirname "${NODE_BIN}")"
NPM_BIN="${NODE_DIR}/npm"
if [[ ! -x "${NPM_BIN}" ]]; then
  NPM_BIN="$(command -v npm 2>/dev/null || true)"
fi
if [[ -z "${NPM_BIN}" ]]; then
  echo "Error: npm not found alongside ${NODE_BIN} or on PATH." >&2
  exit 1
fi

echo "[setup] Installing build-time bundler (esbuild) in ${SIDECAR_DIR}..."
(cd "${SIDECAR_DIR}" && PATH="${NODE_DIR}:${PATH}" "${NPM_BIN}" install --no-audit --no-fund)

echo "[setup] Building classic IIFE bundles from ${FINELEAF_DIR}..."
"${NODE_BIN}" "${SIDECAR_DIR}/build-bundle.mjs" \
  --fineleaf-dir "${FINELEAF_DIR}" \
  --out-dir "${SIDECAR_DIR}/dist"

if [[ "${CONFIG_SCOPE}" == "xdg" ]]; then
  CFG_DIR="${XDG_CONFIG_HOME:-${HOME}/.config}/fineleaf-antigravity"
  mkdir -p "${CFG_DIR}"
  CFG_PATH="${CFG_DIR}/config.json"
else
  CFG_PATH="${SIDECAR_DIR}/config.local.json"
fi

"${NODE_BIN}" - "${CFG_PATH}" "${FINELEAF_DIR}" "${NODE_BIN}" "${CLI_PORT}" <<'JS'
const fs = require('node:fs');
const [cfgPath, fineleafDir, nodeBin, cliPort] = process.argv.slice(2);
const out = { fineleafDir, nodeBin };
if (cliPort !== '') out.cliPort = Number(cliPort);
fs.writeFileSync(cfgPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
console.log('[setup] Wrote config:', cfgPath);
JS

echo "[setup] Done! Symlink into Antigravity plugins to enable:"
echo "  ln -s \"${PLUGIN_ROOT}\" \"\${HOME}/.gemini/config/plugins/fineleaf\""
