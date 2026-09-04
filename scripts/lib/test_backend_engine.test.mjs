import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestBackend } from './test_backend.mjs'

test('test backend is real Postgres with fuzzy-matching extensions', async () => {
  const db = await startTestBackend()
  try {
    const { rows } = await db.query(`
      select soundex('Smith') = soundex('Smyth')            as soundex_works,
             levenshtein('Smith', 'Smyth')                  as lev,
             similarity('john smith', 'jon smith') >= 0.5   as trigram_works,
             (select count(*) from generate_series(1, 10))  as series
    `)
    assert.equal(rows[0].soundex_works, true)
    assert.equal(Number(rows[0].lev), 1)
    assert.equal(rows[0].trigram_works, true)
    assert.equal(Number(rows[0].series), 10)
  } finally {
    await db.close()
  }
})

test('query forwards bound parameters to PGlite', async () => {
  const db = await startTestBackend()
  try {
    const { rows } = await db.query('select $1::integer as value', [42])
    assert.deepEqual(rows, [{ value: 42 }])
  } finally {
    await db.close()
  }
})

test('test backend does not emit insecure JWT or vault warnings', async () => {
  const messages = []
  const originalLog = console.log
  console.log = (message) => messages.push(String(message))
  try {
    const db = await startTestBackend()
    await db.close()
  } finally {
    console.log = originalLog
  }

  assert.equal(messages.some((message) => message.includes('public Supabase local-dev default')), false)
  assert.equal(messages.some((message) => message.includes('Vault key derived from the JWT secret')), false)
})
