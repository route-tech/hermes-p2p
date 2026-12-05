import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import net from 'node:net'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const RELAY_MJS = path.join(REPO, 'src', 'ticket-relay.mjs')
const SERVER_MJS = path.join(REPO, 'src', 'server.mjs')

function mkTempDir (prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

function sleep (ms) {
  return new Promise(r => setTimeout(r, ms))
}

async function waitFor (fn, timeoutMs = 5000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await sleep(stepMs)
  }
  return false
}

function makeFakeHermes (scriptPath, body) {
  fs.writeFileSync(scriptPath, `#!/usr/bin/env node\n${body}\n`, { mode: 0o700 })
  fs.chmodSync(scriptPath, 0o700)
}

function startProc (cmd, argv, env = {}) {
  const proc = spawn(cmd, argv, {
    env: { ...process.env, ...env },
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

test('ticket-relay rejects invalid --socket-mode values with exit 2', () => {
  const tmp = mkTempDir('p2p-relay-mode-')
  try {
    const sock = path.join(tmp, 'tickets.sock')
    for (const bad of ['0644', '0777', '0666', '600', '660', 'abc', '0700', '']) {
      const r = spawnSync(process.execPath, [RELAY_MJS, '--socket', sock, '--socket-mode', bad], { encoding: 'utf8' })
      assert.equal(r.status, 2, `expected exit 2 for --socket-mode=${JSON.stringify(bad)}, got ${r.status}`)
      assert.match(r.stderr, /invalid --socket-mode/)
    }
    const rMissing = spawnSync(process.execPath, [RELAY_MJS, '--socket', sock, '--socket-mode'], { encoding: 'utf8' })
    assert.equal(rMissing.status, 2)
    const rFlagNext = spawnSync(process.execPath, [RELAY_MJS, '--socket-mode', '--socket', sock], { encoding: 'utf8' })
    assert.equal(rFlagNext.status, 2)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ticket-relay supports default 0600, explicit 0600, and 0660 socket modes', async () => {
  const tmp = mkTempDir('p2p-relay-ok-')
  try {
    const fakeHermes = path.join(tmp, 'fake-hermes.mjs')
    makeFakeHermes(fakeHermes, `
      process.stdout.write(JSON.stringify({ type: 'hello', protocol: 1, endpoint: { api_origin: 'http://127.0.0.1:19999' } }) + '\\n')
      process.stdin.resume()
    `)

    for (const [label, extraArgs, env, wantMode] of [
      ['default', [], {}, 0o600],
      ['explicit-0600', ['--socket-mode', '0600'], {}, 0o600],
      ['explicit-0660', ['--socket-mode', '0660'], {}, 0o660],
      ['env-0660', [], { HERMES_P2P_SOCKET_MODE: '0660' }, 0o660]
    ]) {
      const sock = path.join(tmp, `${label}.sock`)
      const relay = startProc(process.execPath, [RELAY_MJS, '--socket', sock, '--hermes-bin', fakeHermes, ...extraArgs], env)
      try {
        const ready = await waitFor(() => fs.existsSync(sock) && relay.stdout().includes('listening on'), 4000)
        assert.ok(ready, `${label}: relay failed to listen: ${relay.logs()}`)
        const st = fs.lstatSync(sock)
        assert.ok(st.isSocket(), `${label}: not a Unix socket`)
        assert.equal(st.mode & 0o777, wantMode, `${label}: expected mode ${wantMode.toString(8)}, got ${(st.mode & 0o777).toString(8)}`)
        // Never world-accessible (other bits always 0)
        assert.equal(st.mode & 0o007, 0, `${label}: world permissions must be 0`)
      } finally {
        await relay.stop()
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ticket-relay refuses symlink socket dir and non-socket existing path', () => {
  const tmp = mkTempDir('p2p-relay-safe-')
  try {
    const realDir = path.join(tmp, 'real')
    const linkDir = path.join(tmp, 'link')
    fs.mkdirSync(realDir, { mode: 0o700 })
    fs.symlinkSync(realDir, linkDir)

    const rSym = spawnSync(process.execPath, [RELAY_MJS, '--socket', path.join(linkDir, 'tickets.sock')], { encoding: 'utf8' })
    assert.equal(rSym.status, 1)
    assert.match(rSym.stderr, /must be a real directory/)

    const regPath = path.join(realDir, 'not-a-sock')
    fs.writeFileSync(regPath, 'hello')
    const rReg = spawnSync(process.execPath, [RELAY_MJS, '--socket', regPath], { encoding: 'utf8' })
    assert.equal(rReg.status, 1)
    assert.match(rReg.stderr, /refusing to remove non-socket/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('ticket-relay sanitizes child stderr to allow-listed diagnostic codes (D14)', async () => {
  const tmp = mkTempDir('p2p-relay-stderr-')
  try {
    const secretToken = 'SECRET_ENV_DUMP_9f8e7d6c5b4a'
    const ansiJunk = '\x1b[31mFAKE_LOG_INJECTION\nSECOND_LINE'
    const fakeHermes = path.join(tmp, 'fake-hermes.mjs')
    makeFakeHermes(fakeHermes, `
      process.stderr.write('unsafe_control_permissions: chmod go-w /secret/home ' + ${JSON.stringify(secretToken)} + '\\n')
      process.stderr.write(${JSON.stringify(ansiJunk)} + '\\n')
      process.exit(7)
    `)

    const sock = path.join(tmp, 'tickets.sock')
    const relay = startProc(process.execPath, [RELAY_MJS, '--socket', sock, '--hermes-bin', fakeHermes])
    try {
      const ready = await waitFor(() => fs.existsSync(sock) && relay.stdout().includes('listening on'), 4000)
      assert.ok(ready)

      await new Promise((resolve) => {
        const c = net.connect({ path: sock })
        c.on('close', resolve)
        c.on('error', resolve)
      })
      await waitFor(() => relay.stdout().includes('ticketer exited'), 3000)

      const logs = relay.logs()
      assert.ok(logs.includes('diagnostic: home_mode_unsafe'), `expected home_mode_unsafe in logs: ${logs}`)
      assert.ok(!logs.includes(secretToken), 'raw stderr secret must NEVER be logged')
      assert.ok(!logs.includes('FAKE_LOG_INJECTION'), 'raw stderr injection must NEVER be logged')
      assert.ok(!logs.includes('/secret/home'), 'raw stderr path must NEVER be logged')
    } finally {
      await relay.stop()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('server.mjs refuses symlinked ticket socket, sanitizes rogue relay errors, and uses generic key message', async () => {
  const tmp = mkTempDir('p2p-srv-d2-')
  try {
    // 1. Missing server.seed message must reference hermes-p2p key, not hermesctl
    const emptyState = path.join(tmp, 'empty-state')
    fs.mkdirSync(emptyState, { mode: 0o700 })
    fs.chmodSync(emptyState, 0o700)
    const rMissing = spawnSync(process.execPath, [SERVER_MJS, '--state', emptyState, '--bootstrap', '127.0.0.1:49999'], { encoding: 'utf8' })
    assert.equal(rMissing.status, 1)
    assert.match(rMissing.stderr, /hermes-p2p key/)
    assert.ok(!rMissing.stderr.includes('hermesctl'), 'server.mjs must not mention hermesctl')

    // 2. Pre-connect symlink check on HERMES_P2P_TICKET_SOCK
    const stateDir = path.join(tmp, 'state')
    fs.mkdirSync(stateDir, { mode: 0o700 })
    fs.chmodSync(stateDir, 0o700)
    fs.writeFileSync(path.join(stateDir, 'server.seed'), crypto.randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
    fs.chmodSync(path.join(stateDir, 'server.seed'), 0o600)
    fs.writeFileSync(path.join(stateDir, 'allow.txt'), '# empty\n', { mode: 0o600 })
    fs.chmodSync(path.join(stateDir, 'allow.txt'), 0o600)

    const targetSock = path.join(tmp, 'real.sock')
    let targetConnections = 0
    const dummySrv = net.createServer(s => { targetConnections++; s.destroy() })
    await new Promise(r => dummySrv.listen(targetSock, r))
    const symSock = path.join(tmp, 'sym.sock')
    fs.symlinkSync(targetSock, symSock)

    const srvSym = startProc(process.execPath, [
      SERVER_MJS, '--state', stateDir, '--ticket-sock', symSock, '--bootstrap', '127.0.0.1:1'
    ], { P2P_HOST: '127.0.0.1', P2P_PING_TIMEOUT_MS: '200', P2P_LISTEN_TIMEOUT_MS: '500' })
    try {
      const sawRefusal = await waitFor(() => {
        const sp = path.join(stateDir, 'status.json')
        if (!fs.existsSync(sp)) return false
        const st = JSON.parse(fs.readFileSync(sp, 'utf8'))
        return st.tickets === 'error' && String(st.last_error || '').includes('not a Unix socket')
      }, 4000)
      assert.ok(sawRefusal, `expected symlink socket refusal in status.json, logs: ${srvSym.logs()}`)
      assert.equal(targetConnections, 0, 'server must never connect through a symlinked socket')
    } finally {
      await srvSym.stop()
      dummySrv.close()
    }

    // 3. Rogue relay sending unknown error code + secret message -> sanitized in status.json & logs
    const rogueSecret = 'ROGUE_LEAK_PAYLOAD_12345'
    const rogueSock = path.join(tmp, 'rogue.sock')
    const rogueSrv = net.createServer(s => {
      s.end(JSON.stringify({
        type: 'error',
        error: {
          code: 'unlisted_attacker_code_' + rogueSecret,
          reason_code: 'also_unlisted_' + rogueSecret,
          message: 'secret path ' + rogueSecret
        }
      }) + '\n')
    })
    await new Promise(r => rogueSrv.listen(rogueSock, r))
    const srvRogue = startProc(process.execPath, [
      SERVER_MJS, '--state', stateDir, '--ticket-sock', rogueSock, '--bootstrap', '127.0.0.1:1'
    ], { P2P_HOST: '127.0.0.1', P2P_PING_TIMEOUT_MS: '200', P2P_LISTEN_TIMEOUT_MS: '500', P2P_TICKETER_MIN_BACKOFF_MS: '5000' })
    try {
      const sawErr = await waitFor(() => {
        const sp = path.join(stateDir, 'status.json')
        if (!fs.existsSync(sp)) return false
        const st = JSON.parse(fs.readFileSync(sp, 'utf8'))
        return st.tickets === 'error' && String(st.last_error || '').includes('ticketer hello error:')
      }, 4000)
      assert.ok(sawErr, `expected sanitized hello error in status.json, logs: ${srvRogue.logs()}`)
      const statusRaw = fs.readFileSync(path.join(stateDir, 'status.json'), 'utf8')
      assert.ok(!statusRaw.includes(rogueSecret), 'rogue secret must never enter status.json')
      assert.ok(!srvRogue.logs().includes(rogueSecret), 'rogue secret must never enter server logs')
    } finally {
      await srvRogue.stop()
      rogueSrv.close()
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
