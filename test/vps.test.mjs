import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INSTALL_SH = path.join(REPO, 'install.sh')
const UNIT_KH = path.join(REPO, 'deploy', 'systemd', 'hermes-p2p@.service')
const UNIT_TK = path.join(REPO, 'deploy', 'systemd', 'hermes-p2p-ticketer@.service')
const TMPFILES_TMPL = path.join(REPO, 'deploy', 'systemd', 'hermes-p2p.tmpfiles.conf')

function mkTempDir (prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(d, 0o700)
  return d
}

// Build a realistic release tarball in tmp with src/, bin/, deploy/systemd/, package.json, and a stub node or smoke-test script.
function makeTestReleaseTarball (dir, version, arch, { smokeFail = false } = {}) {
  const stage = path.join(dir, `stage-${version}`)
  fs.mkdirSync(path.join(stage, 'src'), { recursive: true })
  fs.mkdirSync(path.join(stage, 'bin'), { recursive: true })
  fs.mkdirSync(path.join(stage, 'deploy', 'systemd'), { recursive: true })
  fs.mkdirSync(path.join(stage, 'node', 'bin'), { recursive: true })

  // Copy real CLI/state/systemd files; stub server.mjs --smoke-test cleanly so tarball is tiny & fast
  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(stage, 'package.json'))
  fs.copyFileSync(path.join(REPO, 'src', 'state.mjs'), path.join(stage, 'src', 'state.mjs'))
  fs.copyFileSync(path.join(REPO, 'src', 'cli.mjs'), path.join(stage, 'src', 'cli.mjs'))
  fs.copyFileSync(path.join(REPO, 'src', 'ticket-relay.mjs'), path.join(stage, 'src', 'ticket-relay.mjs'))
  fs.copyFileSync(path.join(REPO, 'bin', 'hermes-p2p'), path.join(stage, 'bin', 'hermes-p2p'))
  fs.chmodSync(path.join(stage, 'bin', 'hermes-p2p'), 0o755)
  fs.copyFileSync(UNIT_KH, path.join(stage, 'deploy', 'systemd', 'hermes-p2p@.service'))
  fs.copyFileSync(UNIT_TK, path.join(stage, 'deploy', 'systemd', 'hermes-p2p-ticketer@.service'))

  fs.writeFileSync(
    path.join(stage, 'src', 'server.mjs'),
    smokeFail
      ? 'console.error("simulated smoke failure"); process.exit(1)\n'
      : 'if (process.argv.includes("--smoke-test")) { console.log("p2p-sidecar smoke-test ok"); process.exit(0) }\n',
    { mode: 0o755 }
  )
  // Bundled node shim that execs host node
  fs.writeFileSync(
    path.join(stage, 'node', 'bin', 'node'),
    `#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 }
  )
  fs.chmodSync(path.join(stage, 'node', 'bin', 'node'), 0o755)

  const tarName = `hermes-p2p-v${version}-linux-${arch}.tar.gz`
  const tarPath = path.join(dir, tarName)
  const r = spawnSync('tar', ['-czf', tarPath, '-C', stage, '.'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const sha = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex')
  const sumsPath = path.join(dir, `SHA256SUMS-${version}`)
  fs.writeFileSync(sumsPath, `${sha}  ${tarName}\n`)
  return { tarPath, tarName, sumsPath, sha }
}

// Create fake-root stub commands: systemctl, useradd, groupadd, getent, runuser, loginctl, curl, systemd-tmpfiles, hermes
function makeFakeVpsEnv (tmp, { users = {}, groups = {}, linger = 'yes', curlMap = {} } = {}) {
  const stubBin = path.join(tmp, 'stub-bin')
  const fakeRoot = path.join(tmp, 'root')
  const stateJson = path.join(tmp, 'vps-stub-state.json')
  const callLog = path.join(tmp, 'vps-calls.jsonl')

  fs.mkdirSync(stubBin, { recursive: true })
  fs.mkdirSync(path.join(fakeRoot, 'run', 'systemd', 'system'), { recursive: true })
  fs.mkdirSync(path.join(fakeRoot, 'etc', 'systemd', 'system'), { recursive: true })
  fs.mkdirSync(path.join(fakeRoot, 'etc', 'tmpfiles.d'), { recursive: true })
  fs.mkdirSync(path.join(fakeRoot, 'home'), { recursive: true })

  fs.writeFileSync(stateJson, JSON.stringify({
    users: { root: { uid: 0, home: '/root' }, ...users },
    groups: { root: { gid: 0, members: [] }, ...groups },
    linger,
    curlMap
  }, null, 2))

  function writeStub (name, body) {
    const p = path.join(stubBin, name)
    fs.writeFileSync(p, body, { mode: 0o755 })
    fs.chmodSync(p, 0o755)
    return p
  }

  writeStub('systemctl', `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['systemctl', ...args]) + '\\n')
if (args[0] === 'show') {
  const unit = args[1]
  const ufile = ${JSON.stringify(path.join(fakeRoot, 'etc', 'systemd', 'system'))} + '/' + unit
  if (fs.existsSync(ufile)) {
    const txt = fs.readFileSync(ufile, 'utf8')
    const m = /^User=(.+)$/m.exec(txt)
    if (args.includes('User')) console.log(m ? m[1].trim() : 'root')
  }
}
process.exit(0)
`)

  writeStub('systemd-tmpfiles', `#!/usr/bin/env node
import fs from 'node:fs'
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['systemd-tmpfiles', ...process.argv.slice(2)]) + '\\n')
process.exit(0)
`)

  writeStub('getent', `#!/usr/bin/env node
import fs from 'node:fs'
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateJson)}, 'utf8'))
const [db, key] = process.argv.slice(2)
if (db === 'passwd') {
  let u = st.users[key]
  let name = key
  if (!u) {
    for (const [k, v] of Object.entries(st.users)) {
      if (String(v.uid) === String(key)) { u = v; name = k; break }
    }
  }
  if (!u) process.exit(2)
  console.log(\`\${name}:x:\${u.uid}:\${u.uid}::\${u.home}:/bin/sh\`)
  process.exit(0)
}
if (db === 'group') {
  const g = st.groups[key]
  if (!g) process.exit(2)
  console.log(\`\${key}:x:\${g.gid}:\${(g.members || []).join(',')}\`)
  process.exit(0)
}
process.exit(2)
`)

  writeStub('groupadd', `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['groupadd', ...args]) + '\\n')
const name = args[args.length - 1]
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateJson)}, 'utf8'))
st.groups[name] = { gid: 900 + Object.keys(st.groups).length, members: [] }
fs.writeFileSync(${JSON.stringify(stateJson)}, JSON.stringify(st, null, 2))
process.exit(0)
`)

  writeStub('useradd', `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['useradd', ...args]) + '\\n')
const name = args[args.length - 1]
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateJson)}, 'utf8'))
st.users[name] = { uid: 900 + Object.keys(st.users).length, home: '/nonexistent' }
fs.writeFileSync(${JSON.stringify(stateJson)}, JSON.stringify(st, null, 2))
process.exit(0)
`)

  writeStub('loginctl', `#!/usr/bin/env node
import fs from 'node:fs'
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateJson)}, 'utf8'))
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['loginctl', ...process.argv.slice(2)]) + '\\n')
console.log(st.linger)
process.exit(0)
`)

  // runuser stub logs the target user and executes the command after `--`
  const runuserPath = writeStub('runuser', `#!/usr/bin/env node
import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['runuser', ...args]) + '\\n')
const dashIdx = args.indexOf('--')
if (dashIdx < 0 || dashIdx + 1 >= args.length) process.exit(2)
const cmd = args[dashIdx + 1]
const rest = args.slice(dashIdx + 2)
const r = spawnSync(cmd, rest, { stdio: 'inherit' })
process.exit(r.status ?? 1)
`)

  writeStub('curl', `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['curl', ...args]) + '\\n')
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateJson)}, 'utf8'))
const oIdx = args.indexOf('-o')
const outFile = oIdx >= 0 ? args[oIdx + 1] : null
const url = args.find(a => a.startsWith('http://') || a.startsWith('https://')) || args[args.length - 1]
const base = url.split('/').pop()
const src = st.curlMap[base]
if (!src || !outFile) { console.error('curl stub 404: ' + url); process.exit(22) }
fs.copyFileSync(src, outFile)
process.exit(0)
`)

  const fakeHermes = writeStub('fake-hermes', `#!/bin/sh
if [ "$1" = "gateway" ] && [ "$2" = "tickets" ] && [ "$3" = "--probe" ]; then
  printf '{"protocol":1,"purposes":["native-http","native-profile-create","native-profile-registry","interactive"],"windows_service_session":false}\\n'
  exit 0
fi
exit 1
`)

  return { stubBin, fakeRoot, stateJson, callLog, runuserPath, fakeHermes }
}

test('systemd template units enforce D10 hardening invariants', () => {
  const kh = fs.readFileSync(UNIT_KH, 'utf8')
  const tk = fs.readFileSync(UNIT_TK, 'utf8')
  const tf = fs.readFileSync(TMPFILES_TMPL, 'utf8')

  // Key-holder unit assertions
  assert.match(kh, /^User=hermes-p2p-%i$/m)
  assert.match(kh, /^Group=hermes-p2p-%i$/m)
  assert.match(kh, /^SupplementaryGroups=hermes-p2p-ipc-%i$/m)
  assert.match(kh, /^ProtectSystem=strict$/m)
  assert.match(kh, /^ProtectHome=yes$/m)
  assert.match(kh, /^PrivateTmp=yes$/m)
  assert.match(kh, /^PrivateDevices=yes$/m)
  assert.match(kh, /^NoNewPrivileges=yes$/m)
  assert.match(kh, /^CapabilityBoundingSet=$/m)
  assert.match(kh, /^UMask=0077$/m)
  assert.match(kh, /^RestrictAddressFamilies=.*AF_NETLINK/m, 'AF_NETLINK must be allowed for dht-rpc/udx-native')
  assert.match(kh, /^ReadWritePaths=\/var\/lib\/hermes-p2p\/%i$/m)
  assert.match(kh, /^ReadOnlyPaths=\/run\/hermes-p2p\/%i$/m)
  assert.match(kh, /^MemoryMax=256M$/m)
  assert.ok(!/^MemoryDenyWriteExecute=/m.test(kh), 'MemoryDenyWriteExecute must NOT be set (breaks V8 JIT)')

  // Ticketer unit assertions
  assert.match(tk, /--socket-mode 0660/)
  assert.match(tk, /^NoNewPrivileges=yes$/m)
  assert.match(tk, /^RestrictAddressFamilies=AF_UNIX$/m)
  assert.ok(!/^PrivateTmp=/m.test(tk), 'ticketer must NOT set PrivateTmp (hides /tmp/hermes-gw-* fallback)')
  assert.ok(!/^ProtectHome=/m.test(tk), 'ticketer must NOT set ProtectHome')
  assert.ok(!/^SupplementaryGroups=/m.test(tk), 'ticketer must NEVER join IPC group')

  assert.match(tf, /^d \/run\/hermes-p2p 0755 root root -$/m)
})

test('VPS fake-root install: unit drop-ins, per-instance accounts, cross-instance IPC isolation, idempotency, upgrade/rollback, uninstall', () => {
  const tmp = mkTempDir('p2p-vps-ok-')
  try {
    const rel1 = makeTestReleaseTarball(tmp, '1.0.0-rc.1', 'amd64')
    const rel2 = makeTestReleaseTarball(tmp, '1.0.0-rc.2', 'amd64')
    const gwHome = path.join(tmp, 'alice-home')
    const hermesHome = path.join(gwHome, '.hermes')
    fs.mkdirSync(hermesHome, { recursive: true, mode: 0o700 })

    const vps = makeFakeVpsEnv(tmp, {
      users: { alice: { uid: 1001, home: gwHome } },
      linger: 'no',
      curlMap: {
        [rel1.tarName]: rel1.tarPath,
        [rel2.tarName]: rel2.tarPath,
        SHA256SUMS: rel1.sumsPath
      }
    })

    // Seed a --user systemd unit for auto-detection
    const userUnitDir = path.join(vps.fakeRoot, 'home', 'alice', '.config', 'systemd', 'user')
    fs.mkdirSync(userUnitDir, { recursive: true })
    fs.writeFileSync(path.join(userUnitDir, 'hermes-gateway.service'), `[Service]\nEnvironment=HERMES_HOME=${hermesHome}\nExecStart=${vps.fakeHermes} gateway run\n`)

    const env = {
      ...process.env,
      PATH: `${vps.stubBin}:/usr/local/bin:/usr/bin:/bin`,
      HERMES_P2P_TEST_EUID: '0',
      HERMES_P2P_TEST_ARCH: 'x86_64',
      HERMES_P2P_RUNUSER_BIN: vps.runuserPath,
      HERMES_P2P_SKIP_ELF_CHECK: '1',
      HERMES_P2P_PROC_DIR: path.join(tmp, 'empty-proc'),
      HERMES_P2P_RELEASE_BASE_URL: 'https://releases.example.invalid'
    }
    fs.mkdirSync(env.HERMES_P2P_PROC_DIR)

    // 1. Install instance 'inst1' via curl stub + SHA256SUMS + --smoke-test
    const r1 = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--instance', 'inst1', '--version', '1.0.0-rc.1',
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(r1.status, 0, r1.stdout + r1.stderr)
    assert.match(r1.stderr, /linger is disabled for --user gateway 'alice'/)

    // Verify per-instance accounts & group membership (gw user alice NEVER added to hermes-p2p-ipc-inst1!)
    const stubState = JSON.parse(fs.readFileSync(vps.stateJson, 'utf8'))
    assert.ok(stubState.users['hermes-p2p-inst1'])
    assert.ok(stubState.groups['hermes-p2p-ipc-inst1'])
    assert.deepEqual(stubState.groups['hermes-p2p-ipc-inst1'].members, [], 'gateway user must NEVER be a member of hermes-p2p-ipc-<inst>')

    // Verify InaccessiblePaths drop-in & ticketer drop-in & tmpfiles
    const khDropin = fs.readFileSync(path.join(vps.fakeRoot, 'etc', 'systemd', 'system', 'hermes-p2p@inst1.service.d', 'override.conf'), 'utf8')
    assert.match(khDropin, new RegExp(`^InaccessiblePaths=${hermesHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'))

    const tkDropin = fs.readFileSync(path.join(vps.fakeRoot, 'etc', 'systemd', 'system', 'hermes-p2p-ticketer@inst1.service.d', 'override.conf'), 'utf8')
    assert.match(tkDropin, /^User=alice$/m)
    assert.match(tkDropin, /ExecStartPre=\+\/usr\/bin\/install -d -m 2750 -o alice -g hermes-p2p-ipc-inst1 \/run\/hermes-p2p\/%i/)
    assert.ok(!/SupplementaryGroups/.test(tkDropin))

    const tfConf = fs.readFileSync(path.join(vps.fakeRoot, 'etc', 'tmpfiles.d', 'hermes-p2p-inst1.conf'), 'utf8')
    assert.match(tfConf, /d \/run\/hermes-p2p\/inst1 2750 alice hermes-p2p-ipc-inst1 -/)

    // Verify seed created (0600) and state dir is 0700
    const stateDir1 = path.join(vps.fakeRoot, 'var', 'lib', 'hermes-p2p', 'inst1')
    assert.equal(fs.lstatSync(stateDir1).mode & 0o777, 0o700)
    assert.equal(fs.lstatSync(path.join(stateDir1, 'server.seed')).mode & 0o777, 0o600)
    const seedBefore = fs.readFileSync(path.join(stateDir1, 'server.seed'), 'utf8')

    // Verify cross-instance IPC isolation model: second instance gets distinct user & distinct IPC group!
    const rInst2 = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--instance', 'inst2', '--version', '1.0.0-rc.1',
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rInst2.status, 0, rInst2.stderr)
    const tfConf2 = fs.readFileSync(path.join(vps.fakeRoot, 'etc', 'tmpfiles.d', 'hermes-p2p-inst2.conf'), 'utf8')
    assert.match(tfConf2, /d \/run\/hermes-p2p\/inst2 2750 alice hermes-p2p-ipc-inst2 -/)
    // inst1's key-holder (hermes-p2p-inst1) only has SupplementaryGroups=hermes-p2p-ipc-inst1;
    // /run/hermes-p2p/inst2 is 2750 alice:hermes-p2p-ipc-inst2 -> mode 0 for others -> EACCES cross-instance!
    const stAfter2 = JSON.parse(fs.readFileSync(vps.stateJson, 'utf8'))
    assert.ok(stAfter2.groups['hermes-p2p-ipc-inst1'].gid !== stAfter2.groups['hermes-p2p-ipc-inst2'].gid)

    // 2. Idempotency: re-running install on inst1 succeeds and preserves existing server.seed
    const rIdemp = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--instance', 'inst1', '--version', '1.0.0-rc.1',
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rIdemp.status, 0, rIdemp.stderr)
    assert.equal(fs.readFileSync(path.join(stateDir1, 'server.seed'), 'utf8'), seedBefore)

    // 3. Upgrade to 1.0.0-rc.2 keeps 1.0.0-rc.1 at `previous` for rollback and restarts package units
    const rUpg = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--upgrade', '--version', '1.0.0-rc.2',
      '--tarball', rel2.tarPath, '--sha256sums', rel2.sumsPath, '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rUpg.status, 0, rUpg.stdout + rUpg.stderr)
    assert.ok(fs.readlinkSync(path.join(vps.fakeRoot, 'opt', 'hermes-p2p', 'current')).endsWith('/releases/1.0.0-rc.2'))
    assert.ok(fs.readlinkSync(path.join(vps.fakeRoot, 'opt', 'hermes-p2p', 'previous')).endsWith('/releases/1.0.0-rc.1'))

    // 4. Uninstall keeps state by default; --purge-state without --confirm-instance fails; with match deletes state
    const rUnKeep = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--uninstall', '--instance', 'inst1', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rUnKeep.status, 0, rUnKeep.stderr)
    assert.ok(fs.existsSync(path.join(stateDir1, 'server.seed')), 'uninstall must keep state dir by default')

    const rUnBadPurge = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--uninstall', '--instance', 'inst1', '--purge-state', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rUnBadPurge.status, 2)
    assert.ok(fs.existsSync(path.join(stateDir1, 'server.seed')))

    const rUnPurge = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--uninstall', '--instance', 'inst1', '--purge-state', '--confirm-instance', 'inst1', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rUnPurge.status, 0, rUnPurge.stderr)
    assert.equal(fs.existsSync(stateDir1), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('VPS fake-root safety gates: root-gateway FAIL, checksum mismatch, smoke-gate failure, multi-candidate --yes refusal, proc environ privacy', () => {
  const tmp = mkTempDir('p2p-vps-gates-')
  try {
    const relOk = makeTestReleaseTarball(tmp, '1.0.0-rc.1', 'amd64')
    const relBadSmoke = makeTestReleaseTarball(tmp, '1.0.0-rc.9', 'amd64', { smokeFail: true })
    const gwHome = path.join(tmp, 'bob-home')
    const hermesHome = path.join(gwHome, '.hermes')
    fs.mkdirSync(hermesHome, { recursive: true, mode: 0o700 })

    const vps = makeFakeVpsEnv(tmp, {
      users: { bob: { uid: 1002, home: gwHome }, carol: { uid: 1003, home: path.join(tmp, 'carol') } }
    })

    const fakeProc = path.join(tmp, 'proc')
    fs.mkdirSync(path.join(fakeProc, '4242'), { recursive: true })
    fs.writeFileSync(path.join(fakeProc, '4242', 'cmdline'), `${vps.fakeHermes}\0gateway\0run\0`)
    fs.writeFileSync(path.join(fakeProc, '4242', 'status'), 'Name:\thermes\nUid:\t1002\t1002\t1002\t1002\n')
    fs.writeFileSync(path.join(fakeProc, '4242', 'environ'), `HERMES_HOME=${hermesHome}\0OPENAI_API_KEY=SUPER_SECRET_PROC_ENV_777\0`)

    const env = {
      ...process.env,
      PATH: `${vps.stubBin}:/usr/local/bin:/usr/bin:/bin`,
      HERMES_P2P_TEST_EUID: '0',
      HERMES_P2P_TEST_ARCH: 'x86_64',
      HERMES_P2P_RUNUSER_BIN: vps.runuserPath,
      HERMES_P2P_SKIP_ELF_CHECK: '1',
      HERMES_P2P_PROC_DIR: fakeProc
    }

    // 1. Root gateway -> FAIL by default (D10)
    const rRootFail = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--gateway-user', 'root', '--hermes-home', '/root/.hermes',
      '--hermes-bin', vps.fakeHermes, '--tarball', relOk.tarPath, '--sha256sums', relOk.sumsPath,
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rRootFail.status, 1)
    assert.match(rRootFail.stderr, /runs as root; refusing install/)

    // With --allow-root-gateway -> succeeds with loud I2 void warning (--dry-run)
    const rRootAllow = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--gateway-user', 'root', '--hermes-home', '/root/.hermes',
      '--hermes-bin', vps.fakeHermes, '--allow-root-gateway', '--dry-run', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rRootAllow.status, 0, rRootAllow.stderr)
    assert.match(rRootAllow.stderr, /I2.*VOID/i)

    // 2. Checksum mismatch fails BEFORE unpacking
    const badSums = path.join(tmp, 'BAD_SHA256SUMS')
    fs.writeFileSync(badSums, `${'0'.repeat(64)}  ${relOk.tarName}\n`)
    const rBadSha = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--gateway-user', 'bob', '--hermes-home', hermesHome,
      '--hermes-bin', vps.fakeHermes, '--tarball', relOk.tarPath, '--sha256sums', badSums,
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rBadSha.status, 1)
    assert.match(rBadSha.stderr, /SHA256 checksum mismatch/)
    assert.equal(fs.existsSync(path.join(vps.fakeRoot, 'opt', 'hermes-p2p', 'current')), false)

    // 3. Smoke-test failure refuses to flip `current` symlink
    const rBadSmoke = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--version', '1.0.0-rc.9', '--gateway-user', 'bob', '--hermes-home', hermesHome,
      '--hermes-bin', vps.fakeHermes, '--tarball', relBadSmoke.tarPath, '--sha256sums', relBadSmoke.sumsPath,
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rBadSmoke.status, 1)
    assert.match(rBadSmoke.stderr, /smoke-test FAILED/)
    assert.equal(fs.existsSync(path.join(vps.fakeRoot, 'opt', 'hermes-p2p', 'current')), false)

    // 4. Process detection reads ONLY HERMES_HOME and NEVER prints /proc/<pid>/environ secrets
    const rProc = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--dry-run', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rProc.status, 0, rProc.stderr)
    assert.match(rProc.stderr, /gw_user=bob/)
    assert.ok(!rProc.stdout.includes('SUPER_SECRET_PROC_ENV_777') && !rProc.stderr.includes('SUPER_SECRET_PROC_ENV_777'))

    // 5. Multiple gateway candidates with --yes -> exit 2 (refuses to guess!)
    const uSysDir = path.join(vps.fakeRoot, 'etc', 'systemd', 'system')
    fs.writeFileSync(path.join(uSysDir, 'hermes-gateway-carol.service'), `[Service]\nUser=carol\nEnvironment=HERMES_HOME=${tmp}/carol/.hermes\nExecStart=${vps.fakeHermes} gateway run\n`)
    const rMulti = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--dry-run', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rMulti.status, 2)
    assert.match(rMulti.stderr, /multiple Hermes gateway candidates/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
