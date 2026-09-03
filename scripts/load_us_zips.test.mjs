import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile, mkdir, cp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startTestBackend } from './lib/test_backend.mjs'
import { loadUsZips, resolveLocalUsZips } from './load_us_zips.mjs'

test('loads fixture zips and records dataset_loads', async () => {
  const db = await startTestBackend()
  try {
    const csvText = readFileSync(new URL('../fixtures/uszips.csv', import.meta.url), 'utf8')
    const { rowCount } = await loadUsZips({
      exec: db.exec,
      query: db.query,
      csvText,
      source: 'fixtures/uszips.csv',
      version: 'test',
    })
    assert.equal(rowCount, 2)
    const zips = await db.query('select count(*)::int as n from us_zip_data')
    assert.equal(zips.rows[0].n, 2)
    const loads = await db.query(
      `select dataset, year, row_count from dataset_load where dataset = 'us_zips'`
    )
    assert.equal(loads.rows[0].year, null)
    assert.equal(Number(loads.rows[0].row_count), 2)
  } finally {
    await db.close()
  }
})

test('resolveLocalUsZips reads csv, folder, zip, and unzipped zip path', async () => {
  const fixture = new URL('../fixtures/uszips.csv', import.meta.url)
  const dir = await mkdtemp(join(tmpdir(), 'uszips-res-'))
  try {
    const csvPath = join(dir, 'uszips.csv')
    await writeFile(csvPath, readFileSync(fixture))
    const fromCsv = await resolveLocalUsZips(csvPath)
    assert.match(fromCsv.csvText, /^"?zip"?,/i)

    const folder = join(dir, 'simplemaps_uszips_basicv1')
    await mkdir(folder)
    await cp(csvPath, join(folder, 'uszips.csv'))
    const fromDir = await resolveLocalUsZips(folder)
    assert.equal(fromDir.version, '1')
    assert.match(fromDir.csvText, /^"?zip"?,/i)

    const zipPath = join(dir, 'simplemaps_uszips_basicv1.95.1.zip')
    execFileSync('zip', ['-q', '-j', zipPath, csvPath])
    const fromZip = await resolveLocalUsZips(zipPath)
    assert.equal(fromZip.version, '1.95.1')
    assert.match(fromZip.csvText, /^"?zip"?,/i)

    const missingZip = join(dir, 'simplemaps_uszips_basicv1.zip')
    const fromExtracted = await resolveLocalUsZips(missingZip)
    assert.match(fromExtracted.csvText, /^"?zip"?,/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
