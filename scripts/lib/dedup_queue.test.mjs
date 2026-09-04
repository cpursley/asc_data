import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  tierOf, toPair, selectQueue, CANDIDATE_SQL, shuffleQueue,
} from './dedup_queue.mjs'
import { buildCandidateSql } from './dedup_cli.mjs'
import { buildUserPrompt } from './lmstudio.mjs'
import { startTestBackend } from './test_backend.mjs'

const LOAD = '00000000-0000-4000-8000-0000000000cc'
const SECOND_LOAD = '00000000-0000-4000-8000-0000000000dd'

// `number` and `cert` default to a sequential licence number and 'Certified
// General' so the many same-state-excluded fixtures below can stay terse;
// the same_state_split fixtures further down pass both explicitly, since
// they need two DIFFERENT numeric cores under the SAME licensing state (and
// sometimes different certification types) to reach step 3 at all.
async function seedLicenses(db, rows) {
  await db.query(`
    insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
    values ('${LOAD}', 'asc', 2026, 't', 't', 0, 'all')
  `)
  const values = rows
    .map(
      (r, i) =>
        `('${LOAD}', 2026, '${r.licensingState}', '${r.number ?? i + 1}',
          '${r.cert ?? 'Certified General'}', 'Active',
          '${r.first}', ${r.middle == null ? 'null' : `'${r.middle}'`}, '${r.last}',
          ${r.suffix == null ? 'null' : `'${r.suffix}'`},
          '${r.homeState}', '${r.city ?? 'City'}')`,
    )
    .join(',')
  await db.query(`
    insert into asc_licenses_raw (
      load_id, year, licensing_state, license_number, certification_type, status,
      first_name, middle_name, last_name, suffix_raw, address_state, city_name
    ) values ${values}
  `)
}

// Most fixtures below give their two rows DIFFERENT licensing states. That is
// not decoration: two state identities sharing a licensing state are different
// people by construction, so the candidate query refuses to pair them at all
// -- except for the narrow same_state_split exception tested further down,
// where sharing a licensing state is the whole point of the fixture.
async function candidates(db) {
  await db.query('refresh materialized view appraiser_licenses_stage1')
  return (await db.query(CANDIDATE_SQL, [2026])).rows
}

async function seedDetailedLicenses(db, rows) {
  await db.query(
    `insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
     values ($1, 'asc', 2026, 't', 't', 0, 'all')`,
    [LOAD],
  )
  for (const [index, row] of rows.entries()) {
    await db.query(
      `insert into asc_licenses_raw (
         load_id, year, licensing_state, license_number, certification_type, status,
         effective_date, expiration_date, first_name, middle_name, last_name,
         company_name, address_raw, city_name, address_state, zip_code
       ) values ($1, 2026, $2, $3, $4, 'Active', $5, $6, $7, $8, $9,
                 $10, $11, $12, $13, $14)`,
      [
        LOAD,
        row.licensingState,
        row.number ?? `D${index + 1}`,
        row.cert ?? 'Certified General',
        row.effectiveDate ?? null,
        row.expirationDate ?? null,
        row.first,
        row.middle ?? null,
        row.last,
        row.company ?? null,
        row.street ?? null,
        row.city ?? null,
        row.homeState ?? null,
        row.zip ?? null,
      ],
    )
  }
}

test('the candidate query reuses one bound year parameter across its CTEs', () => {
  assert.ok(CANDIDATE_SQL.split('$1').length - 1 >= 2)
})

test('candidate aggregation reads the stored Stage-1 snapshot at one row per match key', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Avery', middle: 'Kay', last: 'Snapshot', licensingState: 'TX', homeState: 'TX', number: 'TX-1' },
      { first: 'Avery', middle: 'Kay', last: 'Snapshot', licensingState: 'OK', homeState: 'TX', number: 'OK-1' },
      { first: 'Avery', middle: 'Ray', last: 'Snapshot', licensingState: 'NY', homeState: 'TX', number: 'NY-1' },
    ])
    await db.query('refresh materialized view appraiser_licenses_stage1')
    const snapshot = (await db.query(`
      select match_key, array_agg(licensing_state order by licensing_state) as states
      from appraiser_licenses_stage1
      group by match_key
      order by match_key
    `)).rows
    assert.equal(snapshot.length, 2, JSON.stringify(snapshot))

    // This third Stage-1 cluster exists in the live views but not in the
    // stored snapshot. Candidate generation must use the snapshot refreshed
    // by refresh_appraisers(), or it recomputes the expensive identity graph.
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name
      ) values ('${LOAD}', 2026, 'CA', 'CA-1', 'Certified General', 'Active',
                'Avery', 'Lee', 'Snapshot', 'TX', 'City')
    `)

    const rows = (await db.query(CANDIDATE_SQL, [2026])).rows
    assert.equal(rows.length, 1,
      'two licences sharing one match key aggregate to one side, and unrefreshed raw data stays out')
    assert.deepEqual(new Set([rows[0].key_a, rows[0].key_b]),
      new Set(['avery|snapshot|k|||', 'avery|snapshot|r|||']))
  } finally {
    await db.close()
  }
})

test('candidate home anchors come from the same stored Stage-1 snapshot', async () => {
  const db = await startTestBackend()
  try {
    await seedDetailedLicenses(db, [
      {
        first: 'Morgan', middle: 'Kay', last: 'Snapshot', licensingState: 'TX',
        homeState: 'TX', number: 'TX-ANCHOR', street: '100 Original Road',
        city: 'Austin', zip: '78701',
      },
      {
        first: 'Morgan', middle: 'Ray', last: 'Snapshot', licensingState: 'OK',
        homeState: 'OK', number: 'OK-ANCHOR', street: '200 Other Road',
        city: 'Tulsa', zip: '74103',
      },
    ])
    await db.query('refresh materialized view appraiser_licenses_stage1')

    await db.query(`
      update asc_licenses_raw
      set address_raw = '999 Unrefreshed Avenue', city_name = 'Dallas', zip_code = '75201'
      where load_id = $1 and licensing_state = 'TX' and license_number = 'TX-ANCHOR'
    `, [LOAD])

    const [row] = (await db.query(CANDIDATE_SQL, [2026])).rows
    assert.ok(row, 'the stored clusters still form a candidate')
    const side = row.a_licenses.some((license) => license.state === 'TX') ? 'a' : 'b'
    assert.equal(row[`${side}_street`], '100 Original Road')
    assert.equal(row[`${side}_city`], 'Austin')
    assert.equal(row[`${side}_home_zip`], '78701')
  } finally {
    await db.close()
  }
})

test('one composite home anchor prevents a synthetic address and drives ZIP distance', async () => {
  const db = await startTestBackend()
  try {
    await seedDetailedLicenses(db, [
      {
        first: 'Casey', last: 'Anchor', licensingState: 'TX', homeState: 'TX',
        number: 'TX-1', street: '900 Home Road', city: 'Zulu', zip: '90000',
        effectiveDate: '2020-01-01', expirationDate: '2027-01-01', cert: 'Licensed',
      },
      {
        first: 'Casey', last: 'Anchor', licensingState: 'OK', homeState: 'TX',
        number: 'OK-2', street: '100 Office Road', city: 'Alpha', zip: '10000',
        effectiveDate: '2025-01-01', expirationDate: '2028-01-01', cert: 'Certified Residential',
      },
      {
        first: 'Casey', last: 'Anchor', licensingState: 'NY', homeState: 'NY',
        number: 'NY-3', street: '200 Other Road', city: 'Beta', zip: '10000',
        effectiveDate: '2024-01-01', expirationDate: '2029-01-01',
      },
    ])
    await db.query(
      `insert into us_zip_data (zip, lat, lng) values
         ('90000', 0, 0), ('10000', 0, 10)`,
    )

    const [row] = await candidates(db)
    const homeSide = row.a_state === 'TX' ? 'a' : 'b'
    assert.equal(row[`${homeSide}_street`], '900 Home Road')
    assert.equal(row[`${homeSide}_city`], 'Zulu')
    assert.equal(row[`${homeSide}_state`], 'TX')
    assert.equal(row[`${homeSide}_home_zip`], '90000')
    assert.match(row[`${homeSide}_address`], /900 Home Road.*Zulu, TX 90000/)
    const distanceMiles = Number(row.home_distance_miles)
    assert.ok(Math.abs(distanceMiles - 691) <= 1,
      `expected 10 equatorial degrees to be about 691 miles, got ${row.home_distance_miles}`)

    const pair = toPair(row)
    const person = pair[homeSide]
    assert.deepEqual(person.licenses, [
      {
        state: 'OK', number: 'OK-2', certification: 'Certified Residential',
        effectiveDate: '2025-01-01', expirationDate: '2028-01-01',
      },
      {
        state: 'TX', number: 'TX-1', certification: 'Licensed',
        effectiveDate: '2020-01-01', expirationDate: '2027-01-01',
      },
    ], 'license fields remain aligned as records rather than unrelated arrays')
    for (const legacy of ['effectiveDate', 'licensingStates', 'certTypes', 'licenseNumbers']) {
      assert.ok(!(legacy in person), `${legacy} must not duplicate the aligned license records`)
    }
  } finally {
    await db.close()
  }
})

test('a missing anchor ZIP reference preserves the candidate with unknown distance', async () => {
  const db = await startTestBackend()
  try {
    await seedDetailedLicenses(db, [
      { first: 'Morgan', last: 'Nozip', licensingState: 'TX', homeState: 'TX', number: '1', zip: '99999' },
      { first: 'Morgan', last: 'Nozip', licensingState: 'OK', homeState: 'OK', number: '2', zip: '88888' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 1, 'LEFT JOINs must not drop candidates with unmatched ZIPs')
    assert.equal(rows[0].home_distance_miles, null)
  } finally {
    await db.close()
  }
})

test('address occupancy counts anchored Stage-1 clusters and ignores non-anchor addresses', async () => {
  const db = await startTestBackend()
  try {
    await seedDetailedLicenses(db, [
      {
        first: 'Robin', middle: 'Kay', last: 'Holder', licensingState: 'TX', homeState: 'TX',
        number: '1', street: '500 Shared Street', city: 'Austin', zip: '50000',
      },
      {
        first: 'Robin', middle: 'Kay', last: 'Holder', licensingState: 'OK', homeState: 'TX',
        number: '2', street: '900 Branch Street', city: 'Tulsa', zip: '90000',
      },
      {
        first: 'Robin', middle: 'Ray', last: 'Holder', licensingState: 'NY', homeState: 'TX',
        number: '3', street: '500 Shared Street', city: 'Austin', zip: '50000',
      },
      // This cluster has the shared address only on a non-anchor licence. It
      // must not inflate the occupancy attached to Robin Kay vs Robin Ray.
      {
        first: 'Taylor', last: 'Elsewhere', licensingState: 'CA', homeState: 'CA',
        number: '4', street: '700 Real Home', city: 'Fresno', zip: '70000',
      },
      {
        first: 'Taylor', last: 'Elsewhere', licensingState: 'NV', homeState: 'CA',
        number: '5', street: '500 Shared Street', city: 'Austin', zip: '50000',
      },
    ])
    // Production permits one ASC load per year, but the queue still carries
    // load_id as an integrity boundary. Remove the uniqueness guard in this
    // isolated test so a historical/partially-migrated duplicate load proves
    // its address holders cannot leak into the current load's evidence.
    await db.query('drop index dataset_load_asc_year')
    await db.query(
      `insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
       values ($1, 'asc', 2026, 'second', 't', 0, 'all')`,
      [SECOND_LOAD],
    )
    await db.query(
      `insert into asc_licenses_raw (
         load_id, year, licensing_state, license_number, certification_type, status,
         first_name, last_name, address_raw, city_name, address_state, zip_code
       ) values ($1, 2026, 'FL', 'SECOND-99', 'Certified General', 'Active',
                 'Jordan', 'Separate', '500 Shared Street', 'Austin', 'TX', '50000')`,
      [SECOND_LOAD],
    )

    const row = (await candidates(db)).find((candidate) =>
      candidate.load_id === LOAD
        && candidate.a_last === 'Holder' && candidate.b_last === 'Holder')
    assert.ok(row, 'the two Holder clusters form a candidate')
    assert.equal(Number(row.address_holders), 2,
      'a same-year cluster from another ASC load must not inflate occupancy')
    assert.equal(toPair(row).geo.addressHolders, 2)
  } finally {
    await db.close()
  }
})

test('tierOf sends only plausible merges', () => {
  assert.equal(tierOf({ a_middle_sig: '?', b_middle_sig: 'r', a_home_sig: '', b_home_sig: '' }),
    'missing_middle')
  assert.equal(tierOf({ a_middle_sig: 'r', b_middle_sig: 'r', a_home_sig: 'TX', b_home_sig: 'OK' }),
    'same_middle_diff_geo')
  assert.equal(tierOf({ a_middle_sig: 'r', b_middle_sig: 'k', a_home_sig: 'TX', b_home_sig: 'TX' }),
    'skip', 'different explicit middle initials in one place are different people')
})

test('same_middle_diff_geo is opt-in only through wideGeo, independently of wide', () => {
  const row = {
    source_tier: 'same_name_group',
    a_middle_sig: 'r', b_middle_sig: 'r',
    a_home_sig: 'TX', b_home_sig: 'OK',
    a_suffix_sig: '', b_suffix_sig: '',
  }
  assert.equal(tierOf(row), 'same_middle_diff_geo')
  assert.deepEqual(selectQueue([row]), [])
  assert.deepEqual(selectQueue([row], { wide: true }), [])
  assert.deepEqual(selectQueue([row], { wideGeo: true }), [row])
})

test('tierOf never asks about an explicit, differing suffix pair (IV vs V) -- always skip', () => {
  assert.equal(
    tierOf({
      a_middle_sig: '', b_middle_sig: '', a_home_sig: '', b_home_sig: '',
      a_suffix_sig: 'IV', b_suffix_sig: 'V',
    }),
    'skip',
    'differing explicit generational suffixes are deterministically two people, never re-askable',
  )
})

test('tierOf routes a suffix "?" bucket to its own askable tier, missing_suffix', () => {
  assert.equal(
    tierOf({
      a_middle_sig: '', b_middle_sig: '', a_home_sig: '', b_home_sig: '',
      a_suffix_sig: '?', b_suffix_sig: 'JR',
    }),
    'missing_suffix',
    'an unsuffixed license paired against a suffixed one is the genuinely ambiguous case',
  )
})

test('the candidate query pairs clusters inside one name group only', async () => {
  const db = await startTestBackend()
  try {
    await db.query(`
      insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
      values ('00000000-0000-4000-8000-0000000000bb', 'asc', 2026, 't', 't', 0, 'all')
    `)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name
      ) values
      ('00000000-0000-4000-8000-0000000000bb', 2026, 'TX', '1', 'Certified General', 'Active',
        'Alan', 'Ray', 'Poe', 'TX', 'Austin'),
      ('00000000-0000-4000-8000-0000000000bb', 2026, 'OK', '2', 'Certified General', 'Active',
        'Alan', 'Kurt', 'Poe', 'TX', 'Austin'),
      ('00000000-0000-4000-8000-0000000000bb', 2026, 'NM', '3', 'Certified General', 'Active',
        'Alan', null, 'Poe', 'TX', 'Austin'),
      ('00000000-0000-4000-8000-0000000000bb', 2026, 'NY', '4', 'Certified General', 'Active',
        'Zara', 'Q', 'Vex', 'NY', 'Albany')
    `)
    // Three Poe clusters (?, k, r) give three pairs. Zara Vex is alone in her
    // name group, so she never pairs with anyone.
    await db.query('refresh materialized view appraiser_licenses_stage1')
    const { rows } = await db.query(CANDIDATE_SQL, [2026])
    assert.equal(rows.length, 3, 'pairs form only inside one name group')
    assert.ok(
      rows.every((r) => r.key_a < r.key_b),
      'pairs come back canonically ordered',
    )
    const tiers = rows.map(tierOf).sort()
    assert.deepEqual(tiers, ['missing_middle', 'missing_middle', 'skip'],
      'k-vs-r is two explicit middle initials in one place: never asked')
    const pair = toPair(rows[0])
    assert.ok(pair.a.name && pair.b.name)
  } finally {
    await db.close()
  }
})

test('an AI re-run never overwrites a manual verdict', async () => {
  const db = await startTestBackend()
  try {
    await db.query(
      `insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
       values ($1, 'asc', 2026, 't', 't', 0, 'all')`,
      [LOAD],
    )
    await db.query(
      `insert into appraiser_match_decision
         (load_id, year, key_a, key_b, verdict, source, reasoning)
       values ($1, 2026, 'alan|poe|?|||', 'alan|poe|r|||', 'different', 'manual', 'checked by hand')`,
      [LOAD],
    )
    // Same upsert the CLI issues.
    await db.query(
      `
      insert into appraiser_match_decision
        (load_id, year, key_a, key_b, verdict, confidence, model, reasoning, source)
      values ($1, 2026, 'alan|poe|?|||', 'alan|poe|r|||', 'same', 0.99, 'stub', 'model says same', 'ai')
      on conflict (load_id, key_a, key_b) do update
        set verdict = excluded.verdict,
            confidence = excluded.confidence,
            model = excluded.model,
            reasoning = excluded.reasoning,
            decided_at = now()
        where appraiser_match_decision.source = 'ai'
      `,
      [LOAD],
    )
    const { rows } = await db.query(
      `select verdict, source, reasoning from appraiser_match_decision`)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].verdict, 'different', 'the manual verdict must stand')
    assert.equal(rows[0].source, 'manual')
    assert.equal(rows[0].reasoning, 'checked by hand')
  } finally {
    await db.close()
  }
})

test('jeff and jeffrey, same surname and home state, are paired by Tier A (name_similar)', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Jeff', middle: null, last: 'Barrow', licensingState: 'TX', homeState: 'TX' },
      { first: 'Jeffrey', middle: null, last: 'Barrow', licensingState: 'OK', homeState: 'TX' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 1, 'exactly one cross-given-name pair')
    const [row] = rows
    assert.equal(row.source_tier, 'name_similar')
    assert.equal(row.key_a < row.key_b, true, 'canonically ordered')
    assert.notEqual(tierOf(row), 'skip', 'cross-given-name pairs are always worth asking about')
  } finally {
    await db.close()
  }
})

test('a typo pair (wiliam / william) is paired by Tier A (name_similar)', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Wiliam', middle: null, last: 'Cross', licensingState: 'OK', homeState: 'OK' },
      { first: 'William', middle: null, last: 'Cross', licensingState: 'AR', homeState: 'OK' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 1)
    const [row] = rows
    assert.equal(row.source_tier, 'name_similar')
    assert.notEqual(tierOf(row), 'skip')
  } finally {
    await db.close()
  }
})

test('unrelated given names with no shared middle initial are not paired', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Natalie', middle: 'Ann', last: 'Frost', licensingState: 'GA', homeState: 'GA' },
      { first: 'Richard', middle: 'Lee', last: 'Frost', licensingState: 'AL', homeState: 'GA' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 0, 'no phonetic/edit-distance similarity and no shared middle initial')
  } finally {
    await db.close()
  }
})

test('bob / robert (same surname, home state, middle initial) is Tier B only: off by default, on with --wide', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Bob', middle: 'James', last: 'Diaz', licensingState: 'FL', homeState: 'FL' },
      { first: 'Robert', middle: 'James', last: 'Diaz', licensingState: 'GA', homeState: 'FL' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 1, 'no phonetic/edit-distance similarity, so this is middle_only, not name_similar')
    const [row] = rows
    assert.equal(row.source_tier, 'middle_only')
    assert.notEqual(tierOf(row), 'skip', 'still worth asking, just gated behind --wide')

    assert.deepEqual(selectQueue(rows, { wide: false }), [],
      'middle_only is excluded from the queue by default')
    assert.deepEqual(selectQueue(rows, { wide: true }), rows,
      '--wide includes middle_only in the queue')
  } finally {
    await db.close()
  }
})

test('cross-surname pairs are never generated, even with matching given names and home state', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Alice', middle: 'M', last: 'Smith', licensingState: 'NY', homeState: 'NY' },
      { first: 'Alice', middle: 'M', last: 'Smyth', licensingState: 'NJ', homeState: 'NY' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 0, 'different surnames never pair, however similar the given names are')
  } finally {
    await db.close()
  }
})

test('cross-home-state pairs are never generated, even with matching given names and surname', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Jeff', middle: null, last: 'Nolan', licensingState: 'TX', homeState: 'TX' },
      { first: 'Jeffrey', middle: null, last: 'Nolan', licensingState: 'CA', homeState: 'CA' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 0, 'a name-similar pair from different home states is never generated')
  } finally {
    await db.close()
  }
})

test('two clusters sharing a licensing state are never paired, however alike they look', async () => {
  const db = await startTestBackend()
  try {
    // Same name group, same home state, same city, same middle initial: every
    // signal says "ask the model". The licensing state overrides all of it --
    // one Georgia board, two unrelated Georgia licence numbers, two people.
    // Crucially, the explicit differing suffix (JR vs blank) resolves them at
    // Level 2 Step 1, so this is NOT a same_state_split residual -- exactly
    // the case the general rule must still cover after the task-24 exception.
    await seedLicenses(db, [
      { first: 'Wilma', middle: 'Jo', last: 'Prentice', suffix: 'JR',  licensingState: 'GA', homeState: 'GA', city: 'Macon' },
      { first: 'Wilma', middle: 'Jo', last: 'Prentice', suffix: null, licensingState: 'GA', homeState: 'GA', city: 'Macon' },
    ])
    const { rows: clusters } = await db.query(
      `select distinct match_key, same_state_split from appraiser_state_identities order by 1`)
    assert.equal(clusters.length, 2, 'Stage 1 split them; Stage 2 must not undo that')
    assert.ok(clusters.every((c) => c.same_state_split === false),
      'resolved by suffix, not a step-3 residual -- the same_state_split exception must not apply')

    const rows = await candidates(db)
    assert.deepEqual(rows, [], 'a same-state pair is never generated, so it can never be merged')
  } finally {
    await db.close()
  }
})

test('an already-decided cross-given-name pair is still excluded', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Jeff', middle: null, last: 'Barrow', licensingState: 'TX', homeState: 'TX' },
      { first: 'Jeffrey', middle: null, last: 'Barrow', licensingState: 'OK', homeState: 'TX' },
    ])
    const [undecided] = await candidates(db)
    assert.equal(undecided.source_tier, 'name_similar')

    await db.query(
      `insert into appraiser_match_decision (load_id, year, key_a, key_b, verdict, source)
       values ($1, 2026, $2, $3, 'different', 'manual')`,
      [LOAD, undecided.key_a, undecided.key_b],
    )
    const rows = await candidates(db)
    assert.equal(rows.length, 0, 'a decided pair is skipped, even from the name_similar tier')
  } finally {
    await db.close()
  }
})

test('a suffix-split father/son pair (IV vs V) is generated by same_name_group but never queued', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Fred', middle: 'Allen', last: 'Beall', suffix: 'IV', licensingState: 'SC', homeState: 'SC', city: 'Myrtle Beach' },
      { first: 'Fred', middle: 'Allen', last: 'Beall', suffix: 'V',  licensingState: 'NC', homeState: 'SC', city: 'Myrtle Beach' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 1, 'same given_name/surname group: one pair is generated')
    assert.equal(rows[0].source_tier, 'same_name_group')
    assert.equal(tierOf(rows[0]), 'skip', 'explicit differing suffixes must never be sent to the model')
    assert.deepEqual(selectQueue(rows), [], 'the pair never reaches the Stage 2 queue')
  } finally {
    await db.close()
  }
})

test('a suffix-vs-blank pair (JR vs ?) is a missing_suffix candidate and reaches the queue', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Ronald', middle: 'Wade', last: 'Owens', suffix: 'JR',  licensingState: 'TX', homeState: 'TX', city: 'Dallas' },
      { first: 'Ronald', middle: 'Wade', last: 'Owens', suffix: null, licensingState: 'PA', homeState: 'TX', city: 'Dallas' },
    ])
    const rows = await candidates(db)
    assert.equal(rows.length, 1)
    assert.equal(tierOf(rows[0]), 'missing_suffix', 'an unsuffixed license against a suffixed one is askable')
    assert.deepEqual(selectQueue(rows), rows, 'missing_suffix reaches the queue by default, unlike middle_only')
  } finally {
    await db.close()
  }
})

// Finding 1. This tier is on by default, and `normalize_name` has already
// stripped the "Jr" out of last_name, so before the suffix reached the payload
// the model was handed two byte-identical records -- same name, middle, city,
// state, company -- and asked whether they were the same person. It said yes,
// and a father and son were merged permanently.
test('a missing_suffix pair reaches the model with the suffix itself on the page', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Ronald', middle: 'Wade', last: 'Owens', suffix: 'JR',  licensingState: 'TX', homeState: 'TX', city: 'Dallas' },
      { first: 'Ronald', middle: 'Wade', last: 'Owens', suffix: null, licensingState: 'PA', homeState: 'TX', city: 'Dallas' },
    ])
    const [row] = await candidates(db)
    assert.equal(tierOf(row), 'missing_suffix')
    assert.equal(row.load_id, LOAD, 'candidate rows carry the current ASC load ID')

    const pair = toPair(row)
    assert.equal(pair.loadId, LOAD, 'the model pair carries the current ASC load ID')
    const suffixes = [pair.a.suffix, pair.b.suffix]
    assert.ok(suffixes.includes('JR'), 'the recorded suffix reaches the payload')
    assert.ok(suffixes.includes(null),
      'and so does the explicit absence of one -- null, not an omitted field')

    const prompt = buildUserPrompt(pair)
    assert.match(prompt, /Generational suffix: "JR"/,
      'the son`s recorded suffix is printed')
    assert.match(prompt, /Generational suffix: "\(not recorded\)"/,
      'the absent suffix is printed too -- a vanishing line would leave two identical records')

    // The real guarantee: the two record blocks the model compares are no
    // longer the same text.
    const [blockA, blockB] = prompt.split('\n\n')
    assert.notEqual(blockA.replace(/^Record A:/, ''), blockB.replace(/^Record B:/, ''),
      'the two records the model is asked to compare must differ somewhere')
  } finally {
    await db.close()
  }
})

// Finding 3, from the live run: `a|black|c|NJ|?|` vs `a|black|m|NC|JR|` was
// really asked. Two explicit, different middle initials reached 'skip' only by
// falling off the end of the tier chain, so the '?' suffix -- a tier that is on
// by default -- claimed the pair first. The earlier suffix fixtures missed this
// because they carried no middle names.
test('a middle-initial conflict with a missing suffix is never queued (the a|black case)', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Aaron', middle: 'Craig', last: 'Black', suffix: null, licensingState: 'NJ', homeState: 'NJ', city: 'Newark' },
      { first: 'Aaron', middle: 'Miles', last: 'Black', suffix: 'JR', licensingState: 'NC', homeState: 'NC', city: 'Raleigh' },
    ])
    const { rows: identities } = await db.query(
      `select match_key, middle_sig, suffix_sig from appraiser_state_identities order by match_key`)
    assert.equal(identities.length, 2)
    assert.deepEqual(identities.map((i) => i.middle_sig).sort(), ['c', 'm'],
      'two explicit, different middle initials')
    assert.deepEqual(identities.map((i) => i.suffix_sig).sort(), ['?', 'JR'],
      'and a suffix recorded on one side only -- the combination that used to jump the queue')

    const rows = await candidates(db)
    assert.equal(rows.length, 1, 'the pair is still generated by same_name_group')
    assert.equal(tierOf(rows[0]), 'skip',
      'a middle-initial conflict is terminal: missing_suffix must not claim it first')
    assert.deepEqual(selectQueue(rows), [], 'and it never reaches the Stage 2 queue')
    assert.deepEqual(selectQueue(rows, { wide: true }), [], 'not even under --wide')
  } finally {
    await db.close()
  }
})

test('--refresh re-surfaces AI decisions but preserves manual exclusions', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Jeff', middle: null, last: 'Barrow', licensingState: 'TX', homeState: 'TX' },
      { first: 'Jeffrey', middle: null, last: 'Barrow', licensingState: 'OK', homeState: 'TX' },
      { first: 'Wiliam', middle: null, last: 'Cross', licensingState: 'AR', homeState: 'AR' },
      { first: 'William', middle: null, last: 'Cross', licensingState: 'MO', homeState: 'AR' },
    ])
    const undecided = await candidates(db)
    assert.equal(undecided.length, 2)
    const manual = undecided.find((row) => row.a_last === 'Barrow')
    const ai = undecided.find((row) => row.a_last === 'Cross')
    await db.query(
      `insert into appraiser_match_decision
         (load_id, year, key_a, key_b, verdict, source)
       values
         ($1, 2026, $2, $3, 'different', 'manual'),
         ($1, 2026, $4, $5, 'different', 'ai')`,
      [LOAD, manual.key_a, manual.key_b, ai.key_a, ai.key_b],
    )
    assert.equal((await candidates(db)).length, 0, 'normal runs exclude every decided pair')

    const refreshed = buildCandidateSql({ candidateSql: CANDIDATE_SQL, refresh: true })
    const { rows } = await db.query(refreshed, [2026])
    assert.equal(rows.length, 1, 'refresh re-runs only AI-decided pairs')
    assert.equal(rows[0].key_a, ai.key_a)
    assert.equal(rows[0].key_b, ai.key_b)
  } finally {
    await db.close()
  }
})

// ---------------------------------------------------------------------------
// The same_state_split exception (task 24): a step-3 residual identity is,
// by construction, one Stage 1 tore apart for lack of ANY distinguishing
// evidence -- exactly the case Stage 2 should be asked about, not one it can
// never reach. These fixtures share the SAME licensing state on purpose.
// ---------------------------------------------------------------------------

test('an upgrade pair (same name, same state, Licensed -> Certified Residential, different cores) still SPLITS, but reaches Stage 2 as possible_upgrade, never skip', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'April', last: 'Leal', licensingState: 'TX', homeState: 'TX', number: '1350761-LR', cert: 'Licensed' },
      { first: 'April', last: 'Leal', licensingState: 'TX', homeState: 'TX', number: '1361798-CR', cert: 'Certified Residential' },
    ])
    const { rows: identities } = await db.query(
      `select match_key, same_state_split from appraiser_state_identities order by match_key`)
    assert.equal(identities.length, 2, 'Stage 1 still splits them -- there is no evidence to keep them together')
    assert.ok(identities.every((i) => i.same_state_split),
      'a step-3 residual split -- exactly the case this tier targets')

    const rows = await candidates(db)
    assert.equal(rows.length, 1, 'the same-state exception generates exactly one pair')
    const [row] = rows
    assert.equal(row.source_tier, 'same_state_split_pair')
    assert.equal(tierOf(row), 'possible_upgrade', 'differing certification types are the upgrade signature')
    assert.notEqual(tierOf(row), 'skip')
    assert.deepEqual(selectQueue(rows, { wide: false }), rows, 'possible_upgrade reaches the queue by default')

    const pair = toPair(row)
    assert.ok(
      pair.a.licenses.some((license) => license.number === '1350761-LR')
        || pair.b.licenses.some((license) => license.number === '1350761-LR'),
      'license numbers are carried through for the model to see')
  } finally {
    await db.close()
  }
})

test('a same-state, same-class split pair is emitted as same_state_residual and reaches the queue only under --wide', async () => {
  const db = await startTestBackend()
  try {
    await seedLicenses(db, [
      { first: 'Dale', last: 'Prine', licensingState: 'OK', homeState: 'OK', number: '13870', cert: 'Certified General' },
      { first: 'Dale', last: 'Prine', licensingState: 'OK', homeState: 'OK', number: '24991', cert: 'Certified General' },
    ])
    const { rows: identities } = await db.query(
      `select same_state_split from appraiser_state_identities`)
    assert.ok(identities.every((i) => i.same_state_split), 'still a step-3 residual')

    const rows = await candidates(db)
    assert.equal(rows.length, 1)
    const [row] = rows
    assert.equal(row.source_tier, 'same_state_split_pair')
    assert.equal(tierOf(row), 'same_state_residual',
      'matching certification types on both sides is the weaker, more-likely-two-people case')
    assert.notEqual(tierOf(row), 'skip')
    assert.deepEqual(selectQueue(rows, { wide: false }), [], 'same_state_residual is excluded by default')
    assert.deepEqual(selectQueue(rows, { wide: true }), rows, '--wide includes it, alongside middle_only')
  } finally {
    await db.close()
  }
})

test('a cross-state pair inside a step-3-split group is never skipped (the 120-pair bug)', async () => {
  const db = await startTestBackend()
  try {
    // Three licences, one name, one home state. Two of them (NV) collide on
    // the state board and have nothing else to split on, so step 3 fires and
    // marks the WHOLE base cluster -- including the unconflicted AZ licence
    // -- as same_state_split. The AZ-vs-NV pairs are cross-state, so they are
    // generated by the ordinary same_name_group tier, and their matching
    // middle/home signatures used to fall through to 'skip'.
    await seedLicenses(db, [
      { first: 'Andy', last: 'Gamboa', licensingState: 'NV', homeState: 'NV', number: 'A0208226', cert: 'Certified Residential' },
      { first: 'Andy', last: 'Gamboa', licensingState: 'NV', homeState: 'NV', number: 'A0209367', cert: 'Certified Residential' },
      { first: 'Andy', last: 'Gamboa', licensingState: 'AZ', homeState: 'NV', number: '55001',    cert: 'Certified Residential' },
    ])
    const { rows: identities } = await db.query(
      `select match_key, licensing_state, same_state_split from appraiser_state_identities order by match_key`)
    assert.equal(identities.length, 3)
    assert.ok(identities.every((i) => i.same_state_split),
      'the whole base cluster is marked split, including the unconflicted AZ licence')

    const rows = await candidates(db)
    const crossState = rows.filter((r) => r.source_tier === 'same_name_group')
    assert.equal(crossState.length, 2, 'the two AZ-vs-NV pairs are generated by the ordinary tier')
    for (const row of crossState) {
      assert.notEqual(tierOf(row), 'skip',
        'both sides carry same_state_split, so it must never fall through to skip')
    }

    const sameState = rows.filter((r) => r.source_tier === 'same_state_split_pair')
    assert.equal(sameState.length, 1, 'the two NV identities also pair, via the exception')
    assert.notEqual(tierOf(sameState[0]), 'skip')
  } finally {
    await db.close()
  }
})

// This test previously asserted the OPPOSITE of its first case: that the
// same_state_split override beat the unconditional suffix skip. It did -- and
// that was the bug. An explicit IV-vs-V pair with a same_state_split flag was
// re-labelled 'possible_upgrade' and queued BY DEFAULT, so a "same" verdict
// could permanently merge a father and son that Stage 1 had correctly kept
// apart. The override exists to rescue pairs with NO distinguishing evidence;
// two different generational suffixes are distinguishing evidence.
test('same_state_split rescues an evidence-free pair, but never overrides an explicit suffix conflict', () => {
  assert.equal(
    tierOf({
      source_tier: 'same_name_group',
      a_middle_sig: '', b_middle_sig: '',
      a_home_sig: '', b_home_sig: '',
      a_suffix_sig: 'IV', b_suffix_sig: 'V',
      a_same_state_split: true, b_same_state_split: false,
      a_cert: 'Licensed', b_cert: 'Certified Residential',
    }),
    'skip',
    'IV vs V is two people whatever else the row says -- it must never be askable',
  )
  assert.equal(
    tierOf({
      source_tier: 'same_state_split_pair',
      a_middle_sig: '', b_middle_sig: '',
      a_home_sig: '', b_home_sig: '',
      a_suffix_sig: 'IV', b_suffix_sig: 'V',
      a_same_state_split: true, b_same_state_split: true,
      a_cert: 'Licensed', b_cert: 'Certified Residential',
    }),
    'skip',
    'not even the tier built for step-3 residuals may re-ask a suffix conflict',
  )
  // The genuinely evidence-free case the override DOES exist for still works.
  assert.notEqual(
    tierOf({
      source_tier: 'same_name_group',
      a_middle_sig: '', b_middle_sig: '',
      a_home_sig: '', b_home_sig: '',
      a_suffix_sig: '', b_suffix_sig: '',
      a_same_state_split: false, b_same_state_split: true,
      a_cert: 'Licensed', b_cert: 'Licensed',
    }),
    'skip',
  )
})

// Finding 3: two explicit, DIFFERENT middle initials used to reach 'skip' only
// by falling off the end of the tier chain, so any earlier tier could claim the
// pair first. A '?' suffix on either side did exactly that -- 'missing_suffix'
// is on by default, so `a|black|c|NJ|?|` vs `a|black|m|NC|JR|` was really asked.
test('an explicit middle-initial conflict is terminal, whatever the suffix signatures say', () => {
  for (const [asfx, bsfx, why] of [
    ['?', 'JR', 'a missing suffix must not let a middle conflict jump the queue'],
    ['JR', '?', 'nor in the other order'],
    ['', '', 'and with no suffix evidence at all it is still two people'],
    ['JR', 'JR', 'even when the suffixes agree'],
  ]) {
    assert.equal(
      tierOf({
        source_tier: 'same_name_group',
        a_middle_sig: 'c', b_middle_sig: 'm',
        a_home_sig: 'NJ', b_home_sig: 'NC',
        a_suffix_sig: asfx, b_suffix_sig: bsfx,
      }),
      'skip',
      why,
    )
  }
  assert.equal(
    tierOf({
      source_tier: 'same_state_split_pair',
      a_middle_sig: 'c', b_middle_sig: 'm',
      a_home_sig: '', b_home_sig: '',
      a_suffix_sig: '?', b_suffix_sig: 'JR',
      a_same_state_split: true, b_same_state_split: true,
      a_cert: 'Licensed', b_cert: 'Certified Residential',
    }),
    'skip',
    'the same_state_split override may not revive a middle-initial conflict either',
  )
})

test('a cross-given-name pair is still asked about, middle initials or not', () => {
  // The middle-initial skip is scoped to ONE (given_name, surname) group.
  // 'name_similar' exists to ask about jeff/jeffrey, whose middle signatures
  // are computed in two different groups and are not comparable.
  assert.equal(
    tierOf({
      source_tier: 'name_similar',
      a_middle_sig: 'c', b_middle_sig: 'm',
      a_home_sig: '', b_home_sig: '',
      a_suffix_sig: '', b_suffix_sig: '',
    }),
    'name_similar',
  )
})

// --- pair-level geography -------------------------------------------------

test('toPair leaves adjacency to the geography renderer instead of exposing an unused fact', () => {
  const base = { a_first: 'David', a_last: 'Mason', b_first: 'David', b_last: 'Mason' }
  const near = toPair({ ...base, a_state: 'NJ', b_state: 'NY', home_distance_miles: '152' })
  assert.ok(!('adjacent' in near.geo))
  assert.equal(near.geo.distanceMiles, 152)

  const far = toPair({ ...base, a_state: 'OR', b_state: 'FL', home_distance_miles: '2680' })
  assert.ok(!('adjacent' in far.geo))
  assert.equal(far.geo.distanceMiles, 2680)
})

// pg returns numeric as a string; Number() must run or the prompt prints a
// quoted value and Math.round chokes.
test('toPair coerces the numeric distance pg hands back as a string', () => {
  const pair = toPair({ a_state: 'NJ', b_state: 'NY', home_distance_miles: '0' })
  assert.equal(pair.geo.distanceMiles, 0)
  assert.equal(typeof pair.geo.distanceMiles, 'number')
})

test('toPair reports a missing distance as null, never NaN or 0', () => {
  for (const value of [null, undefined]) {
    const pair = toPair({ a_state: 'NJ', b_state: 'NY', home_distance_miles: value })
    assert.equal(pair.geo.distanceMiles, null)
  }
})

test('toPair carries address occupancy as a number', () => {
  const pair = toPair({ a_state: 'OR', b_state: 'OR', street_similarity: '0.950', address_holders: '82' })
  assert.equal(pair.geo.streetSimilarity, 0.95)
  assert.equal(pair.geo.addressHolders, 82)
})

test('toPair reports unknown occupancy as null, not zero', () => {
  const pair = toPair({ a_state: 'OR', b_state: 'OR', address_holders: null })
  assert.equal(pair.geo.addressHolders, null)
})

// --- sampling ---------------------------------------------------------------
//
// The candidate query has no ORDER BY and returns pairs grouped by name, so a
// bare `--limit 15` samples fifteen consecutive "Aaron A..." rows. That is a
// fine way to start a batch and a poor way to judge a model on a small sample,
// which is exactly what the README tells you to do before trusting a full year.

test('shuffleQueue is a permutation, losing and inventing nothing', () => {
  const rows = Array.from({ length: 50 }, (_, i) => ({ id: i }))
  const out = shuffleQueue(rows, 7)
  assert.equal(out.length, rows.length)
  assert.deepEqual(out.map((r) => r.id).sort((a, b) => a - b), rows.map((r) => r.id))
})

test('shuffleQueue does not mutate its input', () => {
  const rows = Array.from({ length: 30 }, (_, i) => ({ id: i }))
  const before = rows.map((r) => r.id)
  shuffleQueue(rows, 3)
  assert.deepEqual(rows.map((r) => r.id), before)
})

// Reproducible on purpose: comparing two prompt versions is only meaningful on
// the same pairs, so the seed has to pin the sample.
test('the same seed gives the same sample, a different seed a different one', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i }))
  assert.deepEqual(shuffleQueue(rows, 42), shuffleQueue(rows, 42))
  assert.notDeepEqual(shuffleQueue(rows, 42), shuffleQueue(rows, 43))
})

test('shuffleQueue actually reorders rather than returning the input order', () => {
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i }))
  const out = shuffleQueue(rows, 1)
  const moved = out.filter((r, i) => r.id !== i).length
  assert.ok(moved > 150, `expected most rows to move, only ${moved} did`)
})

test('shuffleQueue handles empty and single-row queues', () => {
  assert.deepEqual(shuffleQueue([], 1), [])
  assert.deepEqual(shuffleQueue([{ id: 1 }], 1), [{ id: 1 }])
})
