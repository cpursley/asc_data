import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startTestBackend } from './lib/test_backend.mjs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pgtapSql = await readFile(join(root, 'scripts/lib/pgtap.sql'), 'utf8')
const testsDir = join(root, 'supabase/tests')

function statements(sql) {
  const stripped = sql
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
  return stripped
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
}

function tapOk(line) {
  return typeof line === 'string' && /^ok\s+\d+/.test(line)
}

test('pgTAP suite under supabase/tests', async () => {
  const names = (await readdir(testsDir)).filter((name) => name.endsWith('.sql')).sort()
  assert.ok(names.length > 0, 'expected at least one pgTAP file')

  const db = await startTestBackend()
  try {
    await db.exec(pgtapSql)
    for (const name of names) {
      const sql = await readFile(join(testsDir, name), 'utf8')
      const parts = statements(sql)
      const assertions = parts.filter((part) => /^select\s+(has_column|col_type_is|is)\b/i.test(part))
      assert.ok(assertions.length > 0, `${name} should contain pgTAP assertions`)

      await db.query('SELECT plan($1)', [assertions.length])
      const lines = []
      for (const part of parts) {
        if (/^select\s+plan\s*\(/i.test(part)) continue
        if (/^select\s+\*\s+from\s+finish\s*\(/i.test(part)) continue
        if (/^select\s+(has_column|col_type_is|is)\b/i.test(part)) {
          try {
            const { rows } = await db.query(part)
            const line = rows[0]?.[Object.keys(rows[0])[0]]
            lines.push(line)
          } catch (err) {
            lines.push(`not ok 0 - ${err.message}`)
          }
          continue
        }
        await db.exec(`${part};`)
      }
      const { rows: finished } = await db.query('SELECT * FROM finish()')
      const failed = lines.filter((line) => !tapOk(line))
      assert.equal(
        failed.length,
        0,
        `${name} failed:\n${lines.join('\n')}\n${finished.map((row) => Object.values(row)[0]).join('\n')}`,
      )
      assert.equal(lines.length, assertions.length, `${name} ran every planned assertion`)
    }
  } finally {
    await db.close()
  }
})
