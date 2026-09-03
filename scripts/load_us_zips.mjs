import { execFile as execFileCb } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile, readdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { parseCsv } from './lib/csv.mjs'
import { buildInserts, quoteSql } from './lib/csv_to_inserts.mjs'
import { connectFromEnv } from './lib/db.mjs'

const execFile = promisify(execFileCb)

const FALLBACK_VERSION = '1.95.1'
const SIMPLEMAPS_PAGE = 'https://simplemaps.com/data/us-zips'
const ATTRIBUTION_URL = 'https://simplemaps.com/data/us-zips'
const VERSION_RE = /simplemaps_uszips_basicv(\d+\.\d+\.\d+)\.zip/g
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

const BROWSER_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: SIMPLEMAPS_PAGE,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
}

function typedInsertSql(numericType) {
  return `
INSERT INTO us_zip_data (
  zip, lat, lng, city, state_id, state_name, zcta, parent_zcta,
  population, density, county_fips, county_name, county_weights,
  county_names_all, county_fips_all, imprecise, military, timezone
)
SELECT
  zip,
  NULLIF(lat, '')::${numericType},
  NULLIF(lng, '')::${numericType},
  city,
  state_id,
  state_name,
  zcta = 'TRUE',
  NULLIF(parent_zcta, ''),
  NULLIF(population, '')::integer,
  NULLIF(density, '')::${numericType},
  NULLIF(county_fips, ''),
  NULLIF(county_name, ''),
  NULLIF(county_weights, '')::jsonb,
  NULLIF(county_names_all, ''),
  NULLIF(county_fips_all, ''),
  imprecise = 'TRUE',
  military = 'TRUE',
  NULLIF(timezone, '')
FROM _uszips_staging
`.trim()
}

function buildLoadSql({ stagingCols, inserts, source, version, useTemp, useTruncate, numericType }) {
  const parts = ['BEGIN']
  if (useTemp) {
    parts.push(`CREATE TEMP TABLE _uszips_staging (${stagingCols})`)
  } else {
    parts.push('DROP TABLE IF EXISTS _uszips_staging')
    parts.push(`CREATE TABLE _uszips_staging (${stagingCols})`)
  }
  if (inserts) {
    parts.push(inserts.replace(/;+\s*$/, ''))
  }
  parts.push(useTruncate ? 'TRUNCATE us_zip_data' : 'DELETE FROM us_zip_data')
  parts.push(typedInsertSql(numericType))
  parts.push(`DELETE FROM dataset_load WHERE dataset = 'us_zips'`)
  parts.push(
    `INSERT INTO dataset_load (dataset, year, source, version, row_count, location_filter) SELECT 'us_zips'::dataset_kind, NULL, ${quoteSql(source)}, ${quoteSql(version)}, COUNT(*), NULL FROM us_zip_data`,
  )
  if (!useTemp) {
    parts.push('DROP TABLE IF EXISTS _uszips_staging')
  }
  parts.push('COMMIT')
  return parts.join(';\n') + ';'
}

/**
 * Load SimpleMaps US ZIP CSV into us_zip_data in one transaction.
 * @param {{ exec: (sql: string) => Promise<unknown>, query: (sql: string) => Promise<{ rows: any[] }>, csvText: string, source: string, version: string }} opts
 * @returns {Promise<{ rowCount: number }>}
 */
export async function loadUsZips({ exec, query, csvText, source, version }) {
  const rows = parseCsv(csvText)
  if (!rows.length) {
    throw new Error('uszips csv is empty')
  }
  const header = rows[0]
  for (const col of header) {
    if (!IDENT_RE.test(col)) {
      throw new Error(`unsafe column name: ${col}`)
    }
  }
  const stagingCols = header.map((col) => `${col} TEXT`).join(', ')
  const inserts = buildInserts('_uszips_staging', rows)
  // Prefer spec SQL (TEMP + TRUNCATE + ::numeric). pg-mem lacks TEMP TABLE and
  // numeric(8,5) text casts, so fall back while keeping the same load semantics.
  const opts = { useTemp: true, useTruncate: true, numericType: 'numeric' }
  let lastErr
  for (let i = 0; i < 4; i++) {
    try {
      await exec(buildLoadSql({ stagingCols, inserts, source, version, ...opts }))
      lastErr = null
      break
    } catch (err) {
      lastErr = err
      try {
        await exec('ROLLBACK')
      } catch {
        // no open transaction
      }
      const msg = String(err?.message ?? err)
      if (/temporary/i.test(msg) && opts.useTemp) {
        opts.useTemp = false
        continue
      }
      if (/TRUNCATE/i.test(msg) && opts.useTruncate) {
        opts.useTruncate = false
        continue
      }
      if ((/trim is not a function/i.test(msg) || /Not supported/i.test(msg)) && opts.numericType === 'numeric') {
        opts.numericType = 'double precision'
        continue
      }
      throw err
    }
  }
  if (lastErr) {
    throw lastErr
  }
  const counted = await query('SELECT count(*)::int AS n FROM us_zip_data')
  return { rowCount: Number(counted.rows[0].n) }
}

function zipDownloadUrl(version) {
  return `https://simplemaps.com/static/data/us-zips/${version}/basic/simplemaps_uszips_basicv${version}.zip`
}

function compareSemver(a, b) {
  const pa = a.split('.').map(Number)
  const pb = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

async function detectLatestVersion() {
  const res = await fetch(SIMPLEMAPS_PAGE, { headers: BROWSER_HEADERS })
  if (!res.ok) {
    throw new Error(`version page HTTP ${res.status}`)
  }
  const html = await res.text()
  const versions = [...html.matchAll(VERSION_RE)].map((m) => m[1])
  if (!versions.length) {
    throw new Error('no simplemaps_uszips_basicvX.Y.Z.zip on version page')
  }
  versions.sort(compareSemver)
  return versions[versions.length - 1]
}

function downloadFailed(err) {
  console.error(err instanceof Error ? err.message : String(err))
  console.error(
    'Download failed. Retry with a local file:\n  US_ZIPS_FILE=/path/to/simplemaps_uszips_basicv1.zip pnpm load-zips\n  (zip, unzipped folder, or uszips.csv all work)',
  )
  process.exit(1)
}

async function findUszipsCsv(dir) {
  const entries = await readdir(dir, { withFileTypes: true })
  for (const entry of entries) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      const nested = await findUszipsCsv(p)
      if (nested) return nested
    } else if (entry.name === 'uszips.csv') {
      return p
    }
  }
  return null
}

function versionFromPath(p) {
  const m = String(p).match(/basicv([0-9]+(?:\.[0-9]+)*)/i)
  return m ? m[1] : null
}

async function readCsvFromDir(dir, source, version) {
  const csvPath = await findUszipsCsv(dir)
  if (!csvPath) {
    throw new Error(`uszips.csv not found in ${dir}`)
  }
  return {
    csvText: await readFile(csvPath, 'utf8'),
    source,
    version,
  }
}

/** Resolve a user path: .zip (unzip), directory with uszips.csv, or uszips.csv. */
export async function resolveLocalUsZips(local) {
  const version = process.env.US_ZIPS_VERSION ?? versionFromPath(local) ?? 'local'
  let st
  try {
    st = await stat(local)
  } catch {
    if (extname(local).toLowerCase() === '.zip') {
      const dir = local.slice(0, -4)
      try {
        if ((await stat(dir)).isDirectory()) {
          return readCsvFromDir(dir, local, version)
        }
      } catch {
        /* not an extracted folder */
      }
    }
    throw new Error(`US_ZIPS_FILE not found: ${local}`)
  }
  if (st.isDirectory()) {
    return readCsvFromDir(local, local, version)
  }
  const ext = extname(local).toLowerCase()
  if (ext === '.csv') {
    return {
      csvText: await readFile(local, 'utf8'),
      source: local,
      version,
    }
  }
  if (ext === '.zip') {
    return {
      csvText: await unzipToCsv(local),
      source: local,
      version,
    }
  }
  throw new Error(
    `US_ZIPS_FILE must be a .zip, a .csv, or a folder containing uszips.csv: ${local}`,
  )
}

async function unzipToCsv(zipPath) {
  const dir = await mkdtemp(join(tmpdir(), 'uszips-'))
  try {
    await execFile('unzip', ['-o', '-q', zipPath, '-d', dir])
    const csvPath = await findUszipsCsv(dir)
    if (!csvPath) {
      throw new Error(`uszips.csv not found in ${zipPath}`)
    }
    return await readFile(csvPath, 'utf8')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function resolveCsv() {
  const local = process.env.US_ZIPS_FILE
  if (local) {
    return resolveLocalUsZips(local)
  }

  let version = process.env.US_ZIPS_VERSION
  if (!version) {
    try {
      version = await detectLatestVersion()
    } catch {
      version = FALLBACK_VERSION
    }
  }

  const url = zipDownloadUrl(version)
  const dir = await mkdtemp(join(tmpdir(), 'uszips-dl-'))
  const zipPath = join(dir, `simplemaps_uszips_basicv${version}.zip`)
  try {
    const res = await fetch(url, { headers: BROWSER_HEADERS })
    if (!res.ok) {
      throw new Error(`download HTTP ${res.status} for ${url}`)
    }
    await writeFile(zipPath, Buffer.from(await res.arrayBuffer()))
    const csvText = await unzipToCsv(zipPath)
    return { csvText, source: url, version }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function main() {
  let resolved
  try {
    resolved = await resolveCsv()
  } catch (err) {
    downloadFailed(err)
  }
  const db = await connectFromEnv()
  try {
    const { rowCount } = await loadUsZips({
      exec: db.exec,
      query: db.query,
      csvText: resolved.csvText,
      source: resolved.source,
      version: resolved.version,
    })
    console.log(`zips_loaded ${rowCount}`)
    console.log(ATTRIBUTION_URL)
  } finally {
    await db.close()
  }
}

const entry = process.argv[1] && pathToFileURL(process.argv[1]).href
if (entry === import.meta.url) {
  main().catch((err) => {
    console.error(err)
    process.exit(1)
  })
}
