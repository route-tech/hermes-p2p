#!/bin/sh
# Standalone installer for hermes-p2p (Docker and VPS/systemd modes).
# POSIX sh only — zero bashisms, zero jq/python dependencies.
#
# Release-time placeholders (D18): substituted by scripts/release-vars.sh on tags.
set -eu

RELEASE_BASE_URL="${HERMES_P2P_RELEASE_BASE_URL:-@@RELEASE_BASE_URL@@}"
DEFAULT_IMAGE="${HERMES_P2P_IMAGE:-@@IMAGE@@}"
DEFAULT_VERSION="1.0.0-rc.1"

MODE=""
INSTANCE="default"
VERSION="$DEFAULT_VERSION"
IMAGE="$DEFAULT_IMAGE"
CONTAINER=""
TICKETER_NETWORK="none"
GATEWAY_USER=""
HERMES_HOME_ARG=""
HERMES_BIN_ARG=""
GATEWAY_SCOPE=""
GATEWAY_UNIT=""
ALLOW_ROOT_GATEWAY=0
PREFIX=""
ROOT_DIR=""
TARBALL_PATH=""
SHA256SUMS_PATH=""
BOOTSTRAP=""
DRY_RUN=0
ASSUME_YES=0
ACTION="install"
PURGE_STATE=0
CONFIRM_INSTANCE=""
NODE_BIN_ARG=""

log() { printf '[hermes-p2p] %s\n' "$*" >&2; }
warn() { printf '[hermes-p2p] WARN: %s\n' "$*" >&2; }
die() { printf '[hermes-p2p] ERROR: %s\n' "$*" >&2; exit 1; }
usage_err() { printf '[hermes-p2p] USAGE ERROR: %s\n' "$*" >&2; exit 2; }

print_help() {
  cat <<'EOF'
Usage: install.sh [options]

Modes & selection:
  --mode docker|systemd          Install mode (auto-detected if omitted)
  --instance NAME                Instance name (default: default; [a-z0-9][a-z0-9-]{0,31})
  --version VER                  Release version (default: 1.0.0-rc.1)
  --bootstrap LIST               Optional comma-separated DHT bootstrap nodes
  --dry-run                      Print planned actions without changing the host
  --yes                          Non-interactive mode (refuses ambiguous multi-candidate setups)

Docker options:
  --container NAME               Target Hermes container name or ID
  --image REF                    hermes-p2p image reference (with @sha256:... recommended)
  --ticketer-network none|container
                                 Ticketer network mode (default: none; container = escape hatch)
  --prefix DIR                   Install prefix override

VPS / systemd options:
  --gateway-user USER            User running the Hermes gateway
  --hermes-home DIR              HERMES_HOME directory of the gateway
  --hermes-bin PATH              Absolute path to the hermes CLI binary
  --gateway-scope system|user|manual
  --gateway-unit UNIT            Existing systemd unit name (if any)
  --allow-root-gateway           Override default refusal of a root-owned Hermes gateway (I2 void)
  --tarball PATH                 Local release tarball (skips download; still verifies SHA256 + smoke)
  --sha256sums PATH              Local SHA256SUMS file
  --root DIR                     Fake root prefix (testing)

Lifecycle actions:
  --upgrade                      Upgrade existing installation (preserves previous release)
  --uninstall                    Remove services/containers (keeps state unless --purge-state)
  --purge-state                  With --uninstall: delete P2P state (requires --confirm-instance NAME or TTY prompt)
  --confirm-instance NAME        Explicitly confirm instance name for --purge-state
EOF
}

validate_instance() {
  case "$1" in
    ''|-*|*[!a-z0-9-]*) usage_err "invalid instance name '$1' (expected lowercase [a-z0-9][a-z0-9-]{0,31})" ;;
  esac
  if [ "${#1}" -gt 32 ]; then
    usage_err "instance name '$1' exceeds 32 characters"
  fi
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      -h|--help) print_help; exit 0 ;;
      --mode) [ "$#" -ge 2 ] || usage_err "--mode requires a value"; MODE="$2"; shift 2 ;;
      --mode=*) MODE="${1#*=}"; shift ;;
      --instance|-i) [ "$#" -ge 2 ] || usage_err "--instance requires a value"; INSTANCE="$2"; shift 2 ;;
      --instance=*) INSTANCE="${1#*=}"; shift ;;
      --version) [ "$#" -ge 2 ] || usage_err "--version requires a value"; VERSION="$2"; shift 2 ;;
      --version=*) VERSION="${1#*=}"; shift ;;
      --image) [ "$#" -ge 2 ] || usage_err "--image requires a value"; IMAGE="$2"; shift 2 ;;
      --image=*) IMAGE="${1#*=}"; shift ;;
      --container) [ "$#" -ge 2 ] || usage_err "--container requires a value"; CONTAINER="$2"; shift 2 ;;
      --container=*) CONTAINER="${1#*=}"; shift ;;
      --ticketer-network) [ "$#" -ge 2 ] || usage_err "--ticketer-network requires a value"; TICKETER_NETWORK="$2"; shift 2 ;;
      --ticketer-network=*) TICKETER_NETWORK="${1#*=}"; shift ;;
      --gateway-user) [ "$#" -ge 2 ] || usage_err "--gateway-user requires a value"; GATEWAY_USER="$2"; shift 2 ;;
      --gateway-user=*) GATEWAY_USER="${1#*=}"; shift ;;
      --hermes-home) [ "$#" -ge 2 ] || usage_err "--hermes-home requires a value"; HERMES_HOME_ARG="$2"; shift 2 ;;
      --hermes-home=*) HERMES_HOME_ARG="${1#*=}"; shift ;;
      --hermes-bin) [ "$#" -ge 2 ] || usage_err "--hermes-bin requires a value"; HERMES_BIN_ARG="$2"; shift 2 ;;
      --hermes-bin=*) HERMES_BIN_ARG="${1#*=}"; shift ;;
      --gateway-scope) [ "$#" -ge 2 ] || usage_err "--gateway-scope requires a value"; GATEWAY_SCOPE="$2"; shift 2 ;;
      --gateway-scope=*) GATEWAY_SCOPE="${1#*=}"; shift ;;
      --gateway-unit) [ "$#" -ge 2 ] || usage_err "--gateway-unit requires a value"; GATEWAY_UNIT="$2"; shift 2 ;;
      --gateway-unit=*) GATEWAY_UNIT="${1#*=}"; shift ;;
      --allow-root-gateway) ALLOW_ROOT_GATEWAY=1; shift ;;
      --prefix) [ "$#" -ge 2 ] || usage_err "--prefix requires a value"; PREFIX="$2"; shift 2 ;;
      --prefix=*) PREFIX="${1#*=}"; shift ;;
      --root) [ "$#" -ge 2 ] || usage_err "--root requires a value"; ROOT_DIR="$2"; shift 2 ;;
      --root=*) ROOT_DIR="${1#*=}"; shift ;;
      --tarball) [ "$#" -ge 2 ] || usage_err "--tarball requires a value"; TARBALL_PATH="$2"; shift 2 ;;
      --tarball=*) TARBALL_PATH="${1#*=}"; shift ;;
      --sha256sums) [ "$#" -ge 2 ] || usage_err "--sha256sums requires a value"; SHA256SUMS_PATH="$2"; shift 2 ;;
      --sha256sums=*) SHA256SUMS_PATH="${1#*=}"; shift ;;
      --bootstrap) [ "$#" -ge 2 ] || usage_err "--bootstrap requires a value"; BOOTSTRAP="$2"; shift 2 ;;
      --bootstrap=*) BOOTSTRAP="${1#*=}"; shift ;;
      --node-bin) [ "$#" -ge 2 ] || usage_err "--node-bin requires a value"; NODE_BIN_ARG="$2"; shift 2 ;;
      --node-bin=*) NODE_BIN_ARG="${1#*=}"; shift ;;
      --dry-run) DRY_RUN=1; shift ;;
      --yes|-y) ASSUME_YES=1; shift ;;
      --upgrade) ACTION="upgrade"; shift ;;
      --uninstall) ACTION="uninstall"; shift ;;
      --purge-state) PURGE_STATE=1; shift ;;
      --confirm-instance) [ "$#" -ge 2 ] || usage_err "--confirm-instance requires a value"; CONFIRM_INSTANCE="$2"; shift 2 ;;
      --confirm-instance=*) CONFIRM_INSTANCE="${1#*=}"; shift ;;
      *) usage_err "unknown option: $1" ;;
    esac
  done

  validate_instance "$INSTANCE"
  case "$TICKETER_NETWORK" in
    none|container) ;;
    *) usage_err "--ticketer-network must be 'none' or 'container'" ;;
  esac
  if [ -n "$MODE" ]; then
    case "$MODE" in
      docker|systemd) ;;
      *) usage_err "--mode must be 'docker' or 'systemd'" ;;
    esac
  fi
}

# Portable non-blocking candidate selection (never reads piped stdin; uses /dev/tty only when interactive).
select_candidate() {
  cand_list="$1"
  kind_label="$2"
  count="$(printf '%s\n' "$cand_list" | sed '/^$/d' | wc -l | tr -d ' ')"
  if [ "$count" -eq 0 ]; then
    die "no ${kind_label} candidates found; specify explicitly via CLI flags"
  fi
  if [ "$count" -eq 1 ]; then
    printf '%s\n' "$cand_list" | sed '/^$/d' | head -n 1
    return 0
  fi
  if [ "$ASSUME_YES" -eq 1 ] || [ ! -t 0 ] || [ ! -r /dev/tty ]; then
    printf '[hermes-p2p] ERROR: multiple %s candidates found (refusing to guess in non-interactive/--yes mode):\n' "$kind_label" >&2
    printf '%s\n' "$cand_list" | sed '/^$/d' | nl -w2 -s'. ' >&2
    exit 2
  fi
  printf 'Multiple %s candidates found:\n' "$kind_label" >/dev/tty
  printf '%s\n' "$cand_list" | sed '/^$/d' | nl -w2 -s'. ' >/dev/tty
  printf 'Select candidate number (1-%s): ' "$count" >/dev/tty
  IFS= read -r choice </dev/tty || die "selection aborted"
  case "$choice" in
    ''|*[!0-9]*) die "invalid selection: $choice" ;;
  esac
  if [ "$choice" -lt 1 ] || [ "$choice" -gt "$count" ]; then
    die "selection out of range: $choice"
  fi
  printf '%s\n' "$cand_list" | sed '/^$/d' | sed -n "${choice}p"
}

is_effective_root() {
  if [ -n "${HERMES_P2P_TEST_EUID:-}" ]; then
    [ "$HERMES_P2P_TEST_EUID" = "0" ]
  else
    [ "$(id -u)" -eq 0 ]
  fi
}

detect_mode() {
  if [ -n "$MODE" ]; then
    return 0
  fi
  if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
    cands="$(docker_find_hermes_containers || true)"
    if [ -n "$cands" ]; then
      MODE="docker"
      log "Auto-detected mode: docker"
      return 0
    fi
  fi
  if [ -d "${ROOT_DIR}/run/systemd/system" ]; then
    MODE="systemd"
    log "Auto-detected mode: systemd"
    return 0
  fi
  die "could not auto-detect mode (no running Hermes Docker container and no systemd PID 1); pass --mode docker or --mode systemd"
}

# ============================================================================
# DOCKER MODE (D7, D8, D9)
# ============================================================================

docker_find_hermes_containers() {
  # List running/existing non-hermes-p2p containers whose image or name matches hermes.
  docker ps -a --format '{{.Names}}|{{.Image}}|{{.Labels}}' 2>/dev/null \
    | awk -F'|' '
      $3 !~ /com\.hermes-p2p\.managed=true/ && (tolower($2) ~ /hermes/ || tolower($1) ~ /hermes/) {
        print $1
      }
    '
}

docker_paths_init() {
  if [ -n "$PREFIX" ]; then
    DOCKER_BASE="${ROOT_DIR}${PREFIX}/docker"
    SHIM_DIR="${ROOT_DIR}${PREFIX}/bin"
  elif is_effective_root; then
    DOCKER_BASE="${ROOT_DIR}/opt/hermes-p2p/docker"
    SHIM_DIR="${ROOT_DIR}/usr/local/bin"
  else
    DOCKER_BASE="${ROOT_DIR}${HOME}/.config/hermes-p2p/docker"
    SHIM_DIR="${ROOT_DIR}${HOME}/.local/bin"
  fi
  PROJECT_DIR="${DOCKER_BASE}/${INSTANCE}"
  SHIM_PATH="${SHIM_DIR}/hermes-p2p"
  PROJECT_NAME="hermes-p2p-${INSTANCE}"
}

# Inspect ONLY selected fields of the target Hermes container — NEVER dump full env (D9).
docker_inspect_target() {
  target="$1"
  TARGET_ID="$(docker inspect --format '{{.Id}}' "$target" 2>/dev/null)" || die "could not inspect Docker container '$target'"
  case "$TARGET_ID" in
    [0-9a-fA-F]*) ;;
    *) die "unexpected container ID from docker inspect: '$TARGET_ID'" ;;
  esac
  if [ "${#TARGET_ID}" -ne 64 ]; then
    die "expected 64-hex container ID for '$target', got '${TARGET_ID}'"
  fi

  TARGET_NAME="$(docker inspect --format '{{.Name}}' "$target" | sed 's|^/||')"
  TARGET_IMAGE_REF="$(docker inspect --format '{{.Config.Image}}' "$target")"
  TARGET_IMAGE_ID="$(docker inspect --format '{{.Image}}' "$target")"

  # Pin user's Hermes image strictly by @sha256:... digest (D7).
  HERMES_IMAGE_DIGEST="$(docker image inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$TARGET_IMAGE_ID" 2>/dev/null || true)"
  if [ -z "$HERMES_IMAGE_DIGEST" ]; then
    case "$TARGET_IMAGE_REF" in
      *@sha256:*) HERMES_IMAGE_DIGEST="$TARGET_IMAGE_REF" ;;
      *)
        # Fall back to immutable image ID sha256:... (still pinned by digest, never floating tag)
        HERMES_IMAGE_DIGEST="$TARGET_IMAGE_ID"
        ;;
    esac
  fi
  case "$HERMES_IMAGE_DIGEST" in
    *sha256:[0-9a-fA-F]*) ;;
    *) die "could not resolve pinned sha256 digest for Hermes image '$TARGET_IMAGE_REF'" ;;
  esac

  TARGET_NET_MODE="$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$target")"
  if [ "$TARGET_NET_MODE" = "host" ]; then
    P2P_NET_MODE="host"
  else
    # Pinned by container ID, never by name (D7, D9)
    P2P_NET_MODE="container:${TARGET_ID}"
  fi

  # Extract ONLY HERMES_HOME from env (never print or log .Config.Env!)
  if [ -n "$HERMES_HOME_ARG" ]; then
    HERMES_HOME_CTR="$HERMES_HOME_ARG"
  else
    HERMES_HOME_CTR="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$target" \
      | sed -n 's/^HERMES_HOME=//p' | head -n 1)"
  fi

  # Parse mounts: Type|Name|Source|Destination|RW
  MOUNTS_RAW="$(docker inspect --format '{{range .Mounts}}{{.Type}}|{{.Name}}|{{.Source}}|{{.Destination}}|{{.RW}}{{println}}{{end}}' "$target")"

  MOUNT_LINE=""
  if [ -n "$HERMES_HOME_CTR" ]; then
    MOUNT_LINE="$(printf '%s\n' "$MOUNTS_RAW" | awk -F'|' -v dst="$HERMES_HOME_CTR" '$4 == dst { print; exit }')"
  fi
  if [ -z "$MOUNT_LINE" ]; then
    # Fallback: pick the first writable volume/bind mount if HERMES_HOME wasn't explicitly set
    MOUNT_LINE="$(printf '%s\n' "$MOUNTS_RAW" | awk -F'|' '($1 == "volume" || $1 == "bind") && $5 == "true" && $4 != "/var/run/docker.sock" { print; exit }')"
    if [ -n "$MOUNT_LINE" ] && [ -z "$HERMES_HOME_CTR" ]; then
      HERMES_HOME_CTR="$(printf '%s\n' "$MOUNT_LINE" | awk -F'|' '{ print $4 }')"
    fi
  fi
  [ -n "$MOUNT_LINE" ] || die "could not identify the Hermes home mount on container '$TARGET_NAME'; pass --hermes-home DIR"

  HERMES_MOUNT_TYPE="$(printf '%s\n' "$MOUNT_LINE" | awk -F'|' '{ print $1 }')"
  HERMES_MOUNT_NAME="$(printf '%s\n' "$MOUNT_LINE" | awk -F'|' '{ print $2 }')"
  HERMES_MOUNT_SOURCE="$(printf '%s\n' "$MOUNT_LINE" | awk -F'|' '{ print $3 }')"
  if [ "$HERMES_MOUNT_TYPE" = "volume" ]; then
    HERMES_HOME_MOUNT="$HERMES_MOUNT_NAME"
  else
    HERMES_HOME_MOUNT="$HERMES_MOUNT_SOURCE"
  fi
  [ -n "$HERMES_HOME_MOUNT" ] || die "resolved empty Hermes home mount source for '$TARGET_NAME'"

  # Detect REAL gateway UID:GID (D9: never trust .Config.User, since stock entrypoint drops privileges).
  # Verify with a constrained one-shot check in the pinned Hermes image (network none, read-only home mount).
  DETECTED_UID_GID="$(docker run --rm --network none --cap-drop ALL --security-opt no-new-privileges:true \
    --entrypoint /bin/sh \
    -v "${HERMES_HOME_MOUNT}:${HERMES_HOME_CTR}:ro" \
    "$HERMES_IMAGE_DIGEST" \
    -c '
      home="$1"
      if [ -f "$home/gateway.sock.path" ]; then
        ptr="$(cat "$home/gateway.sock.path" 2>/dev/null || true)"
        case "$ptr" in
          ""|"$home"|"$home"/*) ;;
          *) printf "SOCK_PTR_OUTSIDE=%s\n" "$ptr" ;;
        esac
      fi
      if [ -d "$home" ]; then
        ug="$(stat -c "%u:%g" "$home" 2>/dev/null || true)"
        case "$ug" in
          0:*) ;;
          [0-9]*:[0-9]*) printf "UID_GID=%s\n" "$ug"; exit 0 ;;
        esac
      fi
      u="$(id -u hermes 2>/dev/null || true)"
      g="$(id -g hermes 2>/dev/null || true)"
      if [ -n "$u" ] && [ -n "$g" ] && [ "$u" != "0" ]; then
        printf "UID_GID=%s:%s\n" "$u" "$g"
      else
        printf "UID_GID=10000:10000\n"
      fi
    ' -- "$HERMES_HOME_CTR" 2>/dev/null || true)"

  SOCK_PTR_OUTSIDE="$(printf '%s\n' "$DETECTED_UID_GID" | sed -n 's/^SOCK_PTR_OUTSIDE=//p' | head -n 1)"
  if [ -n "$SOCK_PTR_OUTSIDE" ]; then
    warn "gateway.sock.path points outside ${HERMES_HOME_CTR} (${SOCK_PTR_OUTSIDE}); ticketer cannot reach a host/tmp fallback socket. Move Hermes home to a shorter path on a Linux filesystem supporting Unix sockets (never broaden mounts)."
  fi

  UG_PAIR="$(printf '%s\n' "$DETECTED_UID_GID" | sed -n 's/^UID_GID=//p' | head -n 1)"
  if [ -z "$UG_PAIR" ]; then
    UG_PAIR="10000:10000"
  fi
  GATEWAY_UID="${UG_PAIR%%:*}"
  GATEWAY_GID="${UG_PAIR#*:}"
  case "$GATEWAY_UID" in ''|0|*[!0-9]*) die "detected invalid/root gateway UID '${GATEWAY_UID}'" ;; esac
  case "$GATEWAY_GID" in ''|0|*[!0-9]*) die "detected invalid/root gateway GID '${GATEWAY_GID}'" ;; esac

  if [ "$TICKETER_NETWORK" = "container" ]; then
    if [ "$P2P_NET_MODE" = "host" ]; then
      TICKETER_NET_YAML="host"
    else
      TICKETER_NET_YAML="container:${TARGET_ID}"
    fi
  else
    TICKETER_NET_YAML="none"
  fi
}

docker_write_project() {
  mkdir -p "$PROJECT_DIR"
  chmod 0755 "$PROJECT_DIR"

  if [ "$HERMES_MOUNT_TYPE" = "volume" ]; then
    TICKETER_HOME_VOL_LINE="      - hermes_home:${HERMES_HOME_CTR}"
    EXTRA_VOL_DECL="$(cat <<EOF
  hermes_home:
    external: true
    name: "${HERMES_HOME_MOUNT}"
EOF
)"
  else
    TICKETER_HOME_VOL_LINE="      - ${HERMES_HOME_MOUNT}:${HERMES_HOME_CTR}"
    EXTRA_VOL_DECL=""
  fi

  cat > "${PROJECT_DIR}/docker-compose.yml" <<EOF
# Auto-generated by hermes-p2p install.sh (separate Compose project: ${PROJECT_NAME}).
# Never merge this into your Hermes Compose project.
name: ${PROJECT_NAME}

services:
  hermes-p2p-init:
    image: "${IMAGE}"
    restart: "no"
    user: "0:0"
    network_mode: none
    read_only: true
    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - FOWNER
      - DAC_OVERRIDE
    security_opt:
      - no-new-privileges:true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=8m
    environment:
      PATH: /usr/local/bin:/usr/bin:/bin
      HOME: /tmp
      NODE_PATH: ""
      HERMES_P2P_STATE: /p2p-state
      HERMES_P2P_IPC_DIR: /run/hermes-p2p
      HERMES_P2P_RELAY_DIR: /relay
      HERMES_P2P_UID: "${GATEWAY_UID}"
      HERMES_P2P_GID: "${GATEWAY_GID}"
    entrypoint: ["/usr/local/bin/node", "/opt/hermes-p2p/src/init-docker.mjs"]
    volumes:
      - p2p_state:/p2p-state
      - p2p_ipc:/run/hermes-p2p
      - p2p_relay:/relay
    labels:
      com.hermes-p2p.managed: "true"
      com.hermes-p2p.instance: "${INSTANCE}"
      com.hermes-p2p.role: "init"

  hermes-p2p-ticketer:
    image: "${HERMES_IMAGE_DIGEST}"
    restart: unless-stopped
    depends_on:
      hermes-p2p-init:
        condition: service_completed_successfully
    user: "${GATEWAY_UID}:${GATEWAY_GID}"
    network_mode: "${TICKETER_NET_YAML}"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=8m
    environment:
      PATH: /opt/hermes/bin:/opt/hermes/.venv/bin:/usr/local/bin:/usr/bin:/bin
      HOME: "${HERMES_HOME_CTR}"
      HERMES_HOME: "${HERMES_HOME_CTR}"
      HERMES_P2P_TICKET_SOCK: /run/hermes-p2p/tickets.sock
    entrypoint:
      - /usr/local/bin/node
      - /opt/hermes-p2p-relay/ticket-relay.mjs
      - --socket
      - /run/hermes-p2p/tickets.sock
      - --socket-mode
      - "0600"
      - --hermes-bin
      - /opt/hermes/bin/hermes
    volumes:
${TICKETER_HOME_VOL_LINE}
      - p2p_relay:/opt/hermes-p2p-relay:ro
      - p2p_ipc:/run/hermes-p2p
    labels:
      com.hermes-p2p.managed: "true"
      com.hermes-p2p.instance: "${INSTANCE}"
      com.hermes-p2p.role: "ticketer"

  hermes-p2p:
    image: "${IMAGE}"
    restart: unless-stopped
    depends_on:
      hermes-p2p-init:
        condition: service_completed_successfully
    user: "${GATEWAY_UID}:${GATEWAY_GID}"
    network_mode: "${P2P_NET_MODE}"
    read_only: true
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    tmpfs:
      - /tmp:rw,noexec,nosuid,size=16m
    environment:
      PATH: /usr/local/bin:/usr/bin:/bin
      HOME: /tmp
      NODE_PATH: ""
      HERMES_P2P_CONTAINER: "1"
      HERMES_P2P_STATE: /p2p-state
      HERMES_P2P_TICKET_SOCK: /run/hermes-p2p/tickets.sock
      HERMES_P2P_BOOTSTRAP: "${BOOTSTRAP}"
    entrypoint:
      - /usr/local/bin/node
      - /opt/hermes-p2p/src/server.mjs
      - --state
      - /p2p-state
    volumes:
      - p2p_state:/p2p-state
      - p2p_ipc:/run/hermes-p2p:ro
    labels:
      com.hermes-p2p.managed: "true"
      com.hermes-p2p.instance: "${INSTANCE}"
      com.hermes-p2p.role: "keyholder"

volumes:
  p2p_state:
    name: "hermes-p2p-${INSTANCE}-state"
  p2p_ipc:
    name: "hermes-p2p-${INSTANCE}-ipc"
  p2p_relay:
    name: "hermes-p2p-${INSTANCE}-relay"
${EXTRA_VOL_DECL}
EOF

  cat > "${PROJECT_DIR}/instance.env" <<EOF
INSTANCE=${INSTANCE}
MODE=docker
PROJECT_NAME=${PROJECT_NAME}
PROJECT_DIR=${PROJECT_DIR}
P2P_IMAGE=${IMAGE}
TARGET_CONTAINER_NAME=${TARGET_NAME}
TARGET_CONTAINER_ID=${TARGET_ID}
HERMES_IMAGE_DIGEST=${HERMES_IMAGE_DIGEST}
HERMES_HOME=${HERMES_HOME_CTR}
HERMES_MOUNT_TYPE=${HERMES_MOUNT_TYPE}
HERMES_HOME_MOUNT=${HERMES_HOME_MOUNT}
NETWORK_MODE=${TARGET_NET_MODE}
P2P_NETWORK_MODE=${P2P_NET_MODE}
TICKETER_NETWORK=${TICKETER_NETWORK}
GATEWAY_UID=${GATEWAY_UID}
GATEWAY_GID=${GATEWAY_GID}
HERMES_P2P_BOOTSTRAP=${BOOTSTRAP}
STATE_VOLUME=hermes-p2p-${INSTANCE}-state
IPC_VOLUME=hermes-p2p-${INSTANCE}-ipc
RELAY_VOLUME=hermes-p2p-${INSTANCE}-relay
EOF
  chmod 0644 "${PROJECT_DIR}/docker-compose.yml" "${PROJECT_DIR}/instance.env"
}

docker_write_host_shim() {
  mkdir -p "$SHIM_DIR"
  cat > "$SHIM_PATH" <<'SHIM_EOF'
#!/bin/sh
# Host shim for Docker-mode hermes-p2p installations (D7, D9, D12).
# Dispatches host-side lifecycle commands on the host (label-filtered to package
# resources only) and key-holder commands into the key-holder container (or a
# one-shot container against the state volume when stopped).
set -eu

DOCKER_BASE="__DOCKER_BASE__"
INSTANCE="default"

# Extract --instance / -i if present while preserving full argv for forwarding.
scan_instance() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --instance|-i)
        if [ "$#" -ge 2 ]; then INSTANCE="$2"; shift 2; continue; fi
        ;;
      --instance=*)
        INSTANCE="${1#*=}"; shift; continue
        ;;
    esac
    shift
  done
}

find_subcmd() {
  skip_next=0
  for a in "$@"; do
    if [ "$skip_next" -eq 1 ]; then skip_next=0; continue; fi
    case "$a" in
      --instance|-i|--state|--config-dir|--label|--ttl|--bootstrap|--name-hint|--wait|--timeout|--version|--image|--confirm-instance)
        skip_next=1 ;;
      -*) ;;
      *) printf '%s\n' "$a"; return 0 ;;
    esac
  done
  printf '%s\n' ""
}

scan_instance "$@"
case "$INSTANCE" in
  ''|-*|*[!a-z0-9-]*) printf 'hermes-p2p: invalid instance name %s\n' "$INSTANCE" >&2; exit 2 ;;
esac

PROJECT_DIR="${DOCKER_BASE}/${INSTANCE}"
META_FILE="${PROJECT_DIR}/instance.env"
COMPOSE_FILE="${PROJECT_DIR}/docker-compose.yml"

load_meta() {
  [ -f "$META_FILE" ] || { printf 'hermes-p2p: instance %s not configured (%s missing)\n' "$INSTANCE" "$META_FILE" >&2; exit 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|\#*) continue ;; esac
    k="${line%%=*}"
    v="${line#*=}"
    case "$k" in
      PROJECT_NAME|P2P_IMAGE|TARGET_CONTAINER_NAME|TARGET_CONTAINER_ID|HERMES_IMAGE_DIGEST|HERMES_HOME|HERMES_MOUNT_TYPE|HERMES_HOME_MOUNT|NETWORK_MODE|P2P_NETWORK_MODE|TICKETER_NETWORK|GATEWAY_UID|GATEWAY_GID|HERMES_P2P_BOOTSTRAP|STATE_VOLUME|IPC_VOLUME|RELAY_VOLUME)
        eval "${k}=\"\$v\""
        ;;
    esac
  done < "$META_FILE"
}

find_role_container() {
  role="$1"
  docker ps -a \
    --filter "label=com.hermes-p2p.managed=true" \
    --filter "label=com.hermes-p2p.instance=${INSTANCE}" \
    --filter "label=com.hermes-p2p.role=${role}" \
    --format '{{.ID}}|{{.State}}' | head -n 1
}

run_in_keyholder() {
  kh="$(find_role_container keyholder || true)"
  kh_id="${kh%%|*}"
  kh_state="${kh#*|}"
  if [ -n "$kh_id" ] && [ "$kh_state" = "running" ]; then
    exec docker exec -i "$kh_id" /usr/local/bin/node /opt/hermes-p2p/src/cli.mjs --state /p2p-state "$@"
  fi
  exec docker run --rm -i \
    --network none \
    --read-only \
    --cap-drop ALL \
    --security-opt no-new-privileges:true \
    --tmpfs /tmp:rw,noexec,nosuid,size=8m \
    --user "${GATEWAY_UID}:${GATEWAY_GID}" \
    -e PATH=/usr/local/bin:/usr/bin:/bin \
    -e HOME=/tmp \
    -e HERMES_P2P_CONTAINER=1 \
    -e HERMES_P2P_STATE=/p2p-state \
    -v "${STATE_VOLUME}:/p2p-state" \
    --entrypoint /usr/local/bin/node \
    "$P2P_IMAGE" \
    /opt/hermes-p2p/src/cli.mjs --state /p2p-state "$@"
}

SUBCMD="$(find_subcmd "$@")"

case "$SUBCMD" in
  ''|-h|--help|version)
    load_meta
    run_in_keyholder "$@"
    ;;
  key|invite|invite-revoke|pair|unpair|list|status|probe)
    load_meta
    run_in_keyholder "$@"
    ;;
  doctor)
    load_meta
    # Host checks (stale ID pin + container states) followed by key-holder checks
    host_fail=0
    if [ "$NETWORK_MODE" != "host" ]; then
      live_id="$(docker inspect --format '{{.Id}}' "$TARGET_CONTAINER_NAME" 2>/dev/null || true)"
      if [ -n "$live_id" ] && [ "$live_id" != "$TARGET_CONTAINER_ID" ]; then
        printf '[host] FAIL  p2p.install  Hermes container %s recreated (%s != %s); run: hermes-p2p --instance %s reconcile\n' \
          "$TARGET_CONTAINER_NAME" "$(printf '%s' "$TARGET_CONTAINER_ID" | cut -c1-12)" "$(printf '%s' "$live_id" | cut -c1-12)" "$INSTANCE" >&2
        host_fail=1
      fi
    fi
    set +e
    run_in_keyholder "$@" --keyholder-only
    kh_rc=$?
    set -e
    if [ "$host_fail" -ne 0 ] || [ "$kh_rc" -ne 0 ]; then exit 1; fi
    exit 0
    ;;
  start)
    load_meta
    exec docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" up -d
    ;;
  stop)
    load_meta
    exec docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" stop
    ;;
  reconcile)
    load_meta
    new_id="$(docker inspect --format '{{.Id}}' "$TARGET_CONTAINER_NAME" 2>/dev/null)" || {
      printf 'hermes-p2p reconcile: target container %s not found\n' "$TARGET_CONTAINER_NAME" >&2
      exit 1
    }
    if [ "${#new_id}" -ne 64 ]; then
      printf 'hermes-p2p reconcile: invalid container ID %s\n' "$new_id" >&2
      exit 1
    fi
    old_id="$TARGET_CONTAINER_ID"
    if [ "$NETWORK_MODE" != "host" ] && [ "$new_id" != "$old_id" ]; then
      tmp_c="${COMPOSE_FILE}.tmp.$$"
      sed "s|container:${old_id}|container:${new_id}|g" "$COMPOSE_FILE" > "$tmp_c"
      mv "$tmp_c" "$COMPOSE_FILE"
      tmp_m="${META_FILE}.tmp.$$"
      sed \
        -e "s|^TARGET_CONTAINER_ID=.*|TARGET_CONTAINER_ID=${new_id}|" \
        -e "s|^P2P_NETWORK_MODE=.*|P2P_NETWORK_MODE=container:${new_id}|" \
        "$META_FILE" > "$tmp_m"
      mv "$tmp_m" "$META_FILE"
      printf 'hermes-p2p reconcile: updated container pin %s -> %s\n' "$(printf '%s' "$old_id" | cut -c1-12)" "$(printf '%s' "$new_id" | cut -c1-12)"
    fi
    docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" up -d --force-recreate hermes-p2p-init hermes-p2p-ticketer hermes-p2p
    ;;
  upgrade)
    load_meta
    new_img="$P2P_IMAGE"
    shift_next=0
    for a in "$@"; do
      if [ "$shift_next" -eq 1 ]; then new_img="$a"; shift_next=0; continue; fi
      case "$a" in
        --image) shift_next=1 ;;
        --image=*) new_img="${a#*=}" ;;
      esac
    done
    if [ "$new_img" != "$P2P_IMAGE" ]; then
      tmp_c="${COMPOSE_FILE}.tmp.$$"
      sed "s|image: \"${P2P_IMAGE}\"|image: \"${new_img}\"|g" "$COMPOSE_FILE" > "$tmp_c"
      mv "$tmp_c" "$COMPOSE_FILE"
      tmp_m="${META_FILE}.tmp.$$"
      sed "s|^P2P_IMAGE=.*|P2P_IMAGE=${new_img}|" "$META_FILE" > "$tmp_m"
      mv "$tmp_m" "$META_FILE"
    fi
    old_relay_ver="$(docker run --rm --network none -v "${RELAY_VOLUME}:/relay:ro" --entrypoint /bin/cat "$new_img" /relay/.relay-version 2>/dev/null || true)"
    docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" run --rm --no-deps hermes-p2p-init
    new_relay_ver="$(docker run --rm --network none -v "${RELAY_VOLUME}:/relay:ro" --entrypoint /bin/cat "$new_img" /relay/.relay-version 2>/dev/null || true)"
    if [ "$old_relay_ver" != "$new_relay_ver" ]; then
      printf 'hermes-p2p upgrade: relay version changed — recreating ticketer and key holder\n'
      docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" up -d --force-recreate hermes-p2p-ticketer hermes-p2p
    else
      docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" up -d --force-recreate hermes-p2p
    fi
    ;;
  backup)
    load_meta
    archive=""
    for a in "$@"; do
      case "$a" in backup|--instance|-i|--json|-*) ;; *) archive="$a" ;; esac
    done
    [ -n "$archive" ] || { printf 'usage: hermes-p2p backup <file.tar>\n' >&2; exit 2; }
    arch_dir="$(cd "$(dirname "$archive")" && pwd)"
    arch_base="$(basename "$archive")"
    # D12: quiesce package key-holder container before archiving state
    docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" stop hermes-p2p >/dev/null 2>&1 || true
    rc=0
    docker run --rm \
      --network none \
      --cap-drop ALL \
      --security-opt no-new-privileges:true \
      --user "${GATEWAY_UID}:${GATEWAY_GID}" \
      -v "${STATE_VOLUME}:/p2p-state" \
      -v "${arch_dir}:/backup-out" \
      --entrypoint /usr/local/bin/node \
      "$P2P_IMAGE" \
      /opt/hermes-p2p/src/cli.mjs --state /p2p-state backup "/backup-out/${arch_base}" || rc=$?
    docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" start hermes-p2p >/dev/null 2>&1 || true
    exit "$rc"
    ;;
  restore)
    load_meta
    archive=""
    force_flag=""
    for a in "$@"; do
      case "$a" in
        --force) force_flag="--force" ;;
        restore|--instance|-i|--json|-*) ;;
        *) archive="$a" ;;
      esac
    done
    [ -n "$archive" ] || { printf 'usage: hermes-p2p restore <file.tar> [--force]\n' >&2; exit 2; }
    arch_dir="$(cd "$(dirname "$archive")" && pwd)"
    arch_base="$(basename "$archive")"
    docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" stop hermes-p2p >/dev/null 2>&1 || true
    rc=0
    # shellcheck disable=SC2086
    docker run --rm \
      --network none \
      --cap-drop ALL \
      --security-opt no-new-privileges:true \
      --user "${GATEWAY_UID}:${GATEWAY_GID}" \
      -v "${STATE_VOLUME}:/p2p-state" \
      -v "${arch_dir}:/backup-in:ro" \
      --entrypoint /usr/local/bin/node \
      "$P2P_IMAGE" \
      /opt/hermes-p2p/src/cli.mjs --state /p2p-state restore "/backup-in/${arch_base}" $force_flag || rc=$?
    docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" start hermes-p2p >/dev/null 2>&1 || true
    exit "$rc"
    ;;
  uninstall)
    load_meta
    purge=0
    confirm=""
    skip_n=0
    for a in "$@"; do
      if [ "$skip_n" -eq 1 ]; then confirm="$a"; skip_n=0; continue; fi
      case "$a" in
        --purge-state) purge=1 ;;
        --confirm-instance) skip_n=1 ;;
        --confirm-instance=*) confirm="${a#*=}" ;;
      esac
    done
    docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" down --remove-orphans
    docker volume rm "$IPC_VOLUME" "$RELAY_VOLUME" >/dev/null 2>&1 || true
    if [ "$purge" -eq 1 ]; then
      if [ "$confirm" != "$INSTANCE" ]; then
        if [ -t 0 ] && [ -r /dev/tty ]; then
          printf 'Type instance name (%s) to confirm deleting P2P state volume %s: ' "$INSTANCE" "$STATE_VOLUME" >/dev/tty
          IFS= read -r typed </dev/tty || exit 1
          [ "$typed" = "$INSTANCE" ] || { printf 'confirmation mismatch; state volume preserved\n' >&2; exit 1; }
        else
          printf 'hermes-p2p uninstall --purge-state requires --confirm-instance %s\n' "$INSTANCE" >&2
          exit 2
        fi
      fi
      docker volume rm "$STATE_VOLUME" >/dev/null 2>&1 || true
      rm -rf "$PROJECT_DIR"
      printf 'hermes-p2p uninstall: removed project %s and purged state volume %s\n' "$PROJECT_NAME" "$STATE_VOLUME"
    else
      printf 'hermes-p2p uninstall: removed containers for %s (state volume %s preserved)\n' "$PROJECT_NAME" "$STATE_VOLUME"
    fi
    ;;
  *)
    load_meta
    run_in_keyholder "$@"
    ;;
esac
SHIM_EOF

  tmp_shim="${SHIM_PATH}.tmp.$$"
  sed "s|__DOCKER_BASE__|${DOCKER_BASE}|g" "$SHIM_PATH" > "$tmp_shim"
  mv "$tmp_shim" "$SHIM_PATH"
  chmod 0755 "$SHIM_PATH"
}

run_docker_install() {
  command -v docker >/dev/null 2>&1 || die "docker CLI not found in PATH"
  docker_paths_init

  if [ "$ACTION" = "uninstall" ]; then
    [ -x "$SHIM_PATH" ] || die "host shim $SHIM_PATH not found"
    if [ "$PURGE_STATE" -eq 1 ]; then
      exec "$SHIM_PATH" --instance "$INSTANCE" uninstall --purge-state --confirm-instance "$CONFIRM_INSTANCE"
    else
      exec "$SHIM_PATH" --instance "$INSTANCE" uninstall
    fi
  fi

  if [ -z "$CONTAINER" ]; then
    cands="$(docker_find_hermes_containers)"
    CONTAINER="$(select_candidate "$cands" "Hermes Docker container")"
  fi

  docker_inspect_target "$CONTAINER"

  log "Docker target: container=${TARGET_NAME} (${TARGET_ID}) net=${P2P_NET_MODE} uid=${GATEWAY_UID}:${GATEWAY_GID}"
  log "Hermes home mount: type=${HERMES_MOUNT_TYPE} src=${HERMES_HOME_MOUNT} dst=${HERMES_HOME_CTR}"
  log "Compose project: ${PROJECT_NAME} in ${PROJECT_DIR}"

  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] would write ${PROJECT_DIR}/docker-compose.yml, ${PROJECT_DIR}/instance.env, and ${SHIM_PATH}"
    log "[dry-run] would initialize volumes, generate server.seed (one-shot), and start ${PROJECT_NAME}"
    return 0
  fi

  docker_write_project
  docker_write_host_shim

  # Initialize volumes & publish ticket-relay.mjs via one-shot init container
  docker compose -p "$PROJECT_NAME" -f "${PROJECT_DIR}/docker-compose.yml" run --rm --no-deps hermes-p2p-init

  # Create server.seed once via isolated one-shot run (never starts Hermes; never overwrites existing seed)
  PUBKEY="$(docker compose -p "$PROJECT_NAME" -f "${PROJECT_DIR}/docker-compose.yml" run --rm --no-deps \
    --network none \
    --entrypoint /usr/local/bin/node \
    hermes-p2p \
    /opt/hermes-p2p/src/cli.mjs --state /p2p-state key)"
  log "Server P2P public key: ${PUBKEY}"

  # Start the isolated compose project
  docker compose -p "$PROJECT_NAME" -f "${PROJECT_DIR}/docker-compose.yml" up -d
  log "Installed Docker stack (${PROJECT_NAME}) and host shim (${SHIM_PATH})."
  log "Next: create an invite code with: ${SHIM_PATH} --instance ${INSTANCE} invite"
}

# ============================================================================
# VPS / SYSTEMD MODE (D10, D11, D12)
# ============================================================================

check_elf_deps() {
  if [ "${HERMES_P2P_SKIP_ELF_CHECK:-0}" = "1" ]; then
    return 0
  fi
  if ! command -v ldd >/dev/null 2>&1; then
    die "ldd not found; cannot verify glibc >= 2.33"
  fi
  ldd_out="$(ldd --version 2>&1 || true)"
  case "$ldd_out" in
    *musl*)
      die "musl/Alpine Linux is unsupported (udx-native requires glibc >= 2.33)"
      ;;
  esac
  glibc_ver="$(printf '%s\n' "$ldd_out" | head -n 1 | grep -Eo '[0-9]+\.[0-9]+' | tail -n 1 || true)"
  if [ -n "$glibc_ver" ]; then
    g_maj="${glibc_ver%%.*}"
    g_min="${glibc_ver#*.}"
    if [ "$g_maj" -lt 2 ] || { [ "$g_maj" -eq 2 ] && [ "$g_min" -lt 33 ]; }; then
      die "glibc ${glibc_ver} is too old (requires glibc >= 2.33 for sodium-native; e.g. Debian 12+ or Ubuntu 22.04+)"
    fi
  fi

  # Verify libstdc++ CXXABI_1.3.13 and libatomic.so.1 (measured ELF deps of bundled Node + addons)
  libstdcxx=""
  libatomic=""
  if command -v ldconfig >/dev/null 2>&1; then
    libstdcxx="$(ldconfig -p 2>/dev/null | awk '/libstdc\+\+\.so\.6 / { print $NF; exit }' || true)"
    libatomic="$(ldconfig -p 2>/dev/null | awk '/libatomic\.so\.1 / { print $NF; exit }' || true)"
  fi
  if [ -n "$libstdcxx" ] && [ -r "$libstdcxx" ]; then
    if ! grep -qa 'CXXABI_1\.3\.13' "$libstdcxx" 2>/dev/null; then
      die "libstdc++ (${libstdcxx}) lacks CXXABI_1.3.13 (upgrade OS to Debian 12+ or Ubuntu 22.04+)"
    fi
  fi
  if [ -z "$libatomic" ]; then
    for cand in /usr/lib/*/libatomic.so.1 /lib/*/libatomic.so.1 /usr/lib64/libatomic.so.1; do
      if [ -e "$cand" ]; then
        libatomic="$cand"
        break
      fi
    done
  fi
  if [ -z "$libatomic" ]; then
    die "libatomic.so.1 not found (install libatomic1)"
  fi
}

systemd_preflight() {
  is_effective_root || die "VPS/systemd installation requires root privileges (run with sudo)"
  [ -d "${ROOT_DIR}/run/systemd/system" ] || die "systemd PID 1 is required (${ROOT_DIR}/run/systemd/system not found)"

  raw_arch="${HERMES_P2P_TEST_ARCH:-$(uname -m)}"
  case "$raw_arch" in
    x86_64|amd64) ARCH="amd64" ;;
    aarch64|arm64) ARCH="arm64" ;;
    *) die "unsupported architecture '${raw_arch}' (supported: amd64, arm64)" ;;
  esac

  if [ -n "${HERMES_P2P_FLOCK_BIN:-}" ]; then
    FLOCK_BIN="$HERMES_P2P_FLOCK_BIN"
  elif [ -x "/usr/bin/flock" ]; then
    FLOCK_BIN="/usr/bin/flock"
  else
    FLOCK_BIN="$(command -v flock 2>/dev/null || true)"
  fi
  if [ -z "$FLOCK_BIN" ] || [ ! -x "$FLOCK_BIN" ]; then
    die "required dependency /usr/bin/flock (util-linux) not found"
  fi

  if [ -n "${HERMES_P2P_RUNUSER_BIN:-}" ]; then
    RUNUSER_BIN="$HERMES_P2P_RUNUSER_BIN"
  elif [ -x "/usr/sbin/runuser" ]; then
    RUNUSER_BIN="/usr/sbin/runuser"
  else
    RUNUSER_BIN="$(command -v runuser 2>/dev/null || true)"
  fi
  if [ -z "$RUNUSER_BIN" ] || [ ! -x "$RUNUSER_BIN" ]; then
    die "required dependency runuser (util-linux) not found"
  fi

  check_elf_deps
}

systemd_paths_init() {
  OPT_BASE="${ROOT_DIR}${PREFIX:-/opt/hermes-p2p}"
  VAR_BASE="${ROOT_DIR}/var/lib/hermes-p2p"
  STATE_DIR="${VAR_BASE}/${INSTANCE}"
  ETC_DIR="${ROOT_DIR}/etc/hermes-p2p"
  ENV_FILE="${ETC_DIR}/${INSTANCE}.env"
  UNIT_DIR="${ROOT_DIR}/etc/systemd/system"
  TMPFILES_DIR="${ROOT_DIR}/etc/tmpfiles.d"
  BIN_LINK="${ROOT_DIR}/usr/local/bin/hermes-p2p"
  KH_USER="hermes-p2p-${INSTANCE}"
  IPC_GROUP="hermes-p2p-ipc-${INSTANCE}"
  PROC_ROOT="${HERMES_P2P_PROC_DIR:-/proc}"
}

maybe_chown() {
  # Under fake-root non-root tests, skip real chown when kernel UID is non-zero.
  if [ "$(id -u)" -eq 0 ]; then
    chown "$1" "$2"
  fi
}

parse_unit_env_val() {
  unit_file="$1"
  var_name="$2"
  grep -E "^Environment=" "$unit_file" 2>/dev/null \
    | sed 's/^Environment=//' \
    | tr ' ' '\n' \
    | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//" \
    | sed -n "s/^${var_name}=//p" \
    | head -n 1
}

parse_unit_exec_bin() {
  unit_file="$1"
  grep -E "^ExecStart=" "$unit_file" 2>/dev/null \
    | head -n 1 \
    | sed 's/^ExecStart=//; s/^-//' \
    | awk '{ print $1 }'
}

systemd_discover_candidates() {
  # Emits lines: scope|user|hermes_home|hermes_bin|unit
  # 1. System units: /etc/systemd/system/hermes-gateway*.service
  for uf in "${ROOT_DIR}"/etc/systemd/system/hermes-gateway*.service; do
    [ -f "$uf" ] || continue
    uname_unit="$(basename "$uf")"
    u_user="$(systemctl show "$uname_unit" -p User --value 2>/dev/null || true)"
    if [ -z "$u_user" ]; then
      u_user="$(sed -n 's/^User=//p' "$uf" | head -n 1)"
    fi
    [ -n "$u_user" ] || u_user="root"
    u_home="$(parse_unit_env_val "$uf" "HERMES_HOME")"
    u_bin="$(parse_unit_exec_bin "$uf")"
    if [ -z "$u_home" ]; then
      pw_home="$(getent passwd "$u_user" 2>/dev/null | cut -d: -f6 || true)"
      [ -n "$pw_home" ] && u_home="${pw_home}/.hermes"
    fi
    [ -n "$u_bin" ] || u_bin="/usr/local/bin/hermes"
    printf 'system|%s|%s|%s|%s\n' "$u_user" "$u_home" "$u_bin" "$uname_unit"
  done

  # 2. User units: /home/*/.config/systemd/user/hermes-gateway*.service ($SUDO_USER first)
  user_homes_order=""
  if [ -n "${SUDO_USER:-}" ] && [ -d "${ROOT_DIR}/home/${SUDO_USER}" ]; then
    user_homes_order="${ROOT_DIR}/home/${SUDO_USER}"
  fi
  for hd in "${ROOT_DIR}"/home/*; do
    [ -d "$hd" ] || continue
    if [ "$hd" != "${ROOT_DIR}/home/${SUDO_USER:-}" ]; then
      user_homes_order="${user_homes_order}
${hd}"
    fi
  done
  printf '%s\n' "$user_homes_order" | while IFS= read -r hd; do
    [ -n "$hd" ] || continue
    u_name="$(basename "$hd")"
    for uf in "${hd}"/.config/systemd/user/hermes-gateway*.service; do
      [ -f "$uf" ] || continue
      uname_unit="$(basename "$uf")"
      u_home="$(parse_unit_env_val "$uf" "HERMES_HOME")"
      [ -n "$u_home" ] || u_home="/home/${u_name}/.hermes"
      u_bin="$(parse_unit_exec_bin "$uf")"
      [ -n "$u_bin" ] || u_bin="/home/${u_name}/.local/bin/hermes"
      printf 'user|%s|%s|%s|%s\n' "$u_name" "$u_home" "$u_bin" "$uname_unit"
    done
  done

  # 3. Running `gateway run` processes (read ONLY HERMES_HOME from /proc/<pid>/environ; never print environ!)
  for pdir in "${PROC_ROOT}"/[0-9]*; do
    [ -r "${pdir}/cmdline" ] || continue
    cmd_flat="$(tr '\0' ' ' < "${pdir}/cmdline" 2>/dev/null || true)"
    case "$cmd_flat" in
      *hermes*gateway*run*)
        p_bin="$(printf '%s\n' "$cmd_flat" | awk '{ print $1 }')"
        p_uid="$(awk '/^Uid:/ { print $2; exit }' "${pdir}/status" 2>/dev/null || true)"
        p_user=""
        if [ -n "$p_uid" ]; then
          p_user="$(getent passwd "$p_uid" 2>/dev/null | cut -d: -f1 || true)"
        fi
        [ -n "$p_user" ] || continue
        p_home=""
        if [ -r "${pdir}/environ" ]; then
          p_home="$(tr '\0' '\n' < "${pdir}/environ" 2>/dev/null | sed -n 's/^HERMES_HOME=//p' | head -n 1 || true)"
        fi
        if [ -z "$p_home" ]; then
          pw_h="$(getent passwd "$p_user" 2>/dev/null | cut -d: -f6 || true)"
          [ -n "$pw_h" ] && p_home="${pw_h}/.hermes"
        fi
        printf 'manual|%s|%s|%s|\n' "$p_user" "$p_home" "$p_bin"
        ;;
    esac
  done
}

systemd_resolve_gateway() {
  if [ -n "$GATEWAY_USER" ] && [ -n "$HERMES_HOME_ARG" ] && [ -n "$HERMES_BIN_ARG" ]; then
    GW_SCOPE="${GATEWAY_SCOPE:-manual}"
    GW_USER="$GATEWAY_USER"
    HERMES_HOME_VAL="$HERMES_HOME_ARG"
    HERMES_BIN_VAL="$HERMES_BIN_ARG"
    GW_UNIT="$GATEWAY_UNIT"
  else
    raw_cands="$(systemd_discover_candidates | awk '!seen[$0]++')"
    picked="$(select_candidate "$raw_cands" "Hermes gateway")"
    GW_SCOPE="$(printf '%s\n' "$picked" | cut -d'|' -f1)"
    GW_USER="$(printf '%s\n' "$picked" | cut -d'|' -f2)"
    HERMES_HOME_VAL="$(printf '%s\n' "$picked" | cut -d'|' -f3)"
    HERMES_BIN_VAL="$(printf '%s\n' "$picked" | cut -d'|' -f4)"
    GW_UNIT="$(printf '%s\n' "$picked" | cut -d'|' -f5)"
    [ -n "$GATEWAY_USER" ] && GW_USER="$GATEWAY_USER"
    [ -n "$HERMES_HOME_ARG" ] && HERMES_HOME_VAL="$HERMES_HOME_ARG"
    [ -n "$HERMES_BIN_ARG" ] && HERMES_BIN_VAL="$HERMES_BIN_ARG"
    [ -n "$GATEWAY_SCOPE" ] && GW_SCOPE="$GATEWAY_SCOPE"
    [ -n "$GATEWAY_UNIT" ] && GW_UNIT="$GATEWAY_UNIT"
  fi

  [ -n "$GW_USER" ] || die "could not determine gateway user; pass --gateway-user USER"
  [ -n "$HERMES_HOME_VAL" ] || die "could not determine HERMES_HOME; pass --hermes-home DIR"
  [ -n "$HERMES_BIN_VAL" ] || die "could not determine hermes binary; pass --hermes-bin PATH"

  # D10: Root gateway -> FAIL unless --allow-root-gateway is explicitly set!
  gw_uid="$(getent passwd "$GW_USER" 2>/dev/null | cut -d: -f3 || true)"
  if [ "$GW_USER" = "root" ] || [ "$gw_uid" = "0" ]; then
    if [ "$ALLOW_ROOT_GATEWAY" -ne 1 ]; then
      die "Hermes gateway runs as root; refusing install (pass --allow-root-gateway to override — key-holder isolation I2 will be void)"
    fi
    warn "RUNNING WITH ROOT GATEWAY (--allow-root-gateway): key-holder isolation (I2) is VOID!"
  fi

  GW_HOME="$(getent passwd "$GW_USER" 2>/dev/null | cut -d: -f6 || true)"
  [ -n "$GW_HOME" ] || GW_HOME="$(dirname "$HERMES_HOME_VAL")"

  if [ "$GW_SCOPE" = "user" ] && command -v loginctl >/dev/null 2>&1; then
    linger_val="$(loginctl show-user "$GW_USER" -p Linger --value 2>/dev/null || true)"
    if [ -n "$linger_val" ] && [ "$linger_val" != "yes" ]; then
      warn "systemd linger is disabled for --user gateway '${GW_USER}' (Linger=${linger_val}); enable with: loginctl enable-linger ${GW_USER}"
    fi
  fi
}

systemd_check_gateway_capability() {
  # D11: NEVER run gateway-user-writable executables as root — always runuser + env -i.
  probe_json="$("$RUNUSER_BIN" -u "$GW_USER" -- env -i \
    HOME="$GW_HOME" \
    HERMES_HOME="$HERMES_HOME_VAL" \
    PATH="/usr/local/bin:/usr/bin:/bin" \
    "$HERMES_BIN_VAL" gateway tickets --probe --json 2>/dev/null || true)"
  if ! printf '%s' "$probe_json" | grep -Eq '"protocol"[[:space:]]*:[[:space:]]*1'; then
    die "Hermes binary (${HERMES_BIN_VAL}) failed 'gateway tickets --probe' protocol 1 check as user '${GW_USER}'"
  fi

  # Separate bounded Unix-socket connectivity check as gateway user (non-fatal if gateway is down)
  # shellcheck disable=SC2016
  sock_ok="$("$RUNUSER_BIN" -u "$GW_USER" -- env -i \
    HOME="$GW_HOME" \
    HERMES_HOME="$HERMES_HOME_VAL" \
    PATH="/usr/local/bin:/usr/bin:/bin" \
    sh -c '
      h="$HERMES_HOME"
      if [ -S "$h/gateway.sock" ]; then echo OK; exit 0; fi
      if [ -f "$h/gateway.sock.path" ]; then
        ptr="$(cat "$h/gateway.sock.path" 2>/dev/null || true)"
        if [ -n "$ptr" ] && [ -S "$ptr" ]; then echo OK; exit 0; fi
      fi
      echo DOWN
    ' 2>/dev/null || echo DOWN)"
  if [ "$sock_ok" != "OK" ]; then
    warn "Hermes gateway control socket is not active yet; install will complete with tickets: error (start gateway and run: hermes-p2p doctor)"
  fi
}

systemd_stage_and_activate_release() {
  dl_tmp="$(mktemp -d "${TMPDIR:-/tmp}/hermes-p2p-dl.XXXXXX")"
  trap 'rm -rf "$dl_tmp"' EXIT

  tar_name="hermes-p2p-v${VERSION}-linux-${ARCH}.tar.gz"
  if [ -n "$TARBALL_PATH" ]; then
    tb_file="$TARBALL_PATH"
    tb_base="$(basename "$tb_file")"
    sums_file="$SHA256SUMS_PATH"
    [ -n "$sums_file" ] || sums_file="$(dirname "$tb_file")/SHA256SUMS"
  else
    command -v curl >/dev/null 2>&1 || die "curl not found (or pass --tarball and --sha256sums)"
    tb_file="${dl_tmp}/${tar_name}"
    tb_base="$tar_name"
    sums_file="${dl_tmp}/SHA256SUMS"
    log "Downloading ${tar_name} and SHA256SUMS from ${RELEASE_BASE_URL}/v${VERSION}/"
    curl -fsSL "${RELEASE_BASE_URL}/v${VERSION}/${tar_name}" -o "$tb_file" || die "failed to download ${tar_name}"
    curl -fsSL "${RELEASE_BASE_URL}/v${VERSION}/SHA256SUMS" -o "$sums_file" || die "failed to download SHA256SUMS"
  fi

  [ -f "$tb_file" ] || die "tarball not found: ${tb_file}"
  [ -f "$sums_file" ] || die "SHA256SUMS file not found: ${sums_file}"

  # Verify SHA256 BEFORE unpacking anything (D11)
  want_sha="$(awk -v f="$tb_base" '$2 == f || $2 == "*"f { print $1; exit }' "$sums_file")"
  [ -n "$want_sha" ] || die "no checksum entry for ${tb_base} in ${sums_file}"
  got_sha="$(sha256sum "$tb_file" | awk '{ print $1 }')"
  if [ "$got_sha" != "$want_sha" ]; then
    die "SHA256 checksum mismatch for ${tb_base} (expected ${want_sha}, got ${got_sha})"
  fi
  log "SHA256 verified (${tb_base})"

  mkdir -p "${OPT_BASE}/releases"
  staging_dir="${OPT_BASE}/releases/${VERSION}.staging.$$"
  mkdir -p "$staging_dir"
  if ! tar -xzf "$tb_file" -C "$staging_dir"; then
    rm -rf "$staging_dir"
    die "failed to extract ${tb_file}"
  fi

  # Handle either top-level files or single top-level directory inside tarball
  if [ ! -f "${staging_dir}/src/server.mjs" ]; then
    sub_match="$(find "$staging_dir" -mindepth 2 -maxdepth 2 -name src -type d | head -n 1 || true)"
    if [ -n "$sub_match" ]; then
      inner="$(dirname "$sub_match")"
      mv "$inner" "${staging_dir}.inner"
      rm -rf "$staging_dir"
      mv "${staging_dir}.inner" "$staging_dir"
    fi
  fi
  [ -f "${staging_dir}/src/server.mjs" ] || { rm -rf "$staging_dir"; die "release archive missing src/server.mjs"; }

  # Locate bundled Node binary (or explicit --node-bin override for tests)
  if [ -n "$NODE_BIN_ARG" ]; then
    STAGED_NODE="$NODE_BIN_ARG"
  elif [ -x "${staging_dir}/node/bin/node" ]; then
    STAGED_NODE="${staging_dir}/node/bin/node"
  else
    rm -rf "$staging_dir"
    die "release archive missing bundled node/bin/node"
  fi

  # Mandatory --smoke-test gate BEFORE switching `current` symlink (D11)!
  if ! "$STAGED_NODE" "${staging_dir}/src/server.mjs" --smoke-test >&2; then
    rm -rf "$staging_dir"
    die "bundled --smoke-test FAILED for release ${VERSION}; previous release left untouched"
  fi
  log "Smoke-test gate passed for release ${VERSION}"

  final_rel="${OPT_BASE}/releases/${VERSION}"
  if [ -d "$final_rel" ]; then
    rm -rf "${final_rel}.old.$$"
    mv "$final_rel" "${final_rel}.old.$$"
    mv "$staging_dir" "$final_rel"
    rm -rf "${final_rel}.old.$$"
  else
    mv "$staging_dir" "$final_rel"
  fi

  # Preserve previous release target for rollback (D11)
  if [ -L "${OPT_BASE}/current" ]; then
    prev_target="$(readlink "${OPT_BASE}/current")"
    if [ "$prev_target" != "$final_rel" ]; then
      ln -sfn "$prev_target" "${OPT_BASE}/previous"
    fi
  fi

  # Atomically switch `current` symlink
  tmp_link="${OPT_BASE}/.current.tmp.$$"
  ln -s "$final_rel" "$tmp_link"
  mv -Tf "$tmp_link" "${OPT_BASE}/current"

  mkdir -p "$(dirname "$BIN_LINK")"
  ln -sfn "${OPT_BASE}/current/bin/hermes-p2p" "$BIN_LINK"

  rm -rf "$dl_tmp"
  trap - EXIT
}

systemd_provision_instance() {
  # D10: Per-instance key-holder user & per-instance IPC group.
  # NEVER add $GW_USER to $IPC_GROUP!
  if ! getent group "$IPC_GROUP" >/dev/null 2>&1; then
    groupadd --system "$IPC_GROUP"
  fi
  if ! getent passwd "$KH_USER" >/dev/null 2>&1; then
    useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$KH_USER"
  fi

  # State directories: /var/lib/hermes-p2p (0711 root) and /var/lib/hermes-p2p/<inst> (0700 keyholder)
  mkdir -p "$VAR_BASE"
  chmod 0711 "$VAR_BASE"
  maybe_chown "root:root" "$VAR_BASE"

  mkdir -p "$STATE_DIR"
  chmod 0700 "$STATE_DIR"
  maybe_chown "${KH_USER}:${KH_USER}" "$STATE_DIR"

  # Root-owned instance config (D5: used by root runuser re-exec; contains NO secrets)
  mkdir -p "$ETC_DIR"
  chmod 0755 "$ETC_DIR"
  maybe_chown "root:root" "$ETC_DIR"
  cat > "$ENV_FILE" <<EOF
INSTANCE=${INSTANCE}
MODE=systemd
KEYHOLDER_USER=${KH_USER}
IPC_GROUP=${IPC_GROUP}
STATE_DIR=/var/lib/hermes-p2p/${INSTANCE}
IPC_DIR=/run/hermes-p2p/${INSTANCE}
GATEWAY_USER=${GW_USER}
GATEWAY_SCOPE=${GW_SCOPE}
GATEWAY_UNIT=${GW_UNIT}
ALLOW_ROOT_GATEWAY=${ALLOW_ROOT_GATEWAY}
HERMES_HOME=${HERMES_HOME_VAL}
HERMES_BIN=${HERMES_BIN_VAL}
HERMES_P2P_BOOTSTRAP=${BOOTSTRAP}
EOF
  chmod 0644 "$ENV_FILE"
  maybe_chown "root:root" "$ENV_FILE"

  # Tmpfiles rule for setgid 2750 IPC dir (D10)
  mkdir -p "$TMPFILES_DIR"
  cat > "${TMPFILES_DIR}/hermes-p2p-${INSTANCE}.conf" <<EOF
d /run/hermes-p2p 0755 root root -
d /run/hermes-p2p/${INSTANCE} 2750 ${GW_USER} ${IPC_GROUP} -
EOF
  chmod 0644 "${TMPFILES_DIR}/hermes-p2p-${INSTANCE}.conf"

  # Install base systemd template units from active release
  mkdir -p "$UNIT_DIR"
  cp "${OPT_BASE}/current/deploy/systemd/hermes-p2p@.service" "${UNIT_DIR}/hermes-p2p@.service"
  cp "${OPT_BASE}/current/deploy/systemd/hermes-p2p-ticketer@.service" "${UNIT_DIR}/hermes-p2p-ticketer@.service"
  chmod 0644 "${UNIT_DIR}/hermes-p2p@.service" "${UNIT_DIR}/hermes-p2p-ticketer@.service"

  # Per-instance drop-in for key-holder: InaccessiblePaths=<HERMES_HOME> (D10)
  kh_dropin_dir="${UNIT_DIR}/hermes-p2p@${INSTANCE}.service.d"
  mkdir -p "$kh_dropin_dir"
  cat > "${kh_dropin_dir}/override.conf" <<EOF
[Service]
InaccessiblePaths=${HERMES_HOME_VAL}
EOF
  chmod 0644 "${kh_dropin_dir}/override.conf"

  # Per-instance drop-in for ticketer: User=<gwuser>, ExecStartPre=+install 2750, clean env (D10)
  tk_dropin_dir="${UNIT_DIR}/hermes-p2p-ticketer@${INSTANCE}.service.d"
  mkdir -p "$tk_dropin_dir"
  tk_net_override=""
  if [ "$TICKETER_NETWORK" = "container" ]; then
    tk_net_override="RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6"
  fi
  cat > "${tk_dropin_dir}/override.conf" <<EOF
[Service]
User=${GW_USER}
ExecStartPre=+/usr/bin/install -d -m 2750 -o ${GW_USER} -g ${IPC_GROUP} /run/hermes-p2p/%i
Environment=HERMES_HOME=${HERMES_HOME_VAL}
Environment=HOME=${GW_HOME}
Environment=HERMES_BIN=${HERMES_BIN_VAL}
Environment=PATH=/usr/local/bin:/usr/bin:/bin
${tk_net_override}
EOF
  chmod 0644 "${tk_dropin_dir}/override.conf"

  if command -v systemd-tmpfiles >/dev/null 2>&1; then
    systemd-tmpfiles --create "${TMPFILES_DIR}/hermes-p2p-${INSTANCE}.conf" || true
  fi
  systemctl daemon-reload

  # Generate server.seed once as the key-holder user (never overwrites existing seed!)
  if [ -n "$NODE_BIN_ARG" ]; then
    key_node="$NODE_BIN_ARG"
  else
    key_node="${OPT_BASE}/current/node/bin/node"
  fi
  PUBKEY="$("$RUNUSER_BIN" -u "$KH_USER" -- env -i \
    PATH="/usr/local/bin:/usr/bin:/bin" \
    HOME="/tmp" \
    "$key_node" "${OPT_BASE}/current/src/cli.mjs" --state "$STATE_DIR" key)"
  log "Server P2P public key: ${PUBKEY}"

  systemctl enable --now "hermes-p2p-ticketer@${INSTANCE}.service" "hermes-p2p@${INSTANCE}.service"
  log "Installed systemd services for instance '${INSTANCE}'."
  log "Next: create an invite code with: hermes-p2p --instance ${INSTANCE} invite"
}

systemd_uninstall() {
  systemctl disable --now "hermes-p2p@${INSTANCE}.service" "hermes-p2p-ticketer@${INSTANCE}.service" >/dev/null 2>&1 || true
  rm -rf "${UNIT_DIR}/hermes-p2p@${INSTANCE}.service.d" "${UNIT_DIR}/hermes-p2p-ticketer@${INSTANCE}.service.d"
  rm -f "${TMPFILES_DIR}/hermes-p2p-${INSTANCE}.conf" "$ENV_FILE"
  systemctl daemon-reload >/dev/null 2>&1 || true

  if [ "$PURGE_STATE" -eq 1 ]; then
    if [ "$CONFIRM_INSTANCE" != "$INSTANCE" ]; then
      if [ -t 0 ] && [ -r /dev/tty ]; then
        printf 'Type instance name (%s) to confirm deleting P2P state %s: ' "$INSTANCE" "$STATE_DIR" >/dev/tty
        IFS= read -r typed </dev/tty || die "confirmation aborted"
        [ "$typed" = "$INSTANCE" ] || die "confirmation mismatch; state directory preserved"
      else
        usage_err "--purge-state requires --confirm-instance ${INSTANCE}"
      fi
    fi
    rm -rf "$STATE_DIR"
    log "Uninstalled instance '${INSTANCE}' and purged state directory ${STATE_DIR}."
  else
    log "Uninstalled instance '${INSTANCE}' (state directory ${STATE_DIR} preserved)."
  fi
}

systemd_upgrade() {
  systemd_stage_and_activate_release
  # Refresh unit templates from the newly activated release
  cp "${OPT_BASE}/current/deploy/systemd/hermes-p2p@.service" "${UNIT_DIR}/hermes-p2p@.service"
  cp "${OPT_BASE}/current/deploy/systemd/hermes-p2p-ticketer@.service" "${UNIT_DIR}/hermes-p2p-ticketer@.service"
  systemctl daemon-reload
  for ef in "${ETC_DIR}"/*.env; do
    [ -f "$ef" ] || continue
    inst="$(basename "$ef" .env)"
    systemctl restart "hermes-p2p-ticketer@${inst}.service" "hermes-p2p@${inst}.service"
  done
  log "Upgraded to release ${VERSION} (previous release preserved for rollback at ${OPT_BASE}/previous)."
}

run_systemd_install() {
  systemd_preflight
  systemd_paths_init

  if [ "$ACTION" = "uninstall" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] would stop/disable units for instance '${INSTANCE}' (purge=${PURGE_STATE})"
      return 0
    fi
    systemd_uninstall
    return 0
  fi

  if [ "$ACTION" = "upgrade" ]; then
    if [ "$DRY_RUN" -eq 1 ]; then
      log "[dry-run] would verify SHA256 + --smoke-test release ${VERSION}, switch current, and restart package units"
      return 0
    fi
    systemd_upgrade
    return 0
  fi

  systemd_resolve_gateway
  systemd_check_gateway_capability

  log "VPS target: instance=${INSTANCE} scope=${GW_SCOPE} gw_user=${GW_USER} hermes_home=${HERMES_HOME_VAL} hermes_bin=${HERMES_BIN_VAL}"
  if [ "$DRY_RUN" -eq 1 ]; then
    log "[dry-run] would verify SHA256 + --smoke-test release ${VERSION}, create ${KH_USER}/${IPC_GROUP}, install units & drop-ins, generate seed, and enable services"
    return 0
  fi

  systemd_stage_and_activate_release
  systemd_provision_instance
}

main() {
  parse_args "$@"
  detect_mode
  case "$MODE" in
    docker) run_docker_install ;;
    systemd) run_systemd_install ;;
  esac
}

main "$@"
