#!/usr/bin/env node
// Boot tinbase (native Postgres) with this project's supabase/migrations.
import { existsSync, readdirSync, statSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBackend } from 'tinbase'
import { createNativeEngine, loadSupabaseProject, serve } from 'tinbase/node'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const DATA_DIR = join(ROOT, '.tinbase', 'pgdata')
const HTTP_PORT = Number(process.env.TINBASE_PORT ?? 54321)

function findSocketDir() {
  const root = tmpdir()
  const hits = readdirSync(root)
    .filter((name) => name.startsWith('tb-'))
    .map((name) => join(root, name))
    .filter((dir) => existsSync(join(dir, '.s.PGSQL.5432')))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)
  return hits[0] ?? null
}

await mkdir(DATA_DIR, { recursive: true })
const project = await loadSupabaseProject(ROOT)
const engine = await createNativeEngine({ dataDir: DATA_DIR })
const backend = await createBackend({
  ...project,
  engine,
  jwtSecret: process.env.TINBASE_JWT_SECRET,
})

if (backend.cron?.stop) backend.cron.stop()
if (backend.net?.stop) backend.net.stop()

const http = await serve(backend, { port: HTTP_PORT, host: '127.0.0.1' })
const sockDir = findSocketDir()
const databaseUrl = sockDir
  ? `postgres://postgres@/postgres?host=${sockDir}`
  : '(unix socket not found — set DATABASE_URL from tinbase docs)'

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
  Studio          http://127.0.0.1:${HTTP_PORT}/_/
  REST            http://127.0.0.1:${HTTP_PORT}/rest/v1/
  DATABASE_URL    ${databaseUrl}
  anon key        ${backend.anonKey}
  service_role    ${backend.serviceRoleKey}

Sign in to Studio with the service_role key (copy the whole token).
Loaders need DATABASE_URL — put it in .env if the next terminal does not inherit it.

${process.env.TINBASE_JWT_SECRET
    ? 'Keys are signed with TINBASE_JWT_SECRET (stable across restarts).'
    : 'Keys change every restart unless you set TINBASE_JWT_SECRET in .env.'}
`)
