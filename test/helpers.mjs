import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// Minimal explicit child environment (never spreads process.env, so host HERMES_HOME
// or other deployment variables can never leak into disposable test fixtures).
export function cleanTestEnv (extra = {}) {
  const base = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: extra.HOME || os.tmpdir(),
    TMPDIR: process.env.TMPDIR || os.tmpdir(),
    LANG: 'C.UTF-8'
  }
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined || v === null) {
      delete base[k]
    } else {
      base[k] = String(v)
    }
  }
  return base
}

export function mkTempDir (prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(d, 0o700)
  return d
}
