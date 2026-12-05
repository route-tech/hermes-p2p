import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import createTestnet from 'hyperdht/testnet.js'
import { createInvite, createOrReadKey, readStatusJson } from '../src/state.mjs'
import { cleanTestEnv, mkTempDir } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SERVER_MJS = path.join(REPO, 'src', 'server.mjs')
const PAIR_CLIENT_MJS = path.join(REPO, 'test', 'e2e', 'pair-client.mjs')

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function runChildAsync (cmd, argv, { env, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, { env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d.toString('utf8') })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      reject(new Error(`child timed out after ${timeoutMs}ms: ${stderr || stdout}`))
    }, timeoutMs)
    child.once('error', err => { clearTimeout(timer); reject(err) })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ status: code ?? (signal ? 1 : 0), stdout, stderr })
    })
  })
}

async function waitFor (fn, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  let lastVal = null
  while (Date.now() < deadline) {
    lastVal = fn()
    if (lastVal) return lastVal
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${label} (last=${JSON.stringify(lastVal)})`)
}

function encodeServerWsFrame (opcode, payloadBuf = Buffer.alloc(0)) {
  const payload = Buffer.isBuffer(payloadBuf) ? payloadBuf : Buffer.from(payloadBuf)
  let header
  if (payload.length < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = payload.length
  } else if (payload.length < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(payload.length, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(payload.length), 2)
  }
  return Buffer.concat([header, payload])
}

function attachWsEchoHandler (socket, initialBuf, onEcho) {
  let buf = Buffer.isBuffer(initialBuf) && initialBuf.length > 0 ? Buffer.from(initialBuf) : Buffer.alloc(0)
  const drain = () => {
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let off = 2
      if (len === 126) {
        if (buf.length < off + 2) return
        len = buf.readUInt16BE(off)
        off += 2
      } else if (len === 127) {
        if (buf.length < off + 8) return
        len = Number(buf.readBigUInt64BE(off))
        off += 8
      }
      let mask = null
      if (masked) {
        if (buf.length < off + 4) return
        mask = buf.subarray(off, off + 4)
        off += 4
      }
      if (buf.length < off + len) return
      const payload = Buffer.from(buf.subarray(off, off + len))
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3]
      }
      buf = buf.subarray(off + len)
      if (opcode === 0x1 || opcode === 0x2) {
        if (onEcho) onEcho(payload.toString('utf8'))
        socket.write(encodeServerWsFrame(opcode, payload))
      } else if (opcode === 0x9) {
        socket.write(encodeServerWsFrame(0xA, payload))
      } else if (opcode === 0x8) {
        socket.write(encodeServerWsFrame(0x8, payload.subarray(0, 2)))
        socket.end()
        return
      }
    }
  }
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    drain()
  })
  socket.on('end', () => { try { socket.end() } catch {} })
  socket.on('error', () => { try { socket.destroy() } catch {} })
  drain()
}

test('test/e2e/pair-client.mjs: full loopback HyperDHT testnet pairing (redeem + REST 200 + real WS frame echo round-trip + reconnect) and rejects 101-only broken WS forwarding', async () => {
  const tmp = mkTempDir('p2p-e2e-pair-')
  const stateDir = path.join(tmp, 'state')
  const ticketSock = path.join(tmp, 'tickets.sock')
  let testnet = null
  let gwServer = null
  let ticketServer = null
  let sidecar = null
  const openSockets = new Set()

  try {
    // 1. Local loopback HyperDHT testnet (zero external network!)
    testnet = await createTestnet(3, { host: '127.0.0.1' })
    const bootStr = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',')

    // 2. Fake Hermes gateway HTTP + real RFC 6455 WebSocket echo server on loopback (validates single-use tickets)
    const validTickets = new Set()
    const echoedFrames = []
    let closeAfter101 = false
    gwServer = http.createServer((req, res) => {
      const tok = req.headers['x-hermes-gateway-ticket']
      if (!tok || !validTickets.delete(tok)) {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      if (req.url === '/api/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ok: true, gateway: 'mock' }))
        return
      }
      res.writeHead(404)
      res.end('not found')
    })
    gwServer.on('connection', sock => {
      openSockets.add(sock)
      sock.once('close', () => openSockets.delete(sock))
    })
    gwServer.on('upgrade', (req, socket, head) => {
      openSockets.add(socket)
      socket.once('close', () => openSockets.delete(socket))
      const protos = String(req.headers['sec-websocket-protocol'] || '').split(',').map(s => s.trim())
      const ticketProto = protos.find(p => p.startsWith('hermes-gateway-ticket.'))
      const tok = ticketProto ? ticketProto.slice('hermes-gateway-ticket.'.length) : ''
      if (!tok || !validTickets.delete(tok)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const wsKey = req.headers['sec-websocket-key'] || ''
      const accept = crypto.createHash('sha1').update(wsKey + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        'Sec-WebSocket-Protocol: hermes-gateway-v1\r\n\r\n'
      )
      if (closeAfter101) {
        socket.end()
        return
      }
      attachWsEchoHandler(socket, head, txt => echoedFrames.push(txt))
    })
    await new Promise(resolve => gwServer.listen(0, '127.0.0.1', resolve))
    const gwPort = gwServer.address().port

    // 3. Fake protocol-1 ticketer Unix socket server
    ticketServer = net.createServer(sock => {
      openSockets.add(sock)
      sock.once('close', () => openSockets.delete(sock))
      sock.write(JSON.stringify({
        type: 'hello',
        protocol: 1,
        endpoint: { api_origin: `http://127.0.0.1:${gwPort}` }
      }) + '\n')
      let buf = ''
      sock.on('data', chunk => {
        buf += chunk.toString('utf8')
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const req = JSON.parse(line)
          if (req && req.id !== undefined && typeof req.purpose === 'string') {
            const ticket = 't_' + crypto.randomBytes(16).toString('hex')
            validTickets.add(ticket)
            sock.write(JSON.stringify({ id: req.id, ok: true, ticket, purpose: req.purpose }) + '\n')
          }
        }
      })
    })
    await new Promise(resolve => ticketServer.listen(ticketSock, resolve))

    // 4. Create server.seed + start real src/server.mjs against local testnet
    const { publicKey } = createOrReadKey(stateDir)
    const serverLogs = []
    sidecar = spawn(process.execPath, [
      SERVER_MJS,
      '--state', stateDir,
      '--ticket-sock', ticketSock,
      '--bootstrap', bootStr
    ], {
      env: cleanTestEnv({
        P2P_HOST: '127.0.0.1',
        P2P_ALLOW_POLL_MS: '200'
      }),
      stdio: ['ignore', 'pipe', 'pipe']
    })
    sidecar.stdout.on('data', d => serverLogs.push(d.toString('utf8')))
    sidecar.stderr.on('data', d => serverLogs.push(d.toString('utf8')))

    // Wait for status.json to report dht=ok, announced=true, tickets=ok (just like CI!)
    await waitFor(() => {
      const { state, doc } = readStatusJson(stateDir)
      return state === 'ok' && doc && doc.dht === 'ok' && doc.announced === true && doc.tickets === 'ok'
    }, 15000, 'sidecar announced & tickets ok')

    // 5. Mint a real invite and wait for pending_invites[0].listening === true (just like CI!)
    const inv = createInvite(stateDir, { label: 'e2e-device', ttlSecs: 300 })
    await waitFor(() => {
      const { state, doc } = readStatusJson(stateDir)
      return state === 'ok' && doc && Array.isArray(doc.pending_invites) &&
        doc.pending_invites.some(p => p.id === inv.id && p.listening === true)
    }, 15000, 'pending invite listening=true')

    // 6. Run the EXACT committed pair-client.mjs script (`--mode pair`) in a child Node process!
    const clientSeedHex = crypto.randomBytes(32).toString('hex')
    const rPair = await runChildAsync(process.execPath, [
      PAIR_CLIENT_MJS,
      '--mode', 'pair',
      '--invite-code', inv.code,
      '--bootstrap', bootStr,
      '--seed-hex', clientSeedHex
    ], { timeoutMs: 20000, env: cleanTestEnv() })
    assert.equal(rPair.status, 0, `pair-client pair failed: ${rPair.stdout}\n${rPair.stderr}\nlogs:\n${serverLogs.join('')}`)
    const pairRes = JSON.parse(rPair.stdout.trim())
    assert.equal(pairRes.ok, true)
    assert.equal(pairRes.server_pubkey, publicKey)
    assert.equal(pairRes.rest_status, 200)
    assert.equal(pairRes.ws_status, 101)
    assert.equal(pairRes.ws_roundtrip, true, 'must complete real WS frame round trip beyond HTTP 101')
    assert.equal(pairRes.ws_reply_kind, 'echo')
    assert.equal(echoedFrames.length, 1, 'fake gateway must have received and echoed client WS frame')

    // 7. Run `--mode reconnect` using the SAME CLIENT_SEED_HEX (verifies post-reconcile REST + WS round trip)!
    const rRecon = await runChildAsync(process.execPath, [
      PAIR_CLIENT_MJS,
      '--mode', 'reconnect',
      '--server-pubkey', publicKey,
      '--bootstrap', bootStr,
      '--seed-hex', clientSeedHex
    ], { timeoutMs: 20000, env: cleanTestEnv() })
    assert.equal(rRecon.status, 0, `pair-client reconnect failed: ${rRecon.stdout}\n${rRecon.stderr}\nlogs:\n${serverLogs.join('')}`)
    const reconRes = JSON.parse(rRecon.stdout.trim())
    assert.equal(reconRes.ok, true)
    assert.equal(reconRes.rest_status, 200)
    assert.equal(reconRes.ws_status, 101)
    assert.equal(reconRes.ws_roundtrip, true)
    assert.equal(echoedFrames.length, 2, 'reconnect must also complete real WS frame echo')

    // 8. Negative test: broken post-upgrade forwarding (gateway closes right after HTTP 101) MUST FAIL!
    closeAfter101 = true
    const rBrokenWs = await runChildAsync(process.execPath, [
      PAIR_CLIENT_MJS,
      '--mode', 'reconnect',
      '--server-pubkey', publicKey,
      '--bootstrap', bootStr,
      '--seed-hex', clientSeedHex,
      '--timeout-ms', '5000'
    ], { timeoutMs: 10000, env: cleanTestEnv() })
    assert.equal(rBrokenWs.status, 1, 'pair-client MUST fail when WS closes after HTTP 101 without frame reply')
    assert.match(rBrokenWs.stderr, /after HTTP 101|frame reply/)
  } finally {
    if (sidecar && sidecar.exitCode === null) {
      sidecar.kill('SIGTERM')
      await new Promise(resolve => sidecar.once('exit', resolve))
    }
    for (const s of openSockets) { try { s.destroy() } catch {} }
    if (ticketServer) await new Promise(resolve => ticketServer.close(resolve))
    if (gwServer) {
      gwServer.closeAllConnections?.()
      await new Promise(resolve => gwServer.close(resolve))
    }
    if (testnet) await testnet.destroy()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
