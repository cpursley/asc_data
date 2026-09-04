import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { startTestBackend } from './lib/test_backend.mjs'

const migrationUrl = new URL('../supabase/migrations/20260903100751_workshop.sql', import.meta.url)

const restrictedRoleFunctionAllowlist = new Set([
  'appraiser_given_name(text)',
  'appraiser_license_key(text,uuid)',
  'appraiser_middle_token(text,text)',
  'format_us_address(text,text,text,text)',
  'normalize_suffix(text)',
])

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
    await db.query('select public.refresh_appraisers()')
    const { rows } = await db.query(
      `select license_count, state_count, match_method, identity_confidence, market_coverage
       from appraisers where match_key = 'jane|doe||||'`
    )
    assert.equal(Number(rows[0].license_count), 2)
    assert.equal(Number(rows[0].state_count), 2)
    assert.equal(rows[0].match_method, 'name_middle_geo')
    assert.equal(rows[0].identity_confidence, 'high')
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

test('restricted roles can read analysis but cannot mutate data or refresh it', async () => {
  await withDb(async (db) => {
    await db.query(`
      insert into public.dataset_load
        (id, dataset, year, source, version, row_count, location_filter)
      values
        ('00000000-0000-4000-8000-000000000097', 'asc', 2025, 'test', 'test', 1, 'all')
    `)
    await db.query(`
      insert into public.asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type,
        status, first_name, last_name
      ) values (
        '00000000-0000-4000-8000-000000000097', 2025, 'TX', '1',
        'Certified General', 'Active', 'Jane', 'Doe'
      )
    `)

    const { rows } = await db.query(`
      select
        has_table_privilege('anon', 'public.appraiser_match_decision', 'INSERT') as anon_decide,
        has_table_privilege('authenticated', 'public.asc_licenses_raw', 'DELETE') as auth_delete,
        has_table_privilege('anon', 'public.appraisers', 'SELECT') as anon_read,
        has_table_privilege('authenticated', 'public.appraiser_match_conflicts', 'SELECT') as auth_conflict_read,
        has_function_privilege('anon', 'public.refresh_appraisers()', 'EXECUTE') as anon_refresh,
        has_function_privilege('authenticated', 'public.refresh_appraisers()', 'EXECUTE') as auth_refresh,
        has_function_privilege('service_role', 'public.refresh_appraisers()', 'EXECUTE') as service_refresh
    `)

    assert.deepEqual(rows[0], {
      anon_decide: false,
      auth_delete: false,
      anon_read: true,
      auth_conflict_read: true,
      anon_refresh: false,
      auth_refresh: false,
      service_refresh: true,
    })

    try {
      await db.query('set role anon')
      await db.query('select count(*) from public.appraisers')
      const analysis = await db.query('select count(*) from public.appraiser_state_identities')
      assert.equal(Number(analysis.rows[0].count), 1)
      await assert.rejects(
        () => db.query(`insert into public.appraiser_match_decision
          (load_id, year, key_a, key_b, verdict)
          values ('00000000-0000-4000-8000-000000000099', 2025, 'a', 'b', 'same')`),
        /permission denied/i,
      )
      await assert.rejects(
        () => db.query('select public.refresh_appraisers()'),
        /permission denied/i,
      )
      await assert.rejects(
        () => db.query(`select public.normalize_name('Jane')`),
        /permission denied/i,
      )
    } finally {
      await db.query('reset role')
    }

    try {
      await db.query('set role authenticated')
      await assert.rejects(
        () => db.query(`delete from public.asc_licenses_raw`),
        /permission denied/i,
      )
      await assert.rejects(
        () => db.query(`select public.try_date('2025-01-01')`),
        /permission denied/i,
      )
    } finally {
      await db.query('reset role')
    }
  })
})

test('service_role can mutate data and refresh materialized analysis', async () => {
  await withDb(async (db) => {
    try {
      await db.query('set role service_role')
      await db.query(`
        insert into public.dataset_load
          (id, dataset, year, source, version, row_count, location_filter)
        values
          ('00000000-0000-4000-8000-000000000098', 'asc', 2025, 'test', 'test', 0, 'all')
      `)
      await db.query('select public.refresh_appraisers()')
      await db.query(`
        delete from public.dataset_load
        where id = '00000000-0000-4000-8000-000000000098'
      `)
    } finally {
      await db.query('reset role')
    }
  })
})

test('default table and sequence privileges keep future relations private and service-writable', async () => {
  await withDb(async (db) => {
    await db.query(`
      create table public.privilege_probe (
        id bigint generated always as identity primary key
      )
    `)

    const { rows } = await db.query(`
      select
        has_table_privilege('anon', 'public.privilege_probe', 'SELECT') as anon_read,
        has_table_privilege('authenticated', 'public.privilege_probe', 'INSERT') as auth_insert,
        has_table_privilege('service_role', 'public.privilege_probe', 'INSERT') as service_insert,
        has_sequence_privilege(
          'service_role',
          pg_get_serial_sequence('public.privilege_probe', 'id'),
          'USAGE'
        ) as service_sequence
    `)
    assert.deepEqual(rows[0], {
      anon_read: false,
      auth_insert: false,
      service_insert: true,
      service_sequence: true,
    })

    try {
      await db.query('set role service_role')
      await db.query('insert into public.privilege_probe default values')
    } finally {
      await db.query('reset role')
    }
  })
})

test('every public function follows the restricted-role execution allowlist', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select
        p.oid::regprocedure::text as signature,
        p.prosecdef as security_definer,
        has_function_privilege('anon', p.oid, 'EXECUTE') as anon_execute,
        has_function_privilege('authenticated', p.oid, 'EXECUTE') as auth_execute
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public'
      order by signature
    `)

    assert.ok(rows.length > 0)
    for (const row of rows) {
      const expected = restrictedRoleFunctionAllowlist.has(row.signature)
      assert.equal(row.anon_execute, expected, `anon EXECUTE on ${row.signature}`)
      assert.equal(row.auth_execute, expected, `authenticated EXECUTE on ${row.signature}`)
      if (row.security_definer) {
        assert.equal(row.anon_execute, false, `anon must not execute SECURITY DEFINER ${row.signature}`)
        assert.equal(row.auth_execute, false, `authenticated must not execute SECURITY DEFINER ${row.signature}`)
      }
    }
  })
})

test('migration ends function privilege setup with an explicit execution boundary', async () => {
  const sql = await readFile(migrationUrl, 'utf8')
  const defaultFunctionPolicy = sql.lastIndexOf(
    'ALTER DEFAULT PRIVILEGES IN SCHEMA public\n  GRANT EXECUTE ON FUNCTIONS TO service_role;',
  )
  const terminalRevoke = sql.lastIndexOf(
    'REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public\n  FROM PUBLIC, anon, authenticated;',
  )
  const safeHelperGrant = sql.lastIndexOf('GRANT EXECUTE ON FUNCTION\n  public.normalize_suffix(text),')
  const serviceGrant = sql.lastIndexOf(
    'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO service_role;',
  )

  assert.ok(defaultFunctionPolicy >= 0, 'default function policy must be explicit')
  assert.ok(terminalRevoke > defaultFunctionPolicy, 'explicit revoke must follow default ACL setup')
  assert.ok(safeHelperGrant > terminalRevoke, 'safe helper allowlist must follow the revoke')
  assert.ok(serviceGrant > terminalRevoke, 'service_role execution grant must follow the revoke')
})
