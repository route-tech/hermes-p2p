import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  LockError,
  acquireAllowLock,
  configSha,
  createInvite,
  createOrReadKey,
  decodeInvite,
  deriveInviteMaterial,
  ed25519PublicKey,
  encodeInvite,
  pairDevice,
  parseAllowlistBytes,
  parseBootstrapList,
  parseRevokedBytes,
  parseTtlSecs,
  readEffectiveDevices,
  readInvites,
  readRedeemed,
  sanitizeNameHint,
  unpairDevice,
  validateLabel
} from '../src/state.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BIN_CLI = path.join(REPO, 'bin', 'hermes-p2p')
const TRANSCRIPTS_PATH = path.join(HERE, 'reference', 'transcripts.json')

const T = JSON.parse(fs.readFileSync(TRANSCRIPTS_PATH, 'utf8'))

function mkTempDir (prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(d, 0o700)
  return d
}

test('parity (golden): Ed25519 seeds -> pubkeys match Python lib/p2p.py transcripts', () => {
  for (const row of T.ed25519_seeds) {
    const got = ed25519PublicKey(Buffer.from(row.seed_hex, 'hex')).toString('hex')
    assert.equal(got, row.public_key_hex, `seed ${row.name}`)
  }
})

test('parity (golden): bootstrap parsing, config_sha, TTLs, labels, and name hints', () => {
  for (const row of T.bootstrap_cases) {
    const parsed = parseBootstrapList(row.raw)
    assert.deepEqual(parsed, row.parsed)
    assert.equal(configSha(parsed), row.config_sha)
  }
  for (const row of T.ttl_valid) {
    assert.equal(parseTtlSecs(row.raw), row.seconds, `ttl ${row.raw}`)
  }
  for (const bad of T.ttl_invalid) {
    assert.throws(() => parseTtlSecs(bad), `expected invalid TTL for ${JSON.stringify(bad)}`)
  }
  for (const row of T.label_valid) {
    assert.equal(validateLabel(row.raw), row.normalized)
  }
  for (const bad of T.label_invalid) {
    assert.throws(() => validateLabel(bad), `expected invalid label for ${JSON.stringify(bad)}`)
  }
  for (const row of T.name_hint_cases) {
    assert.equal(sanitizeNameHint(row.raw), row.sanitized)
  }
})

test('parity (golden): fixed invite derivations, byte-identical codes, and decoded fields', () => {
  for (const row of T.invites_fixed) {
    const tBuf = Buffer.from(row.input.t_hex, 'hex')
    const mat = deriveInviteMaterial(tBuf)
    assert.equal(mat.id, row.expected.id)
    assert.equal(mat.listenerSeedHex, row.expected.listener_seed_hex)
    assert.equal(mat.listenerPublicKeyHex, row.expected.listener_public_key_hex)
    assert.equal(mat.authHex, row.expected.auth_hex)
    assert.equal(mat.authB64u, row.expected.auth_b64u)
    assert.equal(mat.authSha256, row.expected.auth_sha256)

    const code = encodeInvite(row.input.s, tBuf, row.input.e, {
      nameHint: row.input.n,
      bootstrap: row.input.b
    })
    assert.equal(code, row.expected.code, `invite ${row.name} code must be byte-identical`)

    const dec = decodeInvite(code)
    assert.equal(dec.s, row.expected.decoded_s)
    assert.equal(dec.e, row.expected.decoded_e)
    assert.equal(dec.n, row.expected.decoded_n)
    assert.deepEqual(dec.b, row.expected.decoded_b)
  }
})

test('parity (golden): allow.txt and revoked.txt raw-bytes parsing', () => {
  const rawAllow = Buffer.from(T.allowlist_parsing.raw_b64, 'base64')
  const al = parseAllowlistBytes(rawAllow)
  assert.deepEqual(al.entries, T.allowlist_parsing.entries)
  assert.equal(al.sha256, T.allowlist_parsing.sha256)
  assert.equal(al.bad_lines, T.allowlist_parsing.bad_lines)
  assert.equal(al.duplicates, T.allowlist_parsing.duplicates)

  for (const row of T.revoked_parsing) {
    const raw = Buffer.from(row.raw_b64, 'base64')
    const r = parseRevokedBytes(raw)
    assert.equal(r.ok, row.ok, `revoked ${row.name}`)
    assert.deepEqual([...r.keys].sort(), row.keys, `revoked keys ${row.name}`)
    assert.equal(r.sha256, row.sha256, `revoked sha ${row.name}`)
  }
})

test('parity (golden): full state workflow produces byte-identical allow.txt, revoked.txt, invites/<id>.json, and list snapshot', () => {
  const wf = T.state_workflow
  const tmp = mkTempDir('p2p-parity-wf-')
  try {
    const stateDir = path.join(tmp, 'state')
    fs.mkdirSync(stateDir, { mode: 0o700 })
    fs.chmodSync(stateDir, 0o700)
    fs.writeFileSync(path.join(stateDir, 'server.seed'), wf.fixed_server_seed_hex + '\n', { mode: 0o600 })
    fs.chmodSync(path.join(stateDir, 'server.seed'), 0o600)

    const { publicKey, created } = createOrReadKey(stateDir)
    assert.equal(publicKey, wf.fixed_server_pk)
    assert.equal(created, false)
    assert.deepEqual(fs.readFileSync(path.join(stateDir, 'allow.txt')), Buffer.from(wf.allow_after_key_b64, 'base64'))

    const p1 = pairDevice(stateDir, wf.keys.ka.toUpperCase(), 'MacBook')
    assert.deepEqual(p1, wf.pair1)
    assert.deepEqual(fs.readFileSync(path.join(stateDir, 'allow.txt')), Buffer.from(wf.allow_after_pair1_b64, 'base64'))

    const p1Dup = pairDevice(stateDir, wf.keys.ka, 'MacBook')
    assert.deepEqual(p1Dup, wf.pair1_dup)

    const p1Upd = pairDevice(stateDir, wf.keys.ka, 'MacBook Pro')
    assert.deepEqual(p1Upd, wf.pair1_upd)
    assert.deepEqual(fs.readFileSync(path.join(stateDir, 'allow.txt')), Buffer.from(wf.allow_after_upd_b64, 'base64'))

    const p2 = pairDevice(stateDir, wf.keys.kb, '')
    assert.deepEqual(p2, wf.pair2)
    assert.deepEqual(fs.readFileSync(path.join(stateDir, 'allow.txt')), Buffer.from(wf.allow_after_pair2_b64, 'base64'))

    // Write exact same redeemed record
    const redDir = path.join(stateDir, 'redeemed')
    fs.mkdirSync(redDir, { mode: 0o700 })
    fs.chmodSync(redDir, 0o700)
    const redFile = path.join(redDir, `${wf.redeemed_record.id}.json`)
    fs.writeFileSync(redFile, JSON.stringify(wf.redeemed_record, null, 2) + '\n', { mode: 0o600 })
    fs.chmodSync(redFile, 0o600)

    // Deterministic invite creation
    const invRes = createInvite(stateDir, {
      label: 'iPad',
      ttlSecs: 600,
      nameHint: 'default',
      bootstrap: ['127.0.0.1:49800'],
      now: wf.fixed_now,
      secretBytes: Buffer.from(wf.fixed_t_hex, 'hex')
    })
    assert.deepEqual(invRes, wf.invite_created)
    const invFileBytes = fs.readFileSync(path.join(stateDir, 'invites', `${invRes.id}.json`))
    assert.deepEqual(invFileBytes, Buffer.from(wf.invite_file_b64, 'base64'))

    // Effective devices + list snapshot parity
    const eff = readEffectiveDevices(stateDir, { serverPk: wf.fixed_server_pk })
    const red = readRedeemed(stateDir, { serverPk: wf.fixed_server_pk })
    const inv = readInvites(stateDir, { redeemedIds: new Set(Object.keys(red.records)), now: wf.fixed_now })
    assert.equal(red.sha256, wf.redeemed_sha)

    const paired = eff.entries.map(e => {
      const item = { key: e.key, label: e.label, source: e.source }
      if (e.invite_id !== undefined) item.invite_id = e.invite_id
      if (e.redeemed_at !== undefined) item.redeemed_at = e.redeemed_at
      return item
    })
    assert.deepEqual({
      paired,
      pending_invites: inv.pending.map(p => ({
        id: p.id, label: p.label, expires_at: p.expires_at, remaining_s: p.remaining_s, listening: false, state: 'pending'
      })),
      expired_invites: [],
      revoked_count: eff.revoked.keys.size,
      bad_lines: eff.allow.bad_lines,
      allow_sha: eff.allow.sha256,
      redeemed_sha: red.sha256,
      revoked_sha: eff.revoked.sha256
    }, wf.list_snapshot)

    // Unpair allow key, unpair redeemed key, re-pair revoked key -> byte-identical allow.txt & revoked.txt!
    const uAllow = unpairDevice(stateDir, wf.keys.kb, { waitSecs: 0 })
    assert.deepEqual(uAllow, wf.unpair_allow)
    assert.deepEqual(fs.readFileSync(path.join(stateDir, 'allow.txt')), Buffer.from(wf.allow_after_unpair_kb_b64, 'base64'))

    const uRed = unpairDevice(stateDir, 'iPhone', { waitSecs: 0 })
    assert.deepEqual(uRed, wf.unpair_redeemed)
    assert.deepEqual(fs.readFileSync(path.join(stateDir, 'revoked.txt')), Buffer.from(wf.revoked_after_unpair_kc_b64, 'base64'))

    const pUnrev = pairDevice(stateDir, wf.keys.kc, 'iPhone Restored')
    assert.deepEqual(pUnrev, wf.pair_unrevoke)
    assert.deepEqual(fs.readFileSync(path.join(stateDir, 'allow.txt')), Buffer.from(wf.allow_after_unrev_b64, 'base64'))
    assert.deepEqual(fs.readFileSync(path.join(stateDir, 'revoked.txt')), Buffer.from(wf.revoked_after_unrev_b64, 'base64'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// Optional live differential + flock interlock when HERMES_REPO is set (D6)
const HERMES_REPO = process.env.HERMES_REPO || ''
const P2P_PY = HERMES_REPO ? path.join(HERMES_REPO, 'lib', 'p2p.py') : ''
const PYTHON_BIN = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3'

test('parity (live differential + flock interlock when HERMES_REPO is set)', { skip: !HERMES_REPO }, async () => {
  assert.ok(fs.existsSync(P2P_PY), `HERMES_REPO set to ${HERMES_REPO} but ${P2P_PY} does not exist`)
  const tmp = mkTempDir('p2p-live-diff-')
  try {
    const pyState = path.join(tmp, 'py-state')
    const jsState = path.join(tmp, 'js-state')
    for (const d of [pyState, jsState]) {
      fs.mkdirSync(d, { mode: 0o700 })
      fs.chmodSync(d, 0o700)
      fs.writeFileSync(path.join(d, 'server.seed'), '22'.repeat(32) + '\n', { mode: 0o600 })
      fs.chmodSync(path.join(d, 'server.seed'), 0o600)
    }

    const runPy = (args) => spawnSync(PYTHON_BIN, ['-I', P2P_PY, '--state', pyState, ...args], { encoding: 'utf8', timeout: 10000 })
    const runJs = (args) => spawnSync(BIN_CLI, ['--state', jsState, ...args], { encoding: 'utf8', timeout: 10000 })

    // 1. key
    const kPy = runPy(['key'])
    const kJs = runJs(['key'])
    assert.equal(kPy.status, 0)
    assert.equal(kJs.status, 0)
    assert.equal(kJs.stdout.trim(), kPy.stdout.trim(), 'live key mismatch')
    assert.deepEqual(fs.readFileSync(path.join(jsState, 'allow.txt')), fs.readFileSync(path.join(pyState, 'allow.txt')))

    // 2. pair + label update + list --json + status --json
    const dev1 = 'ab'.repeat(32)
    const dev2 = 'cd'.repeat(32)
    assert.equal(runPy(['pair', dev1, 'laptop']).status, 0)
    assert.equal(runJs(['pair', dev1, 'laptop']).status, 0)
    assert.equal(runPy(['pair', dev2, 'phone']).status, 0)
    assert.equal(runJs(['pair', dev2, 'phone']).status, 0)
    assert.deepEqual(fs.readFileSync(path.join(jsState, 'allow.txt')), fs.readFileSync(path.join(pyState, 'allow.txt')))

    const lPy = JSON.parse(runPy(['list', '--json']).stdout)
    const lJs = JSON.parse(runJs(['list', '--json']).stdout)
    for (const field of ['paired', 'pending_invites', 'expired_invites', 'revoked_count', 'bad_lines', 'allow_sha', 'redeemed_sha', 'revoked_sha']) {
      assert.deepEqual(lJs[field], lPy[field], `list --json field ${field} mismatch`)
    }

    const sPy = JSON.parse(runPy(['status', '--json']).stdout)
    const sJs = JSON.parse(runJs(['status', '--json']).stdout)
    for (const field of ['public_key', 'seed_state', 'effective_ok', 'auth_errors', 'paired', 'revoked', 'bad_lines', 'allow_sha', 'redeemed_sha', 'revoked_sha', 'bootstrap', 'config_sha', 'status_file', 'status_fresh', 'sidecar']) {
      assert.deepEqual(sJs[field], sPy[field], `status --json field ${field} mismatch`)
    }

    // 3. unpair byte-identical allow.txt
    assert.equal(runPy(['unpair', 'phone', '--wait', '0']).status, 0)
    assert.equal(runJs(['unpair', 'phone', '--wait', '0']).status, 0)
    assert.deepEqual(fs.readFileSync(path.join(jsState, 'allow.txt')), fs.readFileSync(path.join(pyState, 'allow.txt')))

    // 4. Cross-language invite interoperability: JS creates invite -> Python decodes; Python creates invite -> JS decodes
    const invJsOut = runJs(['invite', '--label', 'from-js', '--ttl', '10m', '--bootstrap', '127.0.0.1:49800'])
    assert.equal(invJsOut.status, 0)
    const jsCode = invJsOut.stdout.trim()
    const pyDec = spawnSync(PYTHON_BIN, [
      '-I', '-c',
      `import importlib.util, json, sys; spec = importlib.util.spec_from_file_location("p", sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m); d = m.decode_invite(sys.argv[2]); print(json.dumps({"id": d["id"], "s": d["s"], "e": d["e"], "b": d["b"], "auth_sha256": d["auth_sha256"]}))`,
      P2P_PY, jsCode
    ], { encoding: 'utf8' })
    assert.equal(pyDec.status, 0, pyDec.stderr)
    const jsDec = decodeInvite(jsCode)
    const pyDecDoc = JSON.parse(pyDec.stdout)
    assert.equal(pyDecDoc.id, jsDec.id)
    assert.equal(pyDecDoc.s, jsDec.s)
    assert.equal(pyDecDoc.auth_sha256, jsDec.authSha256)

    // 5. Bidirectional flock(2) interlock between Node flock-by-fd and Python fcntl.flock on .allow.lock (D4 & D6)!
    // 5a: Node holds lock -> Python LOCK_EX | LOCK_NB MUST fail with BlockingIOError
    const nodeLock = acquireAllowLock(jsState, { timeoutSec: 2 })
    try {
      const pyTry = spawnSync(PYTHON_BIN, [
        '-I', '-c',
        `import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    print("ACQUIRED")
except BlockingIOError:
    print("BLOCKED")
finally:
    os.close(fd)`,
        path.join(jsState, '.allow.lock')
      ], { encoding: 'utf8' })
      assert.equal(pyTry.status, 0, pyTry.stderr)
      assert.equal(pyTry.stdout.trim(), 'BLOCKED', 'Python fcntl.flock must see Node flock-by-fd')
    } finally {
      nodeLock.release()
    }

    // 5b: Python holds fcntl.flock -> Node acquireAllowLock(timeoutSec: 0) MUST fail with LockError
    const pyHolder = spawn(PYTHON_BIN, [
      '-I', '-c',
      `import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX)
print("PY_LOCKED", flush=True)
time.sleep(1.2)
fcntl.flock(fd, fcntl.LOCK_UN)
os.close(fd)`,
      path.join(jsState, '.allow.lock')
    ], { stdio: ['ignore', 'pipe', 'pipe'] })

    await new Promise((resolve, reject) => {
      pyHolder.stdout.on('data', d => { if (String(d).includes('PY_LOCKED')) resolve() })
      pyHolder.on('error', reject)
      pyHolder.on('exit', c => reject(new Error(`pyHolder exited early ${c}`)))
    })

    assert.throws(
      () => acquireAllowLock(jsState, { timeoutSec: 0 }),
      err => err instanceof LockError && err.code === 'LOCK_TIMEOUT',
      'Node flock-by-fd must see Python fcntl.flock'
    )

    // Waiting with 5s timeout succeeds after Python releases
    const waitedLock = acquireAllowLock(jsState, { timeoutSec: 5 })
    waitedLock.release()
    await new Promise(resolve => pyHolder.on('close', resolve))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
