import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { basename, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildInserts, quoteSql } from './lib/csv_to_inserts.mjs'
import { parseGeoFilter, rowMatchesFilter, geoFilterLabel } from './lib/filters.mjs'
import { ASC_REQUIRED_HEADERS, assertAscHeaders } from './lib/asc_headers.mjs'
import { ascFileToRows } from './lib/asc_file.mjs'

const STAGING_COLUMNS = [
  'licensing_state',
  'license_number',
  'first_name',
  'middle_name',
  'last_name',
  'name_suffix',
  'effective_date',
  'expiration_date',
  'certification_type',
  'status',
  'company_name',
  'telephone_number',
  'street_address',
  'city',
  'state',
  'county',
  'zip_code',
  'aqb',
  'disciplinary_action',
  'disciplinary_start',
  'disciplinary_end',
  'year',
]

const FILTER_WARNING =
  'warning: --state/--city is set; out-of-area licenses are dropped, so multi-state appraisers look more local than they are.'

function cell(row, index, name) {
  if (index.get(name) == null) return ''
  const value = row[index.get(name)]
  return value == null ? '' : String(value)
}

function buildLicenseSql(loadId, yearNum) {
  const idLit = quoteSql(loadId)
  return `INSERT INTO asc_licenses_raw (
  load_id, year,
  licensing_state, license_number, certification_type, status,
  effective_date, expiration_date, aqb_compliant,
  first_name_raw, middle_name_raw, last_name_raw, suffix_raw,
  first_name, middle_name, last_name,
  company_name_raw, company_name,
  phone_raw, phone_number,
  address_raw, city_raw, city_name,
  state_raw, address_state,
  county_raw, county_name,
  zip_raw, zip_code,
  disciplinary_action, disciplinary_start_date, disciplinary_end_date
)
SELECT
  ${idLit}::uuid,
  year::integer,
  NULLIF(upper(trim(licensing_state)), ''),
  NULLIF(trim(license_number), ''),
  NULLIF(trim(certification_type), '')::certification_type,
  NULLIF(trim(status), ''),
  try_date(effective_date),
  try_date(expiration_date),
  NULLIF(trim(aqb), ''),
  NULLIF(trim(first_name), ''),
  NULLIF(trim(middle_name), ''),
  NULLIF(trim(last_name), ''),
  NULLIF(trim(name_suffix), ''),
  normalize_name(first_name),
  normalize_name(middle_name),
  normalize_name(last_name),
  NULLIF(trim(company_name), ''),
  CASE
    WHEN NULLIF(trim(company_name), '') IS NULL THEN NULL
    ELSE NULLIF(trim(initcap(regexp_replace(
      regexp_replace(
        regexp_replace(trim(company_name), '(LLC|INC|CORP|LTD|PC|PA|LP|LLP)\\.?\\s*$', '', 'gi'),
        '[^A-Za-z0-9\\s]', ' ', 'g'
      ),
      '\\s+', ' ', 'g'
    ))), '')
  END,
  NULLIF(trim(telephone_number), ''),
  normalize_us_phone(telephone_number),
  NULLIF(trim(street_address), ''),
  NULLIF(trim(city), ''),
  NULLIF(trim(initcap(lower(trim(city)))), ''),
  NULLIF(trim(state), ''),
  NULLIF(upper(trim(state)), ''),
  NULLIF(trim(county), ''),
  NULLIF(initcap(trim(county)), ''),
  NULLIF(trim(zip_code), ''),
  normalize_zip(zip_code),
  NULLIF(trim(disciplinary_action), ''),
  try_date(disciplinary_start),
  try_date(disciplinary_end)
FROM _asc_staging;`
}

/**
 * @param {{
 *   exec: (sql: string) => Promise<unknown>,
 *   query: (sql: string) => Promise<{ rows: object[] }>,
 *   fileBuffer: Buffer,
 *   year: number,
 *   state?: string | null,
 *   city?: string | null,
 *   source: string,
 * }} opts
 * @returns {Promise<{ licenseCount: number, appraiserCount: number, duplicateCount: number, location: string }>}
 */
export async function loadAsc({ exec, query, fileBuffer, year, state, city, source }) {
  const yearNum = Number(year)
  if (!Number.isInteger(yearNum)) {
    throw new Error(`invalid --year: ${year}`)
  }
  const filter = parseGeoFilter({ state, city })
  const location = geoFilterLabel(filter)

  const rows = await ascFileToRows(fileBuffer)
  if (!rows.length) {
    throw new Error('missing ASC columns: ' + ASC_REQUIRED_HEADERS.join(', '))
  }
  const header = rows[0].map((h) => h.replace(/^\uFEFF/, ''))
  assertAscHeaders(header)

  const index = new Map(header.map((name, i) => [name, i]))
  const matched = []
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    const licensingState = cell(row, index, 'Licensing State')
    const cityName = cell(row, index, 'City')
    const addressState = cell(row, index, 'State')
    if (
      !rowMatchesFilter(
        { licensingState, cityName, addressState: addressState || null },
        filter,
      )
    ) {
      continue
    }
    matched.push(row)
  }

  const byKey = new Map()
  let duplicateCount = 0
  for (const row of matched) {
    const licensingState = cell(row, index, 'Licensing State').trim()
    const licenseNumber = cell(row, index, 'State License Number').trim()
    const certType = cell(row, index, 'License Certificate Type').trim()
    const key = `${yearNum}|${licensingState.toUpperCase()}|${licenseNumber}|${certType}`
    if (byKey.has(key)) duplicateCount += 1
    byKey.set(key, row)
  }

  const kept = []
  for (const row of byKey.values()) {
    const licensingState = cell(row, index, 'Licensing State').trim()
    const licenseNumber = cell(row, index, 'State License Number').trim()
    if (!licensingState || !licenseNumber) continue
    kept.push(row)
  }

  const loadId = randomUUID()
  const version = basename(String(source ?? ''))
  const stagingHeader = STAGING_COLUMNS
  const stagingRows = kept.map((row) => [
    cell(row, index, 'Licensing State'),
    cell(row, index, 'State License Number'),
    cell(row, index, 'First Name'),
    cell(row, index, 'Middle Name'),
    cell(row, index, 'Last Name'),
    cell(row, index, 'Name Suffix'),
    cell(row, index, 'Effective Date of License'),
    cell(row, index, 'Expiration Date of License'),
    cell(row, index, 'License Certificate Type'),
    cell(row, index, 'Status'),
    cell(row, index, 'Company Name'),
    cell(row, index, 'Telephone Number'),
    cell(row, index, 'Street Address'),
    cell(row, index, 'City'),
    cell(row, index, 'State'),
    cell(row, index, 'County'),
    cell(row, index, 'Zip Code'),
    cell(row, index, 'Conforms to AQB Criteria'),
    cell(row, index, 'Disciplinary Action'),
    cell(row, index, 'Disciplinary Action Effective Date'),
    cell(row, index, 'Disciplinary Action Ending Date'),
    String(yearNum),
  ])

  const stagingCols = STAGING_COLUMNS.map((c) => `${c} text`).join(',\n  ')
  const parts = [
    'BEGIN',
    // Match refresh_appraisers()'s parent-first lock order before mutating any
    // graph input. ROW EXCLUSIVE is the mode these writes would acquire
    // individually and is held until COMMIT.
    'LOCK TABLE public.dataset_load, public.asc_licenses_raw, public.appraiser_match_decision IN ROW EXCLUSIVE MODE',
    `DELETE FROM asc_licenses_raw WHERE year = ${yearNum}`,
    // The dataset parent delete cascades decisions; year is ASC-only.
    `DELETE FROM dataset_load WHERE year = ${yearNum}`,
    `INSERT INTO dataset_load (id, dataset, year, source, version, row_count, location_filter)
VALUES (${quoteSql(loadId)}, 'asc'::dataset_kind, ${yearNum}, ${quoteSql(source)}, ${quoteSql(version)}, 0, ${quoteSql(location)})`,
    'DROP TABLE IF EXISTS _asc_staging',
    // pgmem cannot CREATE TEMP TABLE; unlogged-equivalent session table, dropped below.
    `CREATE TABLE _asc_staging (\n  ${stagingCols}\n)`,
  ]

  const inserts = buildInserts('_asc_staging', [stagingHeader, ...stagingRows])
  if (inserts) parts.push(inserts.replace(/;?\s*$/, ''))

  parts.push(buildLicenseSql(loadId, yearNum).replace(/;?\s*$/, ''))
  parts.push(
    `UPDATE dataset_load SET row_count = (SELECT count(*) FROM asc_licenses_raw WHERE year = ${yearNum}) WHERE id = ${quoteSql(loadId)}`,
  )
  parts.push('DROP TABLE IF EXISTS _asc_staging')
  parts.push('COMMIT')

  const sql = parts.map((p) => (p.endsWith(';') ? p : `${p};`)).join('\n')
  await exec(sql)

  // Outside the transaction, and not optional: the identity views filter on
  // lower(status), an expression the planner cannot estimate without the
  // asc_licenses_raw_status statistics object -- which is empty until something
  // analyses the table. Waiting for autovacuum would leave the first Stage-2
  // run planning a 63k x 63k nested loop.
  await exec('ANALYZE public.asc_licenses_raw')

  // appraisers is a materialized view: the import above changed
  // asc_licenses_raw, so the matview is stale until refreshed. Do this before
  // the appraiserCount read just below, or it would report last year's number.
  await exec('SELECT public.refresh_appraisers()')

  const app = await query(
    `select count(*)::int as n from appraisers where year = ${yearNum}`,
  )
  return {
    licenseCount: kept.length,
    appraiserCount: Number(app.rows[0].n),
    duplicateCount,
    location,
  }
}

function parseArgs(argv) {
  let year = null
  let state = null
  let city = null
  const positionals = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--year') {
      year = argv[++i]
      continue
    }
    if (arg.startsWith('--year=')) {
      year = arg.slice('--year='.length)
      continue
    }
    if (arg === '--state') {
      state = argv[++i]
      continue
    }
    if (arg.startsWith('--state=')) {
      state = arg.slice('--state='.length)
      continue
    }
    if (arg === '--city') {
      city = argv[++i]
      continue
    }
    if (arg.startsWith('--city=')) {
      city = arg.slice('--city='.length)
      continue
    }
    if (arg.startsWith('-')) {
      throw new Error(`unknown argument: ${arg}`)
    }
    positionals.push(arg)
  }
  return { year, state, city, file: positionals.at(-1) ?? null }
}

async function connectCli() {
  try {
    const dbMod = await import(new URL('./lib/db.mjs', import.meta.url))
    const db = await dbMod.connectFromEnv()
    return {
      query: db.query,
      exec: db.exec ?? ((sql) => db.query(sql)),
      close: db.close,
    }
  } catch (err) {
    if (err && err.code !== 'ERR_MODULE_NOT_FOUND') throw err
    if (!process.env.DATABASE_URL) {
      throw new Error('DATABASE_URL is required')
    }
    const pg = await import('pg')
    const Client = pg.default.Client
    const client = new Client({ connectionString: process.env.DATABASE_URL })
    await client.connect()
    return {
      query: (sql) => client.query(sql),
      exec: (sql) => client.query(sql),
      close: () => client.end(),
    }
  }
}

async function main(argv) {
  let parsed
  try {
    parsed = parseArgs(argv)
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
    return
  }

  if (parsed.year == null || parsed.year === '') {
    console.error('missing --year')
    process.exitCode = 1
    return
  }
  const yearNum = Number(parsed.year)
  if (!Number.isInteger(yearNum)) {
    console.error(`invalid --year: ${parsed.year}`)
    process.exitCode = 1
    return
  }
  if (!parsed.file) {
    console.error('missing file path')
    process.exitCode = 1
    return
  }
  const filePath = resolve(parsed.file)
  if (!existsSync(filePath)) {
    console.error(`file not found: ${parsed.file}`)
    process.exitCode = 1
    return
  }

  let filter
  try {
    filter = parseGeoFilter({ state: parsed.state, city: parsed.city })
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
    return
  }
  if (filter.state || filter.city) {
    console.error(FILTER_WARNING)
  }

  let fileBuffer
  try {
    fileBuffer = readFileSync(filePath)
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
    return
  }

  let db
  try {
    db = await connectCli()
    const result = await loadAsc({
      exec: db.exec,
      query: db.query,
      fileBuffer,
      year: yearNum,
      state: parsed.state,
      city: parsed.city,
      source: parsed.file,
    })
    console.log(
      JSON.stringify({
        licenseCount: result.licenseCount,
        appraiserCount: result.appraiserCount,
        duplicateCount: result.duplicateCount,
        location: result.location,
      }),
    )
  } catch (err) {
    console.error(err.message)
    process.exitCode = 1
  } finally {
    if (db) await db.close()
  }
}

const entry = process.argv[1]
if (entry && import.meta.url === pathToFileURL(resolve(entry)).href) {
  await main(process.argv.slice(2))
}
