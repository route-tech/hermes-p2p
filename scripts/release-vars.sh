#!/bin/sh
# Single-source release placeholder substitution & guard (D18).
#
# Checked-in files intentionally carry literal @@RELEASE_BASE_URL@@, @@IMAGE@@,
# @@VERSION@@, @@COSIGN_OIDC_ISSUER@@, and @@COSIGN_IDENTITY_REGEXP@@
# placeholders so no repository URL, release version, or container registry
# path is hard-coded in source. Tag pipelines invoke this script to render
# release artifacts into an output directory and FAIL if any placeholder
# survives anywhere in dist/.
#
# Usage:
#   scripts/release-vars.sh --release-base-url URL --image REF --version VER \
#     [--cosign-oidc-issuer URL] [--cosign-identity-regexp RE] --out-dir DIR
#   scripts/release-vars.sh --check-no-placeholders DIR
set -eu

RELEASE_BASE_URL=""
IMAGE=""
VERSION=""
COSIGN_OIDC_ISSUER=""
COSIGN_IDENTITY_REGEXP=""
OUT_DIR=""
CHECK_ONLY_DIR=""

usage() {
  printf 'Usage: %s --release-base-url URL --image REF --version VER [--cosign-oidc-issuer URL] [--cosign-identity-regexp RE] --out-dir DIR\n' "$0" >&2
  printf '       %s --check-no-placeholders DIR\n' "$0" >&2
  exit 2
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release-base-url) [ "$#" -ge 2 ] || usage; RELEASE_BASE_URL="$2"; shift 2 ;;
    --release-base-url=*) RELEASE_BASE_URL="${1#*=}"; shift ;;
    --image) [ "$#" -ge 2 ] || usage; IMAGE="$2"; shift 2 ;;
    --image=*) IMAGE="${1#*=}"; shift ;;
    --version) [ "$#" -ge 2 ] || usage; VERSION="$2"; shift 2 ;;
    --version=*) VERSION="${1#*=}"; shift ;;
    --cosign-oidc-issuer) [ "$#" -ge 2 ] || usage; COSIGN_OIDC_ISSUER="$2"; shift 2 ;;
    --cosign-oidc-issuer=*) COSIGN_OIDC_ISSUER="${1#*=}"; shift ;;
    --cosign-identity-regexp) [ "$#" -ge 2 ] || usage; COSIGN_IDENTITY_REGEXP="$2"; shift 2 ;;
    --cosign-identity-regexp=*) COSIGN_IDENTITY_REGEXP="${1#*=}"; shift ;;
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
  # Portable POSIX find + awk placeholder guard (works identically across BusyBox, dash, mawk, gawk).
  # Never uses GNU grep -I or `|| true`; fails closed on ANY scanner error or surviving @@TOKEN@@.
  scan_out=""
  scan_rc=0
  scan_out="$(find "$target" -type f \
    ! -name '*.tar.gz' ! -name '*.tgz' ! -name '*.tar.xz' ! -name '*.xz' ! -name '*.gz' \
    -exec awk '/@@[A-Z][A-Z0-9_]*@@/ { printf "%s:%d:%s\n", FILENAME, FNR, $0 }' {} + 2>&1)" || scan_rc=$?
  if [ "$scan_rc" -ne 0 ]; then
    printf 'release-vars: ERROR — placeholder scanner failed (exit %s):\n%s\n' "$scan_rc" "$scan_out" >&2
    exit 1
  fi
  if [ -n "$scan_out" ]; then
    printf 'release-vars: ERROR — unsubstituted placeholder(s) survived in %s:\n%s\n' "$target" "$scan_out" >&2
    exit 1
  fi
}

if [ -n "$CHECK_ONLY_DIR" ]; then
  check_dir "$CHECK_ONLY_DIR"
  printf 'release-vars: placeholder guard passed (%s)\n' "$CHECK_ONLY_DIR"
  exit 0
fi

if [ -z "$RELEASE_BASE_URL" ] || [ -z "$IMAGE" ] || [ -z "$VERSION" ] || [ -z "$OUT_DIR" ]; then
  usage
fi

# Strip any trailing slash from RELEASE_BASE_URL so URL assembly is canonical
RELEASE_BASE_URL="${RELEASE_BASE_URL%/}"

# Derive default Cosign keyless verification values from RELEASE_BASE_URL when omitted
if [ -z "$COSIGN_OIDC_ISSUER" ]; then
  COSIGN_OIDC_ISSUER="$(printf '%s' "$RELEASE_BASE_URL" | awk '{
    if (match($0, /^https?:\/\/[^\/]+/)) {
      print substr($0, RSTART, RLENGTH)
    }
  }')"
fi
if [ -z "$COSIGN_IDENTITY_REGEXP" ]; then
  proj_url="${RELEASE_BASE_URL%/-/releases}"
  COSIGN_IDENTITY_REGEXP="$(printf '%s' "$proj_url" | awk '{
    s = $0
    out = ""
    for (i = 1; i <= length(s); i++) {
      c = substr(s, i, 1)
      if (index(".^$*+?()[]{}|\\", c) > 0) out = out "\\" c
      else out = out c
    }
    printf "^%s//\\.gitlab-ci\\.yml@refs/tags/v.*$", out
  }')"
fi

NL='
'
CR="$(printf '\r')"

reject_placeholder_value() {
  label="$1"
  val="$2"
  case "$val" in
    *@@*)
      printf 'release-vars: ERROR — %s must not contain @@\n' "$label" >&2
      exit 2
      ;;
  esac
  case "$val" in
    *"$NL"*|*"$CR"*)
      printf 'release-vars: ERROR — %s must not contain CR or LF\n' "$label" >&2
      exit 2
      ;;
  esac
}

reject_placeholder_value "--release-base-url" "$RELEASE_BASE_URL"
reject_placeholder_value "--image" "$IMAGE"
reject_placeholder_value "--version" "$VERSION"
reject_placeholder_value "--cosign-oidc-issuer" "$COSIGN_OIDC_ISSUER"
reject_placeholder_value "--cosign-identity-regexp" "$COSIGN_IDENTITY_REGEXP"

SCRIPT_DIR="$(CDPATH='' cd -P -- "$(dirname "$0")" && pwd)"
REPO_DIR="$(CDPATH='' cd -P -- "${SCRIPT_DIR}/.." && pwd)"

mkdir -p "$OUT_DIR"

# Pure literal replacement via ENVIRON + index()/substr() (no regex/sed/&/\/| escaping hazards)
render_file() {
  rel="$1"
  src="${REPO_DIR}/${rel}"
  dst="${OUT_DIR}/${rel}"
  [ -f "$src" ] || return 0
  mkdir -p "$(dirname "$dst")"
  RV_BASE="$RELEASE_BASE_URL" \
  RV_IMG="$IMAGE" \
  RV_VER="$VERSION" \
  RV_ISSUER="$COSIGN_OIDC_ISSUER" \
  RV_IDENT="$COSIGN_IDENTITY_REGEXP" \
  awk '
    function rep_all(s, pat, val,    out, pos, plen) {
      out = ""
      plen = length(pat)
      while ((pos = index(s, pat)) > 0) {
        out = out substr(s, 1, pos - 1) val
        s = substr(s, pos + plen)
      }
      return out s
    }
    BEGIN {
      v_base = ENVIRON["RV_BASE"]
      v_img = ENVIRON["RV_IMG"]
      v_ver = ENVIRON["RV_VER"]
      v_iss = ENVIRON["RV_ISSUER"]
      v_id = ENVIRON["RV_IDENT"]
    }
    {
      line = $0
      line = rep_all(line, "@@RELEASE_BASE_URL@@", v_base)
      line = rep_all(line, "@@IMAGE@@", v_img)
      line = rep_all(line, "@@VERSION@@", v_ver)
      line = rep_all(line, "@@COSIGN_OIDC_ISSUER@@", v_iss)
      line = rep_all(line, "@@COSIGN_IDENTITY_REGEXP@@", v_id)
      print line
    }
  ' "$src" > "$dst"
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
