# Changelog

All notable changes to `hermes-p2p` will be documented in this file.
Versioning follows [Semantic Versioning](https://semver.org/).

## [1.0.0-rc.1] - 2026-12-05

### Added
- Standalone repository layout (`src/`, `bin/hermes-p2p`, `deploy/docker/`, `deploy/systemd/`, `install.sh`, `Dockerfile`, `docs/`).
- Mechanical port of `server.mjs`, `ticket-relay.mjs`, `invite.mjs`, `probe.mjs`, `client.mjs`, and the loopback `hyperdht/testnet` self-test suite with frozen wire protocol, invite v1 format, env vars, state layout, and `status.json` schema v1.
- Canonical golden invite vectors (`test/p2p-invite-vectors.json`, SHA-256 `86d579a9b80e53f45044371e75d48ca54b94db979078ed8abbae18cb1781c6a1`).
- Validated `--socket-mode 0600|0660` option on `src/ticket-relay.mjs`, pre-connect socket symlink validation on `src/server.mjs`, and allow-listed error/stderr diagnostic sanitization.
- Zero-addon Node.js CLI (`bin/hermes-p2p`, `src/cli.mjs`) and safe filesystem layer (`src/state.mjs`) with Ed25519 via `node:crypto`, `flock(2)`-by-fd locking on `.allow.lock`, trusted ancestry validation, `redeemed/` `nlink==2` crash recovery, `runuser` exec-only privilege drop, `backup`/`restore`, and versioned `--json` output.
- Committed golden parity transcripts (`test/reference/transcripts.json`) and live differential + bidirectional `flock(2)` interlock test suite (`test/parity.test.mjs`).
- Split `doctor` diagnostics (`src/doctor.mjs`) covering `host`, `key-holder` (including `/proc/self/mountinfo` isolation and local duplicate-seed scans), and `relay-reported` checks.
- Isolated Docker Compose stack (`src/init-docker.mjs`, multi-arch `Dockerfile`, `deploy/docker/compose.p2p.yml`), Docker installer branch with real UID detection and container ID pinning, and host shim (`reconcile`, `upgrade`, `uninstall`, `backup`, `restore`).
- Hardened Linux VPS systemd template units (`hermes-p2p@.service`, `hermes-p2p-ticketer@.service`), per-instance user/IPC group provisioning, tmpfiles, ELF/glibc preflight, SHA-256 + `--smoke-test` staging gate, and upgrade/rollback support.
- GitLab CI pipeline (`.gitlab-ci.yml`), single-source placeholder substitution + guard (`scripts/release-vars.sh`), tarball builder with GPG-verified bundled Node (`scripts/build-tarball.sh`), and scheduled upstream route-drift checker (`scripts/check-route-drift.mjs`).
