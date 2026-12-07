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
import b4a from 'b4a'
import {
  configSha,
  createOrReadKey,
  normalizeStatusKeepalives,
  pairDevice,
  parseBootstrapList,
  unpairDevice
} from '../src/state.mjs'
import { cleanTestEnv, mkTempDir } from './helpers.mjs'

const require = createRequire(import.meta.url)
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SERVER_MJS = path.join(REPO, 'src', 'server.mjs')
const BIN_CLI = path.join(REPO, 'bin', 'hermes-p2p')
const HYPERDHT_URL = pathToFileURL(require.resolve('hyperdht')).href

const KEEPALIVE_PATH = '/_hermes-p2p/v1/keepalive'
const GET_KEEPALIVE = `GET ${KEEPALIVE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`
const GET_STATUS_CLOSE = 'GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'
const GET_STATUS_KA = 'GET /api/status HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'

function withTimeout (promise, ms, label) {
  let timer
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(new Error(`${label} timed out after ${ms}ms`)), ms)
    timer.unref?.()
  })
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => clearTimeout(timer))
}

const settleBounded = async (p, ms = 5000) => { try { await withTimeout(p, ms, 'teardown') } catch {} }
const readJsonOr = (p, fb) => { try { return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fb } catch { return fb } }
const newPeer = () => { const kp = DHT.keyPair(crypto.randomBytes(32)); return [kp, b4a.toString(kp.publicKey, 'hex')] }

async function waitFor (fn, timeoutMs = 8000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await new Promise(r => setTimeout(r, stepMs).unref?.())
  }
  return false
}

function startFakeGatewayAndTicketer (tmp) {
  let gwReqCount = 0
  let mintCount = 0
  let holdResponses = false
  const heldResponses = []
  const relayConns = new Set()
  const gwSrv = http.createServer((req, res) => {
    gwReqCount++
    if (holdResponses) {
      heldResponses.push(res)
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('held\n')
      return
    }
    const body = JSON.stringify({ ok: true, seq: gwReqCount })
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body)
    })
    res.end(body)
  })
  const relaySock = path.join(tmp, 'tickets.sock')
  const relaySrv = net.createServer(sock => {
    relayConns.add(sock)
    sock.once('close', () => relayConns.delete(sock))
    sock.write(JSON.stringify({
      type: 'hello',
      protocol: 1,
      endpoint: { api_origin: `http://127.0.0.1:${gwSrv.address().port}` }
    }) + '\n')
    let buf = ''
    sock.on('data', chunk => {
      buf += chunk.toString('utf8')
      for (let nl; (nl = buf.indexOf('\n')) !== -1;) {
        const msg = JSON.parse(buf.slice(0, nl))
        buf = buf.slice(nl + 1)
        mintCount++
        sock.write(JSON.stringify({ id: msg.id, ok: true, ticket: `tok_${msg.id}` }) + '\n')
      }
    })
  })
  const listen = (srv, ...args) => withTimeout(new Promise((res, rej) => { srv.once('error', rej); srv.listen(...args, res) }), 5000, 'listen')
  return {
    relaySock,
    get gwReqCount () { return gwReqCount },
    get mintCount () { return mintCount },
    setHoldResponses (flag) { holdResponses = flag },
    releaseHeld () { while (heldResponses.length) { try { heldResponses.pop().end('{"ok":true}') } catch {} } },
    async start () { await listen(gwSrv, 0, '127.0.0.1'); await listen(relaySrv, relaySock) },
    async close () {
      this.releaseHeld()
      for (const s of relayConns) { try { s.destroy() } catch {} }
      try { gwSrv.closeAllConnections?.() } catch {}
      await Promise.all([relaySrv, gwSrv].map(s => settleBounded(new Promise(r => s.listening ? s.close(r) : r()), 2000)))
    }
  }
}

function writeFirewalledHook (hookPath) {
  const lines = [
    `import DHT from ${JSON.stringify(HYPERDHT_URL)}`,
    'const origBind = DHT.prototype.bind',
    'DHT.prototype.bind = function (...a) {',
    '  this.firewalled = true; this.io.firewalled = true; this._quickFirewall = false; this._updateNetworkState = async () => false',
    '  return origBind.apply(this, a)',
    '}',
    'const origCreateServer = DHT.prototype.createServer',
    'DHT.prototype.createServer = function (opts, onconn) {',
    '  return origCreateServer.call(this, { ...(opts || {}), shareLocalAddress: false }, onconn)',
    '}'
  ]
  fs.writeFileSync(hookPath, lines.join('\n') + '\n')
}

async function waitStreamClose (s, { destroy = false, ms = 2000 } = {}) {
  if (!s) return
  const noop = () => {}
  s.on('error', noop)
  try {
    if (!s.destroyed) {
      const closed = new Promise(resolve => { s.once('close', resolve) })
      if (destroy) {
        try { s.destroy() } catch {}
        await settleBounded(closed, ms)
      } else {
        const naturalMs = Math.min(ms, 1000)
        await settleBounded(closed, naturalMs)
        if (!s.destroyed) {
          try { s.destroy() } catch {}
          await settleBounded(closed, Math.max(250, ms - naturalMs))
        }
      }
    }
  } finally {
    s.removeListener('error', noop)
  }
}

async function startOwnedTestnet (size, owned) {
  const bootstrap = []
  for (let i = 0; i < size; i++) {
    if (owned.aborted) throw new Error('testnet start aborted')
    const node = new DHT({ ephemeral: false, firewalled: false, bootstrap: [...bootstrap], host: '127.0.0.1' })
    owned.push(node)
    await node.fullyBootstrapped()
    if (i === 0) bootstrap.push({ host: '127.0.0.1', port: node.address().port })
  }
  return { bootstrap }
}

async function createHarness (prefix, { nodes = 4 } = {}) {
  const tmp = mkTempDir(prefix)
  const procs = []
  const dhts = []
  const streams = new Set()
  const tnNodes = []
  let tn = null
  let gw = null
  const cleanup = async () => {
    await Promise.all([...streams].map(s => waitStreamClose(s, { destroy: true, ms: 2000 })))
    streams.clear()
    await Promise.all(procs.map(p => p.stop()))
    await Promise.all(dhts.map(d => settleBounded(d.destroy(), 5000)))
    if (gw) await settleBounded(gw.close(), 3000)
    tnNodes.aborted = true
    for (const node of tnNodes.reverse()) await settleBounded(node.destroy(), 5000)
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
  }
  try {
    tn = await withTimeout(startOwnedTestnet(nodes, tnNodes), 15_000, 'testnet start')
    gw = startFakeGatewayAndTicketer(tmp)
    await gw.start()
  } catch (err) {
    await cleanup()
    throw err
  }
  const bootstrapStr = tn.bootstrap.map(b => `${b.host}:${b.port}`).join(',')
  return {
    tmp,
    gw,
    bootstrapStr,
    startServer (stateDir, { firewalled = false, ticketSock = gw.relaySock, env = {} } = {}) {
      const args = []
      if (firewalled) {
        const hookPath = path.join(tmp, `hook-${procs.length}.mjs`)
        writeFirewalledHook(hookPath)
        args.push('--import', hookPath)
      }
      args.push(SERVER_MJS, '--state', stateDir, '--ticket-sock', ticketSock, '--bootstrap', bootstrapStr)
      const proc = spawn(process.execPath, args, {
        env: cleanTestEnv({
          P2P_HOST: '127.0.0.1',
          P2P_ALLOW_POLL_MS: '100',
          ...env
        }),
        stdio: ['ignore', 'pipe', 'pipe']
      })
      let out = ''
      let err = ''
      proc.stdout.on('data', d => { out += String(d) })
      proc.stderr.on('data', d => { err += String(d) })
      const exited = new Promise(resolve => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve({ code: proc.exitCode, signal: proc.signalCode })
        } else {
          proc.once('exit', (code, signal) => resolve({ code, signal }))
          proc.once('error', () => resolve({ code: null, signal: null }))
        }
      })
      const handle = {
        proc,
        exited,
        stdout: () => out,
        stderr: () => err,
        logs: () => out + '\n' + err,
        async stop () {
          if (proc.exitCode === null && proc.signalCode === null) {
            try { proc.kill('SIGTERM') } catch {}
            await settleBounded(exited, 3000)
            if (proc.exitCode === null && proc.signalCode === null) {
              try { proc.kill('SIGKILL') } catch {}
              await settleBounded(exited, 3000)
            }
          }
          try { proc.stdout.destroy(); proc.stderr.destroy() } catch {}
        }
      }
      procs.push(handle)
      return handle
    },
    async makeClientDht (extra = {}) {
      const d = new DHT({ bootstrap: tn.bootstrap, host: '127.0.0.1', ...extra })
      const origConnect = d.connect.bind(d)
      d.connect = (...args) => {
        const s = origConnect(...args)
        streams.add(s)
        return s
      }
      dhts.push(d)
      await withTimeout(d.ready(), 10_000, 'clientDht.ready')
      return d
    },
    waitForStatus: (dir, pred, ms = 10_000) => waitFor(() => {
      const st = readJsonOr(path.join(dir, 'status.json'), null)
      return st && pred(st) ? st : false
    }, ms),
    cleanup
  }
}

function parseHeaders (headStr) {
  const lines = headStr.split('\r\n')
  const statusMatch = /^HTTP\/1\.\d (\d{3})/.exec(lines[0] || '')
  const status = statusMatch ? Number(statusMatch[1]) : 0
  const headers = {}
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i].indexOf(':')
    if (colon <= 0) continue
    const k = lines[i].slice(0, colon).trim().toLowerCase()
    const v = lines[i].slice(colon + 1).trim()
    headers[k] = k in headers ? `${headers[k]}, ${v}` : v
  }
  return { status, headers }
}

// Incremental HTTP/1.1 chunked decoder for keepalive stream testing.
function makeChunkDecoder () {
  let buf = Buffer.alloc(0)
  let eof = false
  const chunks = []
  return {
    get chunks () { return chunks },
    get eof () { return eof },
    feed (data) {
      if (eof || !data || data.length === 0) return
      buf = Buffer.concat([buf, data])
      while (buf.length > 0 && !eof) {
        const nl = buf.indexOf('\r\n')
        if (nl === -1) return
        const sizeHex = buf.subarray(0, nl).toString('latin1').split(';', 1)[0].trim()
        const size = parseInt(sizeHex, 16)
        if (!Number.isFinite(size) || size < 0) return
        if (size === 0) {
          if (buf.length < nl + 4) return
          eof = true
          buf = buf.subarray(nl + 4)
          return
        }
        const end = nl + 2 + size + 2
        if (buf.length < end) return
        chunks.push(buf.subarray(nl + 2, nl + 2 + size).toString('utf8'))
        buf = buf.subarray(end)
      }
    }
  }
}

// Open a live keepalive stream over HyperDHT and resolve once HTTP headers + first chunk arrive.
function openKeepaliveStream (dht, srvPubBuf, connectOpts, { rawReq = GET_KEEPALIVE, autoEndOnEof = true, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const s = dht.connect(srvPubBuf, connectOpts)
    let settled = false
    let headBuf = Buffer.alloc(0)
    let headParsed = null
    let rawSocket = null
    let ended = false
    let closed = false
    let errSeen = null
    const decoder = makeChunkDecoder()

    const endPromise = new Promise(res => { s.once('end', () => { ended = true; res() }) })
    const closePromise = new Promise(res => { s.once('close', () => { closed = true; res() }) })

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { s.destroy() } catch {}
      reject(new Error('keepalive open timed out'))
    }, timeoutMs)
    timer.unref?.()

    const handleObj = {
      stream: s,
      get status () { return headParsed?.status || 0 },
      get headers () { return headParsed?.headers || {} },
      get rawSocket () { return rawSocket },
      get chunks () { return decoder.chunks },
      get eof () { return decoder.eof },
      get ended () { return ended },
      get closed () { return closed },
      get error () { return errSeen },
      endPromise,
      closePromise,
      async waitChunks (count, ms = 4000) {
        const ok = await waitFor(() => decoder.chunks.length >= count || closed || ended, ms, 20)
        assert.ok(ok && decoder.chunks.length >= count, `expected >= ${count} heartbeat chunks, got ${decoder.chunks.length} (ended=${ended}, closed=${closed})`)
        return [...decoder.chunks]
      },
      async close ({ destroy = true } = {}) {
        await waitStreamClose(s, { destroy, ms: 2000 })
      }
    }

    s.on('open', () => {
      rawSocket = s.rawStream?.socket || null
      s.write(rawReq)
    })
    s.on('data', chunk => {
      if (!headParsed) {
        headBuf = Buffer.concat([headBuf, chunk])
        const idx = headBuf.indexOf('\r\n\r\n')
        if (idx === -1) return
        headParsed = parseHeaders(headBuf.subarray(0, idx).toString('latin1'))
        const rest = headBuf.subarray(idx + 4)
        headBuf = Buffer.alloc(0)
        if (rest.length > 0) decoder.feed(rest)
      } else {
        decoder.feed(chunk)
      }
      if (!settled && headParsed && (headParsed.status !== 200 || decoder.chunks.length >= 1)) {
        settled = true
        clearTimeout(timer)
        resolve(handleObj)
      }
    })
    s.on('end', () => {
      if (autoEndOnEof && !s.destroyed && !s.writableEnded) {
        try { s.end() } catch {}
      }
      if (!settled) {
        settled = true
        clearTimeout(timer)
        resolve(handleObj)
      }
    })
    s.on('error', err => {
      errSeen = err
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(err)
      }
    })
    s.on('close', () => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        reject(new Error('keepalive stream closed before response'))
      }
    })
  })
}

function sendRawHttp (dht, srvPubBuf, connectOpts, rawReq, { halfClose = true, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const s = dht.connect(srvPubBuf, connectOpts)
    let settled = false
    const chunks = []
    let rawSocket = null
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      waitStreamClose(s, { destroy: Boolean(err), ms: 2000 }).finally(() => (err ? reject(err) : resolve(val)))
    }
    const timer = setTimeout(() => finish(new Error('raw http timed out')), timeoutMs)
    timer.unref?.()
    s.on('open', () => {
      rawSocket = s.rawStream?.socket || null
      s.write(rawReq)
      if (halfClose) s.end()
    })
    s.on('data', c => chunks.push(c))
    s.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const idx = raw.indexOf('\r\n\r\n')
      const parsed = parseHeaders(idx === -1 ? raw : raw.slice(0, idx))
      finish(null, { status: parsed.status, headers: parsed.headers, body: idx === -1 ? '' : raw.slice(idx + 4), raw, rawSocket })
    })
    s.on('error', err => finish(err))
    s.on('close', () => finish(new Error('stream closed before end')))
  })
}

function connectExpectError (dht, srvPubBuf, connectOpts, timeoutMs = 4000) {
  return new Promise(resolve => {
    const s = dht.connect(srvPubBuf, connectOpts)
    let settled = false
    const finish = (val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      waitStreamClose(s, { destroy: true, ms: 2000 }).finally(() => resolve(val))
    }
    const timer = setTimeout(() => finish(new Error('connect error timeout')), timeoutMs)
    timer.unref?.()
    s.once('error', err => finish(err))
    s.once('open', () => finish(null))
    s.once('close', () => finish(new Error('stream closed without error')))
  })
}

function openHeldRestStream (dht, srvPubBuf, connectOpts, timeoutMs = 6000) {
  return new Promise((resolve, reject) => {
    const s = dht.connect(srvPubBuf, connectOpts)
    let settled = false
    const finish = (err, val) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) waitStreamClose(s, { destroy: true, ms: 2000 }).finally(() => reject(err))
      else resolve(val)
    }
    const timer = setTimeout(() => finish(new Error('held rest timed out')), timeoutMs)
    timer.unref?.()
    s.once('open', () => {
      s.write(GET_STATUS_CLOSE)
      s.once('data', () => { s.on('error', () => {}); finish(null, s) })
    })
    s.once('error', err => finish(err))
    s.once('close', () => finish(new Error('held rest closed early')))
  })
}

test('unit: normalizeStatusKeepalives and status CLI (JSON + human) expose keepalives safely', { timeout: 30_000 }, () => {
  assert.equal(normalizeStatusKeepalives({ keepalives: 0 }), 0)
  assert.equal(normalizeStatusKeepalives({ keepalives: 3 }), 3)
  for (const bad of [null, undefined, {}, { keepalives: -1 }, { keepalives: 1.5 }, { keepalives: '1' }, { keepalives: 'evil\x1b[31m' }, { keepalives: NaN }]) {
    assert.equal(normalizeStatusKeepalives(bad), null, `expected null for ${JSON.stringify(bad)}`)
  }

  const tmp = mkTempDir('p2p-ka-status-')
  try {
    const stateDir = path.join(tmp, 'state')
    const { publicKey } = createOrReadKey(stateDir)
    const pair = pairDevice(stateDir, 'aa'.repeat(32), 'device')
    const boot = parseBootstrapList('127.0.0.1:49800')
    const env = cleanTestEnv({ HERMES_P2P_BOOTSTRAP: '127.0.0.1:49800' })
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
        firewalled: false,
        nat_type: 'open',
        tickets: 'ok',
        api_port: 9119,
        paired: 1,
        allow_sha: pair.allow_sha,
        redeemed_sha: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
        revoked_sha: pair.revoked_sha,
        pending_invites: [],
        bad_lines: 0,
        connections: 2,
        last_error: null,
        ...extra
      }
      fs.writeFileSync(path.join(stateDir, 'status.json'), JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 })
      fs.chmodSync(path.join(stateDir, 'status.json'), 0o600)
    }

    for (const n of [0, 1, 2]) {
      writeFixture({ keepalives: n })
      const rJson = spawnSync(BIN_CLI, ['--state', stateDir, 'status', '--json'], { encoding: 'utf8', env, timeout: 10_000 })
      const rHuman = spawnSync(BIN_CLI, ['--state', stateDir, 'status'], { encoding: 'utf8', env, timeout: 10_000 })
      assert.deepEqual([rJson.status, rHuman.status], [0, 0])
      assert.equal(JSON.parse(rJson.stdout).sidecar.keepalives, n)
      assert.match(rHuman.stdout, new RegExp(`^keepalives:\\s+${n}$`, 'm'))
    }

    // Legacy sidecar omitting keepalives
    writeFixture({})
    const rLegacy = spawnSync(BIN_CLI, ['--state', stateDir, 'status'], { encoding: 'utf8', env, timeout: 10_000 })
    assert.equal(rLegacy.status, 0, rLegacy.stderr)
    assert.ok(!/^keepalives:/m.test(rLegacy.stdout))

    // Malformed keepalives omitted from human output
    writeFixture({ keepalives: 'evil\x1b[31m' })
    const rBad = spawnSync(BIN_CLI, ['--state', stateDir, 'status'], { encoding: 'utf8', env, timeout: 10_000 })
    assert.equal(rBad.status, 0, rBad.stderr)
    assert.ok(!/^keepalives:/m.test(rBad.stdout))
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('testnet: keepalive cadence, validation, zero ticketer/upstream hits, no log spam, and same-connection requests', { timeout: 60_000 }, async () => {
  const h = await createHarness('p2p-ka-cadence-')
  try {
    const stateDir = path.join(h.tmp, 'state')
    const { publicKey: srvPubHex } = createOrReadKey(stateDir)
    const srvPubBuf = b4a.from(srvPubHex, 'hex')
    const [cliKp, cliPubHex] = newPeer()
    const [unpairedKp] = newPeer()
    pairDevice(stateDir, cliPubHex, 'phone')

    const srv = h.startServer(stateDir, { env: { P2P_KEEPALIVE_INTERVAL_MS: '120' } })
    const ready = await h.waitForStatus(stateDir, st => st.dht === 'ok' && st.announced === true && st.tickets === 'ok')
    assert.ok(ready, `server not ready: ${srv.logs()}`)
    assert.equal(ready.keepalives, 0)

    const clientDht = await h.makeClientDht()
    const cliOpts = { keyPair: cliKp, reusableSocket: true, localConnection: false }

    // 1. Open keepalive: verify response contract, immediate heartbeat, and cadence
    const t0 = Date.now()
    const ka = await openKeepaliveStream(clientDht, srvPubBuf, cliOpts)
    assert.equal(ka.status, 200)
    assert.equal(ka.headers['content-type'], 'text/plain')
    assert.equal(ka.headers['cache-control'], 'no-store')
    assert.match(ka.headers['transfer-encoding'] || '', /\bchunked\b/i)
    assert.equal(ka.chunks[0], 'ok\n', 'first heartbeat must arrive immediately')

    const chunks = await ka.waitChunks(4, 2500)
    const elapsedMs = Date.now() - t0
    assert.deepEqual(chunks.slice(0, 4), ['ok\n', 'ok\n', 'ok\n', 'ok\n'])
    assert.ok(elapsedMs >= 250 && elapsedMs < 2500, `unexpected heartbeat elapsed=${elapsedMs}ms`)

    // Status exposes keepalives=1 in status.json and CLI (JSON + human)
    const stOpen = await h.waitForStatus(stateDir, st => st.keepalives === 1, 3000)
    assert.ok(stOpen, `expected keepalives=1 in status.json, logs: ${srv.logs()}`)
    const cliEnv = cleanTestEnv({ HERMES_P2P_BOOTSTRAP: h.bootstrapStr })
    const rJson = spawnSync(BIN_CLI, ['--state', stateDir, 'status', '--json'], { encoding: 'utf8', env: cliEnv, timeout: 10_000 })
    const rHuman = spawnSync(BIN_CLI, ['--state', stateDir, 'status'], { encoding: 'utf8', env: cliEnv, timeout: 10_000 })
    assert.equal(JSON.parse(rJson.stdout).sidecar.keepalives, 1)
    assert.match(rHuman.stdout, /^keepalives:\s+1$/m)

    // Never reaches ticketer or upstream, and produces no `connection from` log spam
    assert.equal(h.gw.mintCount, 0, 'keepalive must never mint a ticket')
    assert.equal(h.gw.gwReqCount, 0, 'keepalive must never reach upstream gateway')
    assert.ok(!srv.stdout().includes('connection from'), `keepalive must not log 'connection from': ${srv.stdout()}`)

    // 2. Request validation (method, body, query, Origin, WS upgrade, unpaired peer) — still 0 ticketer/upstream hits
    const rPost = await sendRawHttp(clientDht, srvPubBuf, cliOpts, `POST ${KEEPALIVE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n`)
    assert.equal(rPost.status, 405)

    const rBodyCl = await sendRawHttp(clientDht, srvPubBuf, cliOpts, `GET ${KEEPALIVE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 4\r\n\r\nbody`)
    assert.equal(rBodyCl.status, 400)

    const rBodyTe = await sendRawHttp(clientDht, srvPubBuf, cliOpts, `GET ${KEEPALIVE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`)
    assert.equal(rBodyTe.status, 400)

    const rQuery = await sendRawHttp(clientDht, srvPubBuf, cliOpts, `GET ${KEEPALIVE_PATH}?foo=1 HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`)
    assert.equal(rQuery.status, 400)

    const rOrigin = await sendRawHttp(clientDht, srvPubBuf, cliOpts, `GET ${KEEPALIVE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: https://evil.example\r\n\r\n`)
    assert.equal(rOrigin.status, 403)

    const rWs = await sendRawHttp(
      clientDht, srvPubBuf, cliOpts,
      `GET ${KEEPALIVE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`
    )
    assert.equal(rWs.status, 403)

    const kaZeroCl = await openKeepaliveStream(
      clientDht, srvPubBuf, cliOpts,
      { rawReq: `GET ${KEEPALIVE_PATH} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: 0\r\n\r\n` }
    )
    assert.equal(kaZeroCl.status, 200)
    await kaZeroCl.close({ destroy: true })

    // Unpaired peer rejected by firewall
    const unpErr = await connectExpectError(clientDht, srvPubBuf, { keyPair: unpairedKp, reusableSocket: false, localConnection: false }, 2500)
    assert.ok(unpErr, 'unpaired peer must be rejected before keepalive')

    assert.equal(h.gw.mintCount, 0, 'validation rejections must never mint a ticket')
    assert.equal(h.gw.gwReqCount, 0, 'validation rejections must never reach upstream')

    // 3. Another request over the same HyperDHT connection (reusableSocket) works while keepalive is open
    const routeBefore = clientDht._socketPool.routes.get(srvPubBuf)
    assert.ok(routeBefore, 'keepalive must populate client SocketRoutes')
    const punchesBefore = { ...clientDht.stats.punches }
    const queriesBefore = clientDht.stats.queries.total

    const restRes = await sendRawHttp(clientDht, srvPubBuf, cliOpts, GET_STATUS_CLOSE)
    assert.equal(restRes.status, 200, `REST request failed: ${restRes.raw}`)
    assert.equal(restRes.rawSocket, ka.rawSocket, 'REST request must reuse keepalive UDX socket')
    assert.deepEqual(clientDht.stats.punches, punchesBefore, 'REST request must not re-punch')
    assert.equal(clientDht.stats.queries.total, queriesBefore, 'REST request must not re-query DHT')
    assert.equal(h.gw.mintCount, 1)
    assert.equal(h.gw.gwReqCount, 1)

    // Keepalive continues delivering heartbeats after concurrent REST request
    const chunksBefore = ka.chunks.length
    await ka.waitChunks(chunksBefore + 2, 2000)

    // 4. Sequential HTTP/1.1 keep-alive on the SAME single stream: GET /api/status then GET /_hermes-p2p/v1/keepalive
    const seqStream = clientDht.connect(srvPubBuf, cliOpts)
    await withTimeout(new Promise((resolve, reject) => {
      let buf = ''
      let phase = 'rest'
      const dec = makeChunkDecoder()
      seqStream.on('open', () => { seqStream.write(GET_STATUS_KA) })
      seqStream.on('data', chunk => {
        if (phase === 'rest') {
          buf += chunk.toString('utf8')
          const idx = buf.indexOf('\r\n\r\n')
          if (idx === -1) return
          const { status, headers } = parseHeaders(buf.slice(0, idx))
          const cl = Number(headers['content-length'] || 0)
          if (Buffer.byteLength(buf.slice(idx + 4)) < cl) return
          assert.equal(status, 200)
          phase = 'ka_head'
          buf = ''
          seqStream.write(GET_KEEPALIVE)
          return
        }
        if (phase === 'ka_head') {
          buf += chunk.toString('utf8')
          const idx = buf.indexOf('\r\n\r\n')
          if (idx === -1) return
          const { status, headers } = parseHeaders(buf.slice(0, idx))
          assert.equal(status, 200)
          assert.equal(headers['content-type'], 'text/plain')
          phase = 'ka_body'
          const rest = buf.slice(idx + 4)
          if (rest.length > 0) dec.feed(Buffer.from(rest, 'utf8'))
        } else {
          dec.feed(chunk)
        }
        if (dec.chunks.length >= 2) resolve()
      })
      seqStream.on('error', reject)
    }), 5000, 'same-stream REST then keepalive')
    await waitStreamClose(seqStream, { destroy: true })
    assert.equal(h.gw.mintCount, 2, 'only the REST requests should have minted tickets')
    assert.equal(h.gw.gwReqCount, 2)

    await ka.close({ destroy: true })
    assert.ok(await h.waitForStatus(stateDir, st => st.keepalives === 0 && st.connections === 0, 4000))

    // 5. Works even when ticketer socket is completely unreachable, clamps extreme env bounds,
    //    and P2P_DEBUG=1 logs open/close without `connection from`
    const stateDir2 = path.join(h.tmp, 'state-notick')
    const { publicKey: srv2PubHex } = createOrReadKey(stateDir2)
    const srv2PubBuf = b4a.from(srv2PubHex, 'hex')
    pairDevice(stateDir2, cliPubHex, 'phone')
    const srv2 = h.startServer(stateDir2, {
      ticketSock: path.join(h.tmp, 'does-not-exist.sock'),
      env: { P2P_KEEPALIVE_INTERVAL_MS: '1', P2P_KEEPALIVE_MAX_PER_PEER: '99', P2P_DEBUG: '1' }
    })
    assert.ok(await h.waitForStatus(stateDir2, st => st.dht === 'ok' && st.announced === true, 10_000), srv2.logs())
    const kaNoTick = await openKeepaliveStream(clientDht, srv2PubBuf, cliOpts)
    assert.equal(kaNoTick.status, 200)
    await new Promise(r => setTimeout(r, 320))
    assert.ok(kaNoTick.chunks.length >= 2 && kaNoTick.chunks.length <= 10, `interval must clamp >=100ms, got ${kaNoTick.chunks.length} chunks in 320ms`)
    const kaClamp2 = await openKeepaliveStream(clientDht, srv2PubBuf, cliOpts)
    const kaClamp3 = await openKeepaliveStream(clientDht, srv2PubBuf, cliOpts)
    await withTimeout(kaNoTick.closePromise, 3000, 'max-per-peer clamp=2 must replace oldest')
    await Promise.all([kaClamp2.close({ destroy: true }), kaClamp3.close({ destroy: true })])
    assert.ok(await waitFor(() => srv2.stdout().includes('DEBUG: keepalive open') && srv2.stdout().includes('DEBUG: keepalive close'), 3000), srv2.logs())
    assert.ok(!srv2.stdout().includes('connection from'), `keepalive must not log 'connection from': ${srv2.stdout()}`)
  } finally {
    await h.cleanup()
  }
})

test('testnet: per-peer replace cap (2 and 1), peer isolation, route preservation, and MAX_STREAMS_PER_PEER', { timeout: 60_000 }, async () => {
  const h = await createHarness('p2p-ka-cap-')
  try {
    const stateDir = path.join(h.tmp, 'state')
    const { publicKey: srvPubHex } = createOrReadKey(stateDir)
    const srvPubBuf = b4a.from(srvPubHex, 'hex')
    const [peerAKp, peerAPubHex] = newPeer()
    const [peerBKp, peerBPubHex] = newPeer()
    pairDevice(stateDir, peerAPubHex, 'peer-a')
    pairDevice(stateDir, peerBPubHex, 'peer-b')

    const srv = h.startServer(stateDir, {
      env: {
        P2P_KEEPALIVE_INTERVAL_MS: '120',
        P2P_MAX_STREAMS_PER_PEER: '3',
        P2P_LINGER_CLOSE_MS: '300'
      }
    })
    assert.ok(await h.waitForStatus(stateDir, st => st.dht === 'ok' && st.announced === true && st.tickets === 'ok'), srv.logs())

    const dhtA = await h.makeClientDht()
    const dhtB = await h.makeClientDht()
    const optsA = { keyPair: peerAKp, reusableSocket: true, localConnection: false }
    const optsB = { keyPair: peerBKp, reusableSocket: true, localConnection: false }

    // Default cap = 2: open #1 and #2 for peer A, plus B1 for peer B
    const kaA1 = await openKeepaliveStream(dhtA, srvPubBuf, optsA)
    const kaA2 = await openKeepaliveStream(dhtA, srvPubBuf, optsA)
    const kaB1 = await openKeepaliveStream(dhtB, srvPubBuf, optsB)
    assert.ok(await h.waitForStatus(stateDir, st => st.keepalives === 3, 4000))

    // Opening #3 for peer A replaces oldest (#1) gracefully, leaving #2, #3, and peer B's B1 alive
    const routeABefore = dhtA._socketPool.routes.get(srvPubBuf)
    assert.ok(routeABefore)
    const kaA3 = await openKeepaliveStream(dhtA, srvPubBuf, optsA)
    await withTimeout(kaA1.closePromise, 3000, 'kaA1 replaced close')
    assert.equal(kaA1.eof, true, 'replaced keepalive must end cleanly with chunked EOF')
    assert.equal(kaA1.error, null, 'graceful replace must not emit ECONNRESET')
    assert.equal(dhtA._socketPool.routes.get(srvPubBuf), routeABefore, 'graceful replace must preserve cached SocketRoutes entry')

    // #2, #3, and B1 still receive heartbeats
    const a2Before = kaA2.chunks.length
    const a3Before = kaA3.chunks.length
    const b1Before = kaB1.chunks.length
    await Promise.all([
      kaA2.waitChunks(a2Before + 2, 2500),
      kaA3.waitChunks(a3Before + 2, 2500),
      kaB1.waitChunks(b1Before + 2, 2500)
    ])
    assert.ok(await h.waitForStatus(stateDir, st => st.keepalives === 3 && st.connections === 3, 4000))

    // Keepalives count toward MAX_STREAMS_PER_PEER (3): 2 keepalives + 1 held REST = 3 -> 4th gets PEER_BUSY
    h.gw.setHoldResponses(true)
    const heldRest = await openHeldRestStream(dhtA, srvPubBuf, optsA)
    const busyErr = await connectExpectError(dhtA, srvPubBuf, { keyPair: peerAKp, reusableSocket: false, localConnection: false }, 4000)
    assert.equal(busyErr?.code, 'PEER_BUSY', `expected PEER_BUSY at MAX_STREAMS_PER_PEER=3, got: ${busyErr?.code || busyErr?.message}`)

    h.gw.setHoldResponses(false)
    h.gw.releaseHeld()
    await Promise.all([
      waitStreamClose(heldRest, { destroy: true }),
      kaA2.close({ destroy: true }),
      kaA3.close({ destroy: true }),
      kaB1.close({ destroy: true })
    ])
    assert.ok(await h.waitForStatus(stateDir, st => st.keepalives === 0 && st.connections === 0, 4000))

    // Cap = 1 with unresponsive zombie peer (autoEndOnEof: false): 2nd replaces 1st and fallback timer closes zombie
    const stateDir1 = path.join(h.tmp, 'state-cap1')
    const { publicKey: srv1PubHex } = createOrReadKey(stateDir1)
    const srv1PubBuf = b4a.from(srv1PubHex, 'hex')
    pairDevice(stateDir1, peerAPubHex, 'peer-a')
    const srv1 = h.startServer(stateDir1, {
      env: {
        P2P_KEEPALIVE_INTERVAL_MS: '120',
        P2P_KEEPALIVE_MAX_PER_PEER: '1',
        P2P_LINGER_CLOSE_MS: '250'
      }
    })
    assert.ok(await h.waitForStatus(stateDir1, st => st.dht === 'ok' && st.announced === true && st.tickets === 'ok'), srv1.logs())

    const z1 = await openKeepaliveStream(dhtA, srv1PubBuf, optsA, { autoEndOnEof: false })
    assert.ok(await h.waitForStatus(stateDir1, st => st.keepalives === 1, 3000))
    const z2 = await openKeepaliveStream(dhtA, srv1PubBuf, optsA)
    await withTimeout(z1.closePromise, 3000, 'zombie z1 fallback abort')
    assert.equal(z1.eof, true)
    await z2.waitChunks(2, 2000)
    assert.ok(await h.waitForStatus(stateDir1, st => st.keepalives === 1 && st.connections === 1, 3000))
    await z2.close({ destroy: true })
  } finally {
    await h.cleanup()
  }
})

test('testnet: revocation closes keepalive immediately and shutdown closes open keepalive cleanly', { timeout: 60_000 }, async () => {
  const h = await createHarness('p2p-ka-rev-shut-')
  try {
    const stateDir = path.join(h.tmp, 'state')
    const { publicKey: srvPubHex } = createOrReadKey(stateDir)
    const srvPubBuf = b4a.from(srvPubHex, 'hex')
    const [peerAKp, peerAPubHex] = newPeer()
    const [peerBKp, peerBPubHex] = newPeer()
    pairDevice(stateDir, peerAPubHex, 'peer-a')
    pairDevice(stateDir, peerBPubHex, 'peer-b')

    const srv = h.startServer(stateDir, { env: { P2P_KEEPALIVE_INTERVAL_MS: '120' } })
    assert.ok(await h.waitForStatus(stateDir, st => st.dht === 'ok' && st.announced === true && st.tickets === 'ok'), srv.logs())

    const dhtA = await h.makeClientDht()
    const dhtB = await h.makeClientDht()
    const kaA = await openKeepaliveStream(dhtA, srvPubBuf, { keyPair: peerAKp, reusableSocket: true, localConnection: false }, { autoEndOnEof: false })
    const kaB = await openKeepaliveStream(dhtB, srvPubBuf, { keyPair: peerBKp, reusableSocket: true, localConnection: false }, { autoEndOnEof: false })
    assert.ok(await h.waitForStatus(stateDir, st => st.keepalives === 2, 4000))

    // 1. Revoke Peer A: its keepalive closes immediately, status reflects keepalives=1, Peer B stays alive
    const unpairRes = unpairDevice(stateDir, peerAPubHex, { waitSecs: 0 })
    await withTimeout(kaA.closePromise, 4000, 'revoked kaA close')
    const stAfterRevoke = await h.waitForStatus(
      stateDir,
      st => st.allow_sha === unpairRes.allow_sha && st.revoked_sha === unpairRes.revoked_sha && st.keepalives === 1,
      4000
    )
    assert.ok(stAfterRevoke, `expected keepalives=1 after revoking Peer A: ${srv.logs()}`)

    const bChunksBefore = kaB.chunks.length
    await kaB.waitChunks(bChunksBefore + 2, 2000)

    // 2. Shutdown server (SIGTERM): Peer B's open keepalive closes promptly and server exits 0
    srv.proc.kill('SIGTERM')
    await withTimeout(kaB.closePromise, 4000, 'shutdown kaB close')
    const exitInfo = await withTimeout(srv.exited, 4000, 'server clean exit')
    assert.equal(exitInfo.code, 0, `expected exit code 0 on SIGTERM, got ${JSON.stringify(exitInfo)}`)
  } finally {
    await h.cleanup()
  }
})

test('testnet: firewalled server + client keep punched SocketRef alive past 3s LINGER_TIME via keepalive', { timeout: 60_000 }, async () => {
  const h = await createHarness('p2p-ka-linger-')
  try {
    const stateDir = path.join(h.tmp, 'state-fw')
    const { publicKey: srvPubHex } = createOrReadKey(stateDir)
    const srvPubBuf = b4a.from(srvPubHex, 'hex')
    const [cliKp, cliPubHex] = newPeer()
    pairDevice(stateDir, cliPubHex, 'mobile-client')

    const srv = h.startServer(stateDir, {
      firewalled: true,
      env: { P2P_KEEPALIVE_INTERVAL_MS: '500' }
    })
    const ready = await h.waitForStatus(stateDir, st => st.dht === 'ok' && st.announced === true && st.tickets === 'ok')
    assert.ok(ready, `firewalled server not ready: ${srv.logs()}`)
    assert.deepEqual([ready.firewalled, ready.nat_type], [true, 'consistent'])

    const clientDht = await h.makeClientDht({ firewalled: true, quickFirewall: false })
    const cliOpts = { keyPair: cliKp, reusableSocket: true, localConnection: false, fastOpen: false }

    const ka = await openKeepaliveStream(clientDht, srvPubBuf, cliOpts)
    const route = clientDht._socketPool.routes.get(srvPubBuf)
    assert.ok(route, 'keepalive must populate pooled route on firewalled client')
    assert.equal(clientDht._socketPool.lookup(route.socket)?.reusable, true)
    assert.equal(h.gw.mintCount, 0)

    const before = [clientDht.stats.queries.total, { ...clientDht.stats.punches }, clientDht.stats.socketPool.socketsAdded]

    // Wait longer than hyperdht's 3000ms LINGER_TIME while keepalive holds the punched SocketRef open
    await new Promise(r => setTimeout(r, 3400))
    assert.equal(ka.closed, false, 'keepalive must remain open across >3s idle gap')
    assert.ok(ka.chunks.length >= 4, `expected periodic heartbeats during 3.4s wait, got ${ka.chunks.length}`)
    assert.equal(clientDht._socketPool.routes.get(srvPubBuf), route, 'punched SocketRoutes entry must survive past LINGER_TIME')

    // Subsequent REST stream reuses the exact same punched SocketRef with zero new punches or DHT queries
    const rest = await sendRawHttp(clientDht, srvPubBuf, cliOpts, GET_STATUS_CLOSE)
    assert.equal(rest.status, 200, `post-idle REST failed: ${rest.raw}`)
    assert.equal(rest.rawSocket, route.socket, 'post-idle REST must reuse keepalive punched socket')
    assert.deepEqual([clientDht.stats.queries.total, clientDht.stats.punches, clientDht.stats.socketPool.socketsAdded], before)
    assert.equal(h.gw.mintCount, 1)
    assert.equal(h.gw.gwReqCount, 1)

    await ka.close({ destroy: true })
  } finally {
    await h.cleanup()
  }
})
