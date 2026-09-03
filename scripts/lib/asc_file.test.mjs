import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { ascFileToRows } from './asc_file.mjs'

test('reads the xlsx fixture', async () => {
  const buf = readFileSync(new URL('../../fixtures/asc_2025.xlsx', import.meta.url))
  const rows = await ascFileToRows(buf)
  assert.equal(rows[0][0], 'Licensing State')
  assert.ok(rows.length > 1)
})

test('reads ASC tab-separated .xls text', async () => {
  const tsv = [
    'Licensing State\tState License Number\tFirst Name',
    'TX\tTX-1\tJane',
  ].join('\r\n')
  const rows = await ascFileToRows(Buffer.from(tsv, 'utf8'))
  assert.deepEqual(rows[0].slice(0, 3), [
    'Licensing State',
    'State License Number',
    'First Name',
  ])
  assert.equal(rows[1][0], 'TX')
  assert.equal(rows[1][2], 'Jane')
})

test('rejects binary OLE .xls', async () => {
  const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00])
  await assert.rejects(() => ascFileToRows(ole), /tab-separated text/)
})
