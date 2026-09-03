import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestBackend } from './test_backend.mjs'

test('ephemeral backend applies SQL and returns rows', async () => {
  const db = await startTestBackend()
  try {
    const { rows } = await db.query('select 1 as n')
    assert.equal(rows[0].n, 1)
    assert.equal(typeof db.exec, 'function')
  } finally {
    await db.close()
  }
})
