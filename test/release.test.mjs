import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { checkRouteDrift } from '../scripts/check-route-drift.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const RELEASE_VARS = path.join(REPO, 'scripts', 'release-vars.sh')

function mkTempDir (prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  fs.chmodSync(d, 0o700)
  return d
}

test('release-vars.sh substitutes placeholders into out-dir without mutating source and guards against leftovers (D18)', () => {
  const tmp = mkTempDir('p2p-relvars-')
  try {
    const outDir = path.join(tmp, 'rendered')
    const url = 'https://git.example.invalid/org/hermes-p2p/-/releases/v1.0.0/downloads'
    const img = 'registry.example.invalid/org/hermes-p2p@sha256:' + 'a'.repeat(64)

    const r = spawnSync('sh', [RELEASE_VARS, '--release-base-url', url, '--image', img, '--out-dir', outDir], { encoding: 'utf8' })
    assert.equal(r.status, 0, r.stdout + r.stderr)

    const renderedInstall = fs.readFileSync(path.join(outDir, 'install.sh'), 'utf8')
    const renderedCompose = fs.readFileSync(path.join(outDir, 'deploy', 'docker', 'compose.p2p.yml'), 'utf8')
    assert.ok(renderedInstall.includes(url))
    assert.ok(renderedInstall.includes(img))
    assert.ok(!renderedInstall.includes('@@RELEASE_BASE_URL@@'))
    assert.ok(!renderedInstall.includes('@@IMAGE@@'))
    assert.ok(renderedCompose.includes(img))
    assert.ok(!renderedCompose.includes('@@IMAGE@@'))

    // Checked-in source MUST still keep placeholders!
    assert.ok(fs.readFileSync(path.join(REPO, 'install.sh'), 'utf8').includes('@@RELEASE_BASE_URL@@'))
    assert.ok(fs.readFileSync(path.join(REPO, 'deploy', 'docker', 'compose.p2p.yml'), 'utf8').includes('@@IMAGE@@'))

    // Placeholder guard MUST FAIL if any placeholder survives
    const badDir = path.join(tmp, 'bad')
    fs.mkdirSync(badDir)
    fs.writeFileSync(path.join(badDir, 'leaked.txt'), 'image: @@IMAGE@@\n')
    const rBad = spawnSync('sh', [RELEASE_VARS, '--check-no-placeholders', badDir], { encoding: 'utf8' })
    assert.equal(rBad.status, 1)
    assert.match(rBad.stderr, /unsubstituted placeholder/)

    // Refuses @@ inside replacement values
    const rBadArg = spawnSync('sh', [RELEASE_VARS, '--release-base-url', '@@RELEASE_BASE_URL@@', '--image', img, '--out-dir', outDir], { encoding: 'utf8' })
    assert.equal(rBadArg.status, 2)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('check-route-drift.mjs passes on matching routes and detects upstream route drift', () => {
  const matchingFixture = [
    'PROFILE_COLLECTION_ROUTES = {',
    '    "/api/profiles/active",',
    '    "/api/profiles/import",',
    '    "/api/profiles/" + "projects/tree",',
    '    "/api/profiles/sessions",',
    '    "/api/profiles/sessions/pull-requests",',
    '    "/api/profiles/sessions/sidebar",',
    '}'
  ].join('\n').replace('" + "', '')
  const okRes = checkRouteDrift(matchingFixture)
  assert.equal(okRes.ok, true)
  assert.deepEqual(okRes.missingInServer, [])

  const driftedFixture = matchingFixture + '\nEXTRA = "/api/profiles/new-endpoint"\n'
  const badRes = checkRouteDrift(driftedFixture)
  assert.equal(badRes.ok, false)
  assert.deepEqual(badRes.missingInServer, ['new-endpoint'])
})
