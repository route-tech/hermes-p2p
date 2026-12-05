#!/bin/sh
# Build a self-contained VPS release tarball bundling GPG-verified official Node (D13, D15).
#
# Usage:
#   scripts/build-tarball.sh --version 1.0.0-rc.1 --arch amd64 --node-version 26.12.1 --out-dir dist
set -eu

VERSION=""
ARCH=""
NODE_VERSION="26.12.1"
OUT_DIR="dist"
SKIP_GPG="${HERMES_P2P_SKIP_NODE_GPG:-0}"

usage() {
  printf 'Usage: %s --version VER --arch amd64|arm64 [--node-version VER] [--out-dir DIR]\n' "$0" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version) [ "$#" -ge 2 ] || usage; VERSION="$2"; shift 2 ;;
    --arch) [ "$#" -ge 2 ] || usage; ARCH="$2"; shift 2 ;;
    --node-version) [ "$#" -ge 2 ] || usage; NODE_VERSION="$2"; shift 2 ;;
    --out-dir) [ "$#" -ge 2 ] || usage; OUT_DIR="$2"; shift 2 ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done

if [ -z "$VERSION" ] || [ -z "$ARCH" ]; then
  usage
fi
case "$ARCH" in
  amd64) NODE_ARCH="x64" ;;
  arm64) NODE_ARCH="arm64" ;;
  *) printf 'build-tarball: unsupported arch %s\n' "$ARCH" >&2; exit 2 ;;
esac

SCRIPT_DIR="$(CDPATH='' cd -P -- "$(dirname "$0")" && pwd)"
REPO_DIR="$(CDPATH='' cd -P -- "${SCRIPT_DIR}/.." && pwd)"

WORK="$(mktemp -d "${TMPDIR:-/tmp}/hermes-p2p-build.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

NODE_BASE="https://nodejs.org/dist/v${NODE_VERSION}"
NODE_TAR="node-v${NODE_VERSION}-linux-${NODE_ARCH}.tar.xz"

printf '[build-tarball] downloading Node v%s (%s) + SHASUMS256\n' "$NODE_VERSION" "$NODE_ARCH"
curl -fsSL "${NODE_BASE}/SHASUMS256.txt" -o "${WORK}/SHASUMS256.txt"
curl -fsSL "${NODE_BASE}/SHASUMS256.txt.asc" -o "${WORK}/SHASUMS256.txt.asc"
curl -fsSL "${NODE_BASE}/${NODE_TAR}" -o "${WORK}/${NODE_TAR}"

if [ "$SKIP_GPG" != "1" ]; then
  command -v gpg >/dev/null 2>&1 || { printf 'build-tarball: gpg required to verify nodejs.org SHASUMS256.txt.asc\n' >&2; exit 1; }
  gpg --batch --verify "${WORK}/SHASUMS256.txt.asc" "${WORK}/SHASUMS256.txt"
fi

want_sha="$(awk -v f="$NODE_TAR" '$2 == f { print $1; exit }' "${WORK}/SHASUMS256.txt")"
[ -n "$want_sha" ] || { printf 'build-tarball: %s missing from SHASUMS256.txt\n' "$NODE_TAR" >&2; exit 1; }
got_sha="$(sha256sum "${WORK}/${NODE_TAR}" | awk '{ print $1 }')"
[ "$got_sha" = "$want_sha" ] || { printf 'build-tarball: SHA256 mismatch for %s\n' "$NODE_TAR" >&2; exit 1; }

STAGE="${WORK}/hermes-p2p-v${VERSION}-linux-${ARCH}"
mkdir -p "${STAGE}/node/bin" "${STAGE}/src" "${STAGE}/bin" "${STAGE}/deploy/systemd" "${STAGE}/test"

tar -xJf "${WORK}/${NODE_TAR}" -C "${WORK}"
cp "${WORK}/node-v${NODE_VERSION}-linux-${NODE_ARCH}/bin/node" "${STAGE}/node/bin/node"
chmod 0755 "${STAGE}/node/bin/node"

cp "${REPO_DIR}/package.json" "${REPO_DIR}/package-lock.json" "${REPO_DIR}/LICENSE" "${REPO_DIR}/THIRD_PARTY_NOTICES" "${STAGE}/"
cp "${REPO_DIR}"/src/*.mjs "${STAGE}/src/"
cp "${REPO_DIR}/bin/hermes-p2p" "${STAGE}/bin/hermes-p2p"
chmod 0755 "${STAGE}/bin/hermes-p2p"
cp "${REPO_DIR}"/deploy/systemd/* "${STAGE}/deploy/systemd/"
cp "${REPO_DIR}/test/p2p-invite-vectors.json" "${STAGE}/test/p2p-invite-vectors.json"

(cd "$STAGE" && npm ci --omit=dev --ignore-scripts && rm -f package-lock.json)

# Verify bundled Node runs --smoke-test on native architecture
host_arch="$(uname -m)"
if { [ "$ARCH" = "amd64" ] && [ "$host_arch" = "x86_64" ]; } || { [ "$ARCH" = "arm64" ] && [ "$host_arch" = "aarch64" ]; }; then
  "${STAGE}/node/bin/node" "${STAGE}/src/server.mjs" --smoke-test
fi

mkdir -p "$OUT_DIR"
OUT_TAR="${OUT_DIR}/hermes-p2p-v${VERSION}-linux-${ARCH}.tar.gz"
tar -czf "$OUT_TAR" -C "$STAGE" .
printf '[build-tarball] wrote %s\n' "$OUT_TAR"
