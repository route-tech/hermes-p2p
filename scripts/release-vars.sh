#!/bin/sh
# Single-source release placeholder substitution & guard (D18).
#
# Checked-in files intentionally carry literal @@RELEASE_BASE_URL@@ and @@IMAGE@@
# placeholders so no repository URL or container registry path is hard-coded.
# Tag pipelines invoke this script to render release artifacts into an output
# directory and FAIL if any placeholder survives.
#
# Usage:
#   scripts/release-vars.sh --release-base-url URL --image REF --out-dir DIR
#   scripts/release-vars.sh --check-no-placeholders DIR
set -eu

RELEASE_BASE_URL=""
IMAGE=""
OUT_DIR=""
CHECK_ONLY_DIR=""

usage() {
  printf 'Usage: %s --release-base-url URL --image REF --out-dir DIR\n' "$0" >&2
  printf '       %s --check-no-placeholders DIR\n' "$0" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release-base-url) [ "$#" -ge 2 ] || usage; RELEASE_BASE_URL="$2"; shift 2 ;;
    --release-base-url=*) RELEASE_BASE_URL="${1#*=}"; shift ;;
    --image) [ "$#" -ge 2 ] || usage; IMAGE="$2"; shift 2 ;;
    --image=*) IMAGE="${1#*=}"; shift ;;
    --out-dir) [ "$#" -ge 2 ] || usage; OUT_DIR="$2"; shift 2 ;;
    --out-dir=*) OUT_DIR="${1#*=}"; shift ;;
    --check-no-placeholders) [ "$#" -ge 2 ] || usage; CHECK_ONLY_DIR="$2"; shift 2 ;;
    --check-no-placeholders=*) CHECK_ONLY_DIR="${1#*=}"; shift ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done

check_dir() {
  target="$1"
  [ -d "$target" ] || { printf 'release-vars: directory not found: %s\n' "$target" >&2; exit 1; }
  hits="$(grep -rnI -E '@@RELEASE_BASE_URL@@|@@IMAGE@@' "$target" || true)"
  if [ -n "$hits" ]; then
    printf 'release-vars: ERROR — unsubstituted placeholder(s) survived in %s:\n%s\n' "$target" "$hits" >&2
    exit 1
  fi
}

if [ -n "$CHECK_ONLY_DIR" ]; then
  check_dir "$CHECK_ONLY_DIR"
  printf 'release-vars: placeholder guard passed (%s)\n' "$CHECK_ONLY_DIR"
  exit 0
fi

if [ -z "$RELEASE_BASE_URL" ] || [ -z "$IMAGE" ] || [ -z "$OUT_DIR" ]; then
  usage
fi

case "$RELEASE_BASE_URL" in
  *@@*) printf 'release-vars: ERROR — --release-base-url must not contain @@\n' >&2; exit 2 ;;
esac
case "$IMAGE" in
  *@@*) printf 'release-vars: ERROR — --image must not contain @@\n' >&2; exit 2 ;;
esac

SCRIPT_DIR="$(CDPATH='' cd -P -- "$(dirname "$0")" && pwd)"
REPO_DIR="$(CDPATH='' cd -P -- "${SCRIPT_DIR}/.." && pwd)"

mkdir -p "$OUT_DIR"

render_file() {
  rel="$1"
  src="${REPO_DIR}/${rel}"
  dst="${OUT_DIR}/${rel}"
  [ -f "$src" ] || return 0
  mkdir -p "$(dirname "$dst")"
  sed \
    -e "s|@@RELEASE_BASE_URL@@|${RELEASE_BASE_URL}|g" \
    -e "s|@@IMAGE@@|${IMAGE}|g" \
    "$src" > "$dst"
  if [ -x "$src" ]; then
    chmod 0755 "$dst"
  fi
}

render_file "install.sh"
render_file "deploy/docker/compose.p2p.yml"
render_file "README.md"
for doc in "${REPO_DIR}"/docs/*.md; do
  [ -f "$doc" ] || continue
  render_file "docs/$(basename "$doc")"
done

check_dir "$OUT_DIR"
printf 'release-vars: rendered and verified artifacts in %s\n' "$OUT_DIR"
