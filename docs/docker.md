# Docker Deployment Guide

`hermes-p2p` runs alongside any stock `nousresearch/hermes-agent` container in its **own separate Docker Compose project** (`hermes-p2p-<instance>`). Keeping it separate from your Hermes Compose project ensures `docker compose down` on `hermes-p2p` can never stop or remove your Hermes container or data.

---

## Architecture (3 Services)

```
Hermes Native ══ Noise/HyperDHT ══▶ hermes-p2p (key holder, RO rootfs, no Hermes data)
                                       │ (container:<hermes-id> or host netns)
                                       ├──▶ 127.0.0.1:<gateway-port> (Hermes gateway)
                                       └──▶ /run/hermes-p2p/tickets.sock (mode 0600, IPC vol :ro)
                                                ▲
                                    hermes-p2p-ticketer (user's pinned Hermes image, net=none)
                                       └──▶ <HERMES_HOME>/gateway.sock (explicit home mount)
```

1. **`hermes-p2p-init`** (one-shot, `@@IMAGE@@`, `network_mode: none`, root with narrow capabilities `CHOWN`, `FOWNER`, `DAC_OVERRIDE` only):
   - Mounts **only** the three package volumes (`state`, `ipc`, `relay`) — never Hermes data.
   - Refuses symlinks or unexpected existing contents.
   - Applies non-recursive owner/mode fixes (`0700` on fresh empty root-owned state volume, `0700` on IPC, `0755` on relay).
   - Atomically publishes `ticket-relay.mjs` and `.relay-version` into the `relay` volume.
2. **`hermes-p2p-ticketer`** (the **user's Hermes image pinned by `@sha256:...` digest**, gateway numeric UID:GID, `cap_drop: [ALL]`, `no-new-privileges:true`, `tmpfs /tmp`):
   - `network_mode: none` by default (`hermes gateway tickets` uses `AF_UNIX` only).
   - Mounts your Hermes home volume or bind path explicitly at the exact same container path (**never** `volumes_from`), `relay` as `:ro`, and `ipc` as `rw`. Never mounts `state`.
   - Runs `/usr/local/bin/node /opt/hermes-p2p-relay/ticket-relay.mjs --socket /run/hermes-p2p/tickets.sock --socket-mode 0600 --hermes-bin /opt/hermes/bin/hermes`.
3. **`hermes-p2p`** (key holder, `@@IMAGE@@`, gateway numeric UID:GID, `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges:true`, `tmpfs /tmp`):
   - Mounts `state:/p2p-state` (`rw`) and `ipc:/run/hermes-p2p` (`ro`). Never mounts Hermes data, never has `env_file`, never sees `docker.sock`.
   - Network mode is `container:<64-hex-ID>` (pinned by container ID, never by name, to prevent capture by a same-named container) or `host` when Hermes uses `network_mode: host`.

---

## Automated Install

```sh
sh install.sh --mode docker --container <hermes-container-name>
```

What the installer does:
1. Inspects only selected fields of the target container (ID, image digest, network mode, mounts, `HERMES_HOME` — never prints environment variables).
2. Detects the **real** gateway UID:GID via a constrained one-shot check in your pinned Hermes image (never trusts `.Config.User`, because stock Hermes starts as root and drops privileges in its entrypoint).
3. Writes the Compose project and metadata to:
   - Root: `/opt/hermes-p2p/docker/<inst>/` + host shim `/usr/local/bin/hermes-p2p`
   - Non-root `docker`-group user: `~/.config/hermes-p2p/docker/<inst>/` + host shim `~/.local/bin/hermes-p2p`
4. Initializes volumes, generates `server.seed` once in an isolated one-shot container (`--network none`), and starts the stack.

### Escape Hatch: Ticketer Network Access

If your Hermes profiles rely on network-backed secret sources evaluated during `hermes gateway tickets` startup, pass `--ticketer-network container` (or set `HERMES_P2P_TICKETER_NETWORK=container:<id>` / `host` in manual Compose):

```sh
sh install.sh --mode docker --container hermes --ticketer-network container
```

---

## Manual Compose Deployment

Copy [`deploy/docker/compose.p2p.yml`](../deploy/docker/compose.p2p.yml) into a dedicated directory (e.g. `/opt/hermes-p2p/docker/default/`), create a local `.env` with the variables documented in its header, and run:

```sh
docker compose -p hermes-p2p-default -f compose.p2p.yml run --rm --no-deps hermes-p2p-init
docker compose -p hermes-p2p-default -f compose.p2p.yml run --rm --no-deps --network none \
  --entrypoint /usr/local/bin/node hermes-p2p /opt/hermes-p2p/src/cli.mjs --state /p2p-state key
docker compose -p hermes-p2p-default -f compose.p2p.yml up -d
```

If `HERMES_HOME_MOUNT` is a named Docker volume rather than a host bind mount, uncomment the `hermes_home: external: true` declaration at the bottom of `compose.p2p.yml` and reference `hermes_home:${HERMES_HOME}` under `hermes-p2p-ticketer`.

---

## Recreating Your Hermes Container (`reconcile`)

When Hermes is not host-networked, `hermes-p2p` joins `container:<64-hex-ID>`. Recreating the Hermes container (for example, during a Hermes upgrade) creates a new container ID and kills the old network namespace. The loopback watchdog cannot rejoin a new container ID automatically.

Run:

```sh
hermes-p2p reconcile
```

This re-inspects your Hermes container by name, updates the Compose pin to the new 64-hex container ID, and recreates only the `hermes-p2p` package containers. `hermes-p2p doctor` also detects and flags a stale container ID pin.

---

## Host Shim Dispatch & Lifecycle

The installed `hermes-p2p` host shim splits commands by trust boundary:
- **Host-side commands** (`reconcile`, `upgrade`, `uninstall`, `backup`, `restore`, `start`, `stop`, host checks of `doctor`) run on the host and strictly filter Docker resources by label (`com.hermes-p2p.managed=true`, `com.hermes-p2p.instance=<inst>`). The key-holder container never has Docker socket access.
- **Key-holder commands** (`key`, `invite`, `invite-revoke`, `pair`, `unpair`, `list`, `status`, `probe`, key-holder checks of `doctor`) execute via `docker exec` into the running key holder, or automatically fall back to a one-shot `docker run --rm --network none` against the state volume when stopped.
- **`upgrade`** re-runs `hermes-p2p-init` and compares `/relay/.relay-version`; whenever the relay changes, it explicitly force-recreates `hermes-p2p-ticketer` as well as `hermes-p2p`.

---

## Known Edge Cases & Platform Notes

- **Control socket fallback to `/tmp/hermes-gw-*` (Docker Desktop / VirtioFS / NFS / very long `HERMES_HOME` paths):** If Unix sockets cannot be bound inside `HERMES_HOME`, upstream Hermes binds under `/tmp/hermes-gw-<hash>/control.sock` and writes the path to `HERMES_HOME/gateway.sock.path`. Because `hermes-p2p-ticketer` only mounts `HERMES_HOME`, it cannot reach `/tmp` inside the Hermes container. `install.sh` and `hermes-p2p doctor` detect and report this exact condition; do not broaden mounts to `/tmp` — use a Linux Docker Engine host with a shorter `HERMES_HOME` path on a local filesystem.
- **Group-writable `HERMES_HOME`:** Because `hermes-p2p-ticketer` runs as a numeric UID without `/etc/passwd` remapping, upstream Hermes refuses a group- or world-writable `HERMES_HOME`. Fix with `chmod go-w <host-bind-path>` (flagged by `hermes-p2p doctor`).
- **Rootless Docker, Podman, SELinux:** Best-effort support. On SELinux-enforcing hosts with bind mounts, append `:z` (shared) to the Hermes home bind mount on `hermes-p2p-ticketer` if label denials occur. Never use `:z` on sensitive host root directories.
