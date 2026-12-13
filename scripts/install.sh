#!/usr/bin/env bash
set -euo pipefail

# Standalone zero-npm installer for Safe{Labs} local CLI, skills, and MCP 2.0 server.
# Downloads verified release assets from GitHub Releases (no git clone, no npm install).
# Usage:
#   curl -fsSL https://github.com/safe-global/safe-agent-skills/releases/latest/download/install.sh | bash
#   curl -fsSL .../install.sh | bash -s -- [--target claude-desktop|claude|antigravity|codex|omp|all] [--version vX.Y.Z] [--read-only] [--mcpb]

REPO="safe-global/safe-agent-skills"
TARGET="claude-desktop"
VERSION="latest"
ALLOW_WRITES="true"
MCPB_ONLY="false"
INSTALL_DIR="${HOME}/.safe-cli"
SKILLS=(read-safe-state decode-and-explain propose-transaction register-delegate)

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      if [[ $# -lt 2 || -z "${2}" ]]; then
        echo "Error: --target requires a value." >&2
        exit 2
      fi
      TARGET="$2"
      shift 2
      ;;
    --version)
      if [[ $# -lt 2 || -z "${2}" ]]; then
        echo "Error: --version requires a value." >&2
        exit 2
      fi
      VERSION="$2"
      shift 2
      ;;
    --read-only)
      ALLOW_WRITES="false"
      shift
      ;;
    --mcpb)
      MCPB_ONLY="true"
      shift
      ;;
    -h|--help)
      echo "Usage: install.sh [--target claude-desktop|claude|antigravity|codex|omp|all] [--version vX.Y.Z] [--read-only] [--mcpb]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

if [[ "${VERSION}" == "latest" ]]; then
  BASE_URL="https://github.com/${REPO}/releases/latest/download"
else
  if [[ ! "${VERSION}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([+-][A-Za-z0-9._-]+)?$ ]]; then
    echo "Error: invalid --version '${VERSION}' (expected 'latest' or vX.Y.Z)." >&2
    exit 2
  fi
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

curl_https() {
  curl --proto '=https' --tlsv1.2 -fsSL "$@"
}

sh_quote() {
  printf "'%s'" "${1//\'/\'\\\'\'}"
}

sha256_file() {
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    echo "Error: shasum or sha256sum is required to verify release checksums." >&2
    exit 1
  fi
}

verify_asset() {
  local name="$1"
  local file="$2"
  local expected actual
  expected="$(awk -v n="${name}" '$2 == n {print $1}' "${TMP_DIR}/SHA256SUMS")"
  if [[ -z "${expected}" ]]; then
    echo "Error: ${name} not found in SHA256SUMS." >&2
    exit 1
  fi
  actual="$(sha256_file "${file}")"
  if [[ "${actual}" != "${expected}" ]]; then
    echo "Error: SHA-256 mismatch for ${name} (expected ${expected}, got ${actual})." >&2
    exit 1
  fi
}

echo "Downloading checksums from ${BASE_URL}..."
curl_https "${BASE_URL}/SHA256SUMS" -o "${TMP_DIR}/SHA256SUMS"

if [[ "${MCPB_ONLY}" == "true" ]]; then
  mkdir -p "${INSTALL_DIR}"
  MCPB_PATH="${INSTALL_DIR}/safe-cli.mcpb"
  echo "Downloading safe-cli.mcpb..."
  curl_https "${BASE_URL}/safe-cli.mcpb" -o "${TMP_DIR}/safe-cli.mcpb"
  verify_asset "safe-cli.mcpb" "${TMP_DIR}/safe-cli.mcpb"
  mv "${TMP_DIR}/safe-cli.mcpb" "${MCPB_PATH}"
  echo "Verified safe-cli.mcpb -> ${MCPB_PATH}"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    open "${MCPB_PATH}"
  else
    echo "Open ${MCPB_PATH} in Claude Desktop to install."
  fi
  exit 0
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "${NODE_BIN}" ]]; then
  echo "Error: node >= 24 is required. Install Node.js from https://nodejs.org or use --mcpb for Claude Desktop." >&2
  exit 1
fi

NODE_MAJOR="$("${NODE_BIN}" -p 'process.versions.node.split(".")[0]')"
if (( NODE_MAJOR < 24 )); then
  echo "Error: Node.js >= 24 required (found $("${NODE_BIN}" -v))." >&2
  exit 1
fi

echo "Downloading safe.mjs..."
curl_https "${BASE_URL}/safe.mjs" -o "${TMP_DIR}/safe.mjs"
verify_asset "safe.mjs" "${TMP_DIR}/safe.mjs"

mkdir -p "${INSTALL_DIR}"
BUNDLE_PATH="${INSTALL_DIR}/safe.mjs"
mv "${TMP_DIR}/safe.mjs" "${BUNDLE_PATH}"
chmod 0755 "${BUNDLE_PATH}"
INSTALLED_VERSION="$("${NODE_BIN}" "${BUNDLE_PATH}" --version)"

if [[ -d "${HOME}/.local/bin" ]]; then
  rm -f "${HOME}/.local/bin/safe"
  {
    printf '%s\n' '#!/bin/sh'
    printf 'exec %s %s "$@"\n' "$(sh_quote "${NODE_BIN}")" "$(sh_quote "${BUNDLE_PATH}")"
  } > "${HOME}/.local/bin/safe"
  chmod 0755 "${HOME}/.local/bin/safe"
fi

verify_tarball_safe() {
  local tar_path="$1"
  local entry mode
  while IFS= read -r entry; do
    if [[ "${entry}" == /* || "${entry}" == ".." || "${entry}" == ../* || "${entry}" == */../* || "${entry}" == */.. ]]; then
      echo "Error: unsafe path '${entry}' in ${tar_path}." >&2
      exit 1
    fi
  done < <(tar -tzf "${tar_path}")
  while IFS= read -r line; do
    mode="${line:0:1}"
    if [[ "${mode}" != "-" && "${mode}" != "d" ]]; then
      echo "Error: unsafe archive entry type '${mode}' in ${tar_path}." >&2
      exit 1
    fi
  done < <(tar -tvzf "${tar_path}")
}

install_skills_dir() {
  local dest_root="$1"
  mkdir -p "${dest_root}"
  local slug tar_path target_dir
  for slug in "${SKILLS[@]}"; do
    tar_path="${TMP_DIR}/${slug}.tar.gz"
    if [[ ! -f "${tar_path}" ]]; then
      curl_https "${BASE_URL}/${slug}.tar.gz" -o "${tar_path}"
      verify_asset "${slug}.tar.gz" "${tar_path}"
      verify_tarball_safe "${tar_path}"
    fi
    target_dir="${dest_root}/${slug}"
    rm -rf "${target_dir}"
    mkdir -p "${target_dir}"
    tar --no-same-owner -xzf "${tar_path}" -C "${target_dir}"
  done
}

install_claude_desktop() {
  install_skills_dir "${HOME}/.claude/skills"
  local cfg bak
  if [[ "$(uname -s)" == "Darwin" ]]; then
    cfg="${HOME}/Library/Application Support/Claude/claude_desktop_config.json"
  else
    cfg="${XDG_CONFIG_HOME:-${HOME}/.config}/Claude/claude_desktop_config.json"
  fi
  mkdir -p "$(dirname "${cfg}")"
  if [[ -f "${cfg}" ]]; then
    bak="${cfg}.bak.$(date +%Y%m%d%H%M%S)"
    cp "${cfg}" "${bak}"
    chmod 0600 "${bak}"
  fi
  SAFE_CFG="${cfg}" SAFE_NODE="${NODE_BIN}" SAFE_BUNDLE="${BUNDLE_PATH}" \
    SAFE_WRITES="${ALLOW_WRITES}" "${NODE_BIN}" -e '
const fs = require("node:fs");
const p = process.env.SAFE_CFG;
const c = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : {};
c.mcpServers ??= {};
const args = [process.env.SAFE_BUNDLE, "mcp"];
if (process.env.SAFE_WRITES === "true") args.push("--allow-writes");
c.mcpServers.safe = { command: process.env.SAFE_NODE, args };
fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n", { mode: 0o600 });
'
  chmod 0600 "${cfg}"
  echo "Configured Claude Desktop MCP server -> ${cfg}"
  echo "Restart Claude Desktop (Cmd+Q) and send: \"Start Safe onboarding\""
}

install_claude() {
  install_skills_dir "${HOME}/.claude/skills"
  echo "Installed Claude Code skills -> ${HOME}/.claude/skills/"
  if [[ "${ALLOW_WRITES}" == "true" ]]; then
    echo "Run: claude mcp add safe -- ${NODE_BIN} ${BUNDLE_PATH} mcp --allow-writes"
  else
    echo "Run: claude mcp add safe -- ${NODE_BIN} ${BUNDLE_PATH} mcp"
  fi
}

install_antigravity() {
  local plugin_dir="${HOME}/.gemini/config/plugins/safe-cli"
  mkdir -p "${plugin_dir}/rules"
  SAFE_PLUGIN="${plugin_dir}/plugin.json" SAFE_VERSION="${INSTALLED_VERSION}" "${NODE_BIN}" -e '
const fs = require("node:fs");
const doc = {
  name: "safe-cli",
  displayName: "Safe CLI",
  version: process.env.SAFE_VERSION,
  description: "Safe smart account MCP 2.0 server with interactive Safe{Labs} UI, safe:// resources, skills, and zero-leak onboarding.",
};
fs.writeFileSync(process.env.SAFE_PLUGIN, JSON.stringify(doc, null, 2) + "\n", { mode: 0o644 });
'
  SAFE_CFG="${plugin_dir}/mcp_config.json" SAFE_NODE="${NODE_BIN}" \
    SAFE_BUNDLE="${BUNDLE_PATH}" SAFE_WRITES="${ALLOW_WRITES}" "${NODE_BIN}" -e '
const fs = require("node:fs");
const args = [process.env.SAFE_BUNDLE, "mcp"];
if (process.env.SAFE_WRITES === "true") args.push("--allow-writes");
const doc = { mcpServers: { safe: { command: process.env.SAFE_NODE, args } } };
fs.writeFileSync(process.env.SAFE_CFG, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 });
'
  chmod 0600 "${plugin_dir}/mcp_config.json"
  install_skills_dir "${plugin_dir}/skills"
  echo "Installed Antigravity plugin -> ${plugin_dir}"
}

install_codex_or_omp() {
  local label="$1"
  install_skills_dir "${HOME}/.agents/skills"
  echo "Installed ${label} skills -> ${HOME}/.agents/skills/"
  if [[ "${ALLOW_WRITES}" == "true" ]]; then
    echo "Configure MCP server with command \"${NODE_BIN}\" and args [\"${BUNDLE_PATH}\", \"mcp\", \"--allow-writes\"]."
  else
    echo "Configure MCP server with command \"${NODE_BIN}\" and args [\"${BUNDLE_PATH}\", \"mcp\"]."
  fi
}

case "${TARGET}" in
  claude-desktop) install_claude_desktop ;;
  claude) install_claude ;;
  antigravity) install_antigravity ;;
  codex) install_codex_or_omp "Codex" ;;
  omp) install_codex_or_omp "omp" ;;
  all)
    install_claude_desktop
    install_antigravity
    install_codex_or_omp "Codex"
    ;;
  *)
    echo "Unsupported --target: ${TARGET}" >&2
    exit 2
    ;;
esac

echo "Installed Safe CLI ${INSTALLED_VERSION} -> ${BUNDLE_PATH}"
