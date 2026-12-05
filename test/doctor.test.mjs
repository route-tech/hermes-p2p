import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { configSha, createOrReadKey, pairDevice, parseBootstrapList } from '../src/state.mjs'
import { formatDoctorHuman, parseMountinfo, runDoctor } from '../src/doctor.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const BIN_CLI = path.join(REPO, 'bin', 'hermes-p2p')

function mkTempDir (prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(d, 0o700)
  return d
}

function byId (report, id) {
  return report.checks.find(c => c.id === id)
}

test('doctor: healthy fixture passes all host, key-holder, and relay-reported groups', async () => {
  const tmp = mkTempDir('p2p-doc-ok-')
  try {
    const stateDir = path.join(tmp, 'state')
    const cfgDir = path.join(tmp, 'etc')
    const hermesHome = path.join(tmp, 'hermes-home')
    fs.mkdirSync(cfgDir, { mode: 0o755 })
    fs.mkdirSync(hermesHome, { mode: 0o750 })
    fs.chmodSync(hermesHome, 0o750)

    const { publicKey } = createOrReadKey(stateDir)
    const pair = pairDevice(stateDir, 'aa'.repeat(32), 'phone')
    const boot = parseBootstrapList('127.0.0.1:49800')
    fs.writeFileSync(path.join(stateDir, 'status.json'), JSON.stringify({
      version: 1,
      ts: new Date().toISOString(),
      pid: 12345,
      config_sha: configSha(boot),
      public_key: publicKey,
      bootstrap: boot,
      nodes: [{ node: '127.0.0.1:49800', host: '127.0.0.1', port: 49800, ok: true, rtt_ms: 4 }],
      dht: 'ok',
      announced: true,
      tickets: 'ok',
      api_port: 9119,
      paired: 1,
      allow_sha: pair.allow_sha,
      redeemed_sha: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      revoked_sha: pair.revoked_sha,
      pending_invites: [],
      bad_lines: 0,
      connections: 0,
      last_error: null
    }), { mode: 0o600 })

    const report = await runDoctor({
      instanceName: 'prod',
      stateDir,
      configDir: cfgDir,
      instanceCfg: {
        MODE: 'systemd',
        GATEWAY_USER: 'hermes',
        GATEWAY_SCOPE: 'user',
        HERMES_HOME: hermesHome,
        STATE_DIR: stateDir
      },
      bootstrapRaw: '127.0.0.1:49800',
      noNet: false,
      isContainer: false,
      execFn: (cmd, argv) => {
        if (cmd === 'systemctl' && argv[0] === 'is-active') return { status: 0, stdout: 'active\n', stderr: '', error: null }
        if (cmd === 'loginctl') return { status: 0, stdout: 'yes\n', stderr: '', error: null }
        return { status: 0, stdout: '', stderr: '', error: null }
      },
      probeFn: () => ({ ok: true, reachable: 1, total: 1, nodes: [] }),
      tcpCheckFn: async () => ({ ok: true, error: null })
    })

    assert.equal(report.ok, true, formatDoctorHuman(report))
    assert.equal(report.schema_version, 1)
    assert.deepEqual(report.checks.map(c => c.group), [
      'host', 'key-holder', 'key-holder', 'key-holder', 'key-holder', 'key-holder', 'key-holder', 'relay-reported', 'relay-reported'
    ])
    for (const c of report.checks) {
      assert.equal(c.status, 'OK', `expected OK for ${c.id}, got ${c.status}: ${c.summary}`)
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('doctor: flags isolation violations (state inside home, duplicate seed, mountinfo exposure)', async () => {
  const tmp = mkTempDir('p2p-doc-iso-')
  try {
    const cfgDir = path.join(tmp, 'etc')
    fs.mkdirSync(cfgDir, { mode: 0o755 })
    const hermesHome = path.join(tmp, 'hermes-home')
    fs.mkdirSync(hermesHome, { mode: 0o700 })
    const stateInside = path.join(hermesHome, 'p2p')
    createOrReadKey(stateInside)

    // Sibling instance with IDENTICAL seed
    const sibState = path.join(tmp, 'sib-state')
    fs.mkdirSync(sibState, { mode: 0o700 })
    fs.chmodSync(sibState, 0o700)
    fs.copyFileSync(path.join(stateInside, 'server.seed'), path.join(sibState, 'server.seed'))
    fs.chmodSync(path.join(sibState, 'server.seed'), 0o600)
    fs.writeFileSync(path.join(cfgDir, 'other.env'), `STATE_DIR=${sibState}\nHERMES_HOME=${hermesHome}\n`, { mode: 0o644 })

    const fakeMountinfo = [
      '10 1 8:1 / / rw,relatime - ext4 /dev/sda1 rw',
      `11 10 8:2 / ${stateInside} rw,relatime - ext4 /dev/sdb1 rw`,
      `12 10 8:3 / ${hermesHome} rw,relatime - ext4 /dev/sdc1 rw`
    ].join('\n')
    assert.equal(parseMountinfo(fakeMountinfo).length, 3)

    const report = await runDoctor({
      instanceName: 'main',
      stateDir: stateInside,
      configDir: cfgDir,
      instanceCfg: { MODE: 'docker', HERMES_HOME: hermesHome, STATE_DIR: stateInside },
      noNet: true,
      isContainer: true,
      mountinfoText: fakeMountinfo,
      execFn: () => ({ status: 0, stdout: 'running\n', stderr: '', error: null })
    })

    const iso = byId(report, 'p2p.state.isolation')
    assert.equal(iso.status, 'FAIL')
    assert.match(iso.summary, /overlaps Hermes home/)
    assert.match(iso.summary, /shares server\.seed with local instance 'other'/)
    assert.match(iso.summary, /exposes Hermes home mount/)
    // Ensure server.seed secret never leaks in doctor output
    const seedVal = fs.readFileSync(path.join(stateInside, 'server.seed'), 'utf8').trim()
    assert.ok(!JSON.stringify(report).includes(seedVal))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('doctor: flags Docker stale ID pin, VPS root gateway, linger=no, home mode go-w, and socket pointer outside mount', async () => {
  const tmp = mkTempDir('p2p-doc-edge-')
  try {
    const stateDir = path.join(tmp, 'state')
    const hermesHome = path.join(tmp, 'hermes-home')
    fs.mkdirSync(hermesHome, { mode: 0o770 })
    fs.chmodSync(hermesHome, 0o770)
    // Socket pointer pointing to /tmp/hermes-gw-xxx/control.sock (outside HERMES_HOME)
    fs.writeFileSync(path.join(hermesHome, 'gateway.sock.path'), '/tmp/hermes-gw-0123456789abcdef/control.sock\n', { mode: 0o600 })
    createOrReadKey(stateDir)
    fs.writeFileSync(path.join(stateDir, 'status.json'), JSON.stringify({
      version: 1,
      ts: new Date().toISOString(),
      pid: 99,
      config_sha: configSha(parseBootstrapList('127.0.0.1:49800')),
      nodes: [{ node: '127.0.0.1:49800', host: '127.0.0.1', port: 49800, ok: false, rtt_ms: null, error: 'timeout' }],
      dht: 'degraded',
      announced: false,
      tickets: 'error',
      api_port: null,
      last_error: 'ticketer hello error: inaccessible (unsafe_control_permissions)'
    }), { mode: 0o600 })

    // 1. Docker stale ID pin + go-w + socket pointer + blocked UDP caveat
    const dockerReport = await runDoctor({
      instanceName: 'd1',
      stateDir,
      configDir: path.join(tmp, 'empty-cfg'),
      instanceCfg: {
        MODE: 'docker',
        TARGET_CONTAINER_NAME: 'hermes',
        TARGET_CONTAINER_ID: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        NETWORK_MODE: 'bridge',
        HERMES_HOME: hermesHome
      },
      bootstrapRaw: '127.0.0.1:49800',
      noNet: false,
      isContainer: false,
      execFn: (cmd, argv) => {
        if (cmd === 'docker' && argv[0] === 'inspect') return { status: 0, stdout: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\n', stderr: '', error: null }
        return { status: 0, stdout: 'running\n', stderr: '', error: null }
      },
      probeFn: () => ({ ok: false, reachable: 0, total: 1, nodes: [] })
    })
    assert.equal(dockerReport.ok, false)
    assert.equal(byId(dockerReport, 'p2p.install').status, 'FAIL')
    assert.match(byId(dockerReport, 'p2p.install').hint, /reconcile/)
    assert.equal(byId(dockerReport, 'p2p.ticketer').status, 'FAIL')
    assert.match(byId(dockerReport, 'p2p.ticketer').summary, /group\/world-writable/)
    assert.match(byId(dockerReport, 'p2p.ticketer').summary, /gateway\.sock\.path points outside/)
    assert.equal(byId(dockerReport, 'p2p.dht').status, 'FAIL')
    assert.match(byId(dockerReport, 'p2p.dht').hint, /necessary but not sufficient/)

    // 2. VPS root gateway FAIL + linger=no WARN
    const vpsReport = await runDoctor({
      instanceName: 'v1',
      stateDir,
      configDir: path.join(tmp, 'empty-cfg'),
      instanceCfg: { MODE: 'systemd', GATEWAY_USER: 'root', GATEWAY_SCOPE: 'user' },
      noNet: true,
      isContainer: false,
      execFn: (cmd) => {
        if (cmd === 'systemctl') return { status: 0, stdout: 'active\n', stderr: '', error: null }
        if (cmd === 'loginctl') return { status: 0, stdout: 'no\n', stderr: '', error: null }
        return { status: 0, stdout: '', stderr: '', error: null }
      }
    })
    assert.equal(byId(vpsReport, 'p2p.install').status, 'FAIL')
    assert.match(byId(vpsReport, 'p2p.install').summary, /gateway runs as root/)
    assert.match(byId(vpsReport, 'p2p.install').summary, /linger disabled/)

    // 3. CLI `bin/hermes-p2p --state ... doctor --json --no-net` wiring: exits 1 when p2p.dht is FAIL (0/1 nodes)
    const rCli = spawnSync(BIN_CLI, ['--state', stateDir, '--config-dir', path.join(tmp, 'empty-cfg'), 'doctor', '--json', '--no-net'], {
      encoding: 'utf8',
      env: { ...process.env, HERMES_P2P_BOOTSTRAP: '127.0.0.1:49800' }
    })
    assert.equal(rCli.status, 1, rCli.stderr)
    const parsed = JSON.parse(rCli.stdout)
    assert.equal(parsed.schema_version, 1)
    assert.equal(parsed.ok, false)
    assert.ok(parsed.checks.some(c => c.id === 'p2p.state'))
    assert.equal(byId(parsed, 'p2p.dht').status, 'FAIL')

    // And exits 0 when healthy (no FAIL checks)
    const cleanState = path.join(tmp, 'clean-state')
    createOrReadKey(cleanState)
    const rCliOk = spawnSync(BIN_CLI, ['--state', cleanState, '--config-dir', path.join(tmp, 'empty-cfg'), 'doctor', '--json', '--no-net'], {
      encoding: 'utf8'
    })
    assert.equal(rCliOk.status, 0, rCliOk.stdout + rCliOk.stderr)
    assert.equal(JSON.parse(rCliOk.stdout).ok, true)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
