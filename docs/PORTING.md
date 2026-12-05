# Porting & Provenance (`PORTING.md`)

`hermes-p2p` was extracted mechanically from the Hermes deployment repository at commit `73701dd` (`fix/host-confinement`) so that any stock Hermes installation (Docker or VPS) can run the HyperDHT P2P sidecar standalone.

## Source → Destination Mapping

| Source (`hermes` @ `73701dd`) | Destination (`hermes-p2p`) | Porting notes |
|---|---|---|
| `p2p-sidecar/server.mjs` | `src/server.mjs` | Mechanical port; wire protocol, env vars, state layout, and status schema v1 frozen. |
| `p2p-sidecar/ticket-relay.mjs` | `src/ticket-relay.mjs` | Mechanical port; sanitized internal path comment during import. |
| `p2p-sidecar/invite.mjs` | `src/invite.mjs` | Mechanical port; `DEFAULT_VECTORS_PATH` updated to `../test/p2p-invite-vectors.json`. |
| `p2p-sidecar/probe.mjs` | `src/probe.mjs` | Mechanical port (unchanged). |
| `p2p-sidecar/client.mjs` | `src/client.mjs` | Mechanical port (unchanged). |
| `p2p-sidecar/selftest.mjs` | `test/selftest.mjs` | Mechanical port; script/import paths updated for `src/` + `test/`; internal review-comment labels removed. |
| `p2p-sidecar/test/p2p-invite-vectors.json` | `test/p2p-invite-vectors.json` | Copied byte-identically (SHA-256 `86d579a9b80e53f45044371e75d48ca54b94db979078ed8abbae18cb1781c6a1`); canonical copy now lives here. |
| `p2p-sidecar/package.json` | `package.json` | Renamed to `hermes-p2p`, `version` `1.0.0-rc.1`, `private: false`, `license: MIT`, `bin`, `engines: { node: ">=20" }`, exact pins preserved (`hyperdht@6.37.0`, `b4a@1.9.0`). |
| `p2p-sidecar/package-lock.json` | `package-lock.json` | Copied lockfile with updated root package metadata only; all 57 resolved dependency pins and integrity hashes preserved. |
| `lib/p2p.py` (generic CLI/state logic) | `src/state.mjs`, `src/cli.mjs`, `bin/hermes-p2p` | Re-implemented in Node.js with parity verified against golden transcripts (and live differential when `HERMES_REPO` is set). |
| `lib/doctor.py` (`inst.p2p*`) | `src/doctor.mjs` | Re-implemented in Node.js split across host, key-holder, and relay-reported groups. |

## Intentional Runtime Deviations

### Import commit (Step 1)
- `src/invite.mjs`: updated `DEFAULT_VECTORS_PATH` from `./test/p2p-invite-vectors.json` to `../test/p2p-invite-vectors.json` to match the `src/` + `test/` layout.
- `src/ticket-relay.mjs`: replaced deployment-specific directory path in header comment with generic `HERMES_HOME`.
- `test/selftest.mjs`: updated relative paths to `../src/*` and `../node_modules/hyperdht`, made optional uvicorn Python executable configurable via `P2P_UVICORN_PYTHON`, replaced deployment-specific review tags in comments, and split the `/api/profiles/` + `projects/tree` test literal to keep public-repo string checks unambiguous without altering the tested request URL.
