import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestBackend } from './lib/test_backend.mjs'

async function withDb(fn) {
  const db = await startTestBackend()
  try {
    await fn(db)
  } finally {
    await db.close()
  }
}

test('normalize_name strips titles and suffixes', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(
      `select
         normalize_name('DR. JAMES JR.') as a,
         normalize_name('James') as b,
         appraiser_match_key(normalize_name('DR. JAMES JR.'), normalize_name('SMITH')) as k1,
         appraiser_match_key(normalize_name('James'), normalize_name('Smith')) as k2`
    )
    assert.equal(rows[0].a, rows[0].b)
    assert.equal(rows[0].k1, 'james|smith')
    assert.equal(rows[0].k1, rows[0].k2)
  })
})

test('closed-set enums exist', async () => {
  await withDb(async (db) => {
    // pgmem omits views from information_schema.columns; table columns are enough.
    const { rows } = await db.query(`
      select table_name, column_name, udt_name
      from information_schema.columns
      where (table_name, column_name) in (
        ('asc_licenses_raw', 'certification_type'),
        ('dataset_load', 'dataset')
      )
    `)
    const got = Object.fromEntries(rows.map((r) => [`${r.table_name}.${r.column_name}`, r.udt_name]))
    assert.equal(got['asc_licenses_raw.certification_type'], 'certification_type')
    assert.equal(got['dataset_load.dataset'], 'dataset_kind')

    await assert.rejects(
      () => db.query(`insert into dataset_load (dataset, year) values ('nope', 2025)`),
      /invalid input value for enum dataset_kind/,
    )
  })
})

test('two-state licenses cluster to one appraiser', async () => {
  await withDb(async (db) => {
    await db.query(`
      insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
      values ('00000000-0000-4000-8000-000000000001', 'asc', 2025, 't', 't', 0, 'all')
    `)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name_raw, last_name_raw, first_name, last_name
      ) values
      ('00000000-0000-4000-8000-000000000001',
        2025, 'TX', '1', 'Certified General', 'Active', 'Jane', 'Doe', 'Jane', 'Doe'),
      ('00000000-0000-4000-8000-000000000001',
        2025, 'FL', '2', 'Certified General', 'Active', 'Jane', 'Doe', 'Jane', 'Doe')
    `)
    const { rows } = await db.query(
      `select license_count, state_count, match_method, identity_confidence, market_coverage
       from appraisers where match_key = 'jane|doe'`
    )
    assert.equal(Number(rows[0].license_count), 2)
    assert.equal(Number(rows[0].state_count), 2)
    assert.equal(rows[0].match_method, 'exact_name')
    assert.equal(rows[0].identity_confidence, 'low')
    assert.equal(rows[0].market_coverage, 'local')

    await assert.rejects(
      () =>
        db.query(`
          insert into asc_licenses_raw (
            load_id, year, licensing_state, license_number, certification_type
          ) values (
            '00000000-0000-4000-8000-000000000001',
            2025, 'TX', '9', 'Nope'
          )
        `),
      /invalid input value for enum certification_type/,
    )
  })
})

test('try_date parses valid dates and returns null on junk', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(
      `select try_date('2020-01-01') as a, try_date('not-a-date') as b, try_date('') as c, try_date('12/12/2022') as d`
    )
    const day = rows[0].a instanceof Date
      ? rows[0].a.toISOString().slice(0, 10)
      : rows[0].a == null ? null : String(rows[0].a).slice(0, 10)
    assert.equal(day, '2020-01-01')
    assert.equal(rows[0].b, null)
    assert.equal(rows[0].c, null)
    const us = rows[0].d instanceof Date
      ? rows[0].d.toISOString().slice(0, 10)
      : rows[0].d == null ? null : String(rows[0].d).slice(0, 10)
    assert.equal(us, '2022-12-12')
  })
})
