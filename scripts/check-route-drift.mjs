#!/usr/bin/env node
// Compare src/server.mjs route->grant tables against upstream native_http.py (scheduled CI drift check).
//
// Usage:
//   node scripts/check-route-drift.mjs --upstream-file /path/to/native_http.py

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..')
const SERVER_MJS = path.join(REPO, 'src', 'server.mjs')

export function extractServerRoutes (serverSource) {
  const collectionBlock = /const PROFILE_COLLECTION_ROUTES = \{([\s\S]*?)\n\}/.exec(serverSource)
  const wsBlock = /const INTERACTIVE_WS_PATHS = new Set\(\[([\s\S]*?)\]\)/.exec(serverSource)
  const skipBlock = /const SKIP_JSON_BODY_INSPECT_PATHS = new Set\(\[([\s\S]*?)\]\)/.exec(serverSource)

  const collectionRoutes = []
  if (collectionBlock) {
    for (const m of collectionBlock[1].matchAll(/['"]?([a-z0-9/-]+)['"]?\s*:\s*new Set\(/gi)) {
      collectionRoutes.push(m[1])
    }
  }
  const interactiveWs = []
  if (wsBlock) {
    for (const m of wsBlock[1].matchAll(/['"]([^'"]+)['"]/g)) interactiveWs.push(m[1])
  }
  const skipBodyInspect = []
  if (skipBlock) {
    for (const m of skipBlock[1].matchAll(/['"]([^'"]+)['"]/g)) skipBodyInspect.push(m[1])
  }
  return {
    collectionRoutes: collectionRoutes.sort(),
    interactiveWs: interactiveWs.sort(),
    skipBodyInspect: skipBodyInspect.sort()
  }
}

export function checkRouteDrift (upstreamSource, serverSource = fs.readFileSync(SERVER_MJS, 'utf8')) {
  const server = extractServerRoutes(serverSource)
  const missingInServer = []
  const missingInUpstream = []

  // Extract `/api/profiles/<suffix>` collection route literals mentioned in upstream native_http.py
  const upstreamCollections = new Set()
  for (const m of upstreamSource.matchAll(/["']\/api\/profiles\/([a-z0-9_-]+(?:\/[a-z0-9_-]+)*)["']/g)) {
    upstreamCollections.add(m[1])
  }
  for (const m of upstreamSource.matchAll(/["'](active|import|projects\/tree|sessions|sessions\/pull-requests|sessions\/sidebar)["']/g)) {
    upstreamCollections.add(m[1])
  }

  const serverColSet = new Set(server.collectionRoutes)
  for (const r of upstreamCollections) {
    if (!serverColSet.has(r)) missingInServer.push(r)
  }
  for (const r of serverColSet) {
    if (!upstreamCollections.has(r)) missingInUpstream.push(r)
  }

  return {
    ok: missingInServer.length === 0 && missingInUpstream.length === 0,
    server,
    upstreamCollections: [...upstreamCollections].sort(),
    missingInServer: missingInServer.sort(),
    missingInUpstream: missingInUpstream.sort()
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
if (isEntrypoint) {
  const idx = process.argv.indexOf('--upstream-file')
  if (idx < 0 || idx + 1 >= process.argv.length) {
    console.error('Usage: node scripts/check-route-drift.mjs --upstream-file /path/to/native_http.py')
    process.exit(2)
  }
  const upPath = process.argv[idx + 1]
  const res = checkRouteDrift(fs.readFileSync(upPath, 'utf8'))
  console.log(JSON.stringify(res, null, 2))
  process.exit(res.ok ? 0 : 1)
}
