import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  PAIRING_INPUT_MAX_BYTES,
  PAIRING_LINK_PREFIX,
  PairingLinkError,
  encodePairingLink,
  parsePairingInput,
  parsePairingLink
} from '../src/pairing-link.mjs'
import { encodeInvite as encodeInviteState } from '../src/state.mjs'
import { encodeInvite as encodeInviteRuntime } from '../src/invite.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const LINK_VECTORS_PATH = path.join(HERE, 'p2p-pairing-link-vectors.json')
const INVITE_VECTORS_PATH = path.join(HERE, 'p2p-invite-vectors.json')
const PAIRING_LINK_SRC = path.join(REPO, 'src', 'pairing-link.mjs')

test('pairing-link.mjs has zero network or native-addon imports', () => {
  const src = fs.readFileSync(PAIRING_LINK_SRC, 'utf8')
  const forbidden = [
    /from\s+['"]hyperdht['"]/,
    /from\s+['"]b4a['"]/,
    /from\s+['"]\.\/invite\.mjs['"]/,
    /from\s+['"]node:(?:net|http|https|http2|dgram|dns|tls)['"]/
  ]
  for (const re of forbidden) {
    assert.equal(re.test(src), false, `pairing-link.mjs must not match forbidden import ${re}`)
  }
})

test('pairing-link golden vectors: schema, unique names, parsePairingInput & parsePairingLink conformance', () => {
  const doc = JSON.parse(fs.readFileSync(LINK_VECTORS_PATH, 'utf8'))
  assert.equal(doc.version, 1)
  assert.ok(Array.isArray(doc.valid) && doc.valid.length > 0)
  assert.ok(Array.isArray(doc.invalid) && doc.invalid.length > 0)

  const seenNames = new Set()
  for (const vec of [...doc.valid, ...doc.invalid]) {
    assert.equal(typeof vec.name, 'string')
    assert.ok(vec.name.length > 0)
    assert.equal(seenNames.has(vec.name), false, `duplicate vector name: ${vec.name}`)
    seenNames.add(vec.name)
    assert.equal(typeof vec.input, 'string', `vector ${vec.name} input must be string`)
  }

  for (const vec of doc.valid) {
    assert.equal(typeof vec.canonical_code, 'string')
    assert.equal(typeof vec.from_link, 'boolean')

    const parsed = parsePairingInput(vec.input)
    assert.equal(parsed.canonical_code, vec.canonical_code, `valid vector ${vec.name}: canonical_code mismatch`)
    assert.equal(parsed.from_link, vec.from_link, `valid vector ${vec.name}: from_link mismatch`)
    assert.equal(parsed.invite.v, 1, `valid vector ${vec.name}: invite version mismatch`)

    if (vec.from_link) {
      const linkOnly = parsePairingLink(vec.input)
      assert.equal(linkOnly.canonical_code, vec.canonical_code, `valid link vector ${vec.name}: parsePairingLink mismatch`)
      assert.equal(linkOnly.from_link, true)
    } else {
      assert.throws(
        () => parsePairingLink(vec.input),
        err => err instanceof PairingLinkError && err.code === 'not_hermes',
        `raw code vector ${vec.name} must be rejected by parsePairingLink with not_hermes`
      )
    }
  }

  for (const vec of doc.invalid) {
    assert.equal(typeof vec.error, 'string')

    let caught = null
    try {
      parsePairingInput(vec.input)
    } catch (e) {
      caught = e
    }
    assert.ok(caught instanceof PairingLinkError, `invalid vector ${vec.name}: expected PairingLinkError, got ${caught}`)
    assert.equal(caught.code, vec.error, `invalid vector ${vec.name}: expected error ${vec.error}, got ${caught.code}`)

    // Error messages must NEVER echo the untrusted input or any invite code substring
    if (vec.input.length >= 16) {
      assert.equal(caught.message.includes(vec.input.slice(0, 16)), false, `error message echoed input for ${vec.name}`)
    }
    assert.equal(caught.message.includes('hermes-p2p-v1:'), false, `error message leaked invite prefix for ${vec.name}`)

    // Check parsePairingLink behavior on every invalid vector:
    // raw-code inner invite errors (starts with hermes-p2p-v1: and <= 16 KiB) become not_hermes in link-only mode;
    // all other invalid vectors keep the exact same error code.
    const trimmed = vec.input.replace(/^[ \t\r\n\v\f]+|[ \t\r\n\v\f]+$/g, '')
    const expectedLinkErr = (
      Buffer.byteLength(trimmed, 'utf8') <= PAIRING_INPUT_MAX_BYTES &&
      trimmed.startsWith('hermes-p2p-v1:')
    )
      ? 'not_hermes'
      : vec.error
    assert.throws(
      () => parsePairingLink(vec.input),
      err => err instanceof PairingLinkError && err.code === expectedLinkErr,
      `invalid vector ${vec.name}: parsePairingLink expected ${expectedLinkErr}`
    )
  }
})

test('encodePairingLink emits canonical lowercase raw-code link for all valid invite vectors (state.mjs & invite.mjs)', () => {
  const invDoc = JSON.parse(fs.readFileSync(INVITE_VECTORS_PATH, 'utf8'))
  for (const vec of invDoc.valid) {
    const tBuf = Buffer.from(vec.input.t_hex, 'hex')
    const opts = { nameHint: vec.input.n ?? null, bootstrap: vec.input.b ?? null }
    const codeState = encodeInviteState(vec.input.s, tBuf, vec.input.e, opts)
    const codeRuntime = encodeInviteRuntime(vec.input.s, tBuf, vec.input.e, opts)
    assert.equal(codeState, vec.expected.code)
    assert.equal(codeRuntime, vec.expected.code)

    const link = encodePairingLink(codeState)
    assert.equal(link, `${PAIRING_LINK_PREFIX}${vec.expected.code}`)
    assert.equal(link.includes('%'), false, 'canonical link must emit invite code raw without percent-encoding')

    const rt = parsePairingLink(link)
    assert.equal(rt.canonical_code, vec.expected.code)
    assert.equal(rt.from_link, true)
    assert.equal(rt.invite.id, vec.expected.id)
  }

  // Invalid inputs to encodePairingLink throw PairingLinkError without echoing input
  assert.throws(
    () => encodePairingLink('not-an-invite-secret-xyz'),
    err => err instanceof PairingLinkError && err.code === 'invite:bad_prefix' && !err.message.includes('secret-xyz')
  )
  assert.throws(
    () => encodePairingLink(null),
    err => err instanceof PairingLinkError && err.code === 'invite:bad_format'
  )
  assert.throws(
    () => parsePairingInput(123),
    err => err instanceof PairingLinkError && err.code === 'not_hermes'
  )
})
