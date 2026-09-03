/**
 * Ephemeral in-process tinbase backend for tests.
 * Engine: pgmem via createPgmemEngine() — in-memory, no `.tinbase/` on disk.
 * (tinbase 0.10.2 takes a DbEngine instance, not `{ engine: 'pgmem' }`.)
 * Applies every `supabase/migrations/*.sql` file in filename order.
 */
import { readdir, readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBackend, createPgmemEngine } from 'tinbase'

const migrationsDir = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../supabase/migrations',
)

export async function startTestBackend() {
  const engine = await createPgmemEngine()
  const backend = await createBackend({ engine })
  const db = {
    query: (sql) => backend.db.query(sql),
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
