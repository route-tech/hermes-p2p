# Protocol Specification (v1 — Frozen)

This document is the normative v1 specification for `hermes-p2p`: transport, peer admission, HTTP/WebSocket proxying, ticket broker IPC, and Invite Protocol v1 (Appendix A). Wire formats, environment variables, and schemas documented here are frozen for `1.x`.

---

## 1. Transport & Peer Admission

- **Overlay:** HyperDHT (`hyperdht@6.37.0`) over UDX/UDP with Noise XX mutual authentication and end-to-end encryption. No inbound TCP/UDP listening port is opened on any host interface; the sidecar announces its 32-byte Ed25519 public key (derived from `server.seed`) on the DHT.
- **Default bootstrap nodes:**
  - `88.99.3.86@node1.hyperdht.org:49737`
  - `142.93.90.113@node2.hyperdht.org:49737`
  - `138.68.147.8@node3.hyperdht.org:49737`
  - Overridden completely (no silent fallback) by `--bootstrap` / `HERMES_P2P_BOOTSTRAP`.
- **Effective authorization set:**
  ```
  EffectiveKeys = (allow.txt ∪ redeemed/*.json) − revoked.txt
  ```
  Polled every `P2P_ALLOW_POLL_MS` (default `2000` ms) with SHA-256 change detection. Any unreadable, missing (when seed/redeemed exist), symlinked, or corrupt store fails **closed** (denies all peers and closes active invite listeners). Revoking a peer destroys its pre-auth and active streams synchronously before acknowledging the new hash in `status.json`.
- **Pre-auth stream pool:** Accepted DHT streams from paired keys wait in a bounded FIFO pool (`P2P_PRE_AUTH_DEADLINE_MS=10000`, `P2P_PRE_AUTH_MAX_PER_PEER=32`, `P2P_PRE_AUTH_MAX_STREAMS=128`) until their first authenticated data byte arrives, preventing silent/replayed handshakes from consuming `P2P_MAX_STREAMS_PER_PEER` (default `32`) or proxy sockets.

---

## 2. HTTP & WebSocket Proxy Policy

Paired clients never hold a persistent gateway credential. For each request or WebSocket upgrade, `src/server.mjs` validates the request, mints a single-use upstream gateway ticket via the ticket relay, injects it upstream, and relays the response.

### Path & Header Sanitization
- Requests with `Origin` or `Sec-Fetch-Site` headers → **`403 Forbidden`**.
- Requests nominating protected headers (`content-length`, `transfer-encoding`, `host`, `content-type`) in `Connection` → **`400 Bad Request`**.
- Request targets must start with `/api/`, must not contain `//` prefix, `\`, `://`, `#`, control characters, or `.`/`..`/encoded-slash path segments → **`403 Forbidden`** (or `400` on invalid percent-encoding).
- Duplicate `?profile=` query parameters → **`400 Bad Request`**.
- Stripped before forwarding: `x-hermes-gateway-ticket`, `x-hermes-session-token`, `authorization`, `cookie`, `forwarded`, `x-forwarded-*`, `expect`, `keep-alive`, `te`, `proxy-connection`, `trailer`, RFC 9110 §7.6.1 hop-by-hop headers nominated in `Connection`, and the `?token=` query parameter (other query parameters are preserved).

### Route → Ticket Grant Table

| Transport | Method / Path | Ticket `purpose` | Ticket `profile` |
|---|---|---|---|
| REST | `POST /api/profiles` | `native-profile-create` | `null` |
| REST | `/api/profiles/` collection suffixes (`active`, `import`, `sessions`, `sessions/pull-requests`, `projects` + `/tree`) | `native-http` | `?profile=` (excluding `current`) |
| REST | `GET /api/profiles/sessions/sidebar` | `native-http` | `?recents_profile=` (excluding `current`) |
| REST | `PATCH` or `DELETE /api/profiles/<name>` | `native-profile-registry` | decoded `<name>` |
| REST | `/api/profiles/<name>/...` (other methods/subpaths) | `native-http` | decoded `<name>` |
| REST | All other `/api/*` routes | `native-http` | `?profile=` or JSON `body.profile` |
| WS | `/api/ws`, `/api/audio/speak-stream`, `/api/audio/transcribe-stream` | `interactive` | **omitted** (host-scoped; injected as `Sec-WebSocket-Protocol: hermes-gateway-ticket.<tok>`) |
| WS | `/api/plugins/...` | `native-http` | `?profile=` (injected as `x-hermes-gateway-ticket`) |
| WS | `/api/display/ws` | *(none — passthrough)* | *(none; strips `?token=`)* |
| WS | Any other path | *(rejected `403`)* | — |

### JSON `body.profile` Inspection & Streaming Uploads
- When a `native-http` request has no URL profile and a JSON (or empty) `Content-Type` on a route not in `SKIP_JSON_BODY_INSPECT_PATHS` (`image-upload`, `files/upload`, `audio/transcribe`, `ops/transfer/chunk`), `server.mjs` buffers up to `P2P_MAX_JSON_BODY_BYTES` (default 10 MiB; `/api/sessions/import`: 26 MiB) within a process-wide memory budget (`P2P_MAX_TOTAL_BUFFERED_BYTES=96 MiB`, charged at 3×) to inspect `body.profile`.
- Non-buffered streaming uploads use a dedicated per-request upstream connection with `Expect: 100-continue` (fallback `P2P_CONTINUE_FALLBACK_MS=5000`), relaying pre-body and mid-body gateway rejections cleanly with `Connection: close`.

---

## 3. Ticket Broker IPC Protocol (Protocol 1)

`src/ticket-relay.mjs` listens on `HERMES_P2P_TICKET_SOCK` (default `/run/hermes-p2p/tickets.sock`, `--socket-mode 0600|0660`) and bridges each accepted Unix-socket connection 1:1 to `hermes gateway tickets --serve --json` using UTF-8 newline-delimited JSON (request cap `16 KiB`, response cap `64 KiB`).

- **Startup hello:**
  ```json
  {"type":"hello","protocol":1,"endpoint":{"api_origin":"http://127.0.0.1:<port>","instance_id":"..."}}
  ```
  `server.mjs` accepts only `protocol === 1` and strictly validates `api_origin` is loopback (`127.0.0.1` or `::1`, `http:`, valid port, no credentials/path/query/fragment).
- **Ticket request / response:**
  ```json
  {"id":"1","purpose":"native-http","profile":"work"}
  {"id":"1","ok":true,"ticket":"<urlsafe-token>","expires_in":30}
  ```
- **Error mapping:** `profile_not_served` / `unknown_profile` / `profile_scope_mismatch` → HTTP `403`; `invalid_request` / `unsupported_purpose` → HTTP `400`; `ticket_unavailable` / `stale_instance` / `ticketer_exited` / `ticket_timeout` → single retry on a fresh relay generation before returning HTTP `503`. All untrusted error/reason codes and child stderr lines are mapped to an allow-list before logging or writing `status.json`.

---

## 4. Invite Protocol v1 (Normative Appendix A)

Canonical cross-language test vectors live in [`test/p2p-invite-vectors.json`](../test/p2p-invite-vectors.json) (61 vectors: 3 valid, 2 decode-only valid, 56 invalid; SHA-256 `86d579a9b80e53f45044371e75d48ca54b94db979078ed8abbae18cb1781c6a1`).

### Key Derivation (HKDF-SHA256)
From a random 32-byte invite secret `t` with salt `"hermes-p2p-invite-v1"`:
- `listener_seed = HKDF-SHA256(t, salt, info="keypair", L=32)` → Ed25519 keypair (`listener_public_key`)
- `auth          = HKDF-SHA256(t, salt, info="auth",    L=32)` → `auth_sha256 = SHA-256(auth)` (plaintext `t` and `auth` **never** touch disk)
- `id            = hex(HKDF-SHA256(t, salt, info="id", L=16))` (32 lowercase hex chars)

### Code Framing
```
hermes-p2p-v1:<base64url_nopad(utf8(compact_json))>.<base64url_nopad(sha256("hermes-p2p-v1:" + body)[0..4])>
```
Payload object:
```json
{"v":1,"s":"<64-lower-hex-server-pk>","t":"<43-char-b64url-secret>","e":1767226200,"n":"optional-hint","b":["optional:49737"]}
```

### Normative Parsing & Error Precedence
1. **Outer string:** ASCII only (`0x00`–`0x7F`; non-ASCII → `bad_encoding`), raw length ≤ `4096` (`too_long`), strip ASCII whitespace `[ \t\r\n\v\f]+`, verify prefix `hermes-p2p-v1:` (`bad_prefix`), separator `.` + 6-char base64url checksum (`bad_format`), constant-time checksum match (`bad_checksum`), canonical unpadded base64url + strict UTF-8 without BOM (`bad_encoding`).
2. **Strict RFC 8259 JSON (`bad_json`):** Rejects leading BOM, `NaN`/`Infinity`, non-finite numbers, integers outside IEEE-754 finite double range outside top-level `v`/`e`, lone UTF-16 surrogates, nesting > 32.
3. **Duplicate keys (`duplicate_key`):** Rejected at any depth; takes precedence over root type and schema checks, while `bad_json` takes precedence over `duplicate_key`.
4. **Schema:** Root must be JSON object (`bad_json`), `v` strict integer literal (`bad_field` if missing/float; `unsupported_version` if integer ≠ 1, checked before other fields), `s` 64 lowercase hex, `t` 43-char canonical base64url (32 bytes), `e` strict safe integer in `1..2^53-1`, optional `n` 1–64 printable Unicode scalars, optional `b` 1–8 valid `host:port` / `ipv4@host:port` entries (`bad_field`).
5. **Printable text rule (`n` and device labels):** Rejects Unicode categories `Cc`, `Cf`, `Cs`, `Co`, `Cn`, `Zl`, `Zp`, and non-ASCII `Zs` (allowing ASCII space `U+0020`). Readers of persisted `redeemed/*.json` degrade unrecognized stored labels to `""` to tolerate cross-runtime ICU/Unicode `Cn` drift while keeping key validation strict.

### Redemption Wire Exchange
1. Client connects over HyperDHT to `listener_public_key` using its persistent device keypair.
2. Client sends one JSON line (≤ 1024 bytes, terminated by `\n`, no trailing bytes, 10 s deadline):
   ```json
   {"v":1,"s":"<server-pk>","auth":"<43-char-b64url-auth>"}
   ```
3. Server verifies `s`, constant-time `sha256(auth) === auth_sha256`, peer not equal to server key, peer not revoked, and fresh auth stores healthy, then commits atomically via `link(2)` into `redeemed/<id>.json` (`EEXIST` → `used`).
4. Server immediately reloads `effectiveAuth` synchronously and replies:
   - Success: `{"ok":true,"label":"<label>"}\n`
   - Failure: `{"ok":false,"error":"bad_request|invalid|expired|used|revoked|busy"}\n`
   Failed attempts never burn the invite.
