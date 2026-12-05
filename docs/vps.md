# Linux VPS / systemd Deployment Guide

`hermes-p2p` installs as a pair of hardened `systemd` template units with **per-instance OS privilege separation** and a bundled, verified Node.js runtime (zero host Node installation required).

---

## Requirements & Preflight

`install.sh --mode systemd` verifies these prerequisites before touching the host:
- **Linux `amd64` (`x86_64`) or `arm64` (`aarch64`)** with **`systemd` as PID 1**
- **Root privileges** (`sudo`; a sudo-less single-user mode is out of scope for v1 because it collapses key-holder isolation I2)
- **`util-linux` tools:** `/usr/bin/flock` and `runuser`
- **glibc ≥ 2.33**, **`libstdc++.so.6` (`CXXABI_1.3.13`)**, and **`libatomic.so.1`** (Debian 12+, Ubuntu 22.04+/24.04+; Alpine/musl and Debian 11 / Ubuntu 20.04 are rejected at preflight because `udx-native` / `sodium-native` require glibc ≥ 2.33)
- **Hermes CLI** supporting `hermes gateway tickets --probe` protocol 1

---

## Account & Directory Layout (Per Instance)

For an instance named `<inst>` (default `default`, grammar `[a-z0-9][a-z0-9-]{0,31}`):

| Resource | Path / Name | Ownership & Mode | Purpose |
|---|---|---|---|
| Key-holder system user | `hermes-p2p-<inst>` | nologin system account | Runs `hermes-p2p@<inst>.service`, owns state dir |
| IPC group | `hermes-p2p-ipc-<inst>` | system group (no login members) | Read/connect access to `/run/hermes-p2p/<inst>/tickets.sock` |
| State parent | `/var/lib/hermes-p2p` | `0711 root:root` | Traversable parent without listing siblings |
| Instance state dir | `/var/lib/hermes-p2p/<inst>` | `0700 hermes-p2p-<inst>:hermes-p2p-<inst>` | `server.seed`, `allow.txt`, `redeemed/`, `revoked.txt`, `invites/`, `status.json` |
| IPC socket dir | `/run/hermes-p2p/<inst>` | `2750 <gwuser>:hermes-p2p-ipc-<inst>` | Setgid assigns IPC group to `tickets.sock` (mode `0660`) |
| Instance config | `/etc/hermes-p2p/<inst>.env` | `0644 root:root` | Root-owned metadata for `runuser` re-exec (no secrets) |
| Releases | `/opt/hermes-p2p/releases/<ver>` | `root:root` | Verified release tree + bundled `node/bin/node`; `current` & `previous` symlinks |
| CLI launcher | `/usr/local/bin/hermes-p2p` | symlink to `current/bin/hermes-p2p` | Invokes bundled Node + `src/cli.mjs` |

### Why Cross-Instance IPC Is Isolated
Only `hermes-p2p@<inst>.service` receives `SupplementaryGroups=hermes-p2p-ipc-<inst>`. The gateway user (`<gwuser>`) is **never** added to `hermes-p2p-ipc-<inst>`: the setgid bit (`2750`) on `/run/hermes-p2p/<inst>` automatically assigns `hermes-p2p-ipc-<inst>` to `tickets.sock`, and Linux allows the socket owner (`<gwuser>`) to `chmod 0660` without being in the group. Even when two instances share a host, instance A's key holder cannot open instance B's socket.

---

## Systemd Units

Both units are installed as **system units** (supporting system-unit, `--user`, and manual Hermes gateways identically):

- **`/etc/systemd/system/hermes-p2p@.service`** + drop-in `/etc/systemd/system/hermes-p2p@<inst>.service.d/override.conf`:
  - `ProtectSystem=strict`, `ProtectHome=yes`, `PrivateTmp=yes`, `PrivateDevices=yes`, `NoNewPrivileges=yes`, empty `CapabilityBoundingSet=`, `UMask=0077`, `MemoryMax=256M`.
  - `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK` (`AF_NETLINK` is required by `dht-rpc`/`udx-native` network interface enumeration).
  - `ReadWritePaths=/var/lib/hermes-p2p/%i`, `ReadOnlyPaths=/run/hermes-p2p/%i`, drop-in `InaccessiblePaths=<HERMES_HOME>`.
  - `MemoryDenyWriteExecute` is intentionally omitted (incompatible with V8 JIT).
- **`/etc/systemd/system/hermes-p2p-ticketer@.service`** + drop-in `/etc/systemd/system/hermes-p2p-ticketer@<inst>.service.d/override.conf`:
  - Drop-in sets `User=<gwuser>`, `ExecStartPre=+/usr/bin/install -d -m 2750 -o <gwuser> -g hermes-p2p-ipc-<inst> /run/hermes-p2p/%i`, and explicit `HERMES_HOME`, `HOME`, `HERMES_BIN`, `PATH`.
  - `NoNewPrivileges=yes`, `RestrictAddressFamilies=AF_UNIX` (add `--ticketer-network container` only if profile secrets require outbound network during ticket minting).
  - **No `PrivateTmp`** (so `/tmp/hermes-gw-<hash>/control.sock` fallback remains visible) and **no `ProtectHome`**.

---

## Installation

### Download, verify, then run (recommended)

```sh
curl -fsSLO @@RELEASE_BASE_URL@@/install.sh
curl -fsSLO @@RELEASE_BASE_URL@@/SHA256SUMS
sha256sum -c SHA256SUMS --ignore-missing
sudo sh install.sh --mode systemd
```

### Explicit flags (automation / multiple gateways)

In `--yes` / non-interactive mode, the installer **refuses to guess** if more than one Hermes gateway candidate is detected (system units, `/home/*/.config/systemd/user/hermes-gateway*.service`, or running `gateway run` processes). Specify flags explicitly:

```sh
sudo sh install.sh \
  --mode systemd \
  --instance default \
  --gateway-user hermes \
  --hermes-home /home/hermes/.hermes \
  --hermes-bin /home/hermes/.local/bin/hermes \
  --gateway-scope user \
  --yes
```

- **Dry run:** add `--dry-run` to preview detection and planned actions without modifying the host.
- **`--user` gateways without linger:** `install.sh` and `hermes-p2p doctor` check `loginctl show-user <gwuser> -p Linger` and emit a `WARN` if linger is disabled (`sudo loginctl enable-linger <gwuser>`).
- **Gateway running as `root`:** refused (`FAIL`) by default because root can read `/var/lib/hermes-p2p/<inst>/server.seed`, voiding I2. Override only if you accept that risk with `--allow-root-gateway`.
- **Gateway stopped at install:** the capability probe (`--probe`) still succeeds offline and install finishes cleanly with `tickets: error` until the gateway starts.

---

## Staging, Upgrade & Rollback

Every install and upgrade downloads the release tarball and `SHA256SUMS`, verifies SHA-256 **before** unpacking, unpacks into a staging directory, runs the bundled Node `--smoke-test` gate, and only then atomically switches `/opt/hermes-p2p/current`. The prior release target is saved at `/opt/hermes-p2p/previous`.

```sh
# Upgrade to a newer version (preserves previous release, restarts only package units):
sudo sh install.sh --mode systemd --upgrade --version <new-version>

# Manual rollback if needed:
sudo ln -sfn "$(readlink /opt/hermes-p2p/previous)" /opt/hermes-p2p/current
sudo systemctl restart hermes-p2p-ticketer@default.service hermes-p2p@default.service
```

---

## Running CLI Commands as Root vs Key Holder

When you run `sudo hermes-p2p --instance default invite`, the CLI reads `KEYHOLDER_USER` from the root-owned `/etc/hermes-p2p/default.env` and re-execs via `runuser -u hermes-p2p-default --` (clearing supplementary groups) **before opening any state file**. For `backup` and `restore` invoked as root, it quiesces `hermes-p2p@<inst>.service`, drops privileges for the state operation, and restarts the service afterward.

---

## Uninstall

```sh
# Remove units, drop-ins, tmpfiles, and instance config while KEEPING paired state:
sudo sh install.sh --mode systemd --uninstall --instance default

# Permanently delete /var/lib/hermes-p2p/<inst> as well:
sudo sh install.sh --mode systemd --uninstall --instance default --purge-state --confirm-instance default
```
