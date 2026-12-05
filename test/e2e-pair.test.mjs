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

test('test/e2e/pair-client.mjs: full loopback HyperDHT testnet pairing (redeem + REST 200 + WS 101 + reconnect)', async () => {
  const tmp = mkTempDir('p2p-e2e-pair-')
  const stateDir = path.join(tmp, 'state')
  const ticketSock = path.join(tmp, 'tickets.sock')
  let testnet = null
  let gwServer = null
  let ticketServer = null
  let sidecar = null

  try {
    // 1. Local loopback HyperDHT testnet (zero external network!)
    testnet = await createTestnet(3, { host: '127.0.0.1' })
    const bootStr = testnet.bootstrap.map(b => `${b.host}:${b.port}`).join(',')

    // 2. Fake Hermes gateway HTTP + WebSocket server on loopback (validates single-use tickets)
    const validTickets = new Set()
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
    gwServer.on('upgrade', (req, socket) => {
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
      socket.end()
    })
    await new Promise(resolve => gwServer.listen(0, '127.0.0.1', resolve))
    const gwPort = gwServer.address().port

    // 3. Fake protocol-1 ticketer Unix socket server
    ticketServer = net.createServer(sock => {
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

    // 7. Run `--mode reconnect` using the SAME CLIENT_SEED_HEX (verifies post-reconcile direct connection)!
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
  } finally {
    if (sidecar && sidecar.exitCode === null) {
      sidecar.kill('SIGTERM')
      await new Promise(resolve => sidecar.once('exit', resolve))
    }
    if (ticketServer) await new Promise(resolve => ticketServer.close(resolve))
    if (gwServer) await new Promise(resolve => gwServer.close(resolve))
    if (testnet) await testnet.destroy()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
