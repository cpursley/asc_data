#!/usr/bin/env node
// Boot tinbase (native Postgres, or PGlite/WASM where native is unsupported)
// with this project's supabase/migrations.
import { mkdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBackend, createPgliteEngine } from 'tinbase'
import { createNativeEngine, loadSupabaseProject, serve } from 'tinbase/node'
import { selectEngineKind, supportsDatabaseUrl } from './lib/engine.mjs'
import { resolveJwtSecret } from './lib/jwt_secret.mjs'
import {
  databaseUrlForSocketDir,
  nativeSocketDirFromPostmasterPid,
  pointStableSocketAt,
  stableSocketDirForProject,
} from './lib/database_url.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const NATIVE_DATA_DIR = join(ROOT, '.tinbase', 'pgdata')
const PGLITE_DATA_DIR = join(ROOT, '.tinbase', 'pglite')
const HTTP_PORT = Number(process.env.TINBASE_PORT ?? 54321)

// The banner below lays its values out in a fixed column: two spaces, a label,
// then padding to here. Any value that wraps has to indent its continuation
// lines to the same column -- from this constant, never from the source
// indentation of a template literal, which bakes this file's own layout into
// what the user reads. This is the PGlite first-run message, seen mostly on
// Windows, where nobody working on this repo can see it.
const VALUE_COLUMN = 18
const wrapValue = (lines) => lines.join(`\n${' '.repeat(VALUE_COLUMN)}`)

/** Publishes the native loader URL before HTTP and closes on startup failure. */
export async function publishAndServe({ backend, publishDatabaseUrl, serveBackend }) {
  let http
  try {
    const databaseUrl = await publishDatabaseUrl()
    http = await serveBackend()
    return { databaseUrl, http }
  } catch (error) {
    await http?.close?.().catch(() => {})
    await backend.close().catch(() => {})
    throw error
  }
}

async function main() {
  const engineKind = selectEngineKind()
  const project = await loadSupabaseProject(ROOT)
  const jwt = resolveJwtSecret()

  let engine
  if (engineKind === 'native') {
    await mkdir(NATIVE_DATA_DIR, { recursive: true })
    engine = await createNativeEngine({ dataDir: NATIVE_DATA_DIR })
  } else {
    await mkdir(PGLITE_DATA_DIR, { recursive: true })
    engine = await createPgliteEngine(PGLITE_DATA_DIR)
  }

  const backend = await createBackend({
    ...project,
    engine,
    jwtSecret: jwt.secret,
  })

  if (backend.cron?.stop) backend.cron.stop()
  if (backend.net?.stop) backend.net.stop()

  const { databaseUrl, http } = await publishAndServe({
    backend,
    publishDatabaseUrl: async () => {
      if (supportsDatabaseUrl(engineKind)) {
        const socketDir = nativeSocketDirFromPostmasterPid({ dataDir: NATIVE_DATA_DIR })
        const stableSocketDir = stableSocketDirForProject(ROOT)
        await pointStableSocketAt({ stableSocketDir, socketDir })
        return databaseUrlForSocketDir(stableSocketDir)
      }

      return wrapValue([
        '(not available on the PGlite engine — it runs in-process and has no usable',
        'Postgres socket, so pnpm load-asc / load-zips / dedup-ai cannot connect.',
        'Studio and REST above work normally.)',
      ])
    },
    serveBackend: () => serve(backend, { port: HTTP_PORT, host: '127.0.0.1' }),
  })

  let closing = false
  async function shutdown(code = 0) {
    if (closing) return
    closing = true
    await http?.close?.().catch(() => {})
    await backend.close().catch(() => {})
    process.exit(code)
  }
  process.on('SIGINT', () => shutdown(0))
  process.on('SIGTERM', () => shutdown(0))

  console.log(`
ASC Data Workshop
  Engine          ${engineKind}
  Studio          http://127.0.0.1:${HTTP_PORT}/_/
  REST            http://127.0.0.1:${HTTP_PORT}/rest/v1/
  DATABASE_URL    ${databaseUrl}
  anon key        ${backend.anonKey}
  service_role    ${backend.serviceRoleKey}

Sign in to Studio with the service_role key (copy the whole token).
${supportsDatabaseUrl(engineKind)
    ? 'Loaders use this short stable runtime socket automatically; DATABASE_URL is only needed to override it.'
    : 'Loaders (load-asc / load-zips / dedup-ai) are not available on the PGlite engine — see README.'}

${jwt.generated
    ? 'No TINBASE_JWT_SECRET set: keys were generated for this boot and will change on restart.'
    : 'Keys are signed with TINBASE_JWT_SECRET (stable across restarts).'}
`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main()
}
