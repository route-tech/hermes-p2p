import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkRouteDrift } from '../scripts/check-route-drift.mjs'
import { cleanTestEnv, mkTempDir } from './helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const RELEASE_VARS = path.join(REPO, 'scripts', 'release-vars.sh')
const BUILD_TARBALL = path.join(REPO, 'scripts', 'build-tarball.sh')
const KEYS_DIR = path.join(REPO, 'scripts', 'node-release-keys')
const GITLAB_CI = path.join(REPO, '.gitlab-ci.yml')
const DOCKERFILE = path.join(REPO, 'Dockerfile')

test('release-vars.sh substitutes all placeholders safely (including |, \\, &) and enforces D18 guard', () => {
  const tmp = mkTempDir('p2p-relvars-')
  try {
    const outDir = path.join(tmp, 'rendered')
    const base = 'https://git.example.invalid/org/hermes-p2p/-/releases'
    const ver = '1.2.3'
    const img = 'registry.example.invalid/org/hermes-p2p@sha256:' + 'a'.repeat(64)
    const issuer = 'https://git.example.invalid'
    // Deliberately includes regex/sed metacharacters: \, |, &, ^, $
    const idRe = '^https://git\\.example\\.invalid/org/(a|b)&c//\\.gitlab-ci\\.yml@refs/tags/v.*$'

    const r = spawnSync('sh', [
      RELEASE_VARS,
      '--release-base-url', base,
      '--image', img,
      '--version', ver,
      '--cosign-oidc-issuer', issuer,
      '--cosign-identity-regexp', idRe,
      '--out-dir', outDir
    ], { encoding: 'utf8', env: cleanTestEnv() })
    assert.equal(r.status, 0, r.stdout + r.stderr)

    const renderedInstall = fs.readFileSync(path.join(outDir, 'install.sh'), 'utf8')
    const renderedCompose = fs.readFileSync(path.join(outDir, 'deploy', 'docker', 'compose.p2p.yml'), 'utf8')
    const renderedReadme = fs.readFileSync(path.join(outDir, 'README.md'), 'utf8')

    assert.ok(renderedInstall.includes(`RELEASE_BASE_URL="\${HERMES_P2P_RELEASE_BASE_URL:-${base}}"`))
    assert.ok(renderedInstall.includes(`DEFAULT_IMAGE="\${HERMES_P2P_IMAGE:-${img}}"`))
    assert.ok(renderedInstall.includes(`DEFAULT_VERSION="${ver}"`))
    assert.ok(renderedCompose.includes(img))

    // Single-source download URL contract: install.sh and README.md resolve identical download URLs
    const expectedDlPrefix = `${base}/v${ver}/downloads`
    assert.ok(renderedReadme.includes(`${expectedDlPrefix}/install.sh`), 'README must use single-source /v<VER>/downloads URL')
    assert.ok(renderedReadme.includes(`${expectedDlPrefix}/SHA256SUMS`), 'README must use single-source /v<VER>/downloads/SHA256SUMS')
    assert.ok(renderedInstall.includes('${RELEASE_BASE_URL}/v${VERSION}/downloads'), 'install.sh must fetch /v<VER>/downloads')
    // Cosign keyless verification flags rendered literally without sed/backslash/pipe/ampersand mangling
    assert.ok(renderedReadme.includes(`--certificate-oidc-issuer '${issuer}'`), 'README must pin cosign OIDC issuer')
    assert.ok(renderedReadme.includes(`--certificate-identity-regexp '${idRe}'`), 'README must preserve |, \\, & verbatim in cosign identity regexp')

    // Zero placeholders anywhere in rendered output
    assert.equal(spawnSync('sh', [RELEASE_VARS, '--check-no-placeholders', outDir], { encoding: 'utf8', env: cleanTestEnv() }).status, 0)

    // Checked-in source MUST still retain placeholders!
    assert.ok(fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8').includes('@@RELEASE_BASE_URL@@'))
    assert.ok(fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8').includes('@@VERSION@@'))
    assert.ok(fs.readFileSync(path.join(REPO, 'deploy', 'docker', 'compose.p2p.yml'), 'utf8').includes('@@IMAGE@@'))

    // Placeholder guard MUST FAIL if ANY @@TOKEN@@ survives anywhere in scanned dir
    for (const token of ['@@IMAGE@@', '@@VERSION@@', '@@RELEASE_BASE_URL@@', '@@COSIGN_OIDC_ISSUER@@', '@@COSIGN_IDENTITY_REGEXP@@']) {
      const badDir = path.join(tmp, 'bad-' + token.replace(/[^A-Z]/g, ''))
      fs.mkdirSync(badDir)
      fs.writeFileSync(path.join(badDir, 'leaked.txt'), `leaked: ${token}\n`)
      const rBad = spawnSync('sh', [RELEASE_VARS, '--check-no-placeholders', badDir], { encoding: 'utf8', env: cleanTestEnv() })
      assert.equal(rBad.status, 1, `guard must reject ${token}`)
      assert.match(rBad.stderr, /unsubstituted placeholder/)
    }

    // Refuses @@ inside replacement values
    const rBadArg = spawnSync('sh', [
      RELEASE_VARS,
      '--release-base-url', '@@RELEASE_BASE_URL@@',
      '--image', img,
      '--version', ver,
      '--out-dir', outDir
    ], { encoding: 'utf8', env: cleanTestEnv() })
    assert.equal(rBadArg.status, 2)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('check-route-drift.py/.mjs parses upstream Python AST dict keys, HTTP methods, and audio WS paths', () => {
  const realShapeUpstream = [
    '# Upstream native_http.py realistic AST shape',
    'PROFILE_COLLECTION_ROUTES: dict[str, frozenset[str]] = {',
    "    'active': frozenset({'GET', 'POST'}),",
    "    'import': frozenset({'POST'}),",
    "    'projects/tree': frozenset({'GET'}),",
    "    'sessions': frozenset({'GET'}),",
    "    'sessions/pull-requests': frozenset({'POST'}),",
    "    'sessions/sidebar': frozenset({'GET'}),",
    '}',
    "AUDIO_STREAM_PATHS = frozenset({'/api/audio/speak-stream', '/api/audio/transcribe-stream'})",
    ''
  ].join('\n')

  // 1. Exact match passes
  const okRes = checkRouteDrift(realShapeUpstream)
  assert.equal(okRes.ok, true, JSON.stringify(okRes))
  assert.deepEqual(okRes.missingInServer, [])
  assert.deepEqual(okRes.missingInUpstream, [])
  assert.deepEqual(okRes.methodDrift, {})
  assert.deepEqual(okRes.missingWsInServer, [])

  // 2. Upstream adds a bare dict key (previously missed by regex!) -> detected!
  const addedRoute = realShapeUpstream.replace(
    "    'sessions/sidebar': frozenset({'GET'}),",
    "    'sessions/sidebar': frozenset({'GET'}),\n    'brand/new-route': frozenset({'POST'}),"
  )
  const addRes = checkRouteDrift(addedRoute)
  assert.equal(addRes.ok, false)
  assert.deepEqual(addRes.missingInServer, ['brand/new-route'])

  // 3. Upstream removes a route -> detected!
  const removedRoute = realShapeUpstream.replace("    'import': frozenset({'POST'}),\n", '')
  const remRes = checkRouteDrift(removedRoute)
  assert.equal(remRes.ok, false)
  assert.deepEqual(remRes.missingInUpstream, ['import'])

  // 4. Upstream changes HTTP methods on an existing route -> detected!
  const methodChanged = realShapeUpstream.replace(
    "    'sessions': frozenset({'GET'}),",
    "    'sessions': frozenset({'GET', 'DELETE'}),"
  )
  const methRes = checkRouteDrift(methodChanged)
  assert.equal(methRes.ok, false)
  assert.deepEqual(methRes.methodDrift.sessions, { server: ['GET'], upstream: ['DELETE', 'GET'] })

  // 5. Upstream adds a new audio WS stream path -> detected!
  const wsAdded = realShapeUpstream.replace(
    "'/api/audio/transcribe-stream'",
    "'/api/audio/transcribe-stream', '/api/audio/new-stream'"
  )
  const wsRes = checkRouteDrift(wsAdded)
  assert.equal(wsRes.ok, false)
  assert.deepEqual(wsRes.missingWsInServer, ['/api/audio/new-stream'])

  // 6. Upstream refactors/renames PROFILE_COLLECTION_ROUTES -> fails loudly (never silent pass!)
  const missingTable = 'OTHER_ROUTES = {"foo": {"GET"}}\n'
  const missRes = checkRouteDrift(missingTable)
  assert.equal(missRes.ok, false)
  assert.match(missRes.error || '', /PROFILE_COLLECTION_ROUTES/)
})

test('supply chain: vendored Node release keys, build-tarball.sh hardening, Dockerfile licenses, and pinned CI images', () => {
  // 1. Vendored Node release keys + FINGERPRINTS integrity
  const fprPath = path.join(KEYS_DIR, 'FINGERPRINTS')
  assert.ok(fs.existsSync(fprPath), 'scripts/node-release-keys/FINGERPRINTS must exist')
  const fprs = fs.readFileSync(fprPath, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
  assert.ok(fprs.length >= 6, 'expected active Node.js release key fingerprints')
  for (const fpr of fprs) {
    assert.match(fpr, /^[0-9A-F]{40}$/, `invalid fingerprint: ${fpr}`)
    const ascPath = path.join(KEYS_DIR, `${fpr}.asc`)
    assert.ok(fs.existsSync(ascPath), `missing vendored key file ${fpr}.asc`)
    const asc = fs.readFileSync(ascPath, 'utf8').trim()
    assert.ok(asc.startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----'), `${fpr}.asc must be armored PGP public key`)
    assert.ok(asc.endsWith('-----END PGP PUBLIC KEY BLOCK-----'), `${fpr}.asc must close PGP block`)
  }

  // 2. build-tarball.sh hardening checks
  const buildSh = fs.readFileSync(BUILD_TARBALL, 'utf8')
  assert.ok(!buildSh.includes('HERMES_P2P_SKIP_NODE_GPG'), 'GPG bypass hook must be removed')
  assert.ok(buildSh.includes("curl --proto '=https' --tlsv1.2"), 'build-tarball.sh must enforce HTTPS TLS 1.2+')
  assert.ok(buildSh.includes('SHASUMS256.txt.sig'), 'build-tarball.sh must verify detached SHASUMS256.txt.sig')
  assert.ok(buildSh.includes('GNUPGHOME="${WORK}/gnupg"'), 'build-tarball.sh must isolate GNUPGHOME')
  assert.ok(buildSh.includes('VALIDSIG'), 'build-tarball.sh must assert VALIDSIG fingerprint allowlist')
  assert.ok(buildSh.includes('--no-same-owner'), 'build-tarball.sh must extract Node with --no-same-owner')
  assert.ok(buildSh.includes('--owner=0 --group=0 --numeric-owner'), 'build-tarball.sh must normalize tarball ownership')
  assert.ok(buildSh.includes('NODEJS-LICENSE'), 'build-tarball.sh must ship Node LICENSE')
  assert.ok(buildSh.includes('libexec/install.sh'), 'build-tarball.sh must bundle libexec/install.sh')

  // 3. Dockerfile + bundled license notices
  const df = fs.readFileSync(DOCKERFILE, 'utf8')
  assert.ok(df.includes('/usr/local/LICENSE'), 'Dockerfile must preserve Node LICENSE')
  assert.ok(df.includes('NODEJS-LICENSE'), 'Dockerfile must copy NODEJS-LICENSE')
  assert.ok(df.includes('COPY --chown=root:root licenses/'), 'Dockerfile must copy licenses/')
  assert.ok(fs.existsSync(path.join(REPO, 'licenses', 'noise-curve-ed-ISC.txt')), 'noise-curve-ed ISC notice must exist')

  // 4. .gitlab-ci.yml static security & digest-pinning audit
  const ci = fs.readFileSync(GITLAB_CI, 'utf8')
  assert.ok(!/systemd-analyze verify[^\n]*\|\|\s*true/.test(ci), 'lint:systemd must not ignore systemd-analyze verify errors')
  assert.ok(ci.includes('runuser -u node'), 'CI tests must run as non-root node user')
  assert.ok(ci.includes('tonistiigi/binfmt:latest@sha256:'), 'CI multi-arch builds must register QEMU binfmt')
  assert.ok(ci.includes('docker network create --internal'), 'e2e must use --internal network (D19)')
  assert.ok(ci.includes('push-by-digest=true'), 'release must push immutable digest first')
  assert.ok(ci.includes('docker buildx imagetools create'), 'release must move tags only after guard + signing')
  assert.ok(ci.includes('scripts/check-route-drift.py'), 'route-drift CI job must run Python AST script')
  assert.ok(ci.includes('packages/generic/hermes-p2p'), 'release:publish must upload assets to GitLab Generic Package Registry')
  assert.ok(ci.includes('/releases"'), 'release:publish must create GitLab Release download links')

  // Every image variable & matrix image in .gitlab-ci.yml must be pinned by @sha256:<64-hex>
  for (const m of ci.matchAll(/(?:IMAGE:\s*"([^"]+)"|-\s*"((?:node|debian|ubuntu|docker|python|koalaman|tonistiigi)[^"]+)")/g)) {
    const ref = m[1] || m[2]
    if (ref.includes('REPLACE_IN_CI_VARIABLES')) continue
    assert.match(ref, /@sha256:[0-9a-f]{64}$/, `CI image must be digest-pinned: ${ref}`)
  }
})
