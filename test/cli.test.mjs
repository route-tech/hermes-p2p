import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import DHT from 'hyperdht'
import b4a from 'b4a'
import {
  InviteError,
  LockError,
  SafeFsError,
  acquireAllowLock,
  createInvite,
  createOrReadKey,
  createStateBackup,
  decodeInvite,
  deriveInviteMaterial,
  ed25519PublicKey,
  encodeInvite,
  inspectSeed,
  maybeReexecAsKeyHolder,
  pairDevice,
  parseAllowlistBytes,
  parseBootstrapList,
  parseTtlSecs,
  readEffectiveDevices,
  readRedeemed,
  recoverRedeemedTempLinks,
  restoreStateBackup,
  validateTrustedAncestry
} from '../src/state.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BIN_CLI = path.join(REPO, 'bin', 'hermes-p2p')
const CLI_MJS = path.join(REPO, 'src', 'cli.mjs')
const VECTORS_PATH = path.join(REPO, 'test', 'p2p-invite-vectors.json')

function mkTempDir (prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(d, 0o700)
  return d
}

function runCli (args, env = {}) {
  return spawnSync(BIN_CLI, args, {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 15000
  })
}

test('Ed25519 via node:crypto matches all 5 RFC 8032 Section 7.1 test vectors AND DHT.keyPair', () => {
  const vectors = [
    ['vec1', '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'],
    ['vec2', '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb', '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c'],
    ['vec3', 'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7', 'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025'],
    ['vec1024', 'f5e5767cf153319517630f226876b86c8160cc583bc013744c6bf255f5cc0ee5', '278117fc144c72340f67d0f2316e8386ceffbf2b2428c9c51fef7c597f1d426e'],
    ['vec-sha-abc', '833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42', 'ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf']
  ]
  for (const [name, seedHex, wantPub] of vectors) {
    const seed = Buffer.from(seedHex, 'hex')
    const gotCrypto = ed25519PublicKey(seed).toString('hex')
    const gotDht = b4a.toString(DHT.keyPair(seed).publicKey, 'hex')
    assert.equal(gotCrypto, wantPub, `RFC 8032 ${name} mismatch`)
    assert.equal(gotCrypto, gotDht, `node:crypto vs DHT.keyPair mismatch on ${name}`)
  }
})

test('pure state.mjs invite codec passes all 61 golden vectors (and SHA-256 pinned)', () => {
  const raw = fs.readFileSync(VECTORS_PATH)
  const sha = crypto.createHash('sha256').update(raw).digest('hex')
  assert.equal(sha, '86d579a9b80e53f45044371e75d48ca54b94db979078ed8abbae18cb1781c6a1')

  const doc = JSON.parse(raw.toString('utf8'))
  assert.equal(doc.valid.length + doc.decode_only_valid.length + doc.invalid.length, 61)
  for (const vec of doc.valid) {
    const tBuf = Buffer.from(vec.input.t_hex, 'hex')
    const mat = deriveInviteMaterial(tBuf)
    assert.equal(mat.listenerSeedHex, vec.expected.listener_seed_hex)
    assert.equal(mat.listenerPublicKeyHex, vec.expected.listener_public_key_hex)
    assert.equal(mat.authHex, vec.expected.auth_hex)
    assert.equal(mat.authB64u, vec.expected.auth_b64u)
    assert.equal(mat.authSha256, vec.expected.auth_sha256_hex)
    assert.equal(mat.id, vec.expected.id)
    const code = encodeInvite(vec.input.s, tBuf, vec.input.e, {
      nameHint: vec.input.n ?? null,
      bootstrap: vec.input.b ?? null
    })
    assert.equal(code, vec.expected.code)
    const dec = decodeInvite(code)
    assert.equal(dec.id, vec.expected.id)
    assert.equal(dec.s, vec.input.s)
    assert.equal(dec.e, vec.input.e)
  }
  for (const vec of doc.decode_only_valid) {
    const dec = decodeInvite(vec.code)
    assert.equal(dec.id, vec.expected.id)
    assert.equal(dec.n, vec.expected.n)
    assert.deepEqual(dec.b, vec.expected.b)
  }
  for (const vec of doc.invalid) {
    assert.throws(
      () => decodeInvite(vec.code),
      err => err instanceof InviteError && err.code === vec.error,
      `invalid vector ${vec.name} expected ${vec.error}`
    )
  }
})

test('seed O_EXCL creation, idempotency, never-regenerate, read-only list/status, and leak scan', () => {
  const tmp = mkTempDir('p2p-cli-seed-')
  try {
    // Absent state dir: list & status create NOTHING
    const absent = path.join(tmp, 'never-created', 'p2p')
    const rListAbs = runCli(['--state', absent, 'list', '--json'])
    assert.equal(rListAbs.status, 0)
    assert.deepEqual(JSON.parse(rListAbs.stdout).paired, [])
    assert.equal(fs.existsSync(absent), false)

    const rStatAbs = runCli(['--state', absent, 'status', '--json'])
    assert.equal(rStatAbs.status, 0)
    assert.equal(JSON.parse(rStatAbs.stdout).seed_state, 'dir_missing')
    assert.equal(fs.existsSync(absent), false)

    const rUnpAbs = runCli(['--state', absent, 'unpair', 'nonexistent'])
    assert.equal(rUnpAbs.status, 2)
    assert.equal(fs.existsSync(absent), false)

    // Key creation (O_EXCL, 0600, 0700 dir, empty allow.txt)
    const stateDir = path.join(tmp, 'state')
    const r1 = runCli(['--state', stateDir, 'key'])
    assert.equal(r1.status, 0)
    const pub1 = r1.stdout.trim()
    assert.match(pub1, /^[0-9a-f]{64}$/)
    assert.equal(fs.lstatSync(stateDir).mode & 0o777, 0o700)
    assert.equal(fs.lstatSync(path.join(stateDir, 'server.seed')).mode & 0o777, 0o600)
    assert.equal(fs.lstatSync(path.join(stateDir, 'allow.txt')).mode & 0o777, 0o600)
    const seedSecret = fs.readFileSync(path.join(stateDir, 'server.seed'), 'utf8').trim()
    assert.notEqual(seedSecret, pub1)
    assert.ok(!r1.stdout.includes(seedSecret) && !r1.stderr.includes(seedSecret))

    // Idempotent second call
    const r2 = runCli(['--state', stateDir, 'key'])
    assert.equal(r2.status, 0)
    assert.equal(r2.stdout.trim(), pub1)

    // Recreates missing allow.txt when server.seed already exists
    fs.unlinkSync(path.join(stateDir, 'allow.txt'))
    const rRecreate = runCli(['--state', stateDir, 'key'])
    assert.equal(rRecreate.status, 0)
    assert.equal(rRecreate.stdout.trim(), pub1)
    assert.equal(fs.lstatSync(path.join(stateDir, 'allow.txt')).mode & 0o777, 0o600)

    // Loose permissions refused, seed never overwritten or leaked
    fs.chmodSync(path.join(stateDir, 'server.seed'), 0o644)
    const rLoose = runCli(['--state', stateDir, 'key'])
    assert.equal(rLoose.status, 1)
    assert.match(rLoose.stderr, /0600/)
    assert.equal(fs.readFileSync(path.join(stateDir, 'server.seed'), 'utf8').trim(), seedSecret)
    assert.ok(!rLoose.stderr.includes(seedSecret))
    fs.chmodSync(path.join(stateDir, 'server.seed'), 0o600)

    // Corrupt seed refused, never regenerated or echoed
    const badDir = path.join(tmp, 'corrupt')
    fs.mkdirSync(badDir, { mode: 0o700 })
    fs.chmodSync(badDir, 0o700)
    const badSeed = path.join(badDir, 'server.seed')
    fs.writeFileSync(badSeed, 'NOT-VALID-SECRET-CONTENT\n', { mode: 0o600 })
    fs.chmodSync(badSeed, 0o600)
    const rCorrupt = runCli(['--state', badDir, 'key'])
    assert.equal(rCorrupt.status, 1)
    assert.equal(fs.readFileSync(badSeed, 'utf8'), 'NOT-VALID-SECRET-CONTENT\n')
    assert.ok(!rCorrupt.stderr.includes('NOT-VALID-SECRET-CONTENT'))

    // Invite stdout-only + leak scan: seed, t, auth, listener_seed never appear in stderr or status/list
    const rInv = runCli(['--state', stateDir, 'invite', '--label', 'phone-1', '--ttl', '15m'])
    assert.equal(rInv.status, 0, rInv.stderr)
    const codeLines = rInv.stdout.trim().split('\n')
    assert.equal(codeLines.length, 1, 'non-JSON invite stdout must contain ONLY the invite code')
    assert.ok(codeLines[0].startsWith('hermes-p2p-v1:'))
    const dec = decodeInvite(codeLines[0])
    assert.ok(!rInv.stderr.includes(codeLines[0]), 'invite code must NEVER be written to stderr')
    assert.ok(!rInv.stderr.includes(dec.tB64u), 'invite secret t must NEVER be written to stderr')
    assert.ok(!rInv.stderr.includes(dec.authB64u), 'invite auth must NEVER be written to stderr')
    assert.ok(!rInv.stderr.includes(dec.listenerSeedHex), 'listener_seed must NEVER be written to stderr')
    assert.ok(!rInv.stderr.includes(seedSecret), 'server.seed must NEVER be written to stderr')

    // Plaintext t and auth must NOT exist on disk in invites/<id>.json
    const invDisk = fs.readFileSync(path.join(stateDir, 'invites', `${dec.id}.json`), 'utf8')
    assert.ok(!invDisk.includes(dec.tB64u))
    assert.ok(!invDisk.includes(dec.authB64u))
    assert.ok(!invDisk.includes(dec.authHex))

    // list --json and status --json leak scan
    const rList = runCli(['--state', stateDir, 'list', '--json'])
    const rStat = runCli(['--state', stateDir, 'status', '--json'])
    assert.equal(rList.status, 0)
    assert.equal(rStat.status, 0)
    for (const secret of [seedSecret, dec.tB64u, dec.authB64u, dec.listenerSeedHex, dec.authSha256, codeLines[0]]) {
      assert.ok(!rList.stdout.includes(secret), `list leaked secret`)
      assert.ok(!rStat.stdout.includes(secret), `status leaked secret`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('D5 filesystem safety: trusted ancestry, symlinks, FIFOs, devices, hardlinks, and redeemed nlink==2 recovery', () => {
  const tmp = mkTempDir('p2p-cli-d5-')
  try {
    // 1. Trusted ancestry rejects group/world-writable ancestor and symlinked ancestor
    const writableParent = path.join(tmp, 'bad-parent')
    fs.mkdirSync(writableParent, { mode: 0o775 })
    fs.chmodSync(writableParent, 0o775)
    assert.throws(
      () => validateTrustedAncestry(path.join(writableParent, 'state'), { allowMissingLeaf: true }),
      err => err instanceof SafeFsError && err.code === 'UNTRUSTED_MODE'
    )
    fs.chmodSync(writableParent, 0o700)

    const realParent = path.join(tmp, 'real-parent')
    fs.mkdirSync(realParent, { mode: 0o700 })
    const symParent = path.join(tmp, 'sym-parent')
    fs.symlinkSync(realParent, symParent)
    assert.throws(
      () => validateTrustedAncestry(path.join(symParent, 'state'), { allowMissingLeaf: true }),
      err => err instanceof SafeFsError && err.code === 'SYMLINK'
    )

    // 2. State dir inside HERMES_HOME is refused
    const fakeHome = path.join(tmp, 'hermes-home')
    fs.mkdirSync(fakeHome, { mode: 0o700 })
    assert.throws(
      () => createOrReadKey(path.join(fakeHome, 'p2p'), { forbiddenHomes: [fakeHome] }),
      err => err instanceof SafeFsError && err.code === 'STATE_INSIDE_HOME'
    )

    // 3. Symlink server.seed / allow.txt / revoked.txt / .allow.lock refused
    const sDir = path.join(tmp, 's-state')
    createOrReadKey(sDir)
    const decoy = path.join(tmp, 'decoy')
    fs.writeFileSync(decoy, 'aa'.repeat(32) + '\n', { mode: 0o600 })

    const symDir = path.join(tmp, 'sym-seed')
    fs.mkdirSync(symDir, { mode: 0o700 })
    fs.chmodSync(symDir, 0o700)
    fs.symlinkSync(path.join(sDir, 'server.seed'), path.join(symDir, 'server.seed'))
    assert.equal(inspectSeed(symDir).state, 'symlink')

    // 4. FIFO in server.seed / allow.txt / .allow.lock refused WITHOUT hanging (O_NONBLOCK)
    const fifoDir = path.join(tmp, 'fifo-state')
    fs.mkdirSync(fifoDir, { mode: 0o700 })
    fs.chmodSync(fifoDir, 0o700)
    const mk = spawnSync('mkfifo', ['-m', '0600', path.join(fifoDir, 'server.seed')])
    assert.equal(mk.status, 0, 'mkfifo failed')
    const seedFifoInfo = inspectSeed(fifoDir)
    assert.equal(seedFifoInfo.state, 'corrupt')
    assert.match(seedFifoInfo.error, /not a regular file/)

    const fifoLockDir = path.join(tmp, 'fifo-lock')
    createOrReadKey(fifoLockDir)
    assert.equal(spawnSync('mkfifo', ['-m', '0600', path.join(fifoLockDir, '.allow.lock')]).status, 0)
    assert.throws(
      () => acquireAllowLock(fifoLockDir, { timeoutSec: 1 }),
      err => err instanceof SafeFsError && err.code === 'NOT_REGULAR'
    )

    // 5. Device node check (symlink to /dev/null refused as symlink; opening /dev/null directly fails S_ISREG)
    const devDir = path.join(tmp, 'dev-state')
    fs.mkdirSync(devDir, { mode: 0o700 })
    fs.chmodSync(devDir, 0o700)
    fs.symlinkSync('/dev/null', path.join(devDir, 'server.seed'))
    assert.equal(inspectSeed(devDir).state, 'symlink')

    // 6. Hard-link (nlink > 1) refused on server.seed, allow.txt, revoked.txt
    const hlDir = path.join(tmp, 'hl-state')
    createOrReadKey(hlDir)
    fs.linkSync(path.join(hlDir, 'server.seed'), path.join(tmp, 'seed-hardlink'))
    const hlSeed = inspectSeed(hlDir)
    assert.equal(hlSeed.state, 'corrupt')
    assert.match(hlSeed.error, /hard-linked/)
    fs.unlinkSync(path.join(tmp, 'seed-hardlink'))
    assert.equal(inspectSeed(hlDir).state, 'ok')

    fs.linkSync(path.join(hlDir, 'allow.txt'), path.join(tmp, 'allow-hardlink'))
    assert.throws(() => pairDevice(hlDir, 'aa'.repeat(32), 'dev'), err => err instanceof SafeFsError && err.code === 'HARDLINK')
    fs.unlinkSync(path.join(tmp, 'allow-hardlink'))

    fs.writeFileSync(path.join(hlDir, 'revoked.txt'), 'bb'.repeat(32) + '\n', { mode: 0o600 })
    fs.chmodSync(path.join(hlDir, 'revoked.txt'), 0o600)
    fs.linkSync(path.join(hlDir, 'revoked.txt'), path.join(tmp, 'rev-hardlink'))
    const effHlRev = readEffectiveDevices(hlDir)
    assert.equal(effHlRev.ok, false)
    fs.unlinkSync(path.join(tmp, 'rev-hardlink'))

    // 7. CRITICAL D5: redeemed/<id>.json with nlink == 2 (crash between link and unlink) MUST be accepted and recovered!
    const redDir = path.join(hlDir, 'redeemed')
    fs.mkdirSync(redDir, { mode: 0o700 })
    fs.chmodSync(redDir, 0o700)
    const invId = '0123456789abcdef0123456789abcdef'
    const devPk = 'cc'.repeat(32)
    const rec = {
      version: 1,
      id: invId,
      device_public_key: devPk,
      label: 'crash-recovered-phone',
      redeemed_at: 1700000100,
      invite_created_at: 1700000000,
      invite_expires_at: 1700000600
    }
    const tmpRed = path.join(redDir, `.tmp.${invId}.99999.abcdef012345`)
    const finalRed = path.join(redDir, `${invId}.json`)
    fs.writeFileSync(tmpRed, JSON.stringify(rec, null, 2) + '\n', { mode: 0o600 })
    fs.chmodSync(tmpRed, 0o600)
    fs.linkSync(tmpRed, finalRed)
    assert.equal(fs.lstatSync(finalRed).nlink, 2)

    // Read-only read MUST NOT reject nlink==2
    const redRo = readRedeemed(hlDir)
    assert.equal(redRo.ok, true, `readRedeemed must accept nlink==2: ${redRo.error}`)
    assert.ok(redRo.keys.has(devPk))
    assert.deepEqual(redRo.nlink2_files, [`${invId}.json`])

    // Confined recovery unlinks the leftover .tmp.* hardlink inside redeemed/ so nlink drops to 1
    const recov = recoverRedeemedTempLinks(hlDir)
    assert.equal(recov.recovered.length, 1)
    assert.equal(fs.existsSync(tmpRed), false)
    assert.equal(fs.lstatSync(finalRed).nlink, 1)

    // nlink == 3 on redeemed/<id>.json IS rejected
    fs.linkSync(finalRed, path.join(tmp, 'extra1'))
    fs.linkSync(finalRed, path.join(tmp, 'extra2'))
    assert.equal(fs.lstatSync(finalRed).nlink, 3)
    const redNlink3 = readRedeemed(hlDir)
    assert.equal(redNlink3.ok, false)
    assert.match(redNlink3.error, /hard-linked/)
    fs.unlinkSync(path.join(tmp, 'extra1'))
    fs.unlinkSync(path.join(tmp, 'extra2'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('D4 flock-by-fd lock contention times out cleanly while held and succeeds once released', async () => {
  const tmp = mkTempDir('p2p-cli-lock-')
  try {
    const stateDir = path.join(tmp, 'state')
    createOrReadKey(stateDir)

    // Hold lock from a child process for 1.5s
    const holder = spawn(process.execPath, [
      '--input-type=module', '-e',
      `import { acquireAllowLock } from ${JSON.stringify(path.join(REPO, 'src', 'state.mjs'))};
       const lock = acquireAllowLock(${JSON.stringify(stateDir)}, { timeoutSec: 5 });
       console.log('LOCKED');
       setTimeout(() => { lock.release(); process.exit(0); }, 1500);`
    ], { stdio: ['ignore', 'pipe', 'pipe'] })

    await new Promise((resolve, reject) => {
      holder.stdout.on('data', d => { if (String(d).includes('LOCKED')) resolve() })
      holder.on('error', reject)
      holder.on('exit', c => reject(new Error(`holder exited early ${c}`)))
    })

    // Contending with 0s/1s timeout fails with LockError
    assert.throws(
      () => acquireAllowLock(stateDir, { timeoutSec: 0 }),
      err => err instanceof LockError && err.code === 'LOCK_TIMEOUT'
    )

    // Waiting with 5s timeout succeeds as soon as holder releases
    const t0 = Date.now()
    const lock2 = acquireAllowLock(stateDir, { timeoutSec: 5 })
    const elapsed = Date.now() - t0
    lock2.release()
    assert.ok(elapsed >= 500, `expected to wait for holder release, got ${elapsed}ms`)

    await new Promise(resolve => holder.on('close', resolve))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('D5 privilege-drop wiring: root invocation re-execs via runuser from instance config (never --state uid)', () => {
  const tmp = mkTempDir('p2p-cli-privdrop-')
  try {
    const cfgDir = path.join(tmp, 'etc')
    fs.mkdirSync(cfgDir, { mode: 0o755 })
    fs.chmodSync(cfgDir, 0o755)
    const stateDir = path.join(tmp, 'state')
    fs.mkdirSync(stateDir, { mode: 0o700 })
    fs.chmodSync(stateDir, 0o700)

    const cfgPath = path.join(cfgDir, 'prod.env')
    fs.writeFileSync(cfgPath, `INSTANCE=prod\nMODE=systemd\nKEYHOLDER_USER=hermes-p2p-prod\nSTATE_DIR=${stateDir}\n`, { mode: 0o644 })
    fs.chmodSync(cfgPath, 0o644)

    // Stubbed runuser captures invocation args
    const calls = []
    const res = maybeReexecAsKeyHolder({
      euid: 0,
      instanceName: 'prod',
      configDir: cfgDir,
      runuserBin: '/usr/sbin/runuser',
      nodeBin: '/usr/local/bin/node',
      scriptPath: CLI_MJS,
      rawArgs: ['--instance', 'prod', 'key'],
      requireRootConfig: false,
      spawnFn: (bin, argv, opts) => {
        calls.push({ bin, argv, env: opts.env })
        return { status: 0 }
      }
    })
    assert.equal(res.reexeced, true)
    assert.equal(res.user, 'hermes-p2p-prod')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].bin, '/usr/sbin/runuser')
    assert.deepEqual(calls[0].argv.slice(0, 5), ['-u', 'hermes-p2p-prod', '--', '/usr/local/bin/node', CLI_MJS])
    assert.equal(calls[0].env.HOME, '/tmp')

    // End-to-end via CLI with stub runuser binary + HERMES_P2P_TEST_FORCE_ROOT=1
    const markerFile = path.join(tmp, 'runuser-called.json')
    const stubRunuser = path.join(tmp, 'stub-runuser')
    fs.writeFileSync(stubRunuser, `#!/usr/bin/env node\nimport fs from 'node:fs'\nfs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify(process.argv.slice(2)))\nprocess.exit(0)\n`, { mode: 0o700 })
    fs.chmodSync(stubRunuser, 0o700)
    const rExec = runCli(['--instance', 'prod', '--config-dir', cfgDir, 'key'], {
      HERMES_P2P_TEST_FORCE_ROOT: '1',
      HERMES_P2P_RUNUSER_BIN: stubRunuser
    })
    assert.equal(rExec.status, 0, rExec.stderr)
    const captured = JSON.parse(fs.readFileSync(markerFile, 'utf8'))
    assert.equal(captured[0], '-u')
    assert.equal(captured[1], 'hermes-p2p-prod')
    assert.equal(captured[2], '--')
    // Must NOT have opened or created server.seed before re-execing!
    assert.equal(fs.existsSync(path.join(stateDir, 'server.seed')), false)

    // Refuses KEYHOLDER_USER=root
    fs.writeFileSync(path.join(cfgDir, 'bad.env'), 'KEYHOLDER_USER=root\n', { mode: 0o644 })
    assert.throws(
      () => maybeReexecAsKeyHolder({
        euid: 0,
        instanceName: 'bad',
        configDir: cfgDir,
        scriptPath: CLI_MJS,
        requireRootConfig: false
      }),
      err => err instanceof SafeFsError && err.code === 'BAD_CONFIG'
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('D12 backup & restore: 0600 archive, excludes invites/status, refuses unsafe tar & existing seed without --force, preserves revocations', () => {
  const tmp = mkTempDir('p2p-cli-backup-')
  try {
    const srcState = path.join(tmp, 'src-state')
    const { publicKey } = createOrReadKey(srcState)
    const devA = 'aa'.repeat(32)
    const devB = 'bb'.repeat(32)
    const devC = 'cc'.repeat(32)
    pairDevice(srcState, devA, 'laptop')

    // Add a redeemed record + revoked key + pending invite + status.json
    const redDir = path.join(srcState, 'redeemed')
    fs.mkdirSync(redDir, { mode: 0o700 })
    const invId = '11111111111111111111111111111111'
    fs.writeFileSync(path.join(redDir, `${invId}.json`), JSON.stringify({
      version: 1, id: invId, device_public_key: devB, label: 'phone', redeemed_at: 1700000100
    }, null, 2) + '\n', { mode: 0o600 })
    fs.writeFileSync(path.join(srcState, 'revoked.txt'), `${devC}  # old-tablet\n`, { mode: 0o600 })
    createInvite(srcState, { label: 'ephemeral-inv', ttlSecs: 600 })
    fs.writeFileSync(path.join(srcState, 'status.json'), JSON.stringify({ version: 1, ts: new Date().toISOString() }), { mode: 0o600 })

    const archive = path.join(tmp, 'backup.tar')
    const bk = createStateBackup(srcState, archive, { instanceName: 'prod' })
    assert.equal(bk.public_key, publicKey)
    assert.equal(fs.lstatSync(archive).mode & 0o777, 0o600)

    const tarList = spawnSync('tar', ['-tf', archive], { encoding: 'utf8' }).stdout.trim().split('\n')
    assert.ok(tarList.includes('server.seed'))
    assert.ok(tarList.includes('allow.txt'))
    assert.ok(tarList.includes('revoked.txt'))
    assert.ok(tarList.includes(`redeemed/${invId}.json`))
    assert.ok(!tarList.some(f => f.includes('invites') || f.includes('status.json')), 'invites and status.json must be excluded')

    // Restore to fresh state dir succeeds
    const dstState = path.join(tmp, 'dst-state')
    const rs = restoreStateBackup(dstState, archive)
    assert.equal(rs.public_key, publicKey)
    assert.equal(rs.recovery_dir, null)
    assert.match(rs.warning, /two hosts/i)
    const dstEff = readEffectiveDevices(dstState)
    assert.equal(dstEff.ok, true)
    assert.ok(dstEff.keys.has(devA) && dstEff.keys.has(devB) && !dstEff.keys.has(devC))

    // Restore onto existing seed without --force fails
    assert.throws(() => restoreStateBackup(dstState, archive), /--force/)

    // Add a NEW revocation to dstState before force-restoring older archive of same identity -> MUST NOT resurrect devB!
    fs.appendFileSync(path.join(dstState, 'revoked.txt'), `${devB}  # revoked-after-backup\n`)
    const rsForce = restoreStateBackup(dstState, archive, { force: true })
    assert.ok(rsForce.recovery_dir && fs.existsSync(path.join(rsForce.recovery_dir, 'server.seed')))
    const postEff = readEffectiveDevices(dstState)
    assert.equal(postEff.ok, true)
    assert.ok(!postEff.keys.has(devB), 'force restore of same identity must NEVER resurrect a revoked device')

    // Unsafe tar archives (symlink entry, unexpected entry, .. traversal) are rejected BEFORE activation
    const evilStage = path.join(tmp, 'evil-stage')
    fs.mkdirSync(evilStage, { mode: 0o700 })
    fs.symlinkSync('/etc/passwd', path.join(evilStage, 'server.seed'))
    const evilSymTar = path.join(tmp, 'evil-sym.tar')
    assert.equal(spawnSync('tar', ['-cf', evilSymTar, '-C', evilStage, 'server.seed']).status, 0)
    assert.throws(
      () => restoreStateBackup(path.join(tmp, 'target-sym'), evilSymTar),
      err => err instanceof SafeFsError && err.code === 'UNSAFE_ARCHIVE_ENTRY'
    )

    const evilExtraTar = path.join(tmp, 'evil-extra.tar')
    fs.writeFileSync(path.join(evilStage, 'evil.sh'), '#!/bin/sh\n')
    assert.equal(spawnSync('tar', ['-cf', evilExtraTar, '-C', evilStage, 'evil.sh']).status, 0)
    assert.throws(
      () => restoreStateBackup(path.join(tmp, 'target-extra'), evilExtraTar),
      err => err instanceof SafeFsError && err.code === 'UNSAFE_ARCHIVE_ENTRY'
    )
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CLI helpers: bootstrap parsing, TTL parsing, allowlist parsing, and exit codes', () => {
  assert.equal(parseTtlSecs('10m'), 600)
  assert.equal(parseTtlSecs('1h30m'), 5400)
  assert.equal(parseTtlSecs('24h'), 86400)
  assert.throws(() => parseTtlSecs('0s'))
  assert.throws(() => parseTtlSecs('25h'))
  assert.equal(parseBootstrapList('').length, 3)
  assert.throws(() => parseBootstrapList('host:99999'))

  const ka = 'aa'.repeat(32)
  const kb = 'bb'.repeat(32)
  const parsed = parseAllowlistBytes(Buffer.from(`# hdr\r\n  ${ka.toUpperCase()}  # Mac\r\n${ka}\nbadline\n${kb}\n`))
  assert.deepEqual(parsed.entries, [{ key: ka, label: 'Mac' }, { key: kb, label: '' }])
  assert.equal(parsed.bad_lines, 1)
  assert.equal(parsed.duplicates, 1)

  // Exit code 2 on CLI usage errors
  assert.equal(runCli(['unknown-cmd']).status, 2)
  assert.equal(runCli(['--instance', 'INVALID_NAME', 'status']).status, 2)
  assert.equal(runCli(['pair']).status, 2)
})
