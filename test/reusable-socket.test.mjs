import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import http from 'node:http'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import DHT from 'hyperdht'
import testnet from 'hyperdht/testnet.js'
import b4a from 'b4a'
import {
  VALID_NAT_TYPES,
  classifyDhtNat,
  configSha,
  createInvite,
  createOrReadKey,
  decodeInvite,
  normalizeStatusNat,
  pairDevice,
  parseBootstrapList
} from '../src/state.mjs'
import { formatDoctorHuman, runDoctor } from '../src/doctor.mjs'
import { cleanTestEnv, mkTempDir } from './helpers.mjs'

const require = createRequire(import.meta.url)
const NatSampler = require('nat-sampler')

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SERVER_MJS = path.join(REPO, 'src', 'server.mjs')
const BIN_CLI = path.join(REPO, 'bin', 'hermes-p2p')
const HYPERDHT_URL = pathToFileURL(require.resolve('hyperdht')).href

function sleep (ms) {
  return new Promise(r => setTimeout(r, ms))
}

async function waitFor (fn, timeoutMs = 8000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await sleep(stepMs)
  }
  return false
}

function startProc (cmd, argv, env = {}) {
  const proc = spawn(cmd, argv, {
    env: cleanTestEnv(env),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  let err = ''
  proc.stdout.on('data', d => { out += String(d) })
  proc.stderr.on('data', d => { err += String(d) })
  return {
    proc,
    stdout: () => out,
    stderr: () => err,
    logs: () => out + '\n' + err,
    async stop () {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGTERM') } catch {}
        await waitFor(() => proc.exitCode !== null || proc.signalCode !== null, 2000, 20)
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGKILL') } catch {}
        }
      }
    }
  }
}

function startFakeGatewayAndTicketer (tmp) {
  let reqCount = 0
  let holdResponses = false
  const heldResponses = []
  const gwSrv = http.createServer((req, res) => {
    reqCount++
    if (holdResponses) {
      heldResponses.push(res)
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('held\n')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, seq: reqCount }))
  })

  const relaySock = path.join(tmp, 'tickets.sock')
  const relaySrv = net.createServer(sock => {
    const gwPort = gwSrv.address().port
    sock.write(JSON.stringify({
      type: 'hello',
      protocol: 1,
      endpoint: { api_origin: `http://127.0.0.1:${gwPort}` }
    }) + '\n')
    let buf = ''
    sock.on('data', chunk => {
      buf += chunk.toString('utf8')
      let nl
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl)
        buf = buf.slice(nl + 1)
        const msg = JSON.parse(line)
        sock.write(JSON.stringify({ id: msg.id, ok: true, ticket: `tok_${msg.id}` }) + '\n')
      }
    })
  })

  return {
    gwSrv,
    relaySrv,
    relaySock,
    setHoldResponses (flag) { holdResponses = flag },
    releaseHeld () {
      while (heldResponses.length > 0) {
        const r = heldResponses.pop()
        try { r.end(JSON.stringify({ ok: true })) } catch {}
      }
    },
    async start () {
      await new Promise(r => gwSrv.listen(0, '127.0.0.1', r))
      await new Promise(r => relaySrv.listen(relaySock, r))
    },
    close () {
      this.releaseHeld()
      try { relaySrv.close() } catch {}
      try { gwSrv.close() } catch {}
    }
  }
}

function httpOverDht (clientDht, serverPubBuf, connectOpts, rawReq, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const s = clientDht.connect(serverPubBuf, connectOpts)
    const chunks = []
    let rawSocket = null
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { s.destroy() } catch {}
      reject(new Error('dht http timeout'))
    }, timeoutMs)
    s.on('open', () => {
      rawSocket = s.rawStream?.socket || null
      s.write(rawReq)
      s.end()
    })
    s.on('data', c => chunks.push(c))
    s.on('end', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const raw = Buffer.concat(chunks).toString('utf8')
      const m = /^HTTP\/1\.\d (\d{3})/.exec(raw)
      resolve({ status: m ? Number(m[1]) : 0, raw, rawSocket })
    })
    s.on('error', e => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    })
  })
}

function redeemInviteOverDht (clientDht, inv, connectOpts, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const s = clientDht.connect(b4a.from(inv.listenerPublicKeyHex, 'hex'), connectOpts)
    let buf = ''
    let settled = false
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { s.destroy() } catch {}
      if (err) reject(err)
      else resolve(val)
    }
    const timer = setTimeout(() => finish(new Error('invite redeem timeout')), timeoutMs)
    s.on('open', () => {
      s.write(JSON.stringify({ v: 1, s: inv.s, auth: inv.authB64u }) + '\n')
    })
    s.on('data', chunk => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl !== -1) {
        try { finish(null, JSON.parse(buf.slice(0, nl))) } catch (e) { finish(e) }
      }
    })
    s.on('error', err => finish(err))
    s.on('close', () => { if (!settled) finish(new Error('invite stream closed early')) })
  })
}

test('unit: classifyDhtNat and normalizeStatusNat classify all NAT states safely without leaking IPs or secrets', () => {
  assert.deepEqual(classifyDhtNat(null), { firewalled: true, nat_type: 'unknown' })
  assert.deepEqual(classifyDhtNat(undefined), { firewalled: true, nat_type: 'unknown' })
  assert.deepEqual(
    classifyDhtNat({ firewalled: false, host: null, port: 0, randomized: false }),
    { firewalled: false, nat_type: 'open' }
  )
  assert.deepEqual(
    classifyDhtNat({ firewalled: false, host: '198.51.100.10', port: 49737, randomized: false }),
    { firewalled: false, nat_type: 'open' }
  )
  assert.deepEqual(
    classifyDhtNat({ firewalled: true, host: '198.51.100.10', port: 49737, randomized: false }),
    { firewalled: true, nat_type: 'consistent' }
  )
  assert.deepEqual(
    classifyDhtNat({ firewalled: true, host: '198.51.100.10', port: 0, randomized: true }),
    { firewalled: true, nat_type: 'random' }
  )
  assert.deepEqual(
    classifyDhtNat({ firewalled: true, host: '198.51.100.10', port: 0 }),
    { firewalled: true, nat_type: 'random' }
  )
  assert.deepEqual(
    classifyDhtNat({ firewalled: true, host: null, port: 0, randomized: false }),
    { firewalled: true, nat_type: 'unknown' }
  )

  // Verify real NatSampler progression: 0 -> unknown, 1 -> unknown (insufficient samples), 2 same -> consistent, 2 different ports -> random
  const consistentSampler = new NatSampler()
  const makeFakeDht = (sampler) => ({
    firewalled: true,
    _nat: sampler,
    get host () { return sampler.host },
    get port () { return sampler.port },
    get randomized () { return sampler.host !== null && sampler.port === 0 }
  })
  assert.deepEqual(classifyDhtNat(makeFakeDht(consistentSampler)), { firewalled: true, nat_type: 'unknown' })
  consistentSampler.add('203.0.113.5', 49737)
  assert.deepEqual(classifyDhtNat(makeFakeDht(consistentSampler)), { firewalled: true, nat_type: 'unknown' })
  consistentSampler.add('203.0.113.5', 49737)
  const consistentRes = classifyDhtNat(makeFakeDht(consistentSampler))
  assert.deepEqual(consistentRes, { firewalled: true, nat_type: 'consistent' })
  assert.ok(!JSON.stringify(consistentRes).includes('203.0.113.5'))
  assert.ok(!JSON.stringify(consistentRes).includes('49737'))

  const randomSampler = new NatSampler()
  randomSampler.add('203.0.113.6', 40001)
  randomSampler.add('203.0.113.6', 40002)
  assert.deepEqual(classifyDhtNat(makeFakeDht(randomSampler)), { firewalled: true, nat_type: 'random' })

  // normalizeStatusNat allow-lists enum values and booleans
  for (const natType of VALID_NAT_TYPES) {
    assert.deepEqual(normalizeStatusNat({ firewalled: true, nat_type: natType }), { firewalled: true, nat_type: natType })
  }
  assert.deepEqual(normalizeStatusNat({}), { firewalled: null, nat_type: null })
  assert.deepEqual(normalizeStatusNat({ firewalled: 'yes', nat_type: 'evil\x1b[31m' }), { firewalled: null, nat_type: null })
})

test('unit: status (JSON + human) and doctor (JSON + human) expose firewalled/nat_type and emit randomizing NAT hint', async () => {
  const tmp = mkTempDir('p2p-nat-status-')
  try {
    const stateDir = path.join(tmp, 'state')
    const cfgDir = path.join(tmp, 'etc')
    fs.mkdirSync(cfgDir, { mode: 0o755 })
    const { publicKey } = createOrReadKey(stateDir)
    const pair = pairDevice(stateDir, 'aa'.repeat(32), 'phone')
    const boot = parseBootstrapList('127.0.0.1:49800')
    const seedHex = fs.readFileSync(path.join(stateDir, 'server.seed'), 'utf8').trim()

    const writeFixture = (extra) => {
      const doc = {
        version: 1,
        ts: new Date().toISOString(),
        pid: 12345,
        config_sha: configSha(boot),
        public_key: publicKey,
        bootstrap: boot,
        nodes: [{ node: '127.0.0.1:49800', host: '127.0.0.1', port: 49800, ok: true, rtt_ms: 5 }],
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
        last_error: null,
        ...extra
      }
      fs.writeFileSync(path.join(stateDir, 'status.json'), JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 })
      fs.chmodSync(path.join(stateDir, 'status.json'), 0o600)
    }

    // 1. All 4 NAT types render cleanly in `status` (human + JSON) and `doctor`
    for (const [fw, natType, wantDhtStatus, wantHint] of [
      [false, 'open', 'OK', ''],
      [true, 'consistent', 'OK', ''],
      [true, 'unknown', 'OK', ''],
      [true, 'random', 'WARN', 'server behind a randomizing NAT: mobile clients may fail to connect']
    ]) {
      writeFixture({ firewalled: fw, nat_type: natType })

      const rJson = spawnSync(BIN_CLI, ['--state', stateDir, 'status', '--json'], {
        encoding: 'utf8',
        env: cleanTestEnv({ HERMES_P2P_BOOTSTRAP: '127.0.0.1:49800' })
      })
      assert.equal(rJson.status, 0, rJson.stderr)
      const stJson = JSON.parse(rJson.stdout)
      assert.equal(stJson.sidecar.firewalled, fw)
      assert.equal(stJson.sidecar.nat_type, natType)
      assert.ok(!rJson.stdout.includes(seedHex), 'status --json must never leak server.seed')

      const rHuman = spawnSync(BIN_CLI, ['--state', stateDir, 'status'], {
        encoding: 'utf8',
        env: cleanTestEnv({ HERMES_P2P_BOOTSTRAP: '127.0.0.1:49800' })
      })
      assert.equal(rHuman.status, 0, rHuman.stderr)
      assert.match(rHuman.stdout, new RegExp(`^nat:\\s+${natType} \\(firewalled=${fw}\\)$`, 'm'))
      assert.ok(!rHuman.stdout.includes(seedHex), 'status human output must never leak server.seed')

      const report = await runDoctor({
        instanceName: 'prod',
        stateDir,
        configDir: cfgDir,
        bootstrapRaw: '127.0.0.1:49800',
        noNet: false,
        isContainer: false,
        env: cleanTestEnv(),
        probeFn: () => ({ ok: true, reachable: 1, total: 1, nodes: [] }),
        tcpCheckFn: async () => ({ ok: true, error: null })
      })
      const dhtCheck = report.checks.find(c => c.id === 'p2p.dht')
      assert.equal(dhtCheck.status, wantDhtStatus, `expected p2p.dht=${wantDhtStatus} for nat_type=${natType}`)
      assert.equal(dhtCheck.hint, wantHint)
      assert.equal(dhtCheck.details.firewalled, fw)
      assert.equal(dhtCheck.details.nat_type, natType)
      assert.equal(report.ok, true, 'random NAT warning must not set doctor ok=false')

      const humanDoc = formatDoctorHuman(report)
      assert.ok(!humanDoc.includes(seedHex), 'doctor output must never leak server.seed')
      if (natType === 'random') {
        assert.ok(humanDoc.includes('server behind a randomizing NAT: mobile clients may fail to connect'))
      }
    }

    // 2. Legacy status.json without firewalled/nat_type omits `nat:` line cleanly and stays OK in doctor
    writeFixture({})
    const rLegacy = spawnSync(BIN_CLI, ['--state', stateDir, 'status'], {
      encoding: 'utf8',
      env: cleanTestEnv({ HERMES_P2P_BOOTSTRAP: '127.0.0.1:49800' })
    })
    assert.equal(rLegacy.status, 0, rLegacy.stderr)
    assert.ok(!/^nat:/m.test(rLegacy.stdout), 'legacy status.json without NAT fields must omit nat: line')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('server createServer options: main server enables reusableSocket+accept, invite listener disables reusableSocket, and live status.json reports NAT view', async () => {
  const tmp = mkTempDir('p2p-srv-opts-')
  let tn = null
  let gw = null
  let srv = null
  let srvRand = null
  try {
    tn = await testnet(3, { host: '127.0.0.1' })
    const bootstrapStr = tn.bootstrap.map(b => `${b.host}:${b.port}`).join(',')

    gw = startFakeGatewayAndTicketer(tmp)
    await gw.start()

    const stateDir = path.join(tmp, 'state')
    const { publicKey: srvPubHex } = createOrReadKey(stateDir)
    const inv = createInvite(stateDir, { label: 'opts-check', ttlSecs: 600, bootstrap: [bootstrapStr] })
    const decodedInv = decodeInvite(inv.code)

    const captureFile = path.join(tmp, 'create-server-calls.jsonl')
    const hookFile = path.join(tmp, 'capture-hook.mjs')
    fs.writeFileSync(
      hookFile,
      `import fs from 'node:fs'\n` +
      `import DHT from ${JSON.stringify(HYPERDHT_URL)}\n` +
      `const outPath = ${JSON.stringify(captureFile)}\n` +
      `const origCreateServer = DHT.prototype.createServer\n` +
      `DHT.prototype.createServer = function (opts, onconn) {\n` +
      `  const srv = origCreateServer.call(this, opts, onconn)\n` +
      `  const origListen = srv.listen.bind(srv)\n` +
      `  srv.listen = function (kp, ...rest) {\n` +
      `    const pk = kp?.publicKey ? Buffer.from(kp.publicKey).toString('hex') : null\n` +
      `    const rec = {\n` +
      `      publicKey: pk,\n` +
      `      reusableSocket: opts?.reusableSocket,\n` +
      `      internalReusableSocket: srv._reusableSocket,\n` +
      `      hasFirewall: typeof opts?.firewall === 'function',\n` +
      `      hasAccept: typeof opts?.accept === 'function'\n` +
      `    }\n` +
      `    fs.appendFileSync(outPath, JSON.stringify(rec) + '\\n')\n` +
      `    return origListen(kp, ...rest)\n` +
      `  }\n` +
      `  return srv\n` +
      `}\n`
    )

    srv = startProc(process.execPath, [
      '--import', hookFile,
      SERVER_MJS, '--state', stateDir, '--ticket-sock', gw.relaySock, '--bootstrap', bootstrapStr
    ], { P2P_HOST: '127.0.0.1', P2P_ALLOW_POLL_MS: '150', P2P_PING_INTERVAL_MS: '500' })

    const statusPath = path.join(stateDir, 'status.json')
    const ready = await waitFor(() => {
      if (!fs.existsSync(statusPath)) return false
      const st = JSON.parse(fs.readFileSync(statusPath, 'utf8'))
      return (
        st.dht === 'ok' &&
        st.announced === true &&
        st.tickets === 'ok' &&
        Array.isArray(st.pending_invites) &&
        st.pending_invites.some(p => p.id === inv.id && p.listening === true)
      ) ? st : false
    }, 10000)
    assert.ok(ready, `server/invite not ready: ${srv.logs()}`)

    // Verify status.json NAT fields populated by live unmodified server.mjs on loopback testnet
    // (loopback quickFirewall may either settle as firewalled=false/open or stay firewalled=true/consistent)
    assert.equal(typeof ready.firewalled, 'boolean')
    assert.ok(VALID_NAT_TYPES.has(ready.nat_type), `unexpected nat_type=${ready.nat_type}`)
    if (ready.firewalled) {
      assert.equal(ready.nat_type, 'consistent', 'firewalled loopback testnet server should report nat_type=consistent')
    } else {
      assert.equal(ready.nat_type, 'open', 'open loopback testnet server should report nat_type=open')
    }

    // Verify captured createServer options for both main server and invite listener
    const calls = fs.readFileSync(captureFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    const mainCall = calls.find(c => c.publicKey === srvPubHex)
    const invCall = calls.find(c => c.publicKey === decodedInv.listenerPublicKeyHex)
    assert.ok(mainCall, `expected main createServer call in ${JSON.stringify(calls)}`)
    assert.ok(invCall, `expected invite createServer call in ${JSON.stringify(calls)}`)
    assert.equal(mainCall.reusableSocket, true)
    assert.equal(mainCall.internalReusableSocket, true)
    assert.equal(mainCall.hasFirewall, true)
    assert.equal(mainCall.hasAccept, true)
    assert.equal(invCall.reusableSocket, false)
    assert.equal(invCall.internalReusableSocket, false)
    assert.equal(invCall.hasFirewall, true)

    await srv.stop()
    srv = null

    // Simulate a server behind a randomizing NAT via NatSampler samples -> status.json reports firewalled=true, nat_type='random'
    const randStateDir = path.join(tmp, 'rand-state')
    createOrReadKey(randStateDir)
    const randHookFile = path.join(tmp, 'rand-nat-hook.mjs')
    fs.writeFileSync(
      randHookFile,
      `import DHT from ${JSON.stringify(HYPERDHT_URL)}\n` +
      `const origBind = DHT.prototype.bind\n` +
      `DHT.prototype.bind = function (...a) {\n` +
      `  this.firewalled = true\n` +
      `  this.io.firewalled = true\n` +
      `  this._quickFirewall = false\n` +
      `  this._updateNetworkState = async () => false\n` +
      `  if (!this.__randHooked) {\n` +
      `    this.__randHooked = true\n` +
      `    this.once('ready', () => {\n` +
      `      const ip = this.host || '127.0.0.1'\n` +
      `      for (let p = 41001; p <= 41010; p++) this._natAdd(ip, p)\n` +
      `    })\n` +
      `  }\n` +
      `  return origBind.apply(this, a)\n` +
      `}\n`
    )
    srvRand = startProc(process.execPath, [
      '--import', randHookFile,
      SERVER_MJS, '--state', randStateDir, '--ticket-sock', gw.relaySock, '--bootstrap', bootstrapStr
    ], { P2P_HOST: '127.0.0.1', P2P_PING_INTERVAL_MS: '500' })
    const randStatusPath = path.join(randStateDir, 'status.json')
    const randReady = await waitFor(() => {
      if (!fs.existsSync(randStatusPath)) return false
      const st = JSON.parse(fs.readFileSync(randStatusPath, 'utf8'))
      return st.firewalled === true && st.nat_type === 'random' ? st : false
    }, 10000)
    assert.ok(randReady, `expected random NAT status.json, logs: ${srvRand.logs()}`)
    const randRaw = fs.readFileSync(randStatusPath, 'utf8')
    assert.ok(!randRaw.includes('41001'), 'status.json must never leak sampled external NAT ports')
    assert.equal('host' in randReady, false)
    assert.equal('port' in randReady, false)
  } finally {
    if (srv) await srv.stop()
    if (srvRand) await srvRand.stop()
    if (gw) gw.close()
    if (tn) { try { await tn.destroy() } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('testnet: sequential reusableSocket connects reuse the UDX route (open & firewalled), enforce firewall/accept, and preserve non-opt-in & invite behavior', async () => {
  const tmp = mkTempDir('p2p-reuse-testnet-')
  let tn = null
  let gw = null
  let srv = null
  let fwSrv = null
  let clientDht = null
  let oldClientDht = null
  let fwClientDht = null
  try {
    tn = await testnet(4, { host: '127.0.0.1' })
    const bootstrapStr = tn.bootstrap.map(b => `${b.host}:${b.port}`).join(',')

    gw = startFakeGatewayAndTicketer(tmp)
    await gw.start()

    // ---------- Part A: Normal loopback server ----------
    const stateDir = path.join(tmp, 'state-open')
    const { publicKey: srvPubHex } = createOrReadKey(stateDir)
    const srvPubBuf = b4a.from(srvPubHex, 'hex')
    const cliKp = DHT.keyPair(crypto.randomBytes(32))
    const cliPubHex = b4a.toString(cliKp.publicKey, 'hex')
    const unpairedKp = DHT.keyPair(crypto.randomBytes(32))
    const invCliKp = DHT.keyPair(crypto.randomBytes(32))
    pairDevice(stateDir, cliPubHex, 'reusable-client')
    const inv = createInvite(stateDir, { label: 'invite-no-reuse', ttlSecs: 600, bootstrap: [bootstrapStr] })
    const decodedInv = decodeInvite(inv.code)

    const srvRoutesSnapPath = path.join(tmp, 'srv-routes.json')
    const srvInspectHook = path.join(tmp, 'srv-inspect-hook.mjs')
    fs.writeFileSync(
      srvInspectHook,
      `import fs from 'node:fs'\n` +
      `import DHT from ${JSON.stringify(HYPERDHT_URL)}\n` +
      `const snapPath = ${JSON.stringify(srvRoutesSnapPath)}\n` +
      `const origAdd = DHT.prototype.createServer\n` +
      `DHT.prototype.createServer = function (opts, onconn) {\n` +
      `  const dht = this\n` +
      `  if (!dht.__routeHooked) {\n` +
      `    dht.__routeHooked = true\n` +
      `    const origRouteAdd = dht._socketPool.routes.add.bind(dht._socketPool.routes)\n` +
      `    const added = []\n` +
      `    dht._socketPool.routes.add = function (pk, rawStream) {\n` +
      `      added.push(Buffer.from(pk).toString('hex'))\n` +
      `      fs.writeFileSync(snapPath, JSON.stringify(added))\n` +
      `      return origRouteAdd(pk, rawStream)\n` +
      `    }\n` +
      `  }\n` +
      `  return origAdd.call(this, opts, onconn)\n` +
      `}\n`
    )

    srv = startProc(process.execPath, [
      '--import', srvInspectHook,
      SERVER_MJS, '--state', stateDir, '--ticket-sock', gw.relaySock, '--bootstrap', bootstrapStr
    ], {
      P2P_HOST: '127.0.0.1',
      P2P_ALLOW_POLL_MS: '150',
      P2P_PING_INTERVAL_MS: '500',
      P2P_MAX_STREAMS_PER_PEER: '2'
    })

    const statusPath = path.join(stateDir, 'status.json')
    const ready = await waitFor(() => {
      if (!fs.existsSync(statusPath)) return false
      const st = JSON.parse(fs.readFileSync(statusPath, 'utf8'))
      return (
        st.dht === 'ok' &&
        st.announced === true &&
        st.tickets === 'ok' &&
        st.pending_invites.some(p => p.id === inv.id && p.listening === true)
      )
    }, 10000)
    assert.ok(ready, `server not ready: ${srv.logs()}`)

    clientDht = new DHT({ bootstrap: tn.bootstrap, host: '127.0.0.1' })
    await clientDht.ready()

    const handshakes = []
    const origPeerHandshake = clientDht._router.peerHandshake.bind(clientDht._router)
    clientDht._router.peerHandshake = async function (target, opts, to) {
      const res = await origPeerHandshake(target, opts, to)
      handshakes.push({ relayed: res.relayed, to: { host: to.host, port: to.port } })
      return res
    }

    assert.equal(clientDht._socketPool.routes.get(srvPubBuf), null, 'no cached route before first connect')

    // Connect #1 (reusableSocket: true, localConnection: false to exercise the real WAN/holepunch
    // path rather than same-host loopback LAN shortcut where firewalled clients bind io.serverSocket)
    const r1 = await httpOverDht(
      clientDht,
      srvPubBuf,
      { keyPair: cliKp, reusableSocket: true, localConnection: false },
      'GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
    )
    assert.equal(r1.status, 200, `first connect failed: ${r1.raw}`)
    const route1 = clientDht._socketPool.routes.get(srvPubBuf)
    assert.ok(route1, 'first connect with reusableSocket:true must populate client dht._socketPool.routes')
    assert.equal(handshakes.length, 1)
    assert.equal(handshakes[0].relayed, true, 'first connect goes through DHT relay')
    const ref1 = clientDht._socketPool.lookup(route1.socket)
    assert.ok(ref1 && ref1.reusable === true, 'punched SocketRef must be marked reusable')
    assert.ok(clientDht.stats.socketPool.socketsAdded >= 1, 'first connect acquires a pooled UDX socket')

    const queriesAfter1 = clientDht.stats.queries.total
    const punchesAfter1 = { ...clientDht.stats.punches }
    const socketsAddedAfter1 = clientDht.stats.socketPool.socketsAdded

    // Connect #2 sequentially (within LINGER_TIME=3000ms) -> must reuse route1 directly without findPeer or holepunch
    const r2 = await httpOverDht(
      clientDht,
      srvPubBuf,
      { keyPair: cliKp, reusableSocket: true, localConnection: false },
      'GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
    )
    assert.equal(r2.status, 200, `second connect failed: ${r2.raw}`)
    assert.equal(handshakes.length, 2)
    assert.equal(handshakes[1].relayed, false, 'second connect must send PEER_HANDSHAKE directly over cached route')
    assert.deepEqual(handshakes[1].to, route1.address, 'second connect must dial cached route address directly')
    assert.equal(clientDht.stats.queries.total, queriesAfter1, 'second connect must skip DHT findPeer query')
    assert.deepEqual(clientDht.stats.punches, punchesAfter1, 'second connect must skip holepunch phase')
    assert.equal(clientDht.stats.socketPool.socketsAdded, socketsAddedAfter1, 'second connect must not allocate new pooled socket')
    assert.equal(r2.rawSocket, route1.socket, 'second connect must reuse the exact same UDX socket')

    // Firewall / N2 identity separation: unpaired keyPair on the SAME clientDht (which has route1 cached!) is still rejected
    await assert.rejects(
      () => httpOverDht(
        clientDht,
        srvPubBuf,
        { keyPair: unpairedKp, reusableSocket: true, localConnection: false },
        'GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
        2000
      ),
      'unpaired keyPair over cached reusable route must still be rejected by server firewall'
    )

    // Old client (reusableSocket: false) vs new server: connects cleanly, neither side caches a route for that key
    const oldCliKp = DHT.keyPair(crypto.randomBytes(32))
    const oldCliPubHex = b4a.toString(oldCliKp.publicKey, 'hex')
    pairDevice(stateDir, oldCliPubHex, 'legacy-client')
    await waitFor(() => {
      const st = JSON.parse(fs.readFileSync(statusPath, 'utf8'))
      return st.paired >= 2
    }, 4000)
    oldClientDht = new DHT({ bootstrap: tn.bootstrap, host: '127.0.0.1' })
    await oldClientDht.ready()
    const rOld = await httpOverDht(
      oldClientDht,
      srvPubBuf,
      { keyPair: oldCliKp, reusableSocket: false, localConnection: false },
      'GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
    )
    assert.equal(rOld.status, 200, `legacy client connect failed: ${rOld.raw}`)
    assert.equal(oldClientDht._socketPool.routes.get(srvPubBuf), null, 'reusableSocket:false client must not cache route')
    const srvAddedKeys = fs.existsSync(srvRoutesSnapPath) ? JSON.parse(fs.readFileSync(srvRoutesSnapPath, 'utf8')) : []
    assert.ok(srvAddedKeys.includes(cliPubHex), 'server should register route for reusableSocket:true paired peer')
    assert.ok(!srvAddedKeys.includes(oldCliPubHex), 'server must NOT register route for reusableSocket:false peer')

    // Invite listener keeps reusableSocket: false even if client passes reusableSocket: true
    const redRes = await redeemInviteOverDht(clientDht, decodedInv, { keyPair: invCliKp, reusableSocket: true, localConnection: false })
    assert.equal(redRes.ok, true, `invite redeem failed: ${JSON.stringify(redRes)}`)
    assert.equal(
      clientDht._socketPool.routes.get(b4a.from(decodedInv.listenerPublicKeyHex, 'hex')),
      null,
      'invite listener must not negotiate reusableSocket'
    )

    // Pre-holepunch `accept` cap at P2P_MAX_STREAMS_PER_PEER=2 rejects 3rd stream with PEER_BUSY
    gw.setHoldResponses(true)
    const openHeldStream = () => new Promise((resolve, reject) => {
      const s = clientDht.connect(srvPubBuf, { keyPair: cliKp, reusableSocket: true, localConnection: false })
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { s.destroy() } catch {}
        reject(new Error('held stream open timeout'))
      }, 6000)
      s.once('open', () => {
        s.write('GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n')
        s.once('data', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          s.on('error', () => {})
          resolve(s)
        })
      })
      s.once('error', err => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        reject(err)
      })
    })
    const held1 = await openHeldStream()
    const held2 = await openHeldStream()
    const thirdErr = await new Promise((resolve) => {
      const s3 = clientDht.connect(srvPubBuf, { keyPair: cliKp, reusableSocket: false, localConnection: false })
      const timer = setTimeout(() => { s3.destroy(); resolve(new Error('timeout')) }, 4000)
      s3.once('error', err => { clearTimeout(timer); resolve(err) })
      s3.once('open', () => { clearTimeout(timer); s3.destroy(); resolve(null) })
    })
    assert.ok(thirdErr && thirdErr.code === 'PEER_BUSY', `expected PEER_BUSY from accept(), got: ${thirdErr?.code || thirdErr?.message || thirdErr}`)
    gw.setHoldResponses(false)
    gw.releaseHeld()
    held1.destroy()
    held2.destroy()
    await srv.stop()
    srv = null

    // ---------- Part B: Firewalled-to-firewalled full roundPunch (fastOpen: false) + pooled SocketRef reuse ----------
    const fwStateDir = path.join(tmp, 'state-fw')
    const { publicKey: fwSrvPubHex } = createOrReadKey(fwStateDir)
    const fwSrvPubBuf = b4a.from(fwSrvPubHex, 'hex')
    pairDevice(fwStateDir, cliPubHex, 'fw-client')

    const fwHookFile = path.join(tmp, 'fw-server-hook.mjs')
    fs.writeFileSync(
      fwHookFile,
      `import DHT from ${JSON.stringify(HYPERDHT_URL)}\n` +
      `const origBind = DHT.prototype.bind\n` +
      `DHT.prototype.bind = function (...a) {\n` +
      `  this.firewalled = true\n` +
      `  this.io.firewalled = true\n` +
      `  this._quickFirewall = false\n` +
      `  this._updateNetworkState = async () => false\n` +
      `  return origBind.apply(this, a)\n` +
      `}\n` +
      `const origCreateServer = DHT.prototype.createServer\n` +
      `DHT.prototype.createServer = function (opts, onconn) {\n` +
      `  return origCreateServer.call(this, { ...(opts || {}), shareLocalAddress: false }, onconn)\n` +
      `}\n`
    )

    fwSrv = startProc(process.execPath, [
      '--import', fwHookFile,
      SERVER_MJS, '--state', fwStateDir, '--ticket-sock', gw.relaySock, '--bootstrap', bootstrapStr
    ], { P2P_HOST: '127.0.0.1', P2P_PING_INTERVAL_MS: '500' })

    const fwStatusPath = path.join(fwStateDir, 'status.json')
    const fwReady = await waitFor(() => {
      if (!fs.existsSync(fwStatusPath)) return false
      const st = JSON.parse(fs.readFileSync(fwStatusPath, 'utf8'))
      return st.dht === 'ok' && st.announced === true && st.tickets === 'ok' ? st : false
    }, 10000)
    assert.ok(fwReady, `firewalled server not ready: ${fwSrv.logs()}`)
    assert.equal(fwReady.firewalled, true)
    assert.equal(fwReady.nat_type, 'consistent')

    fwClientDht = new DHT({
      bootstrap: tn.bootstrap,
      host: '127.0.0.1',
      firewalled: true,
      quickFirewall: false
    })
    await fwClientDht.ready()

    const fwHandshakes = []
    const origFwHs = fwClientDht._router.peerHandshake.bind(fwClientDht._router)
    fwClientDht._router.peerHandshake = async function (target, opts, to) {
      const res = await origFwHs(target, opts, to)
      fwHandshakes.push({ relayed: res.relayed, to: { host: to.host, port: to.port } })
      return res
    }

    // Connect #1 with fastOpen:false forces full roundPunch (punches.consistent++), then populates reusable SocketRef route
    const fwR1 = await httpOverDht(
      fwClientDht,
      fwSrvPubBuf,
      { keyPair: cliKp, reusableSocket: true, localConnection: false, fastOpen: false },
      'GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
    )
    assert.equal(fwR1.status, 200, `firewalled connect #1 failed: ${fwR1.raw}`)
    const fwRoute1 = fwClientDht._socketPool.routes.get(fwSrvPubBuf)
    assert.ok(fwRoute1, 'firewalled connect #1 must populate client _socketPool.routes')
    const fwRef = fwClientDht._socketPool.lookup(fwRoute1.socket)
    assert.ok(fwRef && fwRef.reusable === true, 'punched SocketRef must be marked reusable')
    assert.ok(fwClientDht.stats.punches.consistent >= 1, `expected consistent holepunch on connect #1, got ${JSON.stringify(fwClientDht.stats.punches)}`)
    assert.ok(fwClientDht.stats.socketPool.socketsAdded >= 1)
    assert.equal(fwHandshakes[0].relayed, true)

    const fwPunchesAfter1 = { ...fwClientDht.stats.punches }
    const fwSocketsAfter1 = fwClientDht.stats.socketPool.socketsAdded
    const fwQueriesAfter1 = fwClientDht.stats.queries.total

    // Connect #2 (within LINGER_TIME=3000ms): must reuse the punched SocketRef directly without holepunching!
    const fwR2 = await httpOverDht(
      fwClientDht,
      fwSrvPubBuf,
      { keyPair: cliKp, reusableSocket: true, localConnection: false, fastOpen: false },
      'GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
    )
    assert.equal(fwR2.status, 200, `firewalled connect #2 failed: ${fwR2.raw}`)
    assert.equal(fwHandshakes.length, 2)
    assert.equal(fwHandshakes[1].relayed, false, 'firewalled connect #2 must send handshake directly over punched route')
    assert.deepEqual(fwClientDht.stats.punches, fwPunchesAfter1, 'firewalled connect #2 must skip holepunching completely')
    assert.equal(fwClientDht.stats.socketPool.socketsAdded, fwSocketsAfter1, 'firewalled connect #2 must reuse existing SocketRef')
    assert.equal(fwClientDht.stats.queries.total, fwQueriesAfter1, 'firewalled connect #2 must skip findPeer lookup')
    assert.equal(fwR2.rawSocket, fwRoute1.socket, 'firewalled connect #2 must reuse exact punched UDX socket')
  } finally {
    if (srv) await srv.stop()
    if (fwSrv) await fwSrv.stop()
    if (clientDht) { try { await clientDht.destroy() } catch {} }
    if (oldClientDht) { try { await oldClientDht.destroy() } catch {} }
    if (fwClientDht) { try { await fwClientDht.destroy() } catch {} }
    if (gw) gw.close()
    if (tn) { try { await tn.destroy() } catch {} }
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
