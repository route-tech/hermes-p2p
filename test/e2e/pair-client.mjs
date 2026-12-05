#!/usr/bin/env node
// Reusable HyperDHT pairing + REST/WS round-trip + reconnect E2E client.
//
// Used by BOTH:
//   - Local loopback testnet E2E test (`test/e2e-pair.test.mjs`)
//   - CI stock-Hermes Docker E2E job (`e2e:docker-stock-hermes` in `.gitlab-ci.yml`)
//
// Zero filesystem writes (accepts CLIENT_SEED_HEX / --seed-hex so non-root uid 10000
// containers never EACCES on fresh root-owned Docker volumes).
//
// Usage:
//   node test/e2e/pair-client.mjs --mode pair --invite-code CODE --bootstrap HOST:PORT [--seed-hex 64HEX]
//   node test/e2e/pair-client.mjs --mode reconnect --server-pubkey 64HEX --bootstrap HOST:PORT --seed-hex 64HEX

import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import DHT from 'hyperdht'
import { decodeInvite } from '../../src/invite.mjs'

function parseBootstrap (raw) {
  const list = String(raw || '').split(',').map(s => s.trim()).filter(Boolean)
  if (list.length === 0) throw new Error('missing --bootstrap / TESTNET_BOOT')
  return list.map(spec => {
    const idx = spec.lastIndexOf(':')
    if (idx <= 0) throw new Error(`invalid bootstrap spec: ${spec}`)
    const host = spec.slice(0, idx)
    const port = Number(spec.slice(idx + 1))
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`invalid bootstrap port in ${spec}`)
    }
    return { host, port }
  })
}

function withTimeout (promise, ms, label) {
  let timer
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms during ${label}`)), ms)
      if (timer.unref) timer.unref()
    })
  ]).finally(() => clearTimeout(timer))
}

function redeemInviteOnce (dht, inv, keyPair, timeoutMs = 15000) {
  return withTimeout(new Promise((resolve, reject) => {
    const sock = dht.connect(inv.listenerPublicKey, { keyPair })
    let buf = ''
    let done = false
    const finish = (err, val) => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      if (err) reject(err)
      else resolve(val)
    }
    sock.on('error', err => finish(err))
    sock.on('close', () => {
      if (!done) finish(new Error(`invite redemption stream closed early (buf=${JSON.stringify(buf.slice(0, 120))})`))
    })
    sock.on('data', chunk => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl >= 0) {
        try {
          finish(null, JSON.parse(buf.slice(0, nl).trim()))
        } catch (e) {
          finish(new Error(`invalid invite redemption JSON: ${e.message}`))
        }
      }
    })
    // decodeInvite() returns `s` (64-hex server public key) and `authB64u` (base64url auth token).
    sock.write(JSON.stringify({ v: 1, s: inv.s, auth: inv.authB64u }) + '\n')
  }), timeoutMs, 'invite redemption')
}

function httpGetStatus (dht, serverPubKeyBuf, keyPair, pathStr = '/api/status', timeoutMs = 15000) {
  return withTimeout(new Promise((resolve, reject) => {
    const sock = dht.connect(serverPubKeyBuf, { keyPair })
    const chunks = []
    let done = false
    const finish = (err, val) => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      if (err) reject(err)
      else resolve(val)
    }
    sock.on('error', err => finish(err))
    sock.on('data', c => chunks.push(c))
    sock.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')))
    sock.write(`GET ${pathStr} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
  }), timeoutMs, `REST GET ${pathStr}`)
}

function wsUpgradeCheck (dht, serverPubKeyBuf, keyPair, pathStr = '/api/ws', timeoutMs = 15000) {
  return withTimeout(new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString('base64')
    const sock = dht.connect(serverPubKeyBuf, { keyPair })
    let raw = ''
    let done = false
    const finish = (err, val) => {
      if (done) return
      done = true
      try { sock.destroy() } catch {}
      if (err) reject(err)
      else resolve(val)
    }
    sock.on('error', err => finish(err))
    sock.on('close', () => {
      if (!done) finish(new Error(`WS upgrade stream closed before headers (got=${JSON.stringify(raw.slice(0, 120))})`))
    })
    sock.on('data', c => {
      raw += c.toString('utf8')
      const sep = raw.indexOf('\r\n\r\n')
      if (sep >= 0) {
        finish(null, raw.slice(0, sep))
      }
    })
    sock.write(
      `GET ${pathStr} HTTP/1.1\r\n` +
      'Host: 127.0.0.1\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Key: ${wsKey}\r\n` +
      'Sec-WebSocket-Version: 13\r\n\r\n'
    )
  }), timeoutMs, `WS upgrade ${pathStr}`)
}

export async function runPairE2e ({
  mode = 'pair',
  inviteCode = process.env.INV_CODE || '',
  serverPubKeyHex = process.env.SERVER_PUB || '',
  bootstrapRaw = process.env.TESTNET_BOOT || '',
  seedHex = process.env.CLIENT_SEED_HEX || '',
  restPath = '/api/status',
  wsPath = '/api/ws',
  timeoutMs = 15000
} = {}) {
  const bootstrap = parseBootstrap(bootstrapRaw)
  let seed
  if (seedHex && seedHex.trim()) {
    const clean = seedHex.trim().toLowerCase()
    if (!/^[0-9a-f]{64}$/.test(clean)) throw new Error('CLIENT_SEED_HEX / --seed-hex must be 64 lowercase hex chars')
    seed = Buffer.from(clean, 'hex')
  } else {
    seed = crypto.randomBytes(32)
  }
  const keyPair = DHT.keyPair(seed)
  const clientPubHex = Buffer.from(keyPair.publicKey).toString('hex')
  seed.fill(0)

  const dhtOpts = { bootstrap }
  const hostOpt = process.env.P2P_HOST || (bootstrap.every(b => b.host === '127.0.0.1') ? '127.0.0.1' : '')
  if (hostOpt) dhtOpts.host = hostOpt
  const dht = new DHT(dhtOpts)
  try {
    await withTimeout(dht.ready(), timeoutMs, 'DHT ready')

    if (mode === 'pair') {
      if (!inviteCode || !inviteCode.trim()) throw new Error('missing --invite-code / INV_CODE')
      const inv = decodeInvite(inviteCode.trim())
      if (!inv || typeof inv.s !== 'string' || !/^[0-9a-f]{64}$/.test(inv.s)) {
        throw new Error('decodeInvite did not return a valid 64-hex server key `s`')
      }
      const serverPubBuf = Buffer.from(inv.s, 'hex')

      const redRes = await redeemInviteOnce(dht, inv, keyPair, timeoutMs)
      if (!redRes || redRes.ok !== true) {
        throw new Error(`invite redemption failed: ${JSON.stringify(redRes)}`)
      }

      const restRaw = await httpGetStatus(dht, serverPubBuf, keyPair, restPath, timeoutMs)
      if (!/^HTTP\/1\.1 200\b/.test(restRaw)) {
        throw new Error(`REST ${restPath} failed: ${restRaw.slice(0, 200)}`)
      }

      const wsHead = await wsUpgradeCheck(dht, serverPubBuf, keyPair, wsPath, timeoutMs)
      if (!/^HTTP\/1\.1 101\b/.test(wsHead)) {
        throw new Error(`WS ${wsPath} upgrade failed: ${wsHead.slice(0, 200)}`)
      }

      return {
        ok: true,
        mode: 'pair',
        server_pubkey: inv.s,
        client_pubkey: clientPubHex,
        rest_status: 200,
        ws_status: 101
      }
    }

    if (mode === 'reconnect') {
      const cleanSrv = String(serverPubKeyHex || '').trim().toLowerCase()
      if (!/^[0-9a-f]{64}$/.test(cleanSrv)) throw new Error('missing or invalid --server-pubkey / SERVER_PUB')
      const serverPubBuf = Buffer.from(cleanSrv, 'hex')

      const restRaw = await httpGetStatus(dht, serverPubBuf, keyPair, restPath, timeoutMs)
      if (!/^HTTP\/1\.1 200\b/.test(restRaw)) {
        throw new Error(`post-reconcile REST ${restPath} failed: ${restRaw.slice(0, 200)}`)
      }

      return {
        ok: true,
        mode: 'reconnect',
        server_pubkey: cleanSrv,
        client_pubkey: clientPubHex,
        rest_status: 200
      }
    }

    throw new Error(`unsupported mode: ${mode} (expected 'pair' or 'reconnect')`)
  } finally {
    await dht.destroy()
  }
}

function parseCliArgs (argv) {
  const cfg = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--mode') cfg.mode = argv[++i]
    else if (a === '--invite-code') cfg.inviteCode = argv[++i]
    else if (a === '--server-pubkey') cfg.serverPubKeyHex = argv[++i]
    else if (a === '--bootstrap') cfg.bootstrapRaw = argv[++i]
    else if (a === '--seed-hex') cfg.seedHex = argv[++i]
    else if (a === '--timeout-ms') cfg.timeoutMs = Number(argv[++i])
    else throw new Error(`unknown option: ${a}`)
  }
  return cfg
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isEntrypoint) {
  runPairE2e(parseCliArgs(process.argv.slice(2)))
    .then(res => {
      console.log(JSON.stringify(res))
      process.exit(0)
    })
    .catch(err => {
      console.error('pair-client E2E FAILED:', err?.message || String(err))
      process.exit(1)
    })
}
