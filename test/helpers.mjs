import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { detectHermesHomeAncestor, isPathInsideDir } from '../src/state.mjs'

function isInsideAmbientOrDetectedHome (dirPath) {
  const abs = path.resolve(dirPath)
  if (detectHermesHomeAncestor(abs)) return true
  const ambientHome = process.env.HERMES_HOME
  if (ambientHome && path.isAbsolute(ambientHome) && isPathInsideDir(abs, ambientHome)) {
    return true
  }
  return false
}

// Resolve a temporary directory outside any detected or ambient Hermes home so
// disposable test fixtures never place state inside a real Hermes home even
// when a caller sets TMPDIR inside HERMES_HOME.
export function safeTestTmpRoot () {
  const preferred = os.tmpdir()
  if (!isInsideAmbientOrDetectedHome(preferred)) return preferred
  if (!isInsideAmbientOrDetectedHome('/tmp')) return '/tmp'
  return preferred
}

// Minimal explicit child environment (never spreads process.env, so host HERMES_HOME
// or other deployment variables can never leak into disposable test fixtures).
export function cleanTestEnv (extra = {}) {
  const tmpRoot = safeTestTmpRoot()
  const base = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: extra.HOME || tmpRoot,
    TMPDIR: extra.TMPDIR || tmpRoot,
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
  const d = fs.mkdtempSync(path.join(safeTestTmpRoot(), prefix))
  fs.chmodSync(d, 0o700)
  return d
}
