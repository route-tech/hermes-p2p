import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runDockerInit } from '../src/init-docker.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const INSTALL_SH = path.join(REPO, 'install.sh')
const STATIC_COMPOSE = path.join(REPO, 'deploy', 'docker', 'compose.p2p.yml')
const RELAY_SRC = path.join(REPO, 'src', 'ticket-relay.mjs')

function mkTempDir (prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(d, 0o700)
  return d
}

// Static isolation audit of a generated or static docker-compose.yml (D7, D8, D9).
function auditDockerCompose (composeText, { expectedHermesHome = null, expectHostNet = false, expectContainerId = null } = {}) {
  const issues = []
  if (/docker\.sock/.test(composeText)) issues.push('compose references docker.sock')
  if (/\benv_file\s*:/.test(composeText)) issues.push('compose uses env_file')
  if (/\bprivileged\s*:\s*true/i.test(composeText)) issues.push('compose uses privileged: true')
  if (/\bvolumes_from\s*:/.test(composeText)) issues.push('compose uses volumes_from')

  // Split by service blocks under services:
  const servicesIdx = composeText.indexOf('\nservices:')
  assert.ok(servicesIdx >= 0, 'compose missing services: section')
  const volumesIdx = composeText.indexOf('\nvolumes:', servicesIdx)
  const svcSection = composeText.slice(servicesIdx, volumesIdx > 0 ? volumesIdx : composeText.length)

  function extractService (name) {
    const re = new RegExp(`\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [a-z0-9-]+:|\\n?$)`)
    const m = re.exec(svcSection)
    return m ? m[1] : null
  }

  const initBlock = extractService('hermes-p2p-init')
  const tickBlock = extractService('hermes-p2p-ticketer')
  const khBlock = extractService('hermes-p2p')

  if (!initBlock) issues.push('missing hermes-p2p-init service')
  if (!tickBlock) issues.push('missing hermes-p2p-ticketer service')
  if (!khBlock) issues.push('missing hermes-p2p key-holder service')

  if (initBlock) {
    if (!/network_mode:\s*none/.test(initBlock)) issues.push('init must set network_mode: none')
    if (!/CHOWN/.test(initBlock) || !/FOWNER/.test(initBlock) || !/DAC_OVERRIDE/.test(initBlock)) {
      issues.push('init missing expected narrow capabilities')
    }
    if (expectedHermesHome && initBlock.includes(expectedHermesHome)) {
      issues.push('init must NEVER mount Hermes home')
    }
  }

  if (tickBlock) {
    if (!/cap_drop:[\s\S]*?- ALL/.test(tickBlock)) issues.push('ticketer missing cap_drop ALL')
    if (!/no-new-privileges:true/.test(tickBlock)) issues.push('ticketer missing no-new-privileges')
    if (!/\/usr\/local\/bin\/node/.test(tickBlock)) issues.push('ticketer must use absolute /usr/local/bin/node entrypoint')
    if (/p2p_state/.test(tickBlock)) issues.push('ticketer must NEVER mount p2p_state')
    if (!/p2p_relay:\/opt\/hermes-p2p-relay:ro/.test(tickBlock)) issues.push('ticketer must mount relay volume :ro')
    if (!/image:\s*".*@sha256:/.test(tickBlock) && !/image:\s*".*sha256:/.test(tickBlock) && !/HERMES_IMAGE_DIGEST/.test(tickBlock)) {
      issues.push('ticketer image must be pinned by sha256 digest')
    }
  }

  if (khBlock) {
    if (!/read_only:\s*true/.test(khBlock)) issues.push('key holder missing read_only: true')
    if (!/cap_drop:[\s\S]*?- ALL/.test(khBlock)) issues.push('key holder missing cap_drop ALL')
    if (!/no-new-privileges:true/.test(khBlock)) issues.push('key holder missing no-new-privileges')
    if (expectedHermesHome && khBlock.includes(expectedHermesHome)) {
      issues.push('key holder must NEVER mount Hermes home')
    }
    if (/hermes_home/.test(khBlock)) issues.push('key holder must NEVER reference hermes_home volume')
    if (!/p2p_ipc:\/run\/hermes-p2p:ro/.test(khBlock)) issues.push('key holder must mount ipc volume :ro')
    if (expectHostNet) {
      if (!/network_mode:\s*"?host"?/.test(khBlock)) issues.push('key holder expected network_mode: host')
    }
    if (expectContainerId) {
      if (!khBlock.includes(`container:${expectContainerId}`)) {
        issues.push(`key holder network_mode must be pinned by ID container:${expectContainerId}`)
      }
    }
  }

  return issues
}

// Create a stub `docker` binary backed by a JSON state file containing canned inspect objects.
function makeStubDocker (binDir, stateFile, logFile) {
  const dockerPath = path.join(binDir, 'docker')
  const script = `#!/usr/bin/env node
import fs from 'node:fs'

const stateFile = ${JSON.stringify(stateFile)}
const logFile = ${JSON.stringify(logFile)}
const args = process.argv.slice(2)

fs.appendFileSync(logFile, JSON.stringify(args) + '\\n')
const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'))

function findContainer (ref) {
  return state.containers.find(c => c.Name === '/' + ref || c.Name === ref || c.Id === ref || c.Id.startsWith(ref))
}

if (args[0] === 'info') {
  console.log('Server Version: 27.0.0')
  process.exit(0)
}

if (args[0] === 'ps') {
  const fmtIdx = args.indexOf('--format')
  const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : ''
  const filters = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--filter' && args[i + 1]) filters.push(args[i + 1])
  }
  let list = state.containers
  if (filters.length > 0) {
    list = (state.managed || []).filter(c => filters.every(f => {
      if (f.startsWith('label=')) {
        const kv = f.slice(6)
        const eq = kv.indexOf('=')
        return c.Labels && c.Labels[kv.slice(0, eq)] === kv.slice(eq + 1)
      }
      return true
    }))
  }
  for (const c of list) {
    if (fmt.includes('{{.Names}}|{{.Image}}|{{.Labels}}')) {
      const lbls = Object.entries(c.Config?.Labels || {}).map(([k, v]) => k + '=' + v).join(',')
      console.log(c.Name.replace(/^\\//, '') + '|' + c.Config.Image + '|' + lbls)
    } else if (fmt.includes('{{.ID}}|{{.State}}')) {
      console.log(c.Id + '|' + c.State)
    }
  }
  process.exit(0)
}

if (args[0] === 'inspect') {
  const fmtIdx = args.indexOf('--format')
  const fmt = fmtIdx >= 0 ? args[fmtIdx + 1] : ''
  const target = args[args.length - 1]
  const c = findContainer(target)
  if (!c) { console.error('No such object: ' + target); process.exit(1) }
  if (fmt === '{{.Id}}') console.log(c.Id)
  else if (fmt === '{{.Name}}') console.log(c.Name)
  else if (fmt === '{{.Config.Image}}') console.log(c.Config.Image)
  else if (fmt === '{{.Image}}') console.log(c.Image)
  else if (fmt === '{{.HostConfig.NetworkMode}}') console.log(c.HostConfig.NetworkMode)
  else if (fmt.includes('.Config.Env')) {
    for (const e of (c.Config.Env || [])) console.log(e)
  } else if (fmt.includes('.Mounts')) {
    for (const m of (c.Mounts || [])) {
      console.log([m.Type, m.Name || '', m.Source || '', m.Destination || '', String(Boolean(m.RW))].join('|'))
    }
  }
  process.exit(0)
}

if (args[0] === 'image' && args[1] === 'inspect') {
  const target = args[args.length - 1]
  const digest = (state.imageDigests && state.imageDigests[target]) || ''
  console.log(digest)
  process.exit(0)
}

if (args[0] === 'run') {
  // Handle uid/socket-pointer probe one-shot
  if (args.includes('--entrypoint') && args[args.indexOf('--entrypoint') + 1] === '/bin/sh') {
    if (state.socketPtrOutside) console.log('SOCK_PTR_OUTSIDE=' + state.socketPtrOutside)
    console.log('UID_GID=' + (state.detectedUidGid || '10000:10000'))
    process.exit(0)
  }
  // Handle relay-version cat
  if (args.includes('/relay/.relay-version')) {
    console.log(state.relayVersion || 'version=1.0.0-rc.1\\nsha256=aaa\\n')
    process.exit(0)
  }
  // Handle keyholder one-shot CLI
  console.log('ONE_SHOT_OK ' + args.slice(-3).join(' '))
  process.exit(0)
}

if (args[0] === 'exec') {
  console.log('EXEC_OK ' + args.slice(-3).join(' '))
  process.exit(0)
}

if (args[0] === 'compose') {
  if (args.includes('key')) {
    console.log('aa'.repeat(32))
    process.exit(0)
  }
  if (args.includes('hermes-p2p-init') && state.nextRelayVersion) {
    state.relayVersion = state.nextRelayVersion
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
  }
  process.exit(0)
}

if (args[0] === 'volume') {
  process.exit(0)
}

process.exit(0)
`
  fs.writeFileSync(dockerPath, script, { mode: 0o755 })
  fs.chmodSync(dockerPath, 0o755)
}

test('init-docker.mjs: validates volumes, refuses unexpected contents/symlinks/root-uid, publishes relay atomically', () => {
  const tmp = mkTempDir('p2p-init-docker-')
  try {
    const stateDir = path.join(tmp, 'state')
    const ipcDir = path.join(tmp, 'ipc')
    const relayDir = path.join(tmp, 'relay')
    for (const d of [stateDir, ipcDir, relayDir]) {
      fs.mkdirSync(d, { mode: 0o755 })
    }

    const chownCalls = []
    const res1 = runDockerInit({
      stateDir,
      ipcDir,
      relayDir,
      relaySrc: RELAY_SRC,
      version: '1.0.0-rc.1',
      uid: '10000',
      gid: '10000',
      euid: process.geteuid(),
      chownFn: (p, u, g) => chownCalls.push({ p, u, g })
    })
    assert.equal(res1.ok, true)
    assert.equal(res1.relayChanged, true)
    assert.equal(fs.lstatSync(path.join(relayDir, 'ticket-relay.mjs')).mode & 0o777, 0o644)
    assert.match(fs.readFileSync(path.join(relayDir, '.relay-version'), 'utf8'), /^version=1\.0\.0-rc\.1\nsha256=[0-9a-f]{64}\n$/)
    assert.equal(fs.lstatSync(ipcDir).mode & 0o777, 0o700)
    assert.equal(fs.lstatSync(relayDir).mode & 0o777, 0o755)

    // Second run with same relay reports relayChanged=false
    const res2 = runDockerInit({
      stateDir,
      ipcDir,
      relayDir,
      relaySrc: RELAY_SRC,
      version: '1.0.0-rc.1',
      uid: '10000',
      gid: '10000',
      euid: process.geteuid(),
      chownFn: () => {}
    })
    assert.equal(res2.relayChanged, false)

    // Refuses UID 0 (root)
    assert.throws(() => runDockerInit({ stateDir, ipcDir, relayDir, relaySrc: RELAY_SRC, uid: '0', gid: '10000' }), /range 1..65534/)

    // Refuses unexpected file in state volume
    fs.writeFileSync(path.join(stateDir, 'unexpected.txt'), 'nope')
    assert.throws(() => runDockerInit({ stateDir, ipcDir, relayDir, relaySrc: RELAY_SRC, uid: '10000', gid: '10000' }), /unexpected entry/)
    fs.unlinkSync(path.join(stateDir, 'unexpected.txt'))

    // Refuses symlink in relay volume
    fs.symlinkSync('/etc/passwd', path.join(relayDir, 'evil'))
    assert.throws(() => runDockerInit({ stateDir, ipcDir, relayDir, relaySrc: RELAY_SRC, uid: '10000', gid: '10000' }), /symlink/)
    fs.unlinkSync(path.join(relayDir, 'evil'))

    // Refuses non-socket regular file in IPC volume
    fs.writeFileSync(path.join(ipcDir, 'tickets.sock'), 'not-a-socket')
    assert.throws(() => runDockerInit({ stateDir, ipcDir, relayDir, relaySrc: RELAY_SRC, uid: '10000', gid: '10000' }), /not a Unix socket/)
    fs.unlinkSync(path.join(ipcDir, 'tickets.sock'))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('static deploy/docker/compose.p2p.yml passes static isolation audit and carries @@IMAGE@@ placeholder', () => {
  const txt = fs.readFileSync(STATIC_COMPOSE, 'utf8')
  assert.ok(txt.includes('@@IMAGE@@'), 'static compose must use @@IMAGE@@ placeholder (D18)')
  const issues = auditDockerCompose(txt)
  assert.deepEqual(issues, [], `static compose isolation audit issues: ${issues.join('; ')}`)
})

test('Docker install (stub docker): bridge + named volume + custom UID + reconcile + upgrade + exec/one-shot + uninstall', () => {
  const tmp = mkTempDir('p2p-docker-bridge-')
  try {
    const stubBin = path.join(tmp, 'bin')
    const fakeRoot = path.join(tmp, 'root')
    fs.mkdirSync(stubBin, { mode: 0o755 })
    fs.mkdirSync(fakeRoot, { mode: 0o755 })

    const oldId = '1111111111111111111111111111111111111111111111111111111111111111'
    const newId = '2222222222222222222222222222222222222222222222222222222222222222'
    const imgId = 'sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    const digest = 'nousresearch/hermes-agent@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

    const stateFile = path.join(tmp, 'docker-state.json')
    const logFile = path.join(tmp, 'docker-calls.jsonl')
    fs.writeFileSync(stateFile, JSON.stringify({
      containers: [{
        Id: oldId,
        Name: '/my-hermes',
        Image: imgId,
        Config: {
          Image: 'nousresearch/hermes-agent:latest',
          User: '', // Empty / root at entrypoint; real UID detected via one-shot!
          Env: ['HERMES_HOME=/var/lib/hermes', 'SECRET_API_KEY=DO_NOT_PRINT_SECRET_999'],
          Labels: { 'com.docker.compose.project': 'user-hermes', 'com.docker.compose.service': 'gateway' }
        },
        HostConfig: { NetworkMode: 'user-hermes_default' },
        Mounts: [{ Type: 'volume', Name: 'hermes_vol_data', Source: '/var/lib/docker/volumes/hermes_vol_data/_data', Destination: '/var/lib/hermes', RW: true }]
      }],
      managed: [{
        Id: '3333333333333333333333333333333333333333333333333333333333333333',
        State: 'running',
        Labels: { 'com.hermes-p2p.managed': 'true', 'com.hermes-p2p.instance': 'alpha', 'com.hermes-p2p.role': 'keyholder' }
      }],
      imageDigests: { [imgId]: digest },
      detectedUidGid: '10500:10500',
      relayVersion: 'version=1.0.0-rc.1\nsha256=111\n'
    }, null, 2))
    makeStubDocker(stubBin, stateFile, logFile)

    const env = {
      ...process.env,
      PATH: `${stubBin}:/usr/local/bin:/usr/bin:/bin`,
      HOME: path.join(tmp, 'userhome'),
      HERMES_P2P_TEST_EUID: '0'
    }
    fs.mkdirSync(env.HOME, { mode: 0o700 })

    // Run install.sh in Docker mode (root path under fakeRoot)
    const rInst = spawnSync('sh', [
      INSTALL_SH, '--mode', 'docker', '--instance', 'alpha', '--root', fakeRoot,
      '--image', 'registry.example.invalid/hermes-p2p:1.0.0-rc.1', '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(rInst.status, 0, rInst.stdout + rInst.stderr)
    // Must NEVER print container env secrets!
    assert.ok(!rInst.stdout.includes('DO_NOT_PRINT_SECRET_999') && !rInst.stderr.includes('DO_NOT_PRINT_SECRET_999'))

    const composePath = path.join(fakeRoot, 'opt', 'hermes-p2p', 'docker', 'alpha', 'docker-compose.yml')
    const shimPath = path.join(fakeRoot, 'usr', 'local', 'bin', 'hermes-p2p')
    assert.ok(fs.existsSync(composePath))
    assert.ok(fs.existsSync(shimPath))

    // Lint generated host shim with sh -n
    assert.equal(spawnSync('sh', ['-n', shimPath]).status, 0)

    const composeTxt = fs.readFileSync(composePath, 'utf8')
    assert.match(composeTxt, /name:\s*hermes-p2p-alpha/)
    assert.match(composeTxt, /user:\s*"10500:10500"/)
    assert.match(composeTxt, /external:\s*true/)
    assert.match(composeTxt, /name:\s*"hermes_vol_data"/)
    assert.match(composeTxt, /network_mode:\s*"none"/) // ticketer default
    const issues = auditDockerCompose(composeTxt, {
      expectedHermesHome: '/var/lib/hermes',
      expectContainerId: oldId
    })
    assert.deepEqual(issues, [], `generated bridge compose audit failed: ${issues.join('; ')}`)

    // Test host shim key-holder dispatch: running -> docker exec
    const rListRun = spawnSync(shimPath, ['--instance', 'alpha', 'list'], { encoding: 'utf8', env })
    assert.equal(rListRun.status, 0, rListRun.stderr)
    assert.match(rListRun.stdout, /EXEC_OK/)

    // Stopped keyholder -> one-shot docker run --network none against state volume
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    st.managed[0].State = 'exited'
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 2))
    const rListStop = spawnSync(shimPath, ['--instance', 'alpha', 'list'], { encoding: 'utf8', env })
    assert.equal(rListStop.status, 0, rListStop.stderr)
    assert.match(rListStop.stdout, /ONE_SHOT_OK/)

    // Test reconcile after Hermes container recreated with new ID
    st.containers[0].Id = newId
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 2))
    const rRec = spawnSync(shimPath, ['--instance', 'alpha', 'reconcile'], { encoding: 'utf8', env })
    assert.equal(rRec.status, 0, rRec.stdout + rRec.stderr)
    const composeAfterRec = fs.readFileSync(composePath, 'utf8')
    assert.ok(composeAfterRec.includes(`container:${newId}`), 'reconcile must pin new 64-hex ID')
    assert.ok(!composeAfterRec.includes(oldId), 'old container ID must be replaced')

    // Test upgrade detects relay-version change and explicitly recreates ticketer
    st.nextRelayVersion = 'version=1.0.0-rc.2\nsha256=222\n'
    fs.writeFileSync(stateFile, JSON.stringify(st, null, 2))
    const rUpg = spawnSync(shimPath, ['--instance', 'alpha', 'upgrade'], { encoding: 'utf8', env })
    assert.equal(rUpg.status, 0, rUpg.stdout + rUpg.stderr)
    assert.match(rUpg.stdout, /relay version changed — recreating ticketer/)
    const calls = fs.readFileSync(logFile, 'utf8')
    assert.ok(calls.includes('"hermes-p2p-ticketer"'), 'upgrade must recreate hermes-p2p-ticketer when relay version changes')

    // Test uninstall keeps state by default, requires --confirm-instance for --purge-state
    const rUnBad = spawnSync(shimPath, ['--instance', 'alpha', 'uninstall', '--purge-state'], { encoding: 'utf8', env })
    assert.equal(rUnBad.status, 2)
    const rUnKeep = spawnSync(shimPath, ['--instance', 'alpha', 'uninstall'], { encoding: 'utf8', env })
    assert.equal(rUnKeep.status, 0, rUnKeep.stderr)
    assert.match(rUnKeep.stdout, /state volume .* preserved/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('Docker install (stub docker): host network + bind mount + non-root paths + socket-pointer warning + ticketer escape hatch', () => {
  const tmp = mkTempDir('p2p-docker-hostnet-')
  try {
    const stubBin = path.join(tmp, 'bin')
    const userHome = path.join(tmp, 'home')
    fs.mkdirSync(stubBin, { mode: 0o755 })
    fs.mkdirSync(userHome, { mode: 0o700 })

    const cid = '4444444444444444444444444444444444444444444444444444444444444444'
    const imgId = 'sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc'
    const stateFile = path.join(tmp, 'docker-state.json')
    const logFile = path.join(tmp, 'docker-calls.jsonl')
    fs.writeFileSync(stateFile, JSON.stringify({
      containers: [{
        Id: cid,
        Name: '/hermes',
        Image: imgId,
        Config: {
          Image: 'nousresearch/hermes-agent@sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
          Env: ['HERMES_HOME=/srv/hermes-data'],
          Labels: {}
        },
        HostConfig: { NetworkMode: 'host' },
        Mounts: [{ Type: 'bind', Name: '', Source: '/srv/host-hermes', Destination: '/srv/hermes-data', RW: true }]
      }],
      imageDigests: {},
      detectedUidGid: '10000:10000',
      socketPtrOutside: '/tmp/hermes-gw-0123456789abcdef/control.sock'
    }, null, 2))
    makeStubDocker(stubBin, stateFile, logFile)

    const env = {
      ...process.env,
      PATH: `${stubBin}:/usr/local/bin:/usr/bin:/bin`,
      HOME: userHome,
      HERMES_P2P_TEST_EUID: '1000'
    }

    const r = spawnSync('sh', [
      INSTALL_SH, '--mode', 'docker', '--instance', 'default', '--ticketer-network', 'container',
      '--image', 'registry.example.invalid/hermes-p2p:1.0.0-rc.1', '--yes'
    ], { encoding: 'utf8', env })
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stderr, /gateway\.sock\.path points outside/)

    // Non-root paths: ~/.config/hermes-p2p/docker/<inst> + ~/.local/bin/hermes-p2p
    const composePath = path.join(userHome, '.config', 'hermes-p2p', 'docker', 'default', 'docker-compose.yml')
    const shimPath = path.join(userHome, '.local', 'bin', 'hermes-p2p')
    assert.ok(fs.existsSync(composePath))
    assert.ok(fs.existsSync(shimPath))

    const composeTxt = fs.readFileSync(composePath, 'utf8')
    assert.ok(composeTxt.includes('/srv/host-hermes:/srv/hermes-data'), 'bind mount must be mounted explicitly')
    assert.ok(!composeTxt.includes('external: true'), 'bind mount must not declare external volume')
    const issues = auditDockerCompose(composeTxt, {
      expectedHermesHome: '/srv/hermes-data',
      expectHostNet: true
    })
    assert.deepEqual(issues, [], `host-net compose audit failed: ${issues.join('; ')}`)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
