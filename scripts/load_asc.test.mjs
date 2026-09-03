import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startTestBackend } from './lib/test_backend.mjs'
import { loadAsc } from './load_asc.mjs'

const xlsx2025 = () =>
  readFileSync(new URL('../fixtures/asc_2025.xlsx', import.meta.url))
const xlsx2026 = () =>
  readFileSync(new URL('../fixtures/asc_2026.xlsx', import.meta.url))

async function withDb(fn) {
  const db = await startTestBackend()
  try {
    await fn(db)
  } finally {
    await db.close()
  }
}

test('clusters two-state Jane Doe and JR/James Smith', async () => {
  await withDb(async (db) => {
    const result = await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: xlsx2025(),
      year: 2025,
      source: 'fixtures/asc_2025.xlsx',
    })
    assert.equal(result.licenseCount, 5)
    const jane = await db.query(
      `select license_count, state_count from appraisers where year = 2025 and match_key = 'jane|doe'`
    )
    assert.equal(Number(jane.rows[0].license_count), 2)
    assert.equal(Number(jane.rows[0].state_count), 2)
    const smith = await db.query(
      `select license_count from appraisers where year = 2025 and match_key = 'james|smith'`
    )
    assert.equal(smith.rows.length, 1)
    assert.equal(Number(smith.rows[0].license_count), 2)
    const badPhone = await db.query(
      `select phone_number from asc_licenses_raw where license_number = 'TX-2'`
    )
    assert.equal(badPhone.rows[0].phone_number, null)
  })
})

test('reload 2025 does not delete 2026', async () => {
  await withDb(async (db) => {
    await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: xlsx2025(),
      year: 2025,
      source: '2025',
    })
    await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: xlsx2026(),
      year: 2026,
      source: '2026',
    })
    await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: xlsx2025(),
      year: 2025,
      source: '2025-again',
    })
    const y26 = await db.query(`select count(*)::int as n from asc_licenses_raw where year = 2026`)
    assert.equal(y26.rows[0].n, 1)
  })
})

test('--state TX keeps only TX licenses', async () => {
  await withDb(async (db) => {
    await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: xlsx2025(),
      year: 2025,
      state: 'TX',
      source: '2025',
    })
    const rows = await db.query(`select licensing_state from asc_licenses_raw`)
    assert.ok(rows.rows.every((r) => r.licensing_state === 'TX'))
    assert.equal(rows.rows.length, 4)
  })
})

test('keeps two certificate types under the same state license number', async () => {
  const headers = [
    'Licensing State',
    'State License Number',
    'First Name',
    'Middle Name',
    'Last Name',
    'Name Suffix',
    'Effective Date of License',
    'Expiration Date of License',
    'License Certificate Type',
    'Status',
    'Company Name',
    'Telephone Number',
    'Street Address',
    'City',
    'State',
    'County',
    'Zip Code',
    'Conforms to AQB Criteria',
    'Disciplinary Action',
    'Disciplinary Action Effective Date',
    'Disciplinary Action Ending Date',
  ]
  const base = {
    'Licensing State': 'CA',
    'State License Number': '3005471',
    'First Name': 'Heather',
    'Last Name': 'Savoy',
    'Street Address': '1 Main',
    'City': 'Sacramento',
    'State': 'CA',
    'Zip Code': '95814',
    Status: 'Active',
    'Conforms to AQB Criteria': 'Yes',
  }
  const row = (extra) => headers.map((h) => extra[h] ?? base[h] ?? '').join('\t')
  const tsv = [
    headers.join('\t'),
    row({
      'License Certificate Type': 'Certified Residential',
      'Effective Date of License': '06/02/2025',
      'Expiration Date of License': '06/01/2027',
    }),
    row({
      'License Certificate Type': 'Licensed',
      'Effective Date of License': '12/30/2019',
      'Expiration Date of License': '08/09/2026',
    }),
  ].join('\n')

  await withDb(async (db) => {
    const result = await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: Buffer.from(tsv, 'utf8'),
      year: 2026,
      source: 'dual-cert.tsv',
    })
    assert.equal(result.licenseCount, 2)
    assert.equal(result.duplicateCount, 0)
    const licenses = await db.query(
      `select certification_type from asc_licenses_raw where license_number = '3005471' order by certification_type`,
    )
    assert.deepEqual(
      licenses.rows.map((r) => r.certification_type),
      ['Certified Residential', 'Licensed'],
    )
    const people = await db.query(
      `select license_count from appraisers where match_key = 'heather|savoy'`,
    )
    assert.equal(Number(people.rows[0].license_count), 2)
  })
})
