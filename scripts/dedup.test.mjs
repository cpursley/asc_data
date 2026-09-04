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

test('appraiser_given_name lowercases and takes the first whitespace token, with no alias resolution', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select appraiser_given_name('Andy')           as nickname,
             appraiser_given_name('Andrew')         as canonical,
             appraiser_given_name('Andrew Dudley')  as two_token,
             appraiser_given_name('Bob')            as bob,
             appraiser_given_name(null)             as missing
    `)
    assert.equal(rows[0].nickname, 'andy', 'no alias table: nicknames pass through unresolved')
    assert.equal(rows[0].canonical, 'andrew')
    assert.equal(rows[0].two_token, 'andrew')
    assert.equal(rows[0].bob, 'bob', 'no alias table: nicknames pass through unresolved')
    assert.equal(rows[0].missing, null)
  })
})

test('appraiser_middle_token prefers middle_name and falls back to the first-name remainder', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select appraiser_middle_token('Andrew', 'Dudley')       as explicit,
             appraiser_middle_token('Andrew Dudley', null)    as from_first,
             appraiser_middle_token('Andrew', null)           as none,
             appraiser_middle_token('Andrew', '  ')           as blank,
             appraiser_middle_token('Andrew', 'J')            as initial
    `)
    assert.equal(rows[0].explicit, 'dudley')
    assert.equal(rows[0].from_first, 'dudley')
    assert.equal(rows[0].none, null)
    assert.equal(rows[0].blank, null)
    assert.equal(rows[0].initial, 'j')
  })
})

const LOAD = '00000000-0000-4000-8000-0000000000aa'

test('a raw license year must match its dataset load year', async () => {
  await withDb(async (db) => {
    await db.query(
      `insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
       values ($1, 'asc', 2026, 't', 't', 0, 'all')`,
      [LOAD],
    )
    await assert.rejects(
      () => db.query(
        `insert into asc_licenses_raw (load_id, year)
         values ($1, 2025)`,
        [LOAD],
      ),
      /asc_licenses_raw_load_year_fkey/,
    )
  })
})

test('only ASC dataset loads may carry a year', async () => {
  await withDb(async (db) => {
    await assert.rejects(
      () => db.query(
        `insert into dataset_load (id, dataset, year, source)
         values ($1, 'us_zips', 2026, 't')`,
        [LOAD],
      ),
      /dataset_load_check/,
    )
  })
})

async function seed(db, rows) {
  await db.query(`
    insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
    values ('${LOAD}', 'asc', 2026, 't', 't', 0, 'all')
  `)
  const values = rows
    .map(
      (r, i) =>
        `('${LOAD}', 2026, '${r.lic}', '${i + 1}', 'Certified General', 'Active',
          ${r.first == null ? 'null' : `'${r.first}'`},
          ${r.middle == null ? 'null' : `'${r.middle}'`},
          '${r.last}',
          ${r.suffix == null ? 'null' : `'${r.suffix}'`},
          ${r.state == null ? 'null' : `'${r.state}'`},
          ${r.city == null ? 'null' : `'${r.city}'`})`,
    )
    .join(',')
  await db.query(`
    insert into asc_licenses_raw (
      load_id, year, licensing_state, license_number, certification_type, status,
      first_name, middle_name, last_name, suffix_raw, address_state, city_name
    ) values ${values}
  `)
}

test('a common name with conflicting middle initials and home states splits', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'CA', first: 'John', middle: 'William', last: 'Smith', state: 'CA', city: 'San Diego' },
      { lic: 'CA', first: 'John', middle: 'Jacob',   last: 'Smith', state: 'CA', city: 'Diamond Springs' },
      { lic: 'MS', first: 'John', middle: 'Bryan',   last: 'Smith', state: 'MS', city: 'Pearl' },
      { lic: 'NM', first: 'John', middle: 'Daniel',  last: 'Smith', state: 'NM', city: 'Las Cruces' },
    ])
    const { rows } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`
    )
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['john|smith|b|MS||', 'john|smith|d|NM||', 'john|smith|j|CA||', 'john|smith|w|CA||'],
    )
  })
})

test('a national appraiser stays one cluster across many licensing states', async () => {
  await withDb(async (db) => {
    const states = ['TX', 'CA', 'FL', 'NY', 'OH', 'GA', 'NC', 'MI', 'WA', 'AZ']
    await seed(
      db,
      states.map((s) => ({
        lic: s, first: 'Gerald', middle: 'Lee', last: 'Rasmussen', state: 'UT', city: 'Provo',
      })),
    )
    const { rows } = await db.query(
      `select distinct match_key from appraiser_licenses`
    )
    assert.equal(rows.length, 1, 'licensing state must never enter the identity key')
    assert.equal(rows[0].match_key, 'gerald|rasmussen||||')
  })
})

test('a missing middle name becomes the ? bucket only when the group disagrees', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Alan', middle: 'Ray',  last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'TX', first: 'Alan', middle: 'Kurt', last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Alan', middle: null,   last: 'Poe', state: 'TX', city: 'Austin' },
    ])
    const { rows } = await db.query(
      `select match_key, count(*) n from appraiser_licenses group by 1 order by 1`
    )
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['alan|poe|?|||', 'alan|poe|k|||', 'alan|poe|r|||'],
    )
  })
})

test('a nickname and its canonical form are two separate clusters', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Andy',   middle: null, last: 'Kepchar', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Andrew', middle: null, last: 'Kepchar', state: 'TX', city: 'Austin' },
    ])
    const { rows } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`
    )
    assert.equal(rows.length, 2, 'no alias table: andy and andrew are not forced together')
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['andrew|kepchar||||', 'andy|kepchar||||'],
    )
  })
})

test('a blank (quote-only) first name is excluded instead of silently dropped by the join', async () => {
  await withDb(async (db) => {
    await db.query(`
      insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
      values ('${LOAD}', 'asc', 2026, 't', 't', 0, 'all')
    `)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name
      ) values
        ('${LOAD}', 2026, 'TX', '1', 'Certified General', 'Active', 'Marisol', null, 'Quill', 'TX', 'Austin'),
        ('${LOAD}', 2026, 'TX', '2', 'Certified General', 'Active', '', null, 'Nobody', 'TX', 'Austin')
    `)
    const { rows } = await db.query(
      `select match_key from appraiser_licenses order by match_key`
    )
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['marisol|quill||||'],
      'blank first_name must be excluded, not silently dropped by a NULL join',
    )
  })
})

test('appraisers reports evidence-based confidence and the new match method', async () => {
  await withDb(async (db) => {
    await seed(db, [
      // unambiguous name: no other Quill in the year
      { lic: 'TX', first: 'Marisol', middle: 'Ann', last: 'Quill', state: 'TX', city: 'Austin' },
      // ambiguous group: two middles present, one missing
      { lic: 'TX', first: 'Alan', middle: 'Ray',  last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Alan', middle: 'Kurt', last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'NM', first: 'Alan', middle: null,   last: 'Poe', state: 'TX', city: 'Austin' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`
      select match_key, match_method, identity_confidence, license_count
      from appraisers order by match_key
    `)
    const by = Object.fromEntries(rows.map((r) => [r.match_key, r]))

    assert.equal(by['marisol|quill||||'].identity_confidence, 'high')
    assert.equal(by['marisol|quill||||'].match_method, 'name_middle_geo')

    assert.equal(by['alan|poe|r|||'].identity_confidence, 'medium')
    assert.equal(by['alan|poe|?|||'].identity_confidence, 'low',
      'a missing discriminator is a residual bucket awaiting arbitration')
  })
})

// The suffix was the one signature identity_confidence never looked at, so a
// cluster that exists ONLY because a generational suffix was not recorded came
// out 'high' -- 356 of them in the 2025 file, e.g. albert|karls|||?| with 11
// licences. docs/dedup-architecture.md defines 'low' as "the distinguishing
// detail is missing from the file", which is exactly what that cluster is, and
// 'high' hid the very rows a human should review.
test('identity_confidence reads the suffix signature, not just middle name and home state', async () => {
  await withDb(async (db) => {
    await seed(db, [
      // Two distinct suffixes in the group -- the same shape as two middle
      // initials, so everyone in it is at best 'medium'.
      { lic: 'TX', first: 'Albert', last: 'Karls', suffix: null, state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Albert', last: 'Karls', suffix: 'JR', state: 'TX', city: 'Austin' },
      { lic: 'NM', first: 'Albert', last: 'Karls', suffix: 'SR', state: 'TX', city: 'Austin' },
      // The classic generational pattern: father with nothing recorded, son
      // recorded as Jr. Exactly ONE distinct suffix in the group, so every
      // *_variants test passes and this used to slip through as 'high'.
      { lic: 'TX', first: 'Bertha', last: 'Naab', suffix: null, state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Bertha', last: 'Naab', suffix: 'JR', state: 'TX', city: 'Austin' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`
      select match_key, identity_confidence from appraisers order by match_key
    `)
    const by = Object.fromEntries(rows.map((r) => [r.match_key, r.identity_confidence]))

    assert.equal(by['bertha|naab|||?|'], 'low',
      'a cluster that exists only because a suffix was never written down is low, not high')
    assert.equal(by['bertha|naab|||JR|'], 'high',
      'the side that DID record its suffix is fully distinguished')

    assert.equal(by['albert|karls|||?|'], 'low')
    assert.equal(by['albert|karls|||JR|'], 'medium',
      'two distinct suffixes in one name group is an ambiguity signal like two middle initials')
    assert.equal(by['albert|karls|||SR|'], 'medium')
  })
})

async function decide(db, { a, b, verdict, confidence, source = 'ai', loadId = LOAD }) {
  await db.query(
    `insert into appraiser_match_decision
       (load_id, year, key_a, key_b, verdict, confidence, model, source)
     values ($1, 2026, $2, $3, $4, $5, 'test-model', $6)`,
    [loadId, a, b, verdict, confidence, source],
  )
}

// A '?' bucket only exists when the name group holds at least TWO distinct
// middle initials. With one, middle_variants is 1, the signature stays empty,
// and every row collapses into a single cluster — so a two-row fixture cannot
// exercise the missing-middle case at all. Every fixture below therefore
// carries Ray, Kurt, and a missing middle.
const POE = [
  { lic: 'TX', first: 'Alan', middle: 'Ray',  last: 'Poe', state: 'TX', city: 'Austin' },
  { lic: 'OK', first: 'Alan', middle: 'Kurt', last: 'Poe', state: 'TX', city: 'Austin' },
  { lic: 'NM', first: 'Alan', middle: null,   last: 'Poe', state: 'TX', city: 'Austin' },
]

test('an absent Stage-1 endpoint cannot donate a canonical key', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Zara', last: 'Vex', state: 'TX', city: 'Austin' },
    ])
    await db.query(
      `insert into appraiser_match_decision
         (load_id, year, key_a, key_b, verdict, confidence, source)
       values ($1, 2026, 'aaa|ghost||||', 'zara|vex||||', 'same', 0.99, 'ai')`,
      [LOAD],
    )
    await db.query('select public.refresh_appraisers()')
    assert.deepEqual(
      (await db.query(`select match_key from appraisers`)).rows,
      [{ match_key: 'zara|vex||||' }],
    )
  })
})

test('a confirmed decision re-merges two Stage-1 clusters', async () => {
  await withDb(async (db) => {
    await seed(db, POE)
    await db.query('select public.refresh_appraisers()')
    // Stage 1 alone: three clusters (?, k, r)
    let { rows } = await db.query(`select count(*) n from appraisers`)
    assert.equal(Number(rows[0].n), 3)

    await decide(db, { a: 'alan|poe|?|||', b: 'alan|poe|r|||', verdict: 'same', confidence: 0.95 })
    await db.query('select public.refresh_appraisers()')

    ;({ rows } = await db.query(
      `select match_key, match_method, license_count from appraisers order by match_key`))
    assert.equal(rows.length, 2)
    assert.equal(rows[0].match_key, 'alan|poe|?|||', 'canonical key is the lexicographic minimum')
    assert.equal(rows[0].match_method, 'ai_arbitrated')
    assert.equal(Number(rows[0].license_count), 2)
  })
})

test('low-confidence and different verdicts never merge', async () => {
  await withDb(async (db) => {
    await seed(db, POE)
    await decide(db, { a: 'alan|poe|?|||', b: 'alan|poe|r|||', verdict: 'same', confidence: 0.5 })
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`select count(*) n from appraisers`)
    assert.equal(Number(rows[0].n), 3, 'below the 0.85 threshold nothing merges')
  })
})

test('a manual verdict merges regardless of confidence', async () => {
  await withDb(async (db) => {
    await seed(db, POE)
    await decide(db, {
      a: 'alan|poe|?|||', b: 'alan|poe|r|||', verdict: 'same', confidence: null, source: 'manual',
    })
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`select count(*) n from appraisers`)
    assert.equal(Number(rows[0].n), 2)
  })
})

test('merges are transitive across three clusters', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Alan', middle: 'Ray',  last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Alan', middle: 'Rex',  last: 'Poe', state: 'OK', city: 'Tulsa' },
      { lic: 'NM', first: 'Alan', middle: null,   last: 'Poe', state: 'NM', city: 'Taos' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows: pre } = await db.query(`select match_key from appraisers order by 1`)
    assert.equal(pre.length, 3)
    // A-B and B-C decided; A-C never compared, but must still land together.
    await decide(db, { a: pre[0].match_key, b: pre[1].match_key, verdict: 'same', confidence: 0.9 })
    await decide(db, { a: pre[1].match_key, b: pre[2].match_key, verdict: 'same', confidence: 0.9 })
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`select match_key, license_count from appraisers`)
    assert.equal(rows.length, 1)
    assert.equal(Number(rows[0].license_count), 3)
  })
})

test('the pair key is canonically ordered', async () => {
  await withDb(async (db) => {
    await seedLoad(db, LOAD)
    await assert.rejects(
      () => db.query(
        `insert into appraiser_match_decision (load_id, year, key_a, key_b, verdict, source)
         values ($1, 2026, 'zz|z||||', 'aa|a||||', 'same', 'manual')`,
        [LOAD],
      ),
      /appraiser_match_decision_key_order/,
    )
  })
})

// --- Part 1: address on appraisers / appraiser_licenses -------------------

async function seedLoad(db, loadId) {
  await db.query(`
    insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
    values ('${loadId}', 'asc', 2026, 't', 't', 0, 'all')
  `)
}

// AG4471 / AR4471 share the numeric core 4471, so they are ONE California
// state identity holding two certificates -- not two Californians. Two
// unrelated California numbers would be two people, and Stage 1 would (rightly)
// refuse to give them one address at all.
test('appraisers exposes the address from the MOST RECENT license, on all four components', async () => {
  await withDb(async (db) => {
    const LOAD_ADDR = '00000000-0000-4000-8000-0000000000c1'
    await seedLoad(db, LOAD_ADDR)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name,
        address_raw, zip_code, county_name, effective_date
      ) values
        ('${LOAD_ADDR}', 2026, 'CA', 'AG4471', 'Certified General', 'Active',
          'Priya', 'Rose', 'Nair', 'CA', 'Sacramento',
          '100 Old St', '95814', 'Sacramento', '2020-01-01'),
        ('${LOAD_ADDR}', 2026, 'CA', 'AR4471', 'Certified Residential', 'Active',
          'Priya', 'Rose', 'Nair', 'CA', 'Fresno',
          '200 New Ave', '93650', 'Fresno', '2023-06-01')
    `)
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`
      select street_address, city, state, zip_code, county, full_address
      from appraisers where match_key = 'priya|nair||||'
    `)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].street_address, '200 New Ave', 'street comes from the 2023 license, not the 2020 one')
    assert.equal(rows[0].city, 'Fresno')
    assert.equal(rows[0].state, 'CA')
    assert.equal(rows[0].zip_code, '93650')
    assert.equal(rows[0].county, 'Fresno')
    assert.equal(rows[0].full_address, '200 New Ave, Fresno, CA 93650')

    // Step 3b: appraiser_licenses carries its OWN row's address, not the
    // aggregated most-recent one.
    const { rows: lic } = await db.query(`
      select full_address from appraiser_licenses where street_address = '100 Old St'
    `)
    assert.equal(lic.length, 1)
    assert.equal(lic[0].full_address, '100 Old St, Sacramento, CA 95814')
  })
})

test('same-effective_date licenses break ties by id, deterministically across repeated queries', async () => {
  await withDb(async (db) => {
    const LOAD_ADDR = '00000000-0000-4000-8000-0000000000c2'
    const idLower = '00000000-0000-4000-8000-0000000000a1'
    const idHigher = '00000000-0000-4000-8000-0000000000a2'
    await seedLoad(db, LOAD_ADDR)
    await db.query(`
      insert into asc_licenses_raw (
        id, load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name,
        address_raw, zip_code, county_name, effective_date
      ) values
        ('${idHigher}', '${LOAD_ADDR}', 2026, 'TX', '1180302-CG', 'Certified General', 'Active',
          'Omar', 'Lee', 'Diaz', 'TX', 'Dallas',
          'B Street', '75201', 'Dallas', '2022-01-01'),
        ('${idLower}', '${LOAD_ADDR}', 2026, 'TX', '1180302-CR', 'Certified Residential', 'Active',
          'Omar', 'Lee', 'Diaz', 'TX', 'Waco',
          'A Street', '76701', 'McLennan', '2022-01-01')
    `)
    await db.query('select public.refresh_appraisers()')
    const q = `
      select street_address, city, zip_code, county
      from appraisers where match_key = 'omar|diaz||||'
    `
    const first = await db.query(q)
    const second = await db.query(q)
    assert.equal(first.rows.length, 1)
    assert.deepEqual(first.rows[0], second.rows[0], 'result must be stable across repeated queries')
    assert.equal(first.rows[0].street_address, 'A Street', 'equal effective_date: smaller id wins the tie')
    assert.equal(first.rows[0].city, 'Waco')
    assert.equal(first.rows[0].zip_code, '76701')
    assert.equal(first.rows[0].county, 'McLennan')
  })
})

test('a license with a NULL street still yields a row; address columns are NULL, not an error', async () => {
  await withDb(async (db) => {
    const LOAD_ADDR = '00000000-0000-4000-8000-0000000000c3'
    await seedLoad(db, LOAD_ADDR)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name,
        address_raw, zip_code, county_name, effective_date
      ) values
        ('${LOAD_ADDR}', 2026, 'OR', '1', 'Certified General', 'Active',
          'Talia', 'Wren', 'Osei', 'OR', 'Salem',
          null, '97301', 'Marion', '2021-05-01')
    `)
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`
      select street_address, city, state, zip_code, county, full_address
      from appraisers where match_key = 'talia|osei||||'
    `)
    assert.equal(rows.length, 1, 'the appraiser must not be dropped because street is NULL')
    assert.equal(rows[0].street_address, null)
    assert.equal(rows[0].city, 'Salem')
    assert.equal(rows[0].zip_code, '97301')
    assert.equal(rows[0].full_address, 'Salem, OR 97301', 'no leading comma when street is missing')
  })
})

test('adding address does not change clustering: a national appraiser still stays one cluster', async () => {
  await withDb(async (db) => {
    const LOAD_ADDR = '00000000-0000-4000-8000-0000000000c4'
    const states = ['TX', 'CA', 'FL', 'NY', 'OH', 'GA', 'NC', 'MI', 'WA', 'AZ']
    await seedLoad(db, LOAD_ADDR)
    const values = states
      .map(
        (s, i) => `
        ('${LOAD_ADDR}', 2026, '${s}', '${i + 1}', 'Certified General', 'Active',
          'Marguerite', 'Lee', 'Fontaine', 'UT', 'Provo',
          '${i} Center St', '8460${i % 10}', 'Utah', '${2015 + i}-01-01')`,
      )
      .join(',')
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name,
        address_raw, zip_code, county_name, effective_date
      ) values ${values}
    `)
    const { rows: licRows } = await db.query(`select distinct match_key from appraiser_licenses`)
    assert.equal(licRows.length, 1, 'address (street/zip/county) must never enter the identity key')
    assert.equal(licRows[0].match_key, 'marguerite|fontaine||||')

    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`select street_address, zip_code, license_count from appraisers`)
    assert.equal(rows.length, 1, 'still one cluster across 10 licensing states')
    assert.equal(Number(rows[0].license_count), 10)
    assert.equal(rows[0].street_address, '9 Center St', 'the most recent (2024) license address wins')
    assert.equal(rows[0].zip_code, '84609')
  })
})

// --- Part 2: normalize_name / appraiser_middle_token bug fixes ------------

test('normalize_name trims trailing punctuation left over after suffix removal (ADAMSON, IV)', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        normalize_name('ADAMSON, IV') as adamson_iv,
        normalize_name('Adamson')     as adamson,
        normalize_name('Baldwin, IV') as baldwin_iv,
        normalize_name('Baldwin')     as baldwin
    `)
    assert.equal(rows[0].adamson_iv, 'Adamson', 'no trailing comma left behind')
    assert.equal(rows[0].adamson_iv, rows[0].adamson, 'same surname, so the family clusters together')
    assert.equal(rows[0].baldwin_iv, rows[0].baldwin)
  })
})

test('Adamson and Adamson, IV licenses cluster into the same match_key', async () => {
  await withDb(async (db) => {
    const LOAD_ADDR = '00000000-0000-4000-8000-0000000000c5'
    await seedLoad(db, LOAD_ADDR)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name
      ) values
        ('${LOAD_ADDR}', 2026, 'VA', '1', 'Certified General', 'Active',
          'Harold', null, normalize_name('Adamson'), 'VA', 'Richmond'),
        ('${LOAD_ADDR}', 2026, 'MD', '2', 'Certified General', 'Active',
          'Harold', null, normalize_name('ADAMSON, IV'), 'VA', 'Richmond')
    `)
    const { rows } = await db.query(`select distinct match_key from appraiser_licenses`)
    assert.equal(rows.length, 1, 'the trailing comma must not split the family')
    assert.equal(rows[0].match_key, 'harold|adamson||||')
  })
})

test('appraiser_middle_token strips parenthetical/quoted nicknames instead of leaking punctuation', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        appraiser_middle_token('Connley (Pete)', null)   as pete,
        appraiser_middle_token('Andrew', '(James)')       as james,
        appraiser_middle_token('Andrew', '"Jim"')         as jim,
        appraiser_middle_token('Andrew', '(Sam)')         as sam,
        appraiser_middle_token('Andrew', '-')             as bare_dash,
        appraiser_middle_token('Andrew Dudley', null)     as unaffected
    `)
    for (const key of ['pete', 'james', 'jim', 'sam', 'bare_dash']) {
      assert.equal(
        rows[0][key], null,
        `${key} must not surface as a middle token starting with a non-letter`,
      )
    }
    assert.equal(rows[0].unaffected, 'dudley', 'ordinary middle tokens are untouched')
  })
})

test("O'Brien and Smith-Jones normalize exactly as they did before the trailing-punctuation fix", async () => {
  await withDb(async (db) => {
    // Captured against the pre-fix normalize_name (this migration's baseline)
    // before making the ADAMSON-IV change, to prove the fix left them alone.
    const { rows } = await db.query(`
      select normalize_name('O''Brien') as obrien, normalize_name('Smith-Jones') as smithjones
    `)
    assert.equal(rows[0].obrien, 'Obrien')
    assert.equal(rows[0].smithjones, 'Smith-Jones')
  })
})

test('normalize_name no longer strips MAI, so Vietnamese names survive intact', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        normalize_name('NIKI DUYEN MAI') as niki_duyen_mai,
        normalize_name('Mai')            as bare_mai
    `)
    assert.equal(
      rows[0].niki_duyen_mai, 'Niki Duyen Mai',
      'MAI is a real Vietnamese name fragment here, not the Appraisal Institute designation',
    )
    assert.equal(rows[0].bare_mai, 'Mai', 'a bare Vietnamese surname must survive untouched')
  })
})

test('normalize_name suffix-stripping for Jr/Sr/III is unchanged by the MAI fix', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        normalize_name('DR. JAMES JR.') as dr_james_jr,
        normalize_name('James')         as james,
        normalize_name('Smith Sr')      as smith_sr,
        normalize_name('Smith Jr')      as smith_jr,
        normalize_name('ADAMSON III')   as adamson_iii
    `)
    assert.equal(rows[0].dr_james_jr, rows[0].james, "schema.test.mjs's DR JAMES JR case must still hold")
    assert.equal(rows[0].smith_sr, 'Smith')
    assert.equal(rows[0].smith_jr, 'Smith')
    assert.equal(rows[0].adamson_iii, 'Adamson')
  })
})

test('normalize_name has no collateral damage from the MAI fix (captured before/after)', async () => {
  await withDb(async (db) => {
    // Values captured against the fixed normalize_name; none of these inputs
    // contain "MAI", so removing MAI from the strip alternation cannot change
    // them, and they match the values captured before the fix as well.
    const { rows } = await db.query(`
      select
        normalize_name('O''Brien')       as obrien,
        normalize_name('Smith-Jones')    as smithjones,
        normalize_name('ADAMSON, IV')    as adamson_iv,
        normalize_name('Connley (Pete)') as connley_pete
    `)
    assert.equal(rows[0].obrien, 'Obrien')
    assert.equal(rows[0].smithjones, 'Smith-Jones')
    assert.equal(rows[0].adamson_iv, 'Adamson')
    assert.equal(rows[0].connley_pete, 'Connley (Pete')
  })
})

// --- Part 3: format_us_address / full_address ------------------------------

test('format_us_address composes a standard mailing address, NULL/blank-safe', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        format_us_address('1206 S 175 E', 'Nephi', 'UT', '84648')  as all_present,
        format_us_address(null, 'Sandy', 'UT', '84094')            as street_null,
        format_us_address('350 W CLOVER LN', null, 'UT', '84780')  as city_null,
        format_us_address('12 Main St', 'Austin', 'TX', null)      as zip_null,
        format_us_address('12 Main St', 'Austin', null, null)      as state_and_zip_null,
        format_us_address(null, null, null, null)                  as all_null,
        format_us_address('   ', '  ', null, '')                   as all_blank
    `)
    assert.equal(rows[0].all_present, '1206 S 175 E, Nephi, UT 84648')
    assert.equal(rows[0].street_null, 'Sandy, UT 84094')
    assert.equal(rows[0].city_null, '350 W CLOVER LN, UT 84780')
    assert.equal(rows[0].zip_null, '12 Main St, Austin, TX')
    assert.equal(rows[0].state_and_zip_null, '12 Main St, Austin')
    assert.equal(rows[0].all_null, null)
    assert.equal(rows[0].all_blank, null, 'all-whitespace input must be NULL, not an empty string')
  })
})

test('appraisers.full_address always agrees with the street/city/state/zip columns beside it', async () => {
  await withDb(async (db) => {
    const LOAD_ADDR = '00000000-0000-4000-8000-0000000000c6'
    await seedLoad(db, LOAD_ADDR)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name,
        address_raw, zip_code, county_name, effective_date
      ) values
        ('${LOAD_ADDR}', 2026, 'UT', '1', 'Certified General', 'Active',
          'Nephi', 'Wren', 'Okafor', 'UT', 'Nephi',
          '1206 S 175 E', '84648', 'Juab', '2022-03-01')
    `)
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`
      select street_address, city, state, zip_code, full_address,
             format_us_address(street_address, city, state, zip_code) as expected
      from appraisers where match_key = 'nephi|okafor||||'
    `)
    assert.equal(rows.length, 1)
    assert.equal(
      rows[0].full_address, rows[0].expected,
      'full_address must be built from the same most-recent license as the columns beside it, never a mix',
    )
    assert.equal(rows[0].full_address, '1206 S 175 E, Nephi, UT 84648')
  })
})

// --- Part 4: generational-suffix component in the identity key ------------
//
// Threshold is deliberately >= 1, not > 1 (unlike middle_sig/home_state_sig):
// the classic generational pattern is a father recorded with NO suffix and a
// son recorded as "Jr" -- exactly one distinct non-null suffix in the group.
// Requiring two distinct values would merge that pair. Chase's rule: better
// to end up with duplicate people than to merge two people who are not the
// same.

test('normalize_suffix recognises only generational markers, folding lookalikes and stripping punctuation', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        normalize_suffix('JR')   as jr,
        normalize_suffix('JR.')  as jr_dot,
        normalize_suffix('Jr')   as jr_mixed,
        normalize_suffix('111')  as digits,
        normalize_suffix('lll')  as letters,
        normalize_suffix('MAI')  as mai,
        normalize_suffix('MRS')  as mrs,
        normalize_suffix('')     as blank,
        normalize_suffix(null)   as missing
    `)
    assert.equal(rows[0].jr, 'JR')
    assert.equal(rows[0].jr_dot, 'JR', 'trailing punctuation is stripped')
    assert.equal(rows[0].jr_mixed, 'JR', 'case-insensitive')
    assert.equal(rows[0].digits, 'III', 'digit "1" is a lookalike for roman numeral "I"')
    assert.equal(rows[0].letters, 'III', 'lowercase "l" is a lookalike for roman numeral "I"')
    assert.equal(rows[0].mai, null, 'MAI is a professional designation, not a generational suffix')
    assert.equal(rows[0].mrs, null, 'MRS is a courtesy title, not a generational suffix')
    assert.equal(rows[0].blank, null)
    assert.equal(rows[0].missing, null)
  })
})

test('a father and son sharing a name, city, and middle initial split on generational suffix (IV vs V)', async () => {
  await withDb(async (db) => {
    // This is the bug being fixed: fred|beall IV and V, both Myrtle Beach SC,
    // shared a middle initial and home state -- nothing but the suffix could
    // separate them, and the old key ignored it entirely.
    await seed(db, [
      { lic: 'SC', first: 'Fred', middle: 'Allen', last: 'Beall', suffix: 'IV', state: 'SC', city: 'Myrtle Beach' },
      { lic: 'SC', first: 'Fred', middle: 'Allen', last: 'Beall', suffix: 'V',  state: 'SC', city: 'Myrtle Beach' },
    ])
    const { rows } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`
    )
    assert.equal(rows.length, 2, 'IV and V are two different people, not one merged cluster')
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['fred|beall|||IV|', 'fred|beall|||V|'],
    )
  })
})

test('JR and JR. are the same suffix formatted two ways and stay one cluster', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Ralph', middle: 'Dean', last: 'Debee', suffix: 'JR',  state: 'TX', city: 'Houston' },
      { lic: 'FL', first: 'Ralph', middle: 'Dean', last: 'Debee', suffix: 'JR.', state: 'TX', city: 'Houston' },
    ])
    const { rows } = await db.query(`select distinct match_key from appraiser_licenses`)
    assert.equal(rows.length, 1, 'JR and JR. normalize to the same token, so they must not split')
    assert.equal(rows[0].match_key, 'ralph|debee|||JR|')
  })
})

test('a suffix on one license and a blank on another is NOT assumed to be the same person', async () => {
  await withDb(async (db) => {
    // JR + JR is the same man; JR + blank is genuinely ambiguous (could be
    // the same man recorded inconsistently, or a father/son pair like
    // ronald|owens). Splitting is recoverable via Stage 2; merging is not.
    await seed(db, [
      { lic: 'TX', first: 'Ronald', middle: 'Wade', last: 'Owens', suffix: 'JR',  state: 'TX', city: 'Dallas' },
      { lic: 'PA', first: 'Ronald', middle: 'Wade', last: 'Owens', suffix: null, state: 'TX', city: 'Dallas' },
    ])
    const { rows } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`
    )
    assert.equal(rows.length, 2, 'an unsuffixed license is not assumed to belong to the suffixed person')
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['ronald|owens|||?|', 'ronald|owens|||JR|'],
    )
  })
})

test('a name group with no suffix anywhere is unaffected: suffix_sig stays empty', async () => {
  await withDb(async (db) => {
    // The guard proving we did not just split the whole registry: the
    // overwhelming majority of groups carry no suffix at all.
    await seed(db, [
      { lic: 'TX', first: 'Nadia', middle: 'Kate', last: 'Ferro', state: 'TX', city: 'El Paso' },
      { lic: 'NM', first: 'Nadia', middle: 'Kate', last: 'Ferro', state: 'TX', city: 'El Paso' },
    ])
    const { rows } = await db.query(`select distinct match_key from appraiser_licenses`)
    assert.equal(rows.length, 1, 'no suffix anywhere in the group: nothing to split on')
    assert.equal(rows[0].match_key, 'nadia|ferro||||')
  })
})

test('a three-way suffix group (IV, V, blank) yields three clusters, one the ? bucket', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'AL', first: 'Edmond', middle: 'Cole', last: 'Eslava', suffix: 'IV',  state: 'AL', city: 'Daphne' },
      { lic: 'AL', first: 'Edmond', middle: 'Cole', last: 'Eslava', suffix: 'V',   state: 'AL', city: 'Daphne' },
      { lic: 'AL', first: 'Edmond', middle: 'Cole', last: 'Eslava', suffix: null, state: 'AL', city: 'Daphne' },
    ])
    const { rows } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`
    )
    assert.equal(rows.length, 3)
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['edmond|eslava|||?|', 'edmond|eslava|||IV|', 'edmond|eslava|||V|'],
    )
  })
})

test('canary: the national appraiser (51 licenses across 51 licensing states) remains one cluster', async () => {
  await withDb(async (db) => {
    const states = [
      'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
      'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
      'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
      'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
      'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
    ]
    assert.equal(states.length, 51)
    await seed(
      db,
      states.map((s) => ({
        lic: s, first: 'Gerald', middle: 'Lee', last: 'Rasmussen', state: 'UT', city: 'Provo',
      })),
    )
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(
      `select match_key, license_count::int, state_count::int
         from appraisers
        where match_key = 'gerald|rasmussen||||'`,
    )
    assert.deepEqual(
      rows,
      [{ match_key: 'gerald|rasmussen||||', license_count: 51, state_count: 51 }],
      'the immutable canary must survive the complete Stage-2 and final projection as one person',
    )
  })
})

// --- Part 3: two-level identity -- state identities, then cross-state ------

const LOAD_L1 = '00000000-0000-4000-8000-0000000000d1'

// Raw inserts, because these fixtures need control over the licence number
// (the whole point of Level 1) rather than the positional one seed() assigns.
async function seedRaw(db, rows, loadId = LOAD_L1) {
  await seedLoad(db, loadId)
  const values = rows
    .map(
      (r) => `(
        '${loadId}', 2026, '${r.lic}', '${r.number}', '${r.cert ?? 'Certified General'}', 'Active',
        '${r.first}', ${r.middle == null ? 'null' : `'${r.middle}'`}, '${r.last}',
        ${r.suffix == null ? 'null' : `'${r.suffix}'`},
        ${r.state == null ? 'null' : `'${r.state}'`},
        ${r.city == null ? 'null' : `'${r.city}'`},
        ${r.street == null ? 'null' : `'${r.street}'`},
        ${r.zip == null ? 'null' : `'${r.zip}'`},
        ${r.county == null ? 'null' : `'${r.county}'`},
        ${r.effective == null ? 'null' : `'${r.effective}'`})`,
    )
    .join(',')
  await db.query(`
    insert into asc_licenses_raw (
      load_id, year, licensing_state, license_number, certification_type, status,
      first_name, middle_name, last_name, suffix_raw, address_state, city_name,
      address_raw, zip_code, county_name, effective_date
    ) values ${values}
  `)
}

test('a dual certification (AL027598 / AR027598) collapses to ONE state identity', async () => {
  await withDb(async (db) => {
    await seedRaw(db, [
      { lic: 'CA', number: 'AL027598', cert: 'Licensed', first: 'Akira', last: 'Sim', state: 'CA', city: 'Fresno' },
      { lic: 'CA', number: 'AR027598', cert: 'Certified Residential', first: 'Akira', last: 'Sim', state: 'CA', city: 'Fresno' },
    ])
    const { rows } = await db.query(`
      select licensing_state, license_key, license_count, license_numbers, same_state_split, match_key
      from appraiser_state_identities where surname = 'sim'
    `)
    assert.equal(rows.length, 1, 'one numeric core is one person holding two certificates')
    assert.equal(rows[0].license_key, '027598')
    assert.equal(Number(rows[0].license_count), 2)
    assert.deepEqual(rows[0].license_numbers.sort(), ['AL027598', 'AR027598'])
    assert.equal(rows[0].same_state_split, false, 'a dual certificate is never a residual split')
    assert.equal(rows[0].match_key, 'akira|sim||||')
  })
})

test('a dual certification (1350908-CR / 1350908-LR) collapses to ONE state identity', async () => {
  await withDb(async (db) => {
    await seedRaw(db, [
      { lic: 'TX', number: '1350908-CR', cert: 'Certified Residential', first: 'Ahmet', middle: 'Seckin', last: 'Berispek', state: 'TX', city: 'Austin' },
      { lic: 'TX', number: '1350908-LR', cert: 'Licensed', first: 'Ahmet', middle: 'S', last: 'Berispek', state: 'TX', city: 'Austin' },
    ])
    const { rows } = await db.query(`
      select license_key, license_count, middle_token, match_key
      from appraiser_state_identities where surname = 'berispek'
    `)
    assert.equal(rows.length, 1, 'the certificate suffix is not part of the identity')
    assert.equal(rows[0].license_key, '1350908')
    assert.equal(Number(rows[0].license_count), 2)
    assert.equal(rows[0].middle_token, 'seckin', 'the fuller middle token wins over the initial')
    assert.equal(rows[0].match_key, 'ahmet|berispek||||')
  })
})

test('a numeric core shared by two DIFFERENT names in one state stays two identities', async () => {
  await withDb(async (db) => {
    // Alabama runs a separate number sequence per certificate class, so R00012
    // is Bruce Allison and G00012 is Jack Fillingham. Folding on the numeric
    // core alone would merge two strangers -- the one error this project
    // treats as unrecoverable.
    await seedRaw(db, [
      { lic: 'AL', number: 'R00012', cert: 'Certified Residential', first: 'Bruce', last: 'Allison', state: 'AL', city: 'Mobile' },
      { lic: 'AL', number: 'G00012', cert: 'Certified General', first: 'Jack', last: 'Fillingham', state: 'AL', city: 'Mobile' },
    ])
    const { rows } = await db.query(`
      select surname, license_key, license_count from appraiser_state_identities order by surname
    `)
    assert.equal(rows.length, 2, 'the name is part of the state-identity grain, and must stay so')
    assert.deepEqual(rows.map((r) => r.surname), ['allison', 'fillingham'])
    assert.ok(rows.every((r) => Number(r.license_count) === 1))
  })
})

test('two same-state identities with unrelated cores never share a cluster, whatever else matches', async () => {
  await withDb(async (db) => {
    // Identical name, middle, suffix, home state, city and street. Nothing but
    // the licence number distinguishes them -- and the licence number is
    // enough: one Oklahoma board does not issue one person two unrelated
    // numbers, so this is the residual maximal split.
    await seedRaw(db, [
      { lic: 'OK', number: '13870', first: 'Dale', middle: 'Hollis', last: 'Prine', suffix: 'JR', state: 'OK', city: 'Tulsa', street: '4 Elm St', zip: '74103', county: 'Tulsa', effective: '2019-01-01' },
      { lic: 'OK', number: '24991', first: 'Dale', middle: 'Hollis', last: 'Prine', suffix: 'JR', state: 'OK', city: 'Tulsa', street: '4 Elm St', zip: '74103', county: 'Tulsa', effective: '2019-01-01' },
    ])
    const { rows } = await db.query(`
      select match_key, base_key, same_state_split, city_sig
      from appraiser_state_identities order by match_key
    `)
    assert.equal(rows.length, 2)
    assert.ok(rows.every((r) => r.same_state_split), 'both are marked as a residual split')
    assert.equal(rows[0].base_key, rows[1].base_key, 'they agreed on every signature there was')
    assert.equal(rows[0].city_sig, 'tulsa', 'step 2 fired and had nothing to say -- lowercased, matching surname normalization')
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['dale|prine|||JR|tulsa#OK:13870', 'dale|prine|||JR|tulsa#OK:24991'],
      'the split key carries the state identity that produced it',
    )

    await db.query('select public.refresh_appraisers()')
    const { rows: clusters } = await db.query(
      `select match_key, same_state_split, identity_confidence from appraisers order by match_key`)
    assert.equal(clusters.length, 2, 'two clusters, never one')
    assert.ok(clusters.every((c) => c.same_state_split), 'the split is marked on appraisers too')
    assert.ok(clusters.every((c) => c.identity_confidence === 'low'),
      'no evidence remained, so the cluster must not claim high confidence')
  })
})

test('a same-state conflict that DOES differ on city is separated by city_sig, not by the maximal split', async () => {
  await withDb(async (db) => {
    await seedRaw(db, [
      { lic: 'CA', number: 'AR028005', cert: 'Certified Residential', first: 'Abdul', last: 'Akhundzadah', state: 'CA', city: 'Moorpark' },
      { lic: 'CA', number: 'AR034241', cert: 'Certified Residential', first: 'Abdul', last: 'Akhundzadah', state: 'CA', city: 'Simi Valley' },
    ])
    const { rows } = await db.query(`
      select match_key, same_state_split from appraiser_state_identities order by match_key
    `)
    assert.equal(rows.length, 2)
    assert.ok(rows.every((r) => r.same_state_split === false),
      'step 2 resolved it, so step 3 must not fire')
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['abdul|akhundzadah||||moorpark', 'abdul|akhundzadah||||simi valley'],
    )
  })
})

test('a city casing/spacing variant is normalized, so it cannot fake a step-2 resolution and wrongly skip step 3', async () => {
  await withDb(async (db) => {
    // Same fixture as the maximal-split test above (two unrelated OK licence
    // numbers, nothing else distinguishing them), except the city is spelled
    // two different ways for the SAME city. Before normalizing, city_sig
    // would see 'Tulsa' and '  TULSA ' as different cities, wrongly resolve
    // the conflict at step 2, and produce two ordinary clusters -- a false
    // split, unmarked and unaskable, forever. Normalized, both sides collapse
    // to the same city_sig, step 2 correctly has nothing to say, and step 3
    // still fires -- exactly the "same city, no evidence" case it exists for.
    await seedRaw(db, [
      { lic: 'OK', number: '13870', first: 'Dale', middle: 'Hollis', last: 'Prine', suffix: 'JR', state: 'OK', city: 'Tulsa', street: '4 Elm St', zip: '74103', county: 'Tulsa', effective: '2019-01-01' },
      { lic: 'OK', number: '24991', first: 'Dale', middle: 'Hollis', last: 'Prine', suffix: 'JR', state: 'OK', city: '  TULSA ', street: '4 Elm St', zip: '74103', county: 'Tulsa', effective: '2019-01-01' },
    ])
    const { rows } = await db.query(`
      select match_key, base_key, same_state_split, city_sig
      from appraiser_state_identities order by match_key
    `)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].city_sig, rows[1].city_sig, 'a casing/spacing variant must normalize to the same city_sig')
    assert.equal(rows[0].city_sig, 'tulsa')
    assert.equal(rows[0].base_key, rows[1].base_key, 'they still agree on every signature there is')
    assert.ok(rows.every((r) => r.same_state_split), 'no real evidence, so step 3 still fires, exactly as with matching casing')
  })
})

test('city_sig stays disarmed for a name group with no same-state conflict, so the canary survives its own moving address', async () => {
  await withDb(async (db) => {
    // The real Gerald Rasmussen's 51 licences carry Winsted (home), Stamford
    // (his office) and a blank. A city signature armed by mere name-group
    // disagreement would shatter him; armed only by an unresolved same-state
    // conflict, it stays out of his way.
    const states = [
      'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
      'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
      'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
      'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
      'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
    ]
    assert.equal(states.length, 51)
    await seedRaw(
      db,
      states.map((s, i) => {
        // Winsted at home, Stamford at the office, one licence with no city at
        // all. His own CT licence -- the home anchor -- carries the home one.
        const office = s !== 'CT' && i % 3 === 0
        return {
          lic: s,
          number: `${1000 + i}`,
          first: 'Gerald', middle: 'Lee', last: 'Rasmussen',
          state: 'CT',
          city: i === 0 ? null : office ? 'Stamford' : 'Winsted',
          street: i === 0 ? null : office ? '400 Atlantic St' : '535 Wheelers Pt',
          zip: office ? '06901' : '06098',
          effective: `${1990 + i}-01-01`,
        }
      }),
    )
    const { rows } = await db.query(
      `select distinct match_key, city_sig from appraiser_state_identities`)
    assert.equal(rows.length, 1, 'CANARY: 51 licences, 51 licensing states, still ONE cluster')
    assert.equal(rows[0].city_sig, '', 'city_sig is a residual disambiguator, not a global one')
    assert.equal(rows[0].match_key, 'gerald|rasmussen||||')

    await db.query('select public.refresh_appraisers()')
    const { rows: one } = await db.query(
      `select license_count, state_count, state_identity_count, city from appraisers`)
    assert.equal(one.length, 1)
    assert.equal(Number(one[0].license_count), 51)
    assert.equal(Number(one[0].state_count), 51)
    assert.equal(Number(one[0].state_identity_count), 51)
    assert.equal(one[0].city, 'Winsted', 'the CT licence is the home anchor, not the newest one')
  })
})

test('the home anchor is the licence whose address state is its OWN licensing state', async () => {
  await withDb(async (db) => {
    await seedRaw(db, [
      { lic: 'TX', number: '5001', first: 'Rosa', middle: 'Kay', last: 'Vance', state: 'TX',
        city: 'Austin', street: '1 Home St', zip: '78701', county: 'Travis', effective: '2015-01-01' },
      { lic: 'NV', number: '6002', first: 'Rosa', middle: 'Kay', last: 'Vance', state: 'TX',
        city: 'Dallas', street: '2 Office Ave', zip: '75201', county: 'Dallas', effective: '2023-01-01' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`
      select street_address, city, state, zip_code, county, full_address, license_count
      from appraisers where match_key = 'rosa|vance||||'
    `)
    assert.equal(rows.length, 1, 'two licensing states, one person')
    assert.equal(Number(rows[0].license_count), 2)
    assert.equal(rows[0].street_address, '1 Home St',
      'the older TX licence wins because TX is where she lives')
    assert.equal(rows[0].city, 'Austin')
    assert.equal(rows[0].zip_code, '78701')
    assert.equal(rows[0].county, 'Travis')
    assert.equal(rows[0].full_address, '1 Home St, Austin, TX 78701',
      'every component comes from the same anchor licence')
  })
})

test('with no licence in the home state, the anchor falls back to the most recent licence', async () => {
  await withDb(async (db) => {
    await seedRaw(db, [
      { lic: 'TX', number: '5001', first: 'Milo', middle: 'Kay', last: 'Frank', state: 'UT',
        city: 'Provo', street: '1 Old St', zip: '84601', county: 'Utah', effective: '2015-01-01' },
      { lic: 'NV', number: '6002', first: 'Milo', middle: 'Kay', last: 'Frank', state: 'UT',
        city: 'Orem', street: '2 New Ave', zip: '84057', county: 'Utah', effective: '2023-01-01' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`
      select street_address, city, zip_code, full_address
      from appraisers where match_key = 'milo|frank||||'
    `)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].street_address, '2 New Ave', 'no UT licence exists, so most-recent wins')
    assert.equal(rows[0].city, 'Orem')
    assert.equal(rows[0].zip_code, '84057')
    assert.equal(rows[0].full_address, '2 New Ave, Orem, UT 84057')
  })
})

test('a non-numeric licence number still produces a state identity, keyed on the number itself', async () => {
  await withDb(async (db) => {
    await seedRaw(db, [
      { lic: 'GU', number: 'TEMP-PERMIT', first: 'Ines', last: 'Quiroga', state: 'GU', city: 'Hagatna' },
    ])
    const { rows } = await db.query(`
      select license_key, non_numeric_license, license_count, match_key
      from appraiser_state_identities where surname = 'quiroga'
    `)
    assert.equal(rows.length, 1, 'a number with no digits must not lose the row')
    assert.equal(rows[0].license_key, 'TEMP-PERMIT', 'the full number is the fallback key')
    assert.equal(rows[0].non_numeric_license, true, 'and the fallback is visible, not silent')
    assert.equal(Number(rows[0].license_count), 1)
    assert.equal(rows[0].match_key, 'ines|quiroga||||')
  })
})

// --- one definition of "an appraiser" ---------------------------------------
//
// asc_states / asc_cities / asc_companies used to count with
// appraiser_match_key(first,last) -- lower(first)|lower(last) and nothing else
// -- while `appraisers` counted clusters. Two definitions in one schema, and
// they disagreed: on the 2026 file asc_states reported fewer appraisers for
// Texas than the clustering did, because every same-named Texan collapsed into
// one row. The rollups now read appraiser_license_clusters.cluster_key.

test('rollups keep active raw licenses that cannot form an identity, while excluding inactive rows', async () => {
  await withDb(async (db) => {
    await seedLoad(db, LOAD_L1)
    await db.query(`
      insert into us_zip_data (zip, city, state_id, zcta, population)
      values ('78701', 'Austin', 'TX', true, 1000)
    `)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, last_name, company_name, address_state, city_name
      ) values
        ('${LOAD_L1}', 2026, 'TX', 'RAW-1', 'Certified General', 'Active',
          null, 'Missing', 'Rollup Co', 'TX', 'Austin'),
        ('${LOAD_L1}', 2026, 'TX', 'RAW-2', 'Certified Residential', 'Active',
          'Avery', 'Present', 'Rollup Co', 'TX', 'Austin'),
        ('${LOAD_L1}', 2026, 'TX', 'RAW-3', 'Licensed', 'Inactive',
          'Inactive', 'Person', 'Rollup Co', 'TX', 'Austin')
    `)
    await db.query('select public.refresh_appraisers()')

    const state = await db.query(`
      select total_licenses::int, total_appraisers::int,
        certified_general_licenses::int, certified_residential_licenses::int,
        licensed_licenses::int, certified_general_appraisers::int,
        certified_residential_appraisers::int, licensed_appraisers::int
      from asc_states where year = 2026 and state_id = 'TX'
    `)
    assert.deepEqual(state.rows, [{
      total_licenses: 2,
      total_appraisers: 1,
      certified_general_licenses: 1,
      certified_residential_licenses: 1,
      licensed_licenses: 0,
      certified_general_appraisers: 0,
      certified_residential_appraisers: 1,
      licensed_appraisers: 0,
    }])

    const city = await db.query(`
      select total_licenses::int, total_appraisers::int, total_population::int,
        certified_general_licenses::int, certified_residential_licenses::int,
        licensed_licenses::int
      from asc_cities where year = 2026 and state_id = 'TX' and city_name = 'Austin'
    `)
    assert.deepEqual(city.rows, [{
      total_licenses: 2,
      total_appraisers: 1,
      total_population: 1000,
      certified_general_licenses: 1,
      certified_residential_licenses: 1,
      licensed_licenses: 0,
    }])

    const company = await db.query(`
      select appraiser_count::int, state_count::int,
        certified_general_count::int, certified_residential_count::int, licensed_count::int
      from asc_companies where year = 2026 and company_name = 'Rollup Co'
    `)
    assert.deepEqual(company.rows, [{
      appraiser_count: 1,
      state_count: 1,
      certified_general_count: 1,
      certified_residential_count: 1,
      licensed_count: 0,
    }])
  })
})

test('a trusted same-state upgrade merge changes rollup people but not raw license totals', async () => {
  await withDb(async (db) => {
    await seedRaw(db, [
      { lic: 'TX', number: 'CG-1001', cert: 'Certified General', first: 'Morgan', last: 'Vale', state: 'TX', city: 'Austin' },
      { lic: 'TX', number: 'CR-2002', cert: 'Certified Residential', first: 'Morgan', last: 'Vale', state: 'TX', city: 'Austin' },
    ])
    await db.query(`update asc_licenses_raw set company_name = 'Upgrade Co'`)
    await db.query(`
      insert into us_zip_data (zip, city, state_id, zcta, population)
      values ('78701', 'Austin', 'TX', true, 1000)
    `)
    await db.query('select public.refresh_appraisers()')

    async function rollupCounts() {
      const state = (await db.query(`
        select total_licenses::int licenses, total_appraisers::int people
        from asc_states where year = 2026 and state_id = 'TX'
      `)).rows[0]
      const city = (await db.query(`
        select total_licenses::int licenses, total_appraisers::int people
        from asc_cities where year = 2026 and state_id = 'TX' and city_name = 'Austin'
      `)).rows[0]
      const company = (await db.query(`
        select (certified_general_count + certified_residential_count + licensed_count)::int licenses,
          appraiser_count::int people, state_count::int states
        from asc_companies where year = 2026 and company_name = 'Upgrade Co'
      `)).rows[0]
      return { state, city, company }
    }

    assert.deepEqual(await rollupCounts(), {
      state: { licenses: 2, people: 2 },
      city: { licenses: 2, people: 2 },
      company: { licenses: 2, people: 2, states: 1 },
    })

    const keys = await stageOneKeys(db)
    assert.equal(keys.length, 2)
    await decide(db, {
      a: keys[0], b: keys[1], verdict: 'same', confidence: 0.95, loadId: LOAD_L1,
    })
    await db.query('select public.refresh_appraisers()')

    assert.deepEqual(await rollupCounts(), {
      state: { licenses: 2, people: 1 },
      city: { licenses: 2, people: 1 },
      company: { licenses: 2, people: 1, states: 1 },
    })
  })
})

test('rollups never attach stale clustered people to a replacement raw load', async () => {
  await withDb(async (db) => {
    const replacementLoad = '00000000-0000-4000-8000-0000000000d2'
    await seedRaw(db, [
      { lic: 'TX', number: 'OLD-1001', first: 'Old', last: 'Person', state: 'TX', city: 'Austin' },
    ])
    await db.query(`update asc_licenses_raw set company_name = 'Reload Co'`)
    await db.query(`
      insert into us_zip_data (zip, city, state_id, zcta, population)
      values ('78701', 'Austin', 'TX', true, 1000)
    `)
    await db.query('select public.refresh_appraisers()')

    await db.query(`delete from asc_licenses_raw where load_id = $1`, [LOAD_L1])
    await db.query(`delete from dataset_load where id = $1`, [LOAD_L1])
    await seedRaw(db, [
      { lic: 'TX', number: 'NEW-2001', first: 'New', last: 'One', state: 'TX', city: 'Austin' },
      { lic: 'TX', number: 'NEW-2002', first: 'Fresh', last: 'Two', state: 'TX', city: 'Austin' },
    ], replacementLoad)
    await db.query(`update asc_licenses_raw set company_name = 'Reload Co'`)

    async function rollupCounts() {
      const state = (await db.query(`
        select total_licenses::int licenses, total_appraisers::int people
        from asc_states where year = 2026 and state_id = 'TX'
      `)).rows[0]
      const city = (await db.query(`
        select total_licenses::int licenses, total_appraisers::int people
        from asc_cities where year = 2026 and state_id = 'TX' and city_name = 'Austin'
      `)).rows[0]
      const company = (await db.query(`
        select certified_general_count::int licenses, appraiser_count::int people
        from asc_companies where year = 2026 and company_name = 'Reload Co'
      `)).rows[0]
      return { state, city, company }
    }

    assert.deepEqual(await rollupCounts(), {
      state: { licenses: 2, people: 0 },
      city: { licenses: 2, people: 0 },
      company: { licenses: 2, people: 0 },
    }, 'new raw totals must not join to the previous load materialized snapshot')

    await db.query('select public.refresh_appraisers()')
    assert.deepEqual(await rollupCounts(), {
      state: { licenses: 2, people: 2 },
      city: { licenses: 2, people: 2 },
      company: { licenses: 2, people: 2 },
    })
  })
})

test('asc_states counts distinct people, not distinct name strings', async () => {
  await withDb(async (db) => {
    // Four Texans who share a name. The old exact-name key saw ONE appraiser.
    await seed(db, [
      { lic: 'TX', first: 'John', middle: 'William', last: 'Smith', state: 'TX', city: 'Austin' },
      { lic: 'TX', first: 'John', middle: 'Jacob',   last: 'Smith', state: 'TX', city: 'Dallas' },
      { lic: 'TX', first: 'John', middle: 'Bryan',   last: 'Smith', state: 'TX', city: 'Houston' },
      { lic: 'TX', first: 'John', middle: 'Daniel',  last: 'Smith', state: 'TX', city: 'El Paso' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(
      `select total_licenses, total_appraisers from asc_states where state_id = 'TX'`)
    assert.equal(Number(rows[0].total_licenses), 4)
    assert.equal(Number(rows[0].total_appraisers), 4, 'four different people, not one name')
  })
})

test('asc_states agrees with appraisers on how many people a state has', async () => {
  await withDb(async (db) => {
    await seed(db, [
      // One national appraiser: three licences, three states, one person.
      { lic: 'TX', first: 'Gerald', middle: 'Lee', last: 'Rasmussen', state: 'UT', city: 'Provo' },
      { lic: 'CA', first: 'Gerald', middle: 'Lee', last: 'Rasmussen', state: 'UT', city: 'Provo' },
      { lic: 'NY', first: 'Gerald', middle: 'Lee', last: 'Rasmussen', state: 'UT', city: 'Provo' },
      // Plus one Texan who is nobody else.
      { lic: 'TX', first: 'Ada', middle: 'Mae', last: 'Quinn', state: 'TX', city: 'Austin' },
    ])
    await db.query('select public.refresh_appraisers()')

    const { rows: people } = await db.query(`select count(*)::int n from appraisers`)
    assert.equal(people[0].n, 2)

    // The national appraiser is counted once in each state he is licensed in,
    // and is the SAME person in all three -- the property the old key could
    // not express.
    const { rows } = await db.query(
      `select state_id, total_appraisers::int n from asc_states order by state_id`)
    assert.deepEqual(rows, [
      { state_id: 'CA', n: 1 }, { state_id: 'NY', n: 1 }, { state_id: 'TX', n: 2 },
    ])
  })
})

test('asc_companies counts a multi-state person at one firm once', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Gerald', middle: 'Lee', last: 'Rasmussen', state: 'UT', city: 'Provo' },
      { lic: 'CA', first: 'Gerald', middle: 'Lee', last: 'Rasmussen', state: 'UT', city: 'Provo' },
    ])
    await db.query(`update asc_licenses_raw set company_name = 'Rasmussen Appraisal'`)
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(
      `select appraiser_count::int n, certified_general_count::int lic
         from asc_companies where company_name = 'Rasmussen Appraisal'`)
    assert.deepEqual(rows, [{ n: 1, lic: 2 }], 'one person, two licences')
  })
})

// The transitive closure over appraiser_match_decision now lives in exactly
// one place. If the rollups ever stopped seeing it, an AI merge would shrink
// `appraisers` without shrinking asc_states -- the same divergence in a new
// disguise.
test('an AI merge reaches the rollups, not just appraisers', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Robert', middle: null, last: 'Vance', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Bob',    middle: null, last: 'Vance', state: 'TX', city: 'Austin' },
    ])
    await db.query('select public.refresh_appraisers()')
    const before = await db.query(`select total_appraisers::int n from asc_states where state_id='TX'`)
    assert.equal(before.rows[0].n, 1)

    const { rows: keys } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`)
    assert.equal(keys.length, 2, 'bob and robert are two clusters until the model says otherwise')

    // key_a < key_b is a CHECK constraint; the ORDER BY above already sorted them.
    const [ka, kb] = keys.map((r) => r.match_key)
    await decide(db, { a: ka, b: kb, verdict: 'same', confidence: 0.95 })
    await db.query('select public.refresh_appraisers()')

    const { rows: after } = await db.query(`select count(*)::int n from appraisers`)
    assert.equal(after[0].n, 1, 'the merge lands on appraisers')
    const tx = await db.query(`select total_appraisers::int n from asc_states where state_id='TX'`)
    const ok = await db.query(`select total_appraisers::int n from asc_states where state_id='OK'`)
    assert.equal(tx.rows[0].n, 1, 'and on the rollups')
    assert.equal(ok.rows[0].n, 1)
  })
})

// --- cannot-link: a rejected pair is a constraint, not just a bookmark ------
//
// The transitive closure reads only verdict = 'same'. Left alone it will merge
// two clusters the model explicitly REJECTED, whenever some third cluster was
// judged 'same' with each of them separately. Observed on the first hundred
// real pairs: adam|hardej FL <-> MA was rejected at 0.95 ("about 1,182 miles
// apart in non-bordering states") and merged anyway, bridged by a cluster with
// no home address on file -- the one cluster that could not be separated by
// distance, because it has none.

test('a rejected pair is never merged by way of a third cluster', async () => {
  await withDb(async (db) => {
    await seed(db, [
      // Three clusters of one name. A has no home state on file; it is the
      // bridge. B and C are on opposite coasts.
      { lic: 'TX', first: 'Adam', middle: 'Joseph', last: 'Hardej', state: null,  city: null },
      { lic: 'AL', first: 'Adam', middle: 'Joseph', last: 'Hardej', state: 'FL',  city: 'Palm Beach Gardens' },
      { lic: 'ME', first: 'Adam', middle: 'Joseph', last: 'Hardej', state: 'MA',  city: 'Norwell' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows: keys } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`)
    assert.equal(keys.length, 3, 'three clusters before any verdict')
    const [bridge, fl, ma] = keys.map((r) => r.match_key).sort()

    const decidePair = (a, b, verdict) => {
      const [x, y] = [a, b].sort()
      return decide(db, { a: x, b: y, verdict, confidence: 0.95 })
    }
    await decidePair(bridge, fl, 'same')
    await decidePair(bridge, ma, 'same')
    // The model looked at these two directly and said no.
    await decidePair(fl, ma, 'different')
    await db.query('select public.refresh_appraisers()')

    const { rows } = await db.query(`select count(*)::int n from appraisers`)
    assert.equal(
      rows[0].n, 3,
      'the explicit rejection dissolves the component rather than being outvoted',
    )
  })
})

// The guard must not fire on an ordinary rejection between clusters that were
// never joined -- that is the common case and it has to stay cheap and inert.
test('a rejection between unrelated clusters changes nothing', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Adam', middle: 'Joseph', last: 'Hardej', state: 'FL', city: 'Palm Beach Gardens' },
      { lic: 'ME', first: 'Adam', middle: 'Joseph', last: 'Hardej', state: 'MA', city: 'Norwell' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows: keys } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`)
    const [a, b] = keys.map((r) => r.match_key).sort()
    await decide(db, { a, b, verdict: 'different', confidence: 0.95 })
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`select count(*)::int n from appraisers`)
    assert.equal(rows[0].n, 2)
  })
})

// A genuine chain with no rejection in it must still merge end to end --
// the guard must not become a blanket ban on transitivity.
test('an uncontradicted chain still merges transitively', async () => {
  await withDb(async (db) => {
    await seed(db, [
      // Three home states, so Stage 1 arms home_state_sig and produces three
      // distinct clusters -- otherwise they collapse into one before Stage 2
      // ever runs and the test proves nothing.
      { lic: 'TX', first: 'Aaron', middle: null, last: 'Wright', state: 'TX', city: 'Venus' },
      { lic: 'AR', first: 'Aaron', middle: null, last: 'Wright', state: 'OK', city: 'Ardmore' },
      { lic: 'OK', first: 'Aaron', middle: null, last: 'Wright', state: null, city: null },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows: keys } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`)
    const k = keys.map((r) => r.match_key).sort()
    assert.equal(k.length, 3)
    const decidePair = (a, b) => {
      const [x, y] = [a, b].sort()
      return decide(db, { a: x, b: y, verdict: 'same', confidence: 0.95 })
    }
    await decidePair(k[0], k[1])
    await decidePair(k[1], k[2])
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`select count(*)::int n from appraisers`)
    assert.equal(rows[0].n, 1, 'three clusters, two verdicts, one person')
  })
})

async function decidePair(db, a, b, verdict, confidence = 0.95, source = 'ai') {
  const [keyA, keyB] = [a, b].sort()
  await decide(db, { a: keyA, b: keyB, verdict, confidence, source })
}

async function stageOneKeys(db) {
  const { rows } = await db.query(
    `select distinct match_key from appraiser_licenses order by match_key`,
  )
  return rows.map((row) => row.match_key)
}

test('a missing suffix bridge cannot join incompatible JR and SR endpoints', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Nolan', last: 'Reeve', suffix: 'JR', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Nolan', last: 'Reeve', suffix: null, state: 'TX', city: 'Austin' },
      { lic: 'NM', first: 'Nolan', last: 'Reeve', suffix: 'SR', state: 'TX', city: 'Austin' },
    ])
    const keys = await stageOneKeys(db)
    const jr = keys.find((key) => key.includes('|JR|'))
    const missing = keys.find((key) => key.includes('|?|'))
    const sr = keys.find((key) => key.includes('|SR|'))
    assert.ok(jr && missing && sr, 'fixture must create explicit JR, missing, and SR nodes')

    await decidePair(db, jr, missing, 'same')
    await decidePair(db, missing, sr, 'same')
    await db.query('select public.refresh_appraisers()')

    assert.equal(Number((await db.query(`select count(*) n from appraisers`)).rows[0].n), 3)
  })
})

test('a missing middle bridge cannot join incompatible J and R initials', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Nolan', middle: 'James', last: 'Reeve', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Nolan', middle: null, last: 'Reeve', state: 'TX', city: 'Austin' },
      { lic: 'NM', first: 'Nolan', middle: 'Robert', last: 'Reeve', state: 'TX', city: 'Austin' },
    ])
    const keys = await stageOneKeys(db)
    const j = keys.find((key) => key.includes('|j|'))
    const missing = keys.find((key) => key.includes('|?|'))
    const r = keys.find((key) => key.includes('|r|'))
    assert.ok(j && missing && r, 'fixture must create explicit J, missing, and R nodes')

    await decidePair(db, j, missing, 'same')
    await decidePair(db, missing, r, 'same')
    await db.query('select public.refresh_appraisers()')

    assert.equal(Number((await db.query(`select count(*) n from appraisers`)).rows[0].n), 3)
  })
})

test('an out-of-state bridge cannot join two identities holding the same licensing state', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Nolan', last: 'Reeve', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Nolan', last: 'Reeve', state: 'TX', city: 'Austin' },
      { lic: 'TX', first: 'Nolan', last: 'Reeve', state: 'TX', city: 'Austin' },
    ])
    const { rows } = await db.query(
      `select match_key, licensing_state from appraiser_state_identities order by match_key`,
    )
    const tx = rows.filter((row) => row.licensing_state === 'TX').map((row) => row.match_key)
    const bridge = rows.find((row) => row.licensing_state === 'OK')?.match_key
    assert.equal(tx.length, 2, 'fixture must create two distinct TX residual nodes')
    assert.ok(bridge, 'fixture must create the OK bridge node')

    await decidePair(db, tx[0], bridge, 'same')
    await decidePair(db, bridge, tx[1], 'same')
    await db.query('select public.refresh_appraisers()')

    assert.equal(Number((await db.query(`select count(*) n from appraisers`)).rows[0].n), 3)
  })
})

test('a trusted negative drops AI bridge edges but preserves a manual same component', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Ada', last: 'Alpha', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Bea', last: 'Beta', state: 'OK', city: 'Tulsa' },
      { lic: 'NM', first: 'Cia', last: 'Gamma', state: 'NM', city: 'Taos' },
    ])
    const [a, b, c] = await stageOneKeys(db)
    await decidePair(db, a, b, 'same', null, 'manual')
    await decidePair(db, b, c, 'same')
    await decidePair(db, a, c, 'different')
    await db.query('select public.refresh_appraisers()')

    const { rows } = await db.query(
      `select match_key, member_keys from appraisers order by match_key`,
    )
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.find((row) => row.member_keys.length === 2)?.member_keys.sort(), [a, b])
  })
})

test('a low-confidence negative is audit-only and does not dissolve a component', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Ada', last: 'Alpha', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Bea', last: 'Beta', state: 'OK', city: 'Tulsa' },
      { lic: 'NM', first: 'Cia', last: 'Gamma', state: 'NM', city: 'Taos' },
    ])
    const [a, b, c] = await stageOneKeys(db)
    await decidePair(db, a, b, 'same', null, 'manual')
    await decidePair(db, b, c, 'same')
    await decidePair(db, a, c, 'different', 0.5)
    await db.query('select public.refresh_appraisers()')

    assert.equal(Number((await db.query(`select count(*) n from appraisers`)).rows[0].n), 1)
  })
})

test('a direct trusted same decision waives overlap for that exact residual pair', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Nolan', last: 'Reeve', state: 'TX', city: 'Austin' },
      { lic: 'TX', first: 'Nolan', last: 'Reeve', state: 'TX', city: 'Austin' },
    ])
    const keys = await stageOneKeys(db)
    assert.equal(keys.length, 2)
    await decidePair(db, keys[0], keys[1], 'same')
    await db.query('select public.refresh_appraisers()')

    assert.equal(Number((await db.query(`select count(*) n from appraisers`)).rows[0].n), 1)
  })
})

test('a manual different inside a manual same component blocks refresh and remains inspectable', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Ada', last: 'Alpha', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Bea', last: 'Beta', state: 'OK', city: 'Tulsa' },
      { lic: 'NM', first: 'Cia', last: 'Gamma', state: 'NM', city: 'Taos' },
    ])
    await db.query('select public.refresh_appraisers()')
    const [a, b, c] = await stageOneKeys(db)
    await decidePair(db, a, b, 'same', null, 'manual')
    await decidePair(db, b, c, 'same', null, 'manual')
    await decidePair(db, a, c, 'different', null, 'manual')

    await assert.rejects(
      () => db.query('select public.refresh_appraisers()'),
      /manual match conflict/i,
    )
    assert.deepEqual(
      (await db.query(
        `select conflict_kind, key_a, key_b from appraiser_match_conflicts order by 1, 2, 3`,
      )).rows,
      [{ conflict_kind: 'manual_different', key_a: a, key_b: c }],
    )
    assert.equal(
      Number((await db.query(`select count(*) n from appraisers`)).rows[0].n),
      3,
      'a rejected refresh leaves the last valid materialized snapshot intact',
    )
  })
})

test('a manual same across incompatible suffixes blocks refresh and names the conflict', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Nolan', last: 'Reeve', suffix: 'JR', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Nolan', last: 'Reeve', suffix: 'SR', state: 'TX', city: 'Austin' },
    ])
    await db.query('select public.refresh_appraisers()')
    const keys = await stageOneKeys(db)
    await decidePair(db, keys[0], keys[1], 'same', null, 'manual')

    await assert.rejects(
      () => db.query('select public.refresh_appraisers()'),
      /manual match conflict/i,
    )
    assert.deepEqual(
      (await db.query(
        `select conflict_kind, key_a, key_b from appraiser_match_conflicts order by 1, 2, 3`,
      )).rows,
      [{ conflict_kind: 'suffix', key_a: keys[0], key_b: keys[1] }],
    )
  })
})

test('a manual same across incompatible middle initials blocks refresh and names the conflict', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Nolan', middle: 'James', last: 'Reeve', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Nolan', middle: 'Robert', last: 'Reeve', state: 'TX', city: 'Austin' },
    ])
    await db.query('select public.refresh_appraisers()')
    const keys = await stageOneKeys(db)
    assert.equal(keys.length, 2, 'fixture must create explicit J and R middle-initial nodes')
    await decidePair(db, keys[0], keys[1], 'same', null, 'manual')

    await assert.rejects(
      () => db.query('select public.refresh_appraisers()'),
      /manual match conflict/i,
    )
    assert.deepEqual(
      (await db.query(
        `select conflict_kind, key_a, key_b from appraiser_match_conflicts order by 1, 2, 3`,
      )).rows,
      [{ conflict_kind: 'middle', key_a: keys[0], key_b: keys[1] }],
    )
  })
})

test('a manual bridge between duplicate licensing states blocks refresh and names the conflict', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Nolan', last: 'Reeve', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Nolan', last: 'Reeve', state: 'TX', city: 'Austin' },
      { lic: 'TX', first: 'Nolan', last: 'Reeve', state: 'TX', city: 'Austin' },
    ])
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(
      `select match_key, licensing_state from appraiser_state_identities order by match_key`,
    )
    const tx = rows.filter((row) => row.licensing_state === 'TX').map((row) => row.match_key)
    const bridge = rows.find((row) => row.licensing_state === 'OK')?.match_key
    assert.equal(tx.length, 2, 'fixture must create two distinct TX residual nodes')
    assert.ok(bridge, 'fixture must create the OK bridge node')

    await decidePair(db, tx[0], bridge, 'same', null, 'manual')
    await decidePair(db, bridge, tx[1], 'same', null, 'manual')

    await assert.rejects(
      () => db.query('select public.refresh_appraisers()'),
      /manual match conflict/i,
    )
    assert.deepEqual(
      (await db.query(
        `select conflict_kind, key_a, key_b from appraiser_match_conflicts order by 1, 2, 3`,
      )).rows,
      [{ conflict_kind: 'licensing_state', key_a: tx[0], key_b: tx[1] }],
    )
  })
})

test('refresh locks graph inputs before conflict validation and materialized refreshes', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(
      `select pg_get_functiondef('public.refresh_appraisers()'::regprocedure) as definition`,
    )
    const definition = rows[0].definition.toLowerCase().replace(/\s+/g, ' ')
    const lock = definition.indexOf(
      'lock table public.dataset_load, public.asc_licenses_raw, public.appraiser_match_decision in share mode',
    )
    const manualSameGuard = definition.search(
      /if exists \( ?select 1 from public\.appraiser_match_decision where source = 'manual' and verdict = 'same' ?\)/,
    )
    const stageOneRefresh = definition.indexOf(
      'refresh materialized view concurrently public.appraiser_licenses_stage1',
    )
    const stageOneAnalyze = definition.indexOf(
      'analyze public.appraiser_licenses_stage1',
    )
    const preflight = definition.indexOf(
      'if exists (select 1 from public.appraiser_match_conflicts)',
    )
    const licenseRefresh = definition.indexOf(
      'refresh materialized view concurrently public.appraiser_license_clusters',
    )
    const clusterRefresh = definition.indexOf(
      'refresh materialized view concurrently public.appraiser_clusters',
    )

    assert.ok(lock >= 0, 'the function must lock both mutable resolver inputs')
    assert.ok(stageOneRefresh >= 0, 'the full refresh must materialize Stage 1 exactly once')
    assert.ok(stageOneAnalyze >= 0, 'the full refresh must collect statistics for Stage 1 joins')
    assert.ok(lock < stageOneRefresh, 'input locks must precede the Stage-1 snapshot')
    assert.ok(stageOneRefresh < stageOneAnalyze, 'Stage 1 must be populated before it is analyzed')
    assert.ok(stageOneAnalyze < manualSameGuard,
      'endpoint validation must plan against the current analyzed Stage-1 snapshot')
    assert.ok(manualSameGuard >= 0,
      'the expensive conflict view must be guarded by the only decision shape that can populate it')
    assert.ok(lock < manualSameGuard, 'input locks must precede the manual-same guard')
    assert.ok(manualSameGuard < preflight,
      'the cheap decision-table guard must precede conflict-view evaluation')
    assert.doesNotMatch(definition.slice(manualSameGuard, preflight), /end if/,
      'conflict-view evaluation must be nested inside the manual-same guard')
    assert.ok(preflight < licenseRefresh, 'conflict validation must precede the license refresh')
    assert.ok(licenseRefresh < clusterRefresh, 'license grain must refresh before person grain')
  })
})

test('graph resolution uses one indexed materialized Stage-1 license snapshot', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        c.relkind,
        pg_get_viewdef('public.appraiser_match_conflicts'::regclass, true) as conflict_definition,
        pg_get_viewdef('public.appraiser_license_clusters'::regclass, true) as resolver_definition,
        to_regclass('public.appraiser_licenses_stage1_id_idx') is not null as has_id_index,
        to_regclass('public.appraiser_licenses_stage1_match_idx') is not null as has_match_index
      from pg_class c
      where c.oid = 'public.appraiser_licenses_stage1'::regclass
    `)
    assert.equal(rows[0].relkind, 'm', 'the Stage-1 cache must be a materialized view')
    assert.equal(rows[0].has_id_index, true, 'the cache needs a unique licence index')
    assert.equal(rows[0].has_match_index, true, 'the cache needs a stored endpoint join index')

    const conflict = rows[0].conflict_definition.toLowerCase().replace(/\s+/g, ' ')
    const resolver = rows[0].resolver_definition.toLowerCase().replace(/\s+/g, ' ')
    assert.match(conflict, /from appraiser_licenses_stage1/,
      'manual conflict validation must read the analyzed Stage-1 snapshot')
    assert.doesNotMatch(conflict, /from appraiser_licenses(?:\s|$)/,
      'manual conflict validation must not recompute the live Stage-1 view')
    assert.match(resolver, /from appraiser_licenses_stage1/,
      'the resolver must read the analyzed Stage-1 snapshot')
    assert.doesNotMatch(resolver, /from appraiser_licenses(?:\s|$)/,
      'the resolver must not recompute the live Stage-1 view')
  })
})

test('manual different alone cannot trigger conflict preflight and refreshes normally', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Nolan', last: 'Reeve', suffix: 'JR', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Nolan', last: 'Reeve', suffix: 'SR', state: 'TX', city: 'Austin' },
    ])
    const keys = await stageOneKeys(db)
    await decidePair(db, keys[0], keys[1], 'different', null, 'manual')

    await db.query('select public.refresh_appraisers()')

    assert.equal(Number((await db.query(`select count(*) n from appraisers`)).rows[0].n), 2)
    assert.equal(
      Number((await db.query(`select count(*) n from appraiser_match_conflicts`)).rows[0].n),
      0,
      'without a manual-same component the conflict view cannot report a row',
    )
  })
})

test('graph recursion and structural pairing are restricted to decision-touched components', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        pg_get_viewdef('public.appraiser_match_conflicts'::regclass, true) as conflict_definition,
        pg_get_viewdef('public.appraiser_license_clusters'::regclass, true) as resolver_definition
    `)
    const conflict = rows[0].conflict_definition.toLowerCase().replace(/\s+/g, ' ')
    const resolver = rows[0].resolver_definition.toLowerCase().replace(/\s+/g, ' ')
    const cteBody = (definition, name, nextName) => {
      const match = definition.match(new RegExp(`${name} as \\((.*?)\\), ${nextName} as`))
      assert.ok(match, `stored definition must expose ${name} before ${nextName}`)
      return match[1]
    }

    assert.match(conflict, /manual_endpoint as/,
      'manual conflict closure must identify endpoints before recursion')
    const conflictManualReach = cteBody(conflict, 'manual_reach', 'manual_member')
    assert.match(conflictManualReach, /from manual_endpoint/,
      'manual conflict recursion must seed only endpoints of manual same edges')
    assert.doesNotMatch(conflictManualReach, /from node/,
      'manual conflict recursion must never seed every singleton node')

    assert.match(resolver, /manual_endpoint as/,
      'the resolver must identify manual-edge endpoints before recursion')
    const resolverManualReach = cteBody(resolver, 'manual_reach', 'manual_canon_touched')
    assert.match(resolverManualReach, /from manual_endpoint/,
      'manual recursion must seed only endpoints of manual same edges')
    assert.doesNotMatch(resolverManualReach, /from node/,
      'manual recursion must not reintroduce every untouched node')
    assert.match(resolver, /ai_endpoint as/,
      'the resolver must identify AI-edge manual components before recursion')
    const proposedReach = cteBody(resolver, 'proposed_reach', 'proposed_canon_touched')
    assert.match(proposedReach, /from ai_endpoint/,
      'AI recursion must seed only manual components touched by AI same edges')
    assert.doesNotMatch(proposedReach, /from manual_canon/,
      'AI recursion must not reintroduce every untouched manual component')
    assert.match(resolver, /ai_touched_component as/,
      'structural pair validation must explicitly identify AI-touched components')
    const structuralComponent = cteBody(resolver, 'structural_component', 'contradicted')
    assert.match(structuralComponent, /from ai_touched_component/,
      'structural pair validation must exclude untouched singleton components')
  })
})

test('current decisions validate endpoints with semi-joins instead of joining both node sets', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        pg_get_viewdef('public.appraiser_match_conflicts'::regclass, true) as conflict_definition,
        pg_get_viewdef('public.appraiser_license_clusters'::regclass, true) as resolver_definition
    `)
    const definitions = {
      conflicts: rows[0].conflict_definition.toLowerCase().replace(/\s+/g, ' '),
      resolver: rows[0].resolver_definition.toLowerCase().replace(/\s+/g, ' '),
    }

    for (const [name, definition] of Object.entries(definitions)) {
      const match = definition.match(/current_decision as \((.*?)\), manual_edge as/)
      assert.ok(match, `${name} definition must expose current_decision before manual_edge`)
      const currentDecision = match[1]

      assert.match(currentDecision, /from appraiser_match_decision d/,
        `${name} endpoint validation must be driven by the decision table`)
      assert.equal(
        [...currentDecision.matchAll(/exists \( ?select 1 from node/g)].length,
        2,
        `${name} must validate both decision endpoints with node semi-joins`,
      )
      assert.doesNotMatch(currentDecision, /join node/,
        `${name} must not build a node-a by node-b join shape`)
    }
  })
})

test('a large zero-decision load assigns every singleton without graph edges', async () => {
  await withDb(async (db) => {
    const singletonCount = 512
    await seed(db, Array.from({ length: singletonCount }, (_, index) => ({
      lic: 'TX',
      first: `Person${String(index + 1).padStart(4, '0')}`,
      last: 'Singleton',
      state: 'TX',
      city: 'Austin',
    })))

    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(`
      select count(*) as appraiser_count,
             count(*) filter (where match_method = 'name_middle_geo') as deterministic_count,
             sum(license_count)::integer as license_count
      from appraisers
    `)
    assert.deepEqual(rows, [{
      appraiser_count: singletonCount,
      deterministic_count: singletonCount,
      license_count: singletonCount,
    }])
  })
})

test('edge-touched components merge while untouched nodes retain their own keys', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Ada', last: 'Alpha', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Bea', last: 'Beta', state: 'OK', city: 'Tulsa' },
      { lic: 'NM', first: 'Cia', last: 'Gamma', state: 'NM', city: 'Taos' },
      { lic: 'CA', first: 'Dia', last: 'Delta', state: 'CA', city: 'Fresno' },
      { lic: 'OR', first: 'Ena', last: 'Epsilon', state: 'OR', city: 'Salem' },
      { lic: 'WA', first: 'Fay', last: 'Zeta', state: 'WA', city: 'Tacoma' },
    ])
    const [a, b, c, ...untouched] = await stageOneKeys(db)
    await decidePair(db, a, b, 'same', null, 'manual')
    await decidePair(db, b, c, 'same')

    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(
      `select match_key, member_keys, match_method from appraisers order by match_key`,
    )
    assert.equal(rows.length, 4)
    assert.deepEqual(rows.find((row) => row.member_keys.length === 3)?.member_keys.sort(), [a, b, c])
    assert.equal(rows.find((row) => row.member_keys.length === 3)?.match_method, 'ai_arbitrated')
    assert.deepEqual(
      rows.filter((row) => row.member_keys.length === 1).map((row) => row.match_key).sort(),
      untouched.sort(),
      'untouched nodes keep their original Stage-1 keys',
    )
  })
})
