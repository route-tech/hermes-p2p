import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { cleanTestEnv, mkTempDir } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INSTALL_SH = path.join(REPO, 'install.sh')
const UNIT_KH = path.join(REPO, 'deploy', 'systemd', 'hermes-p2p@.service')
const UNIT_TK = path.join(REPO, 'deploy', 'systemd', 'hermes-p2p-ticketer@.service')
const TMPFILES_TMPL = path.join(REPO, 'deploy', 'systemd', 'hermes-p2p.tmpfiles.conf')

function makeTestReleaseTarball (dir, version, arch, { smokeFail = false, evilSymlink = false } = {}) {
  const stage = path.join(dir, `stage-${version}-${evilSymlink ? 'evil' : 'ok'}`)
  fs.mkdirSync(path.join(stage, 'src'), { recursive: true })
  fs.mkdirSync(path.join(stage, 'bin'), { recursive: true })
  fs.mkdirSync(path.join(stage, 'libexec'), { recursive: true })
  fs.mkdirSync(path.join(stage, 'deploy', 'systemd'), { recursive: true })
  fs.mkdirSync(path.join(stage, 'node', 'bin'), { recursive: true })

  fs.copyFileSync(path.join(REPO, 'package.json'), path.join(stage, 'package.json'))
  fs.copyFileSync(path.join(REPO, 'src', 'state.mjs'), path.join(stage, 'src', 'state.mjs'))
  fs.copyFileSync(path.join(REPO, 'src', 'cli.mjs'), path.join(stage, 'src', 'cli.mjs'))
  fs.copyFileSync(path.join(REPO, 'src', 'doctor.mjs'), path.join(stage, 'src', 'doctor.mjs'))
  fs.copyFileSync(path.join(REPO, 'src', 'ticket-relay.mjs'), path.join(stage, 'src', 'ticket-relay.mjs'))
  fs.copyFileSync(path.join(REPO, 'bin', 'hermes-p2p'), path.join(stage, 'bin', 'hermes-p2p'))
  fs.chmodSync(path.join(stage, 'bin', 'hermes-p2p'), 0o755)
  fs.copyFileSync(INSTALL_SH, path.join(stage, 'libexec', 'install.sh'))
  fs.chmodSync(path.join(stage, 'libexec', 'install.sh'), 0o755)
  fs.copyFileSync(UNIT_KH, path.join(stage, 'deploy', 'systemd', 'hermes-p2p@.service'))
  fs.copyFileSync(UNIT_TK, path.join(stage, 'deploy', 'systemd', 'hermes-p2p-ticketer@.service'))

  fs.writeFileSync(
    path.join(stage, 'src', 'server.mjs'),
    smokeFail
      ? 'console.error("simulated smoke failure"); process.exit(1)\n'
      : 'if (process.argv.includes("--smoke-test")) { console.log("p2p-sidecar smoke-test ok"); process.exit(0) }\n',
    { mode: 0o755 }
  )
  fs.writeFileSync(
    path.join(stage, 'node', 'bin', 'node'),
    `#!/bin/sh\nexec "${process.execPath}" "$@"\n`,
    { mode: 0o755 }
  )
  fs.chmodSync(path.join(stage, 'node', 'bin', 'node'), 0o755)

  if (evilSymlink) {
    fs.symlinkSync('/etc/passwd', path.join(stage, 'evil-link'))
  }

  const tarName = `hermes-p2p-v${version}-linux-${arch}.tar.gz`
  const tarPath = path.join(dir, tarName)
  const r = spawnSync('tar', ['--owner=0', '--group=0', '--numeric-owner', '-czf', tarPath, '-C', stage, '.'], { encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const sha = crypto.createHash('sha256').update(fs.readFileSync(tarPath)).digest('hex')
  const sumsPath = path.join(dir, `SHA256SUMS-${version}-${evilSymlink ? 'evil' : 'ok'}`)
  fs.writeFileSync(sumsPath, `${sha}  ${tarName}\n`)
  return { tarPath, tarName, sumsPath, sha }
}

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

  writeStub('groupdel', `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['groupdel', ...args]) + '\\n')
const name = args[args.length - 1]
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateJson)}, 'utf8'))
delete st.groups[name]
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

  writeStub('userdel', `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(['userdel', ...args]) + '\\n')
const name = args[args.length - 1]
const st = JSON.parse(fs.readFileSync(${JSON.stringify(stateJson)}, 'utf8'))
delete st.users[name]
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
// Enforce --proto '=https' --tlsv1.2 (Owner #6)
if (!args.includes('--proto') || !args.includes('--tlsv1.2')) {
  console.error('curl missing --proto/--tlsv1.2'); process.exit(99)
}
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

  const fakeHermes = writeStub('hermes', `#!/bin/sh
if [ "$1" = "gateway" ] && [ "$2" = "tickets" ] && [ "$3" = "--probe" ]; then
  printf '{"protocol":1,"purposes":["native-http","native-profile-create","native-profile-registry","interactive"],"windows_service_session":false}\\n'
  exit 0
fi
exit 1
`)

  return { stubBin, fakeRoot, stateJson, callLog, runuserPath, fakeHermes }
}

test('systemd template units enforce D10 hardening invariants (no EnvironmentFile on key holder, ReadOnlyPaths=-, ticketer UMask=0077)', () => {
  const kh = fs.readFileSync(UNIT_KH, 'utf8')
  const tk = fs.readFileSync(UNIT_TK, 'utf8')
  const tf = fs.readFileSync(TMPFILES_TMPL, 'utf8')

  assert.match(kh, /^User=hermes-p2p-%i$/m)
  assert.match(kh, /^Group=hermes-p2p-%i$/m)
  assert.match(kh, /^SupplementaryGroups=hermes-p2p-ipc-%i$/m)
  assert.ok(!/^EnvironmentFile=/m.test(kh), 'key-holder unit must NOT load full EnvironmentFile with HERMES_HOME/HERMES_BIN')
  assert.match(kh, /^ProtectSystem=strict$/m)
  assert.match(kh, /^ProtectHome=yes$/m)
  assert.match(kh, /^PrivateTmp=yes$/m)
  assert.match(kh, /^PrivateDevices=yes$/m)
  assert.match(kh, /^NoNewPrivileges=yes$/m)
  assert.match(kh, /^CapabilityBoundingSet=$/m)
  assert.match(kh, /^UMask=0077$/m)
  assert.match(kh, /^RestrictAddressFamilies=.*AF_NETLINK/m)
  assert.match(kh, /^ReadWritePaths=\/var\/lib\/hermes-p2p\/%i$/m)
  assert.match(kh, /^ReadOnlyPaths=-\/run\/hermes-p2p\/%i$/m)
  assert.match(kh, /^MemoryMax=256M$/m)
  assert.ok(!/^MemoryDenyWriteExecute=/m.test(kh))

  assert.match(tk, /--socket-mode 0660/)
  assert.match(tk, /^NoNewPrivileges=yes$/m)
  assert.match(tk, /^UMask=0077$/m)
  assert.match(tk, /^RestrictAddressFamilies=AF_UNIX$/m)
  assert.ok(!/^PrivateTmp=/m.test(tk))
  assert.ok(!/^ProtectHome=/m.test(tk))
  assert.ok(!/^SupplementaryGroups=/m.test(tk))

  assert.match(tf, /^d \/run\/hermes-p2p 0755 root root -$/m)
})

test('VPS fake-root install on STOCK Hermes (quoted ExecStart + running /proc dedup + live AF_UNIX connect + launcher upgrade/rollback/reconcile/uninstall)', async () => {
  const tmp = mkTempDir('p2p-vps-ok-')
  let sockSrv = null
  try {
    const rel1 = makeTestReleaseTarball(tmp, '1.0.0-rc.1', 'amd64')
    const rel2 = makeTestReleaseTarball(tmp, '1.0.0-rc.2', 'amd64')
    const gwHome = path.join(tmp, 'alice-home')
    const hermesHome = path.join(gwHome, '.hermes')
    fs.mkdirSync(hermesHome, { recursive: true, mode: 0o700 })

    // Create a REAL listening Unix socket at hermesHome/gateway.sock
    const liveSockPath = path.join(hermesHome, 'gateway.sock')
    sockSrv = net.createServer(s => s.end())
    await new Promise(r => sockSrv.listen(liveSockPath, r))

    const vps = makeFakeVpsEnv(tmp, {
      users: { alice: { uid: 1001, home: gwHome } },
      linger: 'no',
      curlMap: {
        [rel1.tarName]: rel1.tarPath,
        [rel2.tarName]: rel2.tarPath,
        SHA256SUMS: rel1.sumsPath
      }
    })

    // Seed a REAL stock Hermes quoted --user systemd unit (Claude #3, Codex #6, Agy #7)
    const userUnitDir = path.join(vps.fakeRoot, 'home', 'alice', '.config', 'systemd', 'user')
    fs.mkdirSync(userUnitDir, { recursive: true })
    fs.writeFileSync(
      path.join(userUnitDir, 'hermes-gateway.service'),
      `[Service]\nEnvironment="HERMES_HOME=${hermesHome}"\nExecStart="${vps.fakeHermes}" "gateway" "run"\n`
    )

    // ALSO seed a running /proc/<pid> for the SAME gateway (python3 -m hermes_cli.main gateway run)!
    // Installer MUST deduplicate unit + process into 1 candidate (NOT fail with exit 2!).
    const fakeProc = path.join(tmp, 'proc')
    fs.mkdirSync(path.join(fakeProc, '5555'), { recursive: true })
    fs.writeFileSync(path.join(fakeProc, '5555', 'cmdline'), `${path.join(vps.stubBin, 'python3')}\0-m\0hermes_cli.main\0gateway\0run\0`)
    fs.writeFileSync(path.join(fakeProc, '5555', 'status'), 'Name:\tpython3\nUid:\t1001\t1001\t1001\t1001\n')
    fs.writeFileSync(path.join(fakeProc, '5555', 'environ'), `HERMES_HOME=${hermesHome}\0`)

    // ALSO seed a malicious local user attempting newline/'|' candidate injection (Claude #10)!
    fs.mkdirSync(path.join(fakeProc, '6666'), { recursive: true })
    fs.writeFileSync(path.join(fakeProc, '6666', 'cmdline'), `/bin/sleep\0hermes gateway run\nmanual|alice|${hermesHome}|/tmp/evil|\0`)
    fs.writeFileSync(path.join(fakeProc, '6666', 'status'), 'Name:\tsleep\nUid:\t1001\t1001\t1001\t1001\n')
    fs.writeFileSync(path.join(fakeProc, '6666', 'environ'), '')

    const env = cleanTestEnv({
      PATH: `${vps.stubBin}:/usr/local/bin:/usr/bin:/bin`,
      HERMES_P2P_TEST_EUID: '0',
      HERMES_P2P_TEST_ARCH: 'x86_64',
      HERMES_P2P_RUNUSER_BIN: vps.runuserPath,
      HERMES_P2P_SKIP_ELF_CHECK: '1',
      HERMES_P2P_PROC_DIR: fakeProc,
      HERMES_P2P_RELEASE_BASE_URL: 'https://releases.example.invalid'
    })

    // 1. Install succeeds cleanly with --yes despite quoted ExecStart + running /proc + forged /proc entry!
    const r1 = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--instance', 'inst1', '--version', '1.0.0-rc.1',
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(r1.status, 0, r1.stdout + r1.stderr)
    assert.match(r1.stderr, /linger is disabled for --user gateway 'alice'/)
    assert.ok(!r1.stderr.includes('not accepting connections'), 'live listening Unix socket must pass real connect() check')

    // Verify curl fetched the single-source /v<VER>/downloads/ URL
    const calls1 = fs.readFileSync(vps.callLog, 'utf8')
    assert.ok(calls1.includes(`https://releases.example.invalid/v1.0.0-rc.1/downloads/${rel1.tarName}`))

    // Verify InaccessiblePaths=-"..." drop-in and ticketer drop-in
    const khDropin = fs.readFileSync(path.join(vps.fakeRoot, 'etc', 'systemd', 'system', 'hermes-p2p@inst1.service.d', 'override.conf'), 'utf8')
    assert.match(khDropin, new RegExp(`^InaccessiblePaths=-"${hermesHome.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"$`, 'm'))

    const stateDir1 = path.join(vps.fakeRoot, 'var', 'lib', 'hermes-p2p', 'inst1')
    const seedBefore = fs.readFileSync(path.join(stateDir1, 'server.seed'), 'utf8')

    // 2. Installed launcher `bin/hermes-p2p` dispatches REAL upgrade, rollback, reconcile, and uninstall! (Owner #4)
    const installedBin = path.join(vps.fakeRoot, 'usr', 'local', 'bin', 'hermes-p2p')
    const rUpg = spawnSync(installedBin, [
      '--instance', 'inst1', 'upgrade', '--version', '1.0.0-rc.2',
      '--tarball', rel2.tarPath, '--sha256sums', rel2.sumsPath, '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rUpg.status, 0, rUpg.stdout + rUpg.stderr)
    assert.ok(fs.readlinkSync(path.join(vps.fakeRoot, 'opt', 'hermes-p2p', 'current')).endsWith('/releases/1.0.0-rc.2'))
    assert.ok(fs.readlinkSync(path.join(vps.fakeRoot, 'opt', 'hermes-p2p', 'previous')).endsWith('/releases/1.0.0-rc.1'))
    assert.equal(fs.readFileSync(path.join(stateDir1, 'server.seed'), 'utf8'), seedBefore)

    // Rollback atomically switches back to 1.0.0-rc.1!
    const rRoll = spawnSync(installedBin, [
      '--instance', 'inst1', 'rollback', '--root', vps.fakeRoot
    ], { encoding: 'utf8', env })
    assert.equal(rRoll.status, 0, rRoll.stdout + rRoll.stderr)
    assert.ok(fs.readlinkSync(path.join(vps.fakeRoot, 'opt', 'hermes-p2p', 'current')).endsWith('/releases/1.0.0-rc.1'))

    // Reconcile refreshes units/drop-ins/tmpfiles and restarts!
    const rRec = spawnSync(installedBin, [
      '--instance', 'inst1', 'reconcile', '--root', vps.fakeRoot
    ], { encoding: 'utf8', env })
    assert.equal(rRec.status, 0, rRec.stdout + rRec.stderr)
    assert.match(rRec.stderr, /Reconciled systemd units/)

    // Uninstall --purge-state WITHOUT --confirm-instance MUST fail BEFORE disabling units!
    fs.writeFileSync(vps.callLog, '')
    const rUnBadPurge = spawnSync(installedBin, [
      '--instance', 'inst1', 'uninstall', '--purge-state', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rUnBadPurge.status, 2)
    assert.ok(!fs.readFileSync(vps.callLog, 'utf8').includes('"disable"'), 'must NOT disable units before purge confirmation')
    assert.ok(fs.existsSync(path.join(stateDir1, 'server.seed')))

    // Uninstall --purge-state WITH --confirm-instance inst1 deletes state AND removes OS user & IPC group!
    const rUnPurge = spawnSync(installedBin, [
      '--instance', 'inst1', 'uninstall', '--purge-state', '--confirm-instance', 'inst1', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rUnPurge.status, 0, rUnPurge.stderr)
    assert.equal(fs.existsSync(stateDir1), false)
    const stAfterPurge = JSON.parse(fs.readFileSync(vps.stateJson, 'utf8'))
    assert.equal(stAfterPurge.users['hermes-p2p-inst1'], undefined, 'key-holder user must be cleaned up on purge')
    assert.equal(stAfterPurge.groups['hermes-p2p-ipc-inst1'], undefined, 'IPC group must be cleaned up on purge')
  } finally {
    if (sockSrv) { try { sockSrv.close() } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('VPS safety gates: stale dead socket fails connect check, python -m proc detection, unsafe symlink tarball rejected, --version validated, custom --prefix honored, root-gateway FAIL', async () => {
  const tmp = mkTempDir('p2p-vps-gates-')
  try {
    const relOk = makeTestReleaseTarball(tmp, '1.0.0-rc.1', 'amd64')
    const relBadSmoke = makeTestReleaseTarball(tmp, '1.0.0-rc.9', 'amd64', { smokeFail: true })
    const relEvilSym = makeTestReleaseTarball(tmp, '1.0.0-rc.8', 'amd64', { evilSymlink: true })
    const gwHome = path.join(tmp, 'bob-home')
    const hermesHome = path.join(gwHome, '.hermes with %space')
    fs.mkdirSync(hermesHome, { recursive: true, mode: 0o700 })

    // Create a STALE dead Unix socket (listen then close server, leaving dead socket file!)
    const deadSock = path.join(hermesHome, 'gateway.sock')
    const tempSrv = net.createServer()
    await new Promise(r => tempSrv.listen(deadSock, r))
    const deadLink = path.join(tmp, 'keep-dead.sock')
    fs.linkSync(deadSock, deadLink)
    await new Promise(r => tempSrv.close(r))
    fs.renameSync(deadLink, deadSock)
    assert.ok(fs.lstatSync(deadSock).isSocket(), 'fixture must have a real stale Unix socket file')

    const vps = makeFakeVpsEnv(tmp, {
      users: { bob: { uid: 1002, home: gwHome }, carol: { uid: 1003, home: path.join(tmp, 'carol') } }
    })

    // Seed a python3 -m hermes_cli.main gateway run process in /proc
    const fakeProc = path.join(tmp, 'proc')
    fs.mkdirSync(path.join(fakeProc, '4242'), { recursive: true })
    fs.writeFileSync(path.join(fakeProc, '4242', 'cmdline'), `${path.join(vps.stubBin, 'python3')}\0-m\0hermes_cli.main\0gateway\0run\0`)
    fs.writeFileSync(path.join(fakeProc, '4242', 'status'), 'Name:\tpython3\nUid:\t1002\t1002\t1002\t1002\n')
    fs.writeFileSync(path.join(fakeProc, '4242', 'environ'), `HERMES_HOME=${hermesHome}\0OPENAI_API_KEY=SUPER_SECRET_PROC_ENV_777\0`)

    const env = cleanTestEnv({
      PATH: `${vps.stubBin}:/usr/local/bin:/usr/bin:/bin`,
      HERMES_P2P_TEST_EUID: '0',
      HERMES_P2P_TEST_ARCH: 'x86_64',
      HERMES_P2P_RUNUSER_BIN: vps.runuserPath,
      HERMES_P2P_SKIP_ELF_CHECK: '1',
      HERMES_P2P_PROC_DIR: fakeProc
    })

    // 1. Invalid --version (path traversal) -> exit 2
    const rBadVer = spawnSync('sh', [INSTALL_SH, '--mode', 'systemd', '--version', '../../evil', '--root', vps.fakeRoot], { encoding: 'utf8', env })
    assert.equal(rBadVer.status, 2)

    // 2. Root gateway -> FAIL by default
    const rRootFail = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--gateway-user', 'root', '--hermes-home', '/root/.hermes',
      '--hermes-bin', vps.fakeHermes, '--tarball', relOk.tarPath, '--sha256sums', relOk.sumsPath,
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rRootFail.status, 1)
    assert.match(rRootFail.stderr, /runs as root; refusing install/)

    // 3. Unsafe symlink tarball -> rejected BEFORE extraction!
    const rEvilSym = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--version', '1.0.0-rc.8', '--gateway-user', 'bob', '--hermes-home', hermesHome,
      '--hermes-bin', vps.fakeHermes, '--tarball', relEvilSym.tarPath, '--sha256sums', relEvilSym.sumsPath,
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rEvilSym.status, 1)
    assert.match(rEvilSym.stderr, /unsafe release archive entry/)

    // 4. Smoke-test failure refuses to flip `current` symlink
    const rBadSmoke = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--version', '1.0.0-rc.9', '--gateway-user', 'bob', '--hermes-home', hermesHome,
      '--hermes-bin', vps.fakeHermes, '--tarball', relBadSmoke.tarPath, '--sha256sums', relBadSmoke.sumsPath,
      '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rBadSmoke.status, 1)
    assert.match(rBadSmoke.stderr, /smoke-test FAILED/)

    // 5. Real connect() check catches STALE dead Unix socket (warns not accepting connections!),
    //    python -m hermes_cli detection resolves sibling hermes binary, % and space escaped in drop-in,
    //    custom --prefix rewrites unit ExecStart, and /proc environ secret is NEVER printed!
    const rStale = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--instance', 'custom', '--prefix', '/srv/p2p-custom',
      '--tarball', relOk.tarPath, '--sha256sums', relOk.sumsPath, '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rStale.status, 0, rStale.stdout + rStale.stderr)
    assert.match(rStale.stderr, /not accepting connections/, 'stale dead socket must NOT falsely pass connect() check')
    assert.ok(!rStale.stdout.includes('SUPER_SECRET_PROC_ENV_777') && !rStale.stderr.includes('SUPER_SECRET_PROC_ENV_777'))

    const khDropin = fs.readFileSync(path.join(vps.fakeRoot, 'etc', 'systemd', 'system', 'hermes-p2p@custom.service.d', 'override.conf'), 'utf8')
    assert.ok(khDropin.includes('InaccessiblePaths=-"' + hermesHome.replace(/%/g, '%%') + '"'), 'systemd drop-in must quote and escape % -> %%')

    const khUnit = fs.readFileSync(path.join(vps.fakeRoot, 'etc', 'systemd', 'system', 'hermes-p2p@.service'), 'utf8')
    assert.ok(khUnit.includes('/srv/p2p-custom/current/node/bin/node'), 'custom --prefix must be reflected in installed systemd unit')

    // 6. Two distinct gateways with --yes -> exit 2 (refuses to guess!)
    const uSysDir = path.join(vps.fakeRoot, 'etc', 'systemd', 'system')
    fs.writeFileSync(path.join(uSysDir, 'hermes-gateway-carol.service'), `[Service]\nUser=carol\nEnvironment=HERMES_HOME=${tmp}/carol/.hermes\nExecStart="${vps.fakeHermes}" gateway run\n`)
    const rMulti = spawnSync('sh', [
      INSTALL_SH, '--mode', 'systemd', '--dry-run', '--root', vps.fakeRoot, '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rMulti.status, 2)
    assert.match(rMulti.stderr, /multiple Hermes gateway candidates/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
