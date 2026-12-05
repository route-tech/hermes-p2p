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
const CI_CHECK = path.join(REPO, 'scripts', 'ci-check.py')
const KEYS_DIR = path.join(REPO, 'scripts', 'node-release-keys')
const GITLAB_CI = path.join(REPO, '.gitlab-ci.yml')
const DOCKERFILE = path.join(REPO, 'Dockerfile')

function findPythonWithYaml () {
  const explicit = process.env.HERMES_P2P_PYTHON_YAML
  if (explicit) {
    const r = spawnSync(explicit, ['-c', 'import yaml'], { encoding: 'utf8' })
    if (!r.error && r.status === 0) return explicit
    throw new Error(`HERMES_P2P_PYTHON_YAML=${explicit} cannot import yaml (status=${r.status ?? r.error?.code})`)
  }
  const candidates = [
    process.env.VIRTUAL_ENV ? path.join(process.env.VIRTUAL_ENV, 'bin', 'python3') : null,
    'python3',
    '/usr/bin/python3'
  ].filter(Boolean)
  for (const py of candidates) {
    const r = spawnSync(py, ['-c', 'import yaml'], { encoding: 'utf8' })
    if (!r.error && r.status === 0) return py
  }
  return null
}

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

    // Guard must NEVER rely on GNU `grep -I` (fails silently on Alpine/BusyBox) and MUST fail closed on scanner error!
    const relVarsSrc = fs.readFileSync(RELEASE_VARS, 'utf8')
    assert.ok(!relVarsSrc.includes('grep -rnI'), 'release-vars.sh must not use non-POSIX grep -I')
    const brokenAwkDir = path.join(tmp, 'broken-awk-bin')
    fs.mkdirSync(brokenAwkDir)
    fs.writeFileSync(path.join(brokenAwkDir, 'awk'), '#!/bin/sh\necho "awk error" >&2\nexit 2\n', { mode: 0o755 })
    fs.chmodSync(path.join(brokenAwkDir, 'awk'), 0o755)
    const rBrokenScan = spawnSync('/bin/sh', [RELEASE_VARS, '--check-no-placeholders', outDir], {
      encoding: 'utf8',
      env: cleanTestEnv({ PATH: `${brokenAwkDir}:/usr/local/bin:/usr/bin:/bin` })
    })
    assert.equal(rBrokenScan.status, 1, 'placeholder guard must fail closed when scanner errors')
    assert.match(rBrokenScan.stderr, /placeholder scanner failed/)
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

  // 3. Dockerfile + bundled license notices + vendored Nayuki QR encoder provenance
  const df = fs.readFileSync(DOCKERFILE, 'utf8')
  assert.ok(df.includes('/usr/local/LICENSE'), 'Dockerfile must preserve Node LICENSE')
  assert.ok(df.includes('NODEJS-LICENSE'), 'Dockerfile must copy NODEJS-LICENSE')
  assert.ok(df.includes('COPY --chown=root:root licenses/'), 'Dockerfile must copy licenses/')
  assert.ok(df.includes('qrcodegen-MIT.txt'), 'Dockerfile must verify qrcodegen-MIT.txt')
  assert.ok(df.includes('/opt/hermes-p2p/src/qrcodegen.mjs'), 'Dockerfile must syntax-check src/qrcodegen.mjs')
  assert.ok(df.includes('/opt/hermes-p2p/src/pairing-link.mjs'), 'Dockerfile must syntax-check src/pairing-link.mjs')
  assert.ok(df.includes('/opt/hermes-p2p/src/qr-render.mjs'), 'Dockerfile must syntax-check src/qr-render.mjs')
  assert.ok(fs.existsSync(path.join(REPO, 'licenses', 'noise-curve-ed-ISC.txt')), 'noise-curve-ed ISC notice must exist')
  assert.ok(fs.existsSync(path.join(REPO, 'licenses', 'qrcodegen-MIT.txt')), 'qrcodegen MIT notice must exist')
  assert.ok(buildSh.includes('licenses/*'), 'build-tarball.sh must bundle licenses/* (including qrcodegen-MIT.txt)')
  assert.ok(buildSh.includes('src/*.mjs'), 'build-tarball.sh must bundle src/*.mjs (including qrcodegen.mjs)')

  const notices = fs.readFileSync(path.join(REPO, 'THIRD_PARTY_NOTICES'), 'utf8')
  assert.ok(notices.includes('QR-Code-generator'), 'THIRD_PARTY_NOTICES must list Nayuki QR-Code-generator')
  assert.ok(notices.includes('licenses/qrcodegen-MIT.txt'), 'THIRD_PARTY_NOTICES must reference licenses/qrcodegen-MIT.txt')

  const qrVendorSrc = fs.readFileSync(path.join(REPO, 'src', 'qrcodegen.mjs'), 'utf8')
  assert.match(qrVendorSrc, /^\/\/ Upstream URL: https:\/\/raw\.githubusercontent\.com\/nayuki\/QR-Code-generator\/[0-9a-f]{40}\/typescript-javascript\/qrcodegen\.ts$/m)
  assert.match(qrVendorSrc, /^\/\/ Upstream commit: [0-9a-f]{40}$/m)
  assert.match(qrVendorSrc, /^\/\/ Upstream file sha256 \(qrcodegen\.ts\): [0-9a-f]{64}$/m)

  // Verify no new npm dependencies were added (qrcodegen is vendored, zero extra deps)
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'))
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ['b4a', 'hyperdht'])

  // 4. .gitlab-ci.yml static security & digest-pinning audit
  const ci = fs.readFileSync(GITLAB_CI, 'utf8')
  assert.ok(!/systemd-analyze verify[^\n]*\|\|\s*true/.test(ci), 'lint:systemd must not ignore systemd-analyze verify errors')
  assert.ok(ci.includes('lint:ci:'), 'CI must run scripts/ci-check.py in lint stage')
  assert.ok(ci.includes('/usr/bin/python3 scripts/ci-check.py'), 'lint:ci must invoke the interpreter that owns python3-yaml')
  assert.ok(ci.includes('RestartPreventExitStatus=78'), 'lint:systemd must assert RestartPreventExitStatus=78')
  assert.ok(ci.includes('test:busybox:'), 'CI must run BusyBox portability job')
  assert.ok(ci.includes('-f - test/e2e'), 'CI e2e must build ci-e2e from test/e2e context (bypassing root .dockerignore)')
  assert.ok(ci.includes('test/e2e/pair-client.mjs'), 'CI e2e must run committed pair-client.mjs')
  assert.ok(ci.includes('os.networkInterfaces()'), 'CI e2e testnet must resolve real container IPv4 (never 0.0.0.0)')
  assert.ok(!ci.includes("host:'0.0.0.0'") && !ci.includes('host: "0.0.0.0"'), 'CI e2e testnet must not bind 0.0.0.0')
  assert.ok(ci.includes('(.sidecar.ts // "") > $prev'), 'CI e2e must wait for fresh status.json after reconcile')
  assert.ok(ci.includes('.ws_roundtrip == true'), 'CI e2e must assert real WS frame round trip')
  assert.ok(ci.includes('P2P_EGRESS_LOCK'), 'CI host-network e2e must use dedicated P2P_EGRESS_LOCK chain')
  assert.ok(ci.includes('install_and_verify_chain iptables') && ci.includes('install_and_verify_chain ip6tables'), 'CI host-network e2e must install and verify both iptables and ip6tables chains')
  assert.ok(!/ip6tables[^\n]*\|\|\s*true/.test(ci), 'CI host-network e2e must NEVER ignore ip6tables failures with || true')
  assert.ok(!ci.includes('88.99.3.86') && !ci.includes('142.93.90.113') && !ci.includes('138.68.147.8') && !ci.includes('1.1.1.1'), 'CI egress verification must NEVER probe public hosts or real DHT bootstrap IPs')
  assert.ok(ci.includes('192.0.2.1') && ci.includes('2001:db8::1'), 'CI egress verification must probe non-public RFC 5737 / RFC 3849 TEST-NET addresses')
  assert.ok(ci.includes('host-network egress drop verification failed'), 'CI host-network e2e must verify outbound egress drop before starting stock Hermes')
  assert.ok(ci.includes('e2e-hermes-host'), 'CI must cover host-network stock-Hermes e2e variant')
  assert.ok(ci.includes('.status == "OK"'), 'CI e2e doctor assertion must match OK status string')
  assert.ok(!ci.includes('UPSTREAM_HERMES_REF: "main"'), 'UPSTREAM_HERMES_REF must be pinned instead of floating main')
  assert.ok(!ci.includes('--gid hermes-p2p-ipc-default hermes-p2p-default'), 'lint:systemd must create hermes-p2p-default primary group')
  assert.ok(ci.includes('runuser -u node'), 'CI tests must run as non-root node user')
  assert.ok(ci.includes('tonistiigi/binfmt:latest@sha256:'), 'CI multi-arch builds must register QEMU binfmt')
  assert.ok(ci.includes('docker network create --internal'), 'e2e bridge variant must use --internal network (D19)')
  assert.ok(ci.includes('push-by-digest=true'), 'release must push immutable digest first')
  assert.ok(ci.includes('docker buildx imagetools create'), 'release must move tags only after guard + signing')
  assert.ok(ci.includes('scripts/check-route-drift.py'), 'route-drift CI job must run Python AST script')
  assert.ok(ci.includes('packages/generic/hermes-p2p'), 'release:publish must upload assets to GitLab Generic Package Registry')
  assert.ok(ci.includes('/releases"'), 'release:publish must create GitLab Release download links')

  // Every image variable & matrix image in .gitlab-ci.yml must be pinned by @sha256:<64-hex>
  for (const m of ci.matchAll(/(?:IMAGE:\s*"([^"]+)"|-\s*"((?:node|debian|ubuntu|docker|python|koalaman|tonistiigi|busybox)[^"]+)")/g)) {
    const ref = m[1] || m[2]
    if (ref.includes('REPLACE_IN_CI_VARIABLES')) continue
    assert.match(ref, /@sha256:[0-9a-f]{64}$/, `CI image must be digest-pinned: ${ref}`)
  }
})

test('scripts/ci-check.py: validates real .gitlab-ci.yml with PyYAML + sh -n and rejects YAML errors, unpinned images, ! cmd lines, folded scripts, and python:* + apt python3-yaml mismatches', (t) => {
  const py = findPythonWithYaml()
  if (!py) {
    if (process.env.CI || process.env.GITLAB_CI) {
      assert.fail('PyYAML must be installed in CI to run scripts/ci-check.py')
    }
    t.skip('PyYAML not installed in system python3 (install python3-yaml or set HERMES_P2P_PYTHON_YAML)')
    return
  }

  // 1. Real .gitlab-ci.yml MUST pass cleanly!
  const rReal = spawnSync(py, [CI_CHECK, '--file', GITLAB_CI], { encoding: 'utf8' })
  assert.equal(rReal.status, 0, rReal.stdout + rReal.stderr)
  const doc = JSON.parse(rReal.stdout)
  assert.equal(doc.ok, true)
  assert.ok(doc.jobs >= 12, `expected >= 12 jobs checked, got ${doc.jobs}`)
  assert.ok(doc.images_checked >= 20, `expected >= 20 images checked, got ${doc.images_checked}`)
  assert.ok(doc.script_blocks_checked >= 30, `expected >= 30 script blocks checked, got ${doc.script_blocks_checked}`)
  assert.deepEqual(doc.errors, [])

  const tmp = mkTempDir('p2p-cicheck-')
  try {
    // 2. Rejects invalid YAML (unquoted colon in plain scalar)
    const badYaml = path.join(tmp, 'bad-yaml.yml')
    fs.writeFileSync(badYaml, 'job:\n  image: "node:26@sha256:' + 'a'.repeat(64) + '"\n  script:\n    - echo ok || {\n        echo "ERROR: bad: colon"\n      }\n')
    const rBadYaml = spawnSync(py, [CI_CHECK, '--file', badYaml], { encoding: 'utf8' })
    assert.equal(rBadYaml.status, 1)
    assert.match(rBadYaml.stdout, /YAML parse error/)

    // 3. Rejects unpinned image
    const unpinned = path.join(tmp, 'unpinned.yml')
    fs.writeFileSync(unpinned, 'job:\n  image: "node:26-trixie-slim"\n  script:\n    - echo ok\n')
    const rUnp = spawnSync(py, [CI_CHECK, '--file', unpinned], { encoding: 'utf8' })
    assert.equal(rUnp.status, 1)
    assert.match(rUnp.stdout, /not pinned by @sha256/)

    // 4. Rejects `! cmd` line (ignored by set -e in CI scripts)
    const bang = path.join(tmp, 'bang.yml')
    fs.writeFileSync(bang, 'job:\n  image: "node:26@sha256:' + 'a'.repeat(64) + '"\n  script:\n    - "! grep -q foo bar"\n')
    const rBang = spawnSync(py, [CI_CHECK, '--file', bang], { encoding: 'utf8' })
    assert.equal(rBang.status, 1)
    assert.match(rBang.stdout, /never fails under set -e/)

    // 5. Rejects YAML-folded test commands
    const folded = path.join(tmp, 'folded.yml')
    fs.writeFileSync(folded, "job:\n  image: \"node:26@sha256:" + 'a'.repeat(64) + "\"\n  script:\n    - sh -eu -c '\n        node src/server.mjs --smoke-test\n        node --test test/\n      '\n")
    const rFolded = spawnSync(py, [CI_CHECK, '--file', folded], { encoding: 'utf8' })
    assert.equal(rFolded.status, 1)
    assert.match(rFolded.stdout, /YAML-folded/)

    // 6. Rejects broken shell syntax (`sh -n`)
    const badSh = path.join(tmp, 'bad-sh.yml')
    fs.writeFileSync(badSh, 'job:\n  image: "node:26@sha256:' + 'a'.repeat(64) + '"\n  script:\n    - "if true; then echo oops"\n')
    const rBadSh = spawnSync(py, [CI_CHECK, '--file', badSh], { encoding: 'utf8' })
    assert.equal(rBadSh.status, 1)
    assert.match(rBadSh.stdout, /failed `sh -n`/)

    // 7. Rejects python:* image + apt-get install python3-yaml + bare python3
    const badPy = path.join(tmp, 'bad-py.yml')
    fs.writeFileSync(badPy, 'lint:\n  image: "python:3.13-slim@sha256:' + 'a'.repeat(64) + '"\n  script:\n    - apt-get update && apt-get install -y python3-yaml\n    - python3 scripts/ci-check.py\n')
    const rBadPy = spawnSync(py, [CI_CHECK, '--file', badPy], { encoding: 'utf8' })
    assert.equal(rBadPy.status, 1)
    assert.match(rBadPy.stdout, /invisible to \/usr\/local\/bin\/python3/)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('CI Variant B host-network egress isolation (codex 3 / claude 2 / agy 1): atomic ACCEPT-before-DROP order for iptables & ip6tables, fail-closed on missing/failing ip6tables', () => {
  const ci = fs.readFileSync(GITLAB_CI, 'utf8')
  const startMarker = 'docker run --rm --network host --cap-add NET_ADMIN --entrypoint sh "$DOCKER_DIND_IMAGE" -eu -c \''
  const startIdx = ci.indexOf(startMarker)
  assert.ok(startIdx > 0, 'Variant B egress firewall command must exist in .gitlab-ci.yml')
  const endIdx = ci.indexOf('\n      # Verify the egress drop', startIdx)
  assert.ok(endIdx > startIdx, 'Variant B egress verification comment must follow firewall command')
  const firewallCmd = ci.slice(startIdx, endIdx)

  const tmp = mkTempDir('p2p-ci-egress-')
  try {
    // Stub `docker` that forwards `sh -eu -c <innerScript>` directly to /bin/sh so we test the exact
    // quoting and inner shell logic from .gitlab-ci.yml verbatim without launching any container!
    const writeTableStub = (dir, name, stateFile, logFile) => {
      const p = path.join(dir, name)
      fs.writeFileSync(p, `#!/usr/bin/env node
import fs from 'node:fs'
const args = process.argv.slice(2)
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify([${JSON.stringify(name)}, ...args]) + '\\n')
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'))
const failKey = ${JSON.stringify(name)}
if (cfg.failAll?.[failKey]) { console.error(failKey + ': simulated failure'); process.exit(1) }
if (cfg.failOn?.[failKey] && args.includes(cfg.failOn[failKey])) { console.error(failKey + ': simulated rule failure'); process.exit(1) }
cfg.chains = cfg.chains || {}
cfg.chains[failKey] = cfg.chains[failKey] || { OUTPUT: [] }
const chains = cfg.chains[failKey]
if (args[0] === '-N') {
  const ch = args[1]
  if (chains[ch]) { console.error('Chain already exists'); process.exit(1) }
  chains[ch] = []
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cfg, null, 2))
  process.exit(0)
}
if (args[0] === '-F') {
  chains[args[1]] = []
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cfg, null, 2))
  process.exit(0)
}
if (args[0] === '-A') {
  const ch = args[1]
  chains[ch] = chains[ch] || []
  chains[ch].push('-A ' + ch + ' ' + args.slice(2).join(' '))
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cfg, null, 2))
  process.exit(0)
}
if (args[0] === '-C') {
  const ch = args[1]
  const rule = '-A ' + ch + ' ' + args.slice(2).join(' ')
  process.exit((chains[ch] || []).includes(rule) ? 0 : 1)
}
if (args[0] === '-I') {
  const ch = args[1]
  const idx = Math.max(0, Number(args[2]) - 1)
  const rule = '-A ' + ch + ' ' + args.slice(3).join(' ')
  chains[ch] = chains[ch] || []
  chains[ch].splice(idx, 0, rule)
  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cfg, null, 2))
  process.exit(0)
}
if (args[0] === '-S') {
  const ch = args[1]
  if (cfg.corruptOrder?.[failKey] && ch === 'P2P_EGRESS_LOCK') {
    console.log('-N P2P_EGRESS_LOCK')
    console.log('-A P2P_EGRESS_LOCK -j DROP')
    console.log('-A P2P_EGRESS_LOCK -o lo -j ACCEPT')
    process.exit(0)
  }
  console.log(ch === 'OUTPUT' ? '-P OUTPUT ACCEPT' : '-N ' + ch)
  for (const r of (chains[ch] || [])) console.log(r)
  process.exit(0)
}
process.exit(0)
`, { mode: 0o755 })
      fs.chmodSync(p, 0o755)
      return p
    }

    const runScenario = (label, { includeIp6tables = true, failAll = {}, failOn = {}, corruptOrder = {} } = {}) => {
      const sDir = path.join(tmp, label)
      const sBin = path.join(sDir, 'bin')
      fs.mkdirSync(sBin, { recursive: true, mode: 0o755 })
      const stateFile = path.join(sDir, 'state.json')
      const logFile = path.join(sDir, 'calls.log')
      fs.writeFileSync(stateFile, JSON.stringify({ failAll, failOn, corruptOrder, chains: {} }, null, 2))
      fs.writeFileSync(logFile, '')

      writeTableStub(sBin, 'iptables', stateFile, logFile)
      if (includeIp6tables) writeTableStub(sBin, 'ip6tables', stateFile, logFile)
      // Symlink standard utilities except iptables/ip6tables so missing ip6tables really is absent from PATH!
      for (const util of ['sh', 'awk', 'cat', 'echo', 'printf', 'env']) {
        const which = spawnSync('/bin/sh', ['-c', `command -v ${util}`], { encoding: 'utf8' }).stdout.trim()
        if (which && fs.existsSync(which)) {
          try { fs.symlinkSync(which, path.join(sBin, util)) } catch {}
        }
      }
      const nodeDir = path.dirname(process.execPath)
      try { fs.symlinkSync(process.execPath, path.join(sBin, 'node')) } catch {}
      const dockerStub = path.join(sBin, 'docker')
      fs.writeFileSync(dockerStub, `#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
const args = process.argv.slice(2)
const cIdx = args.indexOf('-c')
if (cIdx < 0 || !args[cIdx + 1]) process.exit(2)
const r = spawnSync('/bin/sh', ['-eu', '-c', args[cIdx + 1]], { stdio: 'inherit', env: process.env })
process.exit(r.status === null ? 1 : r.status)
`, { mode: 0o755 })
      fs.chmodSync(dockerStub, 0o755)

      const res = spawnSync('/bin/sh', ['-eu', '-c', firewallCmd], {
        encoding: 'utf8',
        env: cleanTestEnv({
          PATH: `${sBin}:${nodeDir}`,
          DOCKER_DIND_IMAGE: 'stub-dind'
        })
      })
      const calls = fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      const finalState = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
      return { res, calls, finalState }
    }

    // 1. Happy path: both iptables & ip6tables install ACCEPT rules first, DROP last, and jump OUTPUT atomically at the end!
    const okRun = runScenario('ok')
    assert.equal(okRun.res.status, 0, okRun.res.stdout + okRun.res.stderr)
    // Fail-closed rule (codex r5): any kernel IPv6 stack => the IPv6 lock is mandatory; aggregate
    // disable_ipv6 sysctls and the zero-size /proc/net/if_inet6 can never waive it.
    const ipv6EnabledHere = fs.existsSync('/proc/sys/net/ipv6')
    const expectedTools = ipv6EnabledHere ? ['iptables', 'ip6tables'] : ['iptables']
    for (const tool of expectedTools) {
      const chain = okRun.finalState.chains[tool]?.P2P_EGRESS_LOCK || []
      const output = okRun.finalState.chains[tool]?.OUTPUT || []
      assert.equal(output[0], '-A OUTPUT -j P2P_EGRESS_LOCK', `${tool} OUTPUT rule 1 must jump to P2P_EGRESS_LOCK`)
      assert.equal(chain[chain.length - 1], '-A P2P_EGRESS_LOCK -j DROP', `${tool} DROP must be the final rule`)
      const dropIdx = chain.indexOf('-A P2P_EGRESS_LOCK -j DROP')
      const loIdx = chain.indexOf('-A P2P_EGRESS_LOCK -o lo -j ACCEPT')
      const docker0Idx = chain.indexOf('-A P2P_EGRESS_LOCK -o docker0 -j ACCEPT')
      const brIdx = chain.indexOf('-A P2P_EGRESS_LOCK -o br-+ -j ACCEPT')
      assert.ok(loIdx >= 0 && loIdx < dropIdx, `${tool} loopback ACCEPT must precede DROP`)
      assert.ok(docker0Idx >= 0 && docker0Idx < dropIdx, `${tool} docker0 ACCEPT must precede DROP`)
      assert.ok(brIdx >= 0 && brIdx < dropIdx, `${tool} br-+ ACCEPT must precede DROP`)

      // Verify exact chronological call order: OUTPUT jump ONLY happens AFTER DROP rule is appended!
      const toolCalls = okRun.calls.filter(c => c[0] === tool)
      const dropCallIdx = toolCalls.findIndex(c => c[1] === '-A' && c[2] === 'P2P_EGRESS_LOCK' && c.includes('DROP'))
      const jumpCallIdx = toolCalls.findIndex(c => c[1] === '-I' && c[2] === 'OUTPUT' && c.includes('P2P_EGRESS_LOCK'))
      assert.ok(dropCallIdx > 0 && jumpCallIdx > dropCallIdx, `${tool} must populate full chain before atomic OUTPUT jump`)
    }

    // 2. If iptables fails mid-chain (e.g. conntrack unavailable), script fails AND NEVER installs OUTPUT jump (no dockerd blackout)!
    const v4Fail = runScenario('v4-conntrack-fail', { failOn: { iptables: 'conntrack' } })
    assert.notEqual(v4Fail.res.status, 0, 'mid-chain iptables failure must fail closed')
    assert.deepEqual(v4Fail.finalState.chains.iptables?.OUTPUT || [], [], 'failed iptables chain build must NEVER jump OUTPUT')

    // 3. Reversed rule order reported by iptables -S fails verification!
    const badOrder = runScenario('v4-bad-order', { corruptOrder: { iptables: true } })
    assert.notEqual(badOrder.res.status, 0, 'DROP-before-ACCEPT rule order must fail verification')
    assert.match(badOrder.res.stderr, /rule order invalid/)

    // 4. When IPv6 is enabled: missing ip6tables OR failing ip6tables MUST fail closed (Codex 3 / Claude 2)!
    if (ipv6EnabledHere) {
      const noV6 = runScenario('missing-ip6tables', { includeIp6tables: false })
      assert.notEqual(noV6.res.status, 0, 'missing ip6tables while the kernel has IPv6 must fail closed')
      assert.match(noV6.res.stderr, /ip6tables is unavailable/)

      const v6FailAll = runScenario('fail-ip6tables-all', { failAll: { ip6tables: true } })
      assert.notEqual(v6FailAll.res.status, 0, 'failing ip6tables must fail closed (never swallowed by || true)')

      const v6FailRule = runScenario('fail-ip6tables-conntrack', { failOn: { ip6tables: 'conntrack' } })
      assert.notEqual(v6FailRule.res.status, 0, 'mid-chain ip6tables failure must fail closed')
      assert.deepEqual(v6FailRule.finalState.chains.ip6tables?.OUTPUT || [], [], 'failed ip6tables chain build must NEVER jump OUTPUT')
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
