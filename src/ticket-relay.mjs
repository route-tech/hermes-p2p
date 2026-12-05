#!/usr/bin/env node
// hermes-p2p ticket-relay: runs in the agent trust domain (`p2p-ticketer` container)
// and bridges a Unix domain socket to `hermes gateway tickets --serve --json` using
// the exact JSON-lines protocol. This keeps the key-holder (`p2p` / server.mjs)
// isolated from HERMES_HOME, config.yaml, .env, Python caches, and agent-writable PATH.
//
// Usage:
//   node ticket-relay.mjs [--socket PATH] [--hermes-bin PATH]

import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawn } from 'node:child_process'

const args = process.argv.slice(2)
function argValue (name) {
  const i = args.indexOf(name)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null
}

function envInt (name, fallback, min = 1) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback
}

const log = (...a) => console.log(new Date().toISOString(), ...a)
const warn = (...a) => console.error(new Date().toISOString(), 'WARN:', ...a)

if (args.includes('-h') || args.includes('--help')) {
  console.log('Usage: node ticket-relay.mjs [--socket PATH] [--hermes-bin PATH]')
  process.exit(0)
}

const sockPath = path.resolve(
  argValue('--socket') || process.env.HERMES_P2P_TICKET_SOCK || '/run/hermes-p2p/tickets.sock'
)
const hermesBin = argValue('--hermes-bin') || process.env.P2P_HERMES_BIN || process.env.HERMES_BIN || '/opt/hermes/bin/hermes'

const MAX_CONNS = envInt('P2P_RELAY_MAX_CONNS', 8, 1)
const MAX_REQ_LINE_BYTES = envInt('P2P_RELAY_MAX_REQ_LINE_BYTES', 16384, 256)
const MAX_RESP_LINE_BYTES = envInt('P2P_MAX_TICKETER_LINE_BYTES', 65536, 256)

const UNSUPPORTED_STDERR_RE = /invalid choice.*tickets|unrecognized arguments|no such command|unknown.*command.*tickets|usage:.*gateway/i

// Validate parent dir and remove stale Unix socket if present (never unlink a non-socket).
const sockDir = path.dirname(sockPath)
try {
  const dirSt = fs.lstatSync(sockDir)
  if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
    console.error(`ticket-relay: socket directory ${sockDir} must be a real directory`)
    process.exit(1)
  }
} catch (e) {
  console.error(`ticket-relay: socket directory ${sockDir} unavailable (${e.code || e.message})`)
  process.exit(1)
}

try {
  const st = fs.lstatSync(sockPath)
  if (!st.isSocket()) {
    console.error(`ticket-relay: refusing to remove non-socket path ${sockPath}`)
    process.exit(1)
  }
  fs.unlinkSync(sockPath)
} catch (e) {
  if (e.code !== 'ENOENT') {
    console.error(`ticket-relay: cannot inspect/remove stale socket ${sockPath}: ${e.code || e.message}`)
    process.exit(1)
  }
}

let connSeq = 0
const activeConns = new Set()
let shuttingDown = false

function makeLineFramer (maxBytes, onLine, onOverflow) {
  let chunks = []
  let buffered = 0
  let dead = false

  return {
    push (chunk) {
      if (dead) return
      let offset = 0
      while (offset < chunk.length) {
        const nl = chunk.indexOf(0x0a, offset)
        if (nl === -1) {
          const rem = chunk.subarray(offset)
          if (buffered + rem.length > maxBytes) {
            dead = true
            chunks = []
            buffered = 0
            onOverflow()
            return
          }
          chunks.push(rem)
          buffered += rem.length
          return
        }
        const segLen = nl - offset
        if (buffered + segLen > maxBytes) {
          dead = true
          chunks = []
          buffered = 0
          onOverflow()
          return
        }
        const tail = chunk.subarray(offset, nl)
        let lineBuf
        if (chunks.length === 0) {
          lineBuf = tail
        } else {
          chunks.push(tail)
          lineBuf = Buffer.concat(chunks, buffered + segLen)
          chunks = []
          buffered = 0
        }
        offset = nl + 1
        onLine(lineBuf)
        if (dead) return
      }
    },
    stop () {
      dead = true
      chunks = []
      buffered = 0
    }
  }
}

const server = net.createServer(sock => {
  if (shuttingDown || activeConns.size >= MAX_CONNS) {
    sock.destroy()
    return
  }

  const cid = ++connSeq
  let closed = false
  let sawStdoutLine = false
  let spawnErrored = false
  let stderrBuf = ''
  let killTimer = null

  const child = spawn(hermesBin, ['gateway', 'tickets', '--serve', '--json'], {
    stdio: ['pipe', 'pipe', 'pipe']
  })

  const conn = {
    teardown (reason) {
      if (closed) return
      closed = true
      activeConns.delete(conn)
      reqFramer.stop()
      respFramer.stop()
      if (reason) log(`relay[#${cid}] closing (${reason})`)
      try { sock.destroy() } catch {}
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill('SIGTERM') } catch {}
        killTimer = setTimeout(() => {
          killTimer = null
          try { child.kill('SIGKILL') } catch {}
        }, 1500)
        if (killTimer.unref) killTimer.unref()
      }
    }
  }
  activeConns.add(conn)

  const endWithError = (code, message) => {
    if (closed) return
    const payload = JSON.stringify({ type: 'error', error: { code, message } }) + '\n'
    if (!sock.destroyed && sock.writable) {
      try {
        sock.end(payload, () => conn.teardown())
        const t = setTimeout(() => conn.teardown(), 500)
        if (t.unref) t.unref()
        return
      } catch {}
    }
    conn.teardown()
  }

  const reqFramer = makeLineFramer(
    MAX_REQ_LINE_BYTES,
    lineBuf => {
      if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return
      const out = Buffer.concat([lineBuf, Buffer.from('\n')])
      try {
        if (!child.stdin.write(out)) sock.pause()
      } catch {
        conn.teardown('stdin write failed')
      }
    },
    () => {
      warn(`relay[#${cid}] request line exceeded ${MAX_REQ_LINE_BYTES} bytes`)
      conn.teardown('request line overflow')
    }
  )

  const respFramer = makeLineFramer(
    MAX_RESP_LINE_BYTES,
    lineBuf => {
      if (closed || sock.destroyed || !sock.writable) return
      sawStdoutLine = true
      const out = Buffer.concat([lineBuf, Buffer.from('\n')])
      try {
        if (!sock.write(out)) child.stdout.pause()
      } catch {
        conn.teardown('socket write failed')
      }
    },
    () => {
      warn(`relay[#${cid}] ticketer stdout line exceeded ${MAX_RESP_LINE_BYTES} bytes`)
      conn.teardown('response line overflow')
    }
  )

  sock.on('data', chunk => reqFramer.push(chunk))
  child.stdin.on('drain', () => {
    if (!closed && !sock.destroyed) sock.resume()
  })
  child.stdin.on('error', () => {})

  child.stdout.on('data', chunk => respFramer.push(chunk))
  sock.on('drain', () => {
    if (!closed && child.stdout && !child.stdout.destroyed) child.stdout.resume()
  })

  child.stderr.on('data', chunk => {
    const s = String(chunk).replace(/\r/g, '').trim()
    if (!s || /out of sync/.test(s)) return
    if (stderrBuf.length < 2048) {
      stderrBuf += (stderrBuf ? ' ' : '') + s.slice(0, 512)
    }
    log(`[tickets#${cid}]`, s.slice(0, 200))
  })

  child.on('error', err => {
    spawnErrored = true
    if (closed) return
    warn(`relay[#${cid}] failed to spawn ticketer (${err.code || 'error'})`)
    if (!sawStdoutLine) {
      endWithError('spawn_failed', `failed to spawn ticketer (${err.code || 'error'})`)
    } else {
      conn.teardown('spawn error')
    }
  })

  // Wait for 'close' (not 'exit') so all buffered stdout lines are forwarded before closing sock.
  child.on('close', (code, sig) => {
    if (killTimer) { clearTimeout(killTimer); killTimer = null }
    if (closed || spawnErrored) return
    if (!sawStdoutLine && UNSUPPORTED_STDERR_RE.test(stderrBuf)) {
      endWithError('unsupported', 'hermes gateway tickets subcommand unavailable')
      return
    }
    log(`relay[#${cid}] ticketer exited (${sig || code})`)
    if (!sock.destroyed && sock.writable) {
      try {
        sock.end(() => conn.teardown())
        const t = setTimeout(() => conn.teardown(), 500)
        if (t.unref) t.unref()
        return
      } catch {}
    }
    conn.teardown()
  })

  sock.on('end', () => conn.teardown())
  sock.on('close', () => conn.teardown())
  sock.on('error', () => conn.teardown())
})

server.on('error', err => {
  console.error(`ticket-relay: server error on ${sockPath}: ${err.code || err.message}`)
  process.exit(1)
})

server.listen(sockPath, () => {
  try {
    fs.chmodSync(sockPath, 0o600)
  } catch (e) {
    console.error(`ticket-relay: could not chmod 0600 ${sockPath}: ${e.code || e.message}`)
    process.exit(1)
  }
  log(`hermes-p2p ticket-relay listening on ${sockPath}`)
})

function cleanupSocket () {
  try {
    const st = fs.lstatSync(sockPath)
    if (st.isSocket()) fs.unlinkSync(sockPath)
  } catch {}
}

function shutdown (sig) {
  if (shuttingDown) return
  shuttingDown = true
  log(`ticket-relay shutting down (${sig})`)
  for (const c of [...activeConns]) c.teardown('shutdown')
  activeConns.clear()
  try { server.close() } catch {}
  cleanupSocket()
  process.exit(0)
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
