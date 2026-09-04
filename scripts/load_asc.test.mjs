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

test('clusters two-state Jane Doe; JR/James Smith splits on the suffix', async () => {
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
      `select license_count, state_count from appraisers where year = 2025 and match_key = 'jane|doe||||'`
    )
    assert.equal(Number(jane.rows[0].license_count), 2)
    assert.equal(Number(jane.rows[0].state_count), 2)
    // TX-2 carries a "JR." suffix (-> normalized "JR"), TX-3 is blank. An
    // unsuffixed license is never assumed to be the same person as a
    // suffixed one, so James Smith now splits into two clusters instead of
    // merging into one.
    const smithJr = await db.query(
      `select license_count from appraisers where year = 2025 and match_key = 'james|smith|||JR|'`
    )
    assert.equal(smithJr.rows.length, 1)
    assert.equal(Number(smithJr.rows[0].license_count), 1)
    const smithUnsuffixed = await db.query(
      `select license_count from appraisers where year = 2025 and match_key = 'james|smith|||?|'`
    )
    assert.equal(smithUnsuffixed.rows.length, 1)
    assert.equal(Number(smithUnsuffixed.rows[0].license_count), 1)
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

test('reload transaction locks the dataset parent before its dependent rows', async () => {
  const statements = []
  const result = await loadAsc({
    exec: async (sql) => statements.push(sql),
    query: async () => ({ rows: [{ n: 0 }] }),
    fileBuffer: xlsx2025(),
    year: 2025,
    source: '2025',
  })

  assert.equal(result.licenseCount, 5)
  const transaction = statements[0]
  const begin = transaction.indexOf('BEGIN')
  const parentFirstLock = transaction.indexOf(
    'LOCK TABLE public.dataset_load, public.asc_licenses_raw, public.appraiser_match_decision IN ROW EXCLUSIVE MODE',
  )
  const childDelete = transaction.indexOf('DELETE FROM asc_licenses_raw WHERE year = 2025')
  const parentDelete = transaction.indexOf('DELETE FROM dataset_load WHERE year = 2025')
  const childInsert = transaction.indexOf('INSERT INTO asc_licenses_raw')

  assert.ok(parentFirstLock > begin)
  assert.ok(parentFirstLock < childDelete)
  assert.ok(childDelete < parentDelete)
  assert.ok(parentDelete < childInsert)
})

test('reload 2025 deletes decisions scoped to the replaced load', async () => {
  await withDb(async (db) => {
    await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: xlsx2025(),
      year: 2025,
      source: '2025',
    })
    const firstLoad = (await db.query(
      `select id from dataset_load where dataset = 'asc' and year = 2025`,
    )).rows[0].id
    await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: xlsx2026(),
      year: 2026,
      source: '2026',
    })
    const otherLoad = (await db.query(
      `select id from dataset_load where dataset = 'asc' and year = 2026`,
    )).rows[0].id
    const keys = (await db.query(
      `select distinct match_key from appraiser_licenses where year = 2025 order by match_key`,
    )).rows.map((row) => row.match_key)
    await db.query(
      `insert into appraiser_match_decision
         (load_id, year, key_a, key_b, verdict, source)
       values ($1, 2025, $2, $3, 'different', 'manual')`,
      [firstLoad, keys[0], keys[1]],
    )
    await db.query(
      `insert into appraiser_match_decision
         (load_id, year, key_a, key_b, verdict, source)
       values ($1, 2026, 'aaa|other||||', 'zzz|other||||', 'different', 'manual')`,
      [otherLoad],
    )

    await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer: xlsx2025(),
      year: 2025,
      source: '2025-again',
    })

    const secondLoad = (await db.query(
      `select id from dataset_load where dataset = 'asc' and year = 2025`,
    )).rows[0].id
    assert.notEqual(secondLoad, firstLoad)
    assert.deepEqual(
      (await db.query(
        `select load_id, year, key_a, key_b from appraiser_match_decision order by year`,
      )).rows,
      [{
        load_id: otherLoad,
        year: 2026,
        key_a: 'aaa|other||||',
        key_b: 'zzz|other||||',
      }],
    )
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
      `select license_count from appraisers where match_key = 'heather|savoy||||'`,
    )
    assert.equal(Number(people.rows[0].license_count), 2)
  })
})
