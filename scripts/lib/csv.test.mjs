import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCsv } from './csv.mjs'

test('parses quoted commas and doubled quotes', () => {
  const rows = parseCsv('a,b\n"x,y","he said ""hi"""\n')
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['x,y', 'he said "hi"'],
  ])
})
