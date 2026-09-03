import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildInserts, quoteSql } from './csv_to_inserts.mjs'

test('quotes apostrophes', () => {
  assert.equal(quoteSql("O'Neil"), "'O''Neil'")
})

test('skips header and batches', () => {
  const sql = buildInserts('_t', [['h1', 'h2'], ['a', 'b'], ['c', 'd']], 1)
  assert.match(sql, /INSERT INTO _t VALUES\n\('a','b'\);/)
  assert.match(sql, /INSERT INTO _t VALUES\n\('c','d'\);/)
})

test('rejects unsafe table names', () => {
  assert.throws(() => buildInserts('t;drop', [['h'], ['a']]), /unsafe table name/)
})
