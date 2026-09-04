/**
 * Ephemeral in-process tinbase backend for tests.
 * Engine: PGlite via createPgliteEngine() — in-memory, no `.tinbase/` on disk.
 * (tinbase 0.10.2 takes a DbEngine instance, not `{ engine: 'pglite' }`.)
 * Applies every `supabase/migrations/*.sql` file in filename order.
 */
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBackend, createPgliteEngine } from 'tinbase'

const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../supabase/migrations',
)
const testJwtSecret = 'asc-data-test-jwt-secret-0123456789abcdef'
const testVaultKey = 'asc-data-test-vault-key-0123456789abcdef'

export async function startTestBackend() {
  // PGlite (WASM Postgres) with no dataDir: in-memory, nothing on disk.
  // tinbase preloads pg_trgm and fuzzystrmatch, which pgmem cannot provide.
  const engine = await createPgliteEngine()
  const backend = await createBackend({ engine, jwtSecret: testJwtSecret, vaultKey: testVaultKey })
  const db = {
    query: (sql, params = []) => backend.db.query(sql, params),
    exec: (sql) => backend.db.exec(sql),
    close: () => backend.close(),
  }
  const names = (await readdir(migrationsDir))
    .filter((name) => name.endsWith('.sql'))
    .sort()
  for (const name of names) {
    const sql = await readFile(join(migrationsDir, name), 'utf8')
    if (!sql.trim()) continue
    await db.exec(sql)
  }
  return db
}
