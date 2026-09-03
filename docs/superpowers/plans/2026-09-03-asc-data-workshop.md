# ASC Data Workshop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Turn this repo into a tinbase data workshop that loads yearly ASC registry dumps and SimpleMaps ZIPs, clusters licenses into unique `appraisers` per year, and is queryable in Studio.

**Architecture:** Schema in `supabase/migrations/` applied by current tinbase (native Postgres 17). CLI loaders convert Excel/CSV to all-text staging, then typed `INSERT`s (never `COPY FROM STDIN`). v1 matching is exact normalized first+last inside a year; raw export columns are kept for a later dedup matcher.

**Tech Stack:** Node 22+, pnpm, `tinbase@^0.10.0`, `pg`, `exceljs`, Node test runner (`node --test`).

**Spec:** `docs/superpowers/specs/2026-09-03-asc-data-workshop-design.md`

**Status:** Implementation is complete except git commit (never authorized). Steps below are checked when the work exists in the tree, including TDD fail/pass cycles that already ran. Commit steps stay open. Live names and a few shapes diverged from this plan — see **Shipped vs plan** at the end.

## Global Constraints

- Do not `git commit` or `git push` unless the user has explicitly authorized a commit in that session. If not authorized, skip the commit step, leave the working tree dirty, and print a suggested message.
- Do not mention third-party sample projects in code, comments, README, or commits.
- No PostGIS / geography types. No materialized views. No `COPY FROM STDIN` / `\copy`.
- `appraisers` are unique per `(year, match_key)`, not per state. `match_method` defaults to `exact_name`. `match_key` is `lower(first_name) || '|' || lower(last_name)`.
- UUID PKs; natural keys are unique indexes.
- Loaders require `DATABASE_URL`. Tests use an ephemeral in-process tinbase backend, never the developer `.tinbase/` dir.
- Do not commit ASC dumps, SimpleMaps zips, `.env`, or `.tinbase/`.
- RLS: `anon` may `SELECT` workshop tables (local-dev only). Document that.
- Replace `migrations/asc_data_2025.sql`; do not keep `GROUP BY first_name, last_name, state_code`.
- Census loaders, fuzzy matching, and a public UI are out of scope.

## File map

| File                                              | Responsibility                                             |
| ------------------------------------------------- | ---------------------------------------------------------- |
| `package.json`                                    | scripts, engines, deps (`tinbase`, `pg`, `exceljs`)        |
| `.gitignore`                                      | `.tinbase/`, `.env`, dumps, `node_modules`                 |
| `.env.example`                                    | `TINBASE_JWT_SECRET`, `DATABASE_URL`                       |
| `supabase/migrations/*_workshop.sql`              | functions, tables, indexes, views, grants                  |
| `scripts/lib/csv.mjs`                             | RFC 4180 CSV parse                                         |
| `scripts/lib/csv_to_inserts.mjs`                  | CSV → batched `INSERT` SQL (all-text staging)              |
| `scripts/lib/location.mjs`                        | `--location` parse + row filter                            |
| `scripts/lib/db.mjs`                              | `pg` client from `DATABASE_URL`; `query(sql)`              |
| `scripts/lib/test_backend.mjs`                    | ephemeral tinbase + `query` for tests                      |
| `scripts/lib/xlsx_to_csv.mjs`                     | Excel → CSV string                                         |
| `scripts/lib/asc_headers.mjs`                     | ASC Excel header map + required-column check               |
| `scripts/load_us_zips.mjs`                        | SimpleMaps download/load                                   |
| `scripts/load_asc.mjs`                            | ASC load + appraiser cluster                               |
| `scripts/dev.mjs`                                 | `tinbase start`, print/write `DATABASE_URL`                |
| `fixtures/asc_2025.csv`                           | two-state person, Jr/James pair, bad phone, TX-only person |
| `fixtures/asc_2026.csv`                           | one 2026 license (reload isolation)                        |
| `fixtures/uszips.csv`                             | handful of ZIPs including TX/FL used by ASC fixture        |
| `README.md`                                       | workshop usage + SimpleMaps attribution                    |
| `migrations/asc_data_2025.sql`                    | delete after new schema exists                             |

---

### Task 1: Scaffold and ephemeral test backend

**Files:**
- Create: `package.json`
- Create: `.gitignore`
- Create: `.env.example`
- Create: `supabase/migrations/.gitkeep` (replaced in Task 3)
- Create: `scripts/lib/test_backend.mjs`
- Create: `scripts/lib/test_backend.test.mjs`
- Modify: none

**Interfaces:**
- Consumes: none
- Produces:
  - `startTestBackend()` → `Promise<{ query: (sql: string) => Promise<{ rows: object[] }>, close: () => Promise<void> }>`
  - `package.json` scripts: `"test": "node --test scripts/**/*.test.mjs scripts/*.test.mjs"`
  - `"dev"` placeholder until Task 6: `"dev": "node --env-file-if-exists=.env scripts/dev.mjs"`

- [x] **Step 1: Write the failing test**

Create `scripts/lib/test_backend.test.mjs`:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestBackend } from './test_backend.mjs'

test('ephemeral backend applies SQL and returns rows', async () => {
  const db = await startTestBackend()
  try {
    const { rows } = await db.query('select 1 as n')
    assert.equal(rows[0].n, 1)
  } finally {
    await db.close()
  }
})
```

- [x] **Step 2: Run test to verify it fails**

Run: `node --test scripts/lib/test_backend.test.mjs`

Expected: FAIL with `Cannot find package 'tinbase'` or `startTestBackend is not a function`.

- [x] **Step 3: Write scaffold + minimal implementation**

`package.json`:

```json
{
  "name": "asc-data",
  "private": true,
  "type": "module",
  "license": "MIT",
  "packageManager": "pnpm@11.6.0",
  "engines": { "node": ">=22" },
  "scripts": {
    "dev": "node --env-file-if-exists=.env scripts/dev.mjs",
    "test": "node --test scripts/**/*.test.mjs scripts/*.test.mjs",
    "load-zips": "node --env-file-if-exists=.env scripts/load_us_zips.mjs",
    "load-asc": "node --env-file-if-exists=.env scripts/load_asc.mjs"
  },
  "dependencies": {
    "exceljs": "^4.4.0",
    "pg": "^8.16.0",
    "tinbase": "^0.10.0"
  }
}
```

`.gitignore`:

```
node_modules
.tinbase
.env
*.xlsx
data/
```

`.env.example`:

```
TINBASE_JWT_SECRET=
DATABASE_URL=
```

`scripts/lib/test_backend.mjs` — create an in-process tinbase backend (prefer `createBackend({ engine: 'pgmem' })` or `{ memory: true }` per the installed tinbase README). Expose `query` via the engine (`backend.engine.query` or equivalent discovered on the object). `close` must call `backend.close()`. Do not touch `.tinbase/` on disk.

If pgmem cannot `select 1`, use `--engine wasm` with `memory: true`. Lock whichever engine actually works in the test helper comment at the top of the file.

- [x] **Step 4: Install and run the test**

Run: `pnpm install && node --test scripts/lib/test_backend.test.mjs`

Expected: PASS

- [ ] **Step 5: Commit** (only if authorized)

```bash
git add package.json pnpm-lock.yaml .gitignore .env.example scripts/lib/test_backend.mjs scripts/lib/test_backend.test.mjs
git commit -m "Add tinbase workshop scaffold and ephemeral test backend"
```

---

### Task 2: CSV, SQL quoting, and location parse

**Files:**
- Create: `scripts/lib/csv.mjs`
- Create: `scripts/lib/csv.test.mjs`
- Create: `scripts/lib/csv_to_inserts.mjs`
- Create: `scripts/lib/csv_to_inserts.test.mjs`
- Create: `scripts/lib/location.mjs`
- Create: `scripts/lib/location.test.mjs`

**Interfaces:**
- Consumes: none
- Produces:
  - `parseCsv(text: string): string[][]`
  - `quoteSql(v: string): string` — `'foo'` with `'` doubled
  - `buildInserts(table: string, rows: string[][], batchSize?: number): string` — skip header row; all-text VALUES; default batch 1000; throw on unsafe table name or ragged rows (message includes 1-based file line)
  - `parseLocation(input: string): { kind: 'all' } | { kind: 'state', state: string } | { kind: 'city', city: string, state: string }` — throw `Error` with message `invalid --location: ${input}` for anything else
  - `rowMatchesLocation(row: { licensingState: string, cityName: string, addressState: string | null }, loc): boolean`

- [x] **Step 1: Write the failing tests**

`scripts/lib/csv.test.mjs`:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCsv } from './csv.mjs'

test('parses quoted commas and doubled quotes', () => {
  const rows = parseCsv('a,b\n"x,y","he said ""hi"""\n')
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['x,y', 'he said "hi"'],
  ])
})
```

`scripts/lib/csv_to_inserts.test.mjs`:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildInserts, quoteSql } from './csv_to_inserts.mjs'

test('quotes apostrophes', () => {
  assert.equal(quoteSql("O'Neil"), "'O''Neil'")
})

test('skips header and batches', () => {
  const sql = buildInserts('_t', [['h1', 'h2'], ['a', 'b'], ['c', 'd']], 1)
  assert.match(sql, /INSERT INTO _t VALUES\n\('a','b'\);/)
  assert.match(sql, /INSERT INTO _t VALUES\n\('c','d'\);/)
})

test('rejects unsafe table names', () => {
  assert.throws(() => buildInserts('t;drop', [['h'], ['a']]), /unsafe table name/)
})
```

`scripts/lib/location.test.mjs`:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseLocation, rowMatchesLocation } from './location.mjs'

test('parses all, state, and city', () => {
  assert.deepEqual(parseLocation('all'), { kind: 'all' })
  assert.deepEqual(parseLocation('TX'), { kind: 'state', state: 'TX' })
  assert.deepEqual(parseLocation('tx'), { kind: 'state', state: 'TX' })
  assert.deepEqual(parseLocation('Austin, TX'), {
    kind: 'city',
    city: 'Austin',
    state: 'TX',
  })
})

test('rejects city without state', () => {
  assert.throws(() => parseLocation('Austin'), /invalid --location/)
})

test('state filter uses licensing state', () => {
  const loc = parseLocation('TX')
  assert.equal(
    rowMatchesLocation(
      { licensingState: 'TX', cityName: 'Dallas', addressState: 'TX' },
      loc
    ),
    true
  )
  assert.equal(
    rowMatchesLocation(
      { licensingState: 'FL', cityName: 'Dallas', addressState: 'TX' },
      loc
    ),
    false
  )
})

test('city filter uses city and address state with licensing fallback', () => {
  const loc = parseLocation('Austin, TX')
  assert.equal(
    rowMatchesLocation(
      { licensingState: 'TX', cityName: 'Austin', addressState: 'TX' },
      loc
    ),
    true
  )
  assert.equal(
    rowMatchesLocation(
      { licensingState: 'TX', cityName: 'Austin', addressState: null },
      loc
    ),
    true
  )
  assert.equal(
    rowMatchesLocation(
      { licensingState: 'TX', cityName: 'Dallas', addressState: 'TX' },
      loc
    ),
    false
  )
})
```

- [x] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/lib/csv.test.mjs scripts/lib/csv_to_inserts.test.mjs scripts/lib/location.test.mjs`

Expected: FAIL module not found.

- [x] **Step 3: Implement**

`parseCsv`: RFC 4180; quoted fields may contain commas, doubled quotes, newlines; skip blank lines.

`parseLocation`:
- trim
- `/^all$/i` → `{ kind: 'all' }`
- `/^[A-Za-z]{2}$/` → `{ kind: 'state', state: upper }`
- `/^(.+),\s*([A-Za-z]{2})$/` → `{ kind: 'city', city: trim city as given (preserve inner spacing), state: upper }`
- else throw

`rowMatchesLocation`:
- `all` → true
- `state` → `licensingState.toUpperCase() === loc.state`
- `city` → city compared case-insensitive trimmed; state is `addressState ?? licensingState`

`buildInserts`: table name `/^[A-Za-z_][A-Za-z0-9_]*$/` only (temp tables, no schema dot needed). Header is `rows[0]`. Line number in ragged-row errors is `i + 1` where header is line 1.

- [x] **Step 4: Run tests to verify they pass**

Run: `node --test scripts/lib/csv.test.mjs scripts/lib/csv_to_inserts.test.mjs scripts/lib/location.test.mjs`

Expected: PASS

- [ ] **Step 5: Commit** (only if authorized)

```bash
git add scripts/lib/csv.mjs scripts/lib/csv.test.mjs scripts/lib/csv_to_inserts.mjs scripts/lib/csv_to_inserts.test.mjs scripts/lib/location.mjs scripts/lib/location.test.mjs
git commit -m "Add CSV insert builder and location filter"
```

---

### Task 3: Schema — functions, tables, views

**Files:**
- Create: `supabase/migrations/20260903000000_workshop.sql`
- Create: `scripts/schema.test.mjs`
- Delete: `supabase/migrations/.gitkeep` if present

**Interfaces:**
- Consumes: `startTestBackend()` from Task 1. Helper must load every `supabase/migrations/*.sql` in filename order before tests that need the schema. Update `startTestBackend` to apply those migrations automatically.
- Produces SQL objects named exactly:
  - `normalize_name(text) → text`
  - `normalize_us_phone(text) → text` (10-digit string or null; ignore extensions after stripping to digits except keep first 10 of a valid NANP number — store digits only, no composite type)
  - `normalize_zip(text) → text`
  - `appraiser_match_key(first_name text, last_name text) → text`
  - tables: `dataset_loads`, `us_zips`, `appraisers`, `licenses`
  - views: `licenses_active`, `asc_states`, `asc_cities`, `asc_companies`

- [x] **Step 1: Extend the test backend to apply migrations**

In `scripts/lib/test_backend.mjs`, after creating the backend, read `supabase/migrations/*.sql` sorted, `exec` each file. Keep `select 1` working when the folder has the workshop migration.

- [x] **Step 2: Write the failing schema tests**

`scripts/schema.test.mjs`:

```js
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

test('two-state licenses cluster to one appraiser', async () => {
  await withDb(async (db) => {
    await db.query(`
      insert into dataset_loads (id, dataset, year, source, version, row_count, location_filter)
      values ('00000000-0000-4000-8000-000000000001', 'asc', 2025, 't', 't', 0, 'all')
    `)
    await db.query(`
      insert into appraisers (
        id, load_id, year, first_name, last_name, match_key, match_method,
        identity_confidence, license_count, state_count, companies, phone_numbers, market_coverage
      ) values (
        '00000000-0000-4000-8000-0000000000aa',
        '00000000-0000-4000-8000-000000000001',
        2025, 'Jane', 'Doe', 'jane|doe', 'exact_name',
        'high', 2, 2, '{}', '{}', 'local'
      )
    `)
    await db.query(`
      insert into licenses (
        load_id, appraiser_id, year, licensing_state, license_number, status,
        first_name_raw, last_name_raw, first_name, last_name
      ) values
      ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000aa',
        2025, 'TX', '1', 'Active', 'Jane', 'Doe', 'Jane', 'Doe'),
      ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000aa',
        2025, 'FL', '2', 'Active', 'Jane', 'Doe', 'Jane', 'Doe')
    `)
    const { rows } = await db.query(
      `select license_count, state_count from appraisers where match_key = 'jane|doe'`
    )
    assert.equal(Number(rows[0].license_count), 2)
    assert.equal(Number(rows[0].state_count), 2)
  })
})
```

- [x] **Step 3: Run tests to verify they fail**

Run: `node --test scripts/schema.test.mjs`

Expected: FAIL (missing functions/tables).

- [x] **Step 4: Write `supabase/migrations/20260903000000_workshop.sql`**

Single migration, no wrapping `BEGIN`/`COMMIT` (tinbase wraps). Include:

**Functions** (plpgsql immutable, return null on null/blank):

- `normalize_name`: strip `['\`]`, `initcap(lower(...))`, remove leading `Dr|Mr|Mrs|Ms|Miss` (optional period), remove trailing `Jr|Sr|II|III|IV|VI|Esq|3rd|MAI|Mr|Mrs|Ms|PR` style suffix pattern from the existing SQL, collapse space.
- `normalize_us_phone`: digits only; if extension `x\s*\d+` strip those digits from the end; 11 digits starting with 1 → last 10; 10 digits OK; area code must not start with 0 or 1; else null. Return the 10-digit text (no composite type).
- `normalize_zip`: digits only; 5 → as-is; 9 → first 5; 4 → leading 0; 3 → two leading 0s; else null.
- `appraiser_match_key(first_name, last_name)`: `lower(first_name) || '|' || lower(last_name)` sql immutable.

**`dataset_loads`:** columns per spec. PK `id uuid default gen_random_uuid()`. Partial unique indexes:

```sql
CREATE UNIQUE INDEX dataset_loads_asc_year ON dataset_loads (dataset, year) WHERE year IS NOT NULL;
CREATE UNIQUE INDEX dataset_loads_uszips ON dataset_loads (dataset) WHERE year IS NULL;
```

Check: `dataset in ('asc', 'us_zips')`. For `asc`, `year` must be not null (table check: `dataset <> 'asc' or year is not null`).

**`us_zips`:** `zip text PK`, columns per spec (`zcta boolean`, `imprecise boolean`, `military boolean`, `population integer`, `density numeric`, `lat numeric(8,5)`, `lng numeric(8,5)`, `county_weights jsonb`, rest text).

**`appraisers`:** columns per spec. `match_method text not null default 'exact_name'`. `identity_confidence text not null check in ('high','medium','low')`. `market_coverage text not null check in ('local','regional','national')`. Unique `(year, match_key)`. FK `load_id → dataset_loads(id)`.

**`licenses`:** all spec columns. `id uuid default gen_random_uuid()`. `appraiser_id uuid` nullable FK `appraisers(id)`. Unique `(year, licensing_state, license_number)`. FK `load_id`. Dates typed `date`.

**Views:**

```sql
CREATE VIEW licenses_active AS
SELECT * FROM licenses WHERE lower(status) = 'active';

CREATE VIEW asc_states AS
WITH cert AS (
  SELECT
    l.year,
    l.licensing_state AS state_id,
    COUNT(*) AS total_licenses,
    COUNT(DISTINCT l.appraiser_id) AS total_appraisers,
    COUNT(*) FILTER (WHERE l.certification_type = 'Certified General') AS certified_general_licenses,
    COUNT(*) FILTER (WHERE l.certification_type = 'Certified Residential') AS certified_residential_licenses,
    COUNT(*) FILTER (WHERE l.certification_type = 'Licensed') AS licensed_licenses,
    COUNT(DISTINCT l.appraiser_id) FILTER (WHERE l.certification_type = 'Certified General') AS certified_general_appraisers,
    COUNT(DISTINCT l.appraiser_id) FILTER (WHERE l.certification_type = 'Certified Residential') AS certified_residential_appraisers,
    COUNT(DISTINCT l.appraiser_id) FILTER (WHERE l.certification_type = 'Licensed') AS licensed_appraisers
  FROM licenses_active l
  GROUP BY l.year, l.licensing_state
),
pop AS (
  SELECT state_id, SUM(population) AS total_population
  FROM us_zips
  WHERE zcta IS TRUE
  GROUP BY state_id
)
SELECT
  c.*,
  p.total_population,
  CAST(p.total_population AS decimal) / NULLIF(c.total_appraisers, 0) AS population_per_appraiser,
  CAST(c.total_appraisers * 100000.0 AS decimal) / NULLIF(p.total_population, 0) AS appraisers_per_100k_pop
FROM cert c
LEFT JOIN pop p ON c.state_id = p.state_id;

CREATE VIEW asc_cities AS
WITH cert AS (
  SELECT
    l.year,
    l.address_state AS state_id,
    l.city_name,
    COUNT(*) AS total_licenses,
    COUNT(DISTINCT l.appraiser_id) AS total_appraisers,
    COUNT(*) FILTER (WHERE l.certification_type = 'Certified General') AS certified_general_licenses,
    COUNT(*) FILTER (WHERE l.certification_type = 'Certified Residential') AS certified_residential_licenses,
    COUNT(*) FILTER (WHERE l.certification_type = 'Licensed') AS licensed_licenses
  FROM licenses_active l
  WHERE l.city_name IS NOT NULL AND l.address_state IS NOT NULL
  GROUP BY l.year, l.address_state, l.city_name
),
pop AS (
  SELECT state_id, city, SUM(population) AS total_population
  FROM us_zips
  WHERE zcta IS TRUE
  GROUP BY state_id, city
)
SELECT c.*, p.total_population
FROM cert c
JOIN pop p ON c.state_id = p.state_id AND c.city_name = p.city;

CREATE VIEW asc_companies AS
SELECT
  year,
  company_name,
  COUNT(DISTINCT appraiser_id) AS appraiser_count,
  COUNT(DISTINCT licensing_state) AS state_count,
  COUNT(*) FILTER (WHERE certification_type = 'Certified General') AS certified_general_count,
  COUNT(*) FILTER (WHERE certification_type = 'Certified Residential') AS certified_residential_count,
  COUNT(*) FILTER (WHERE certification_type = 'Licensed') AS licensed_count,
  CASE
    WHEN COUNT(DISTINCT appraiser_id) >= 100 THEN 'large'
    WHEN COUNT(DISTINCT appraiser_id) >= 20 THEN 'medium'
    WHEN COUNT(DISTINCT appraiser_id) >= 5 THEN 'small'
    ELSE 'micro'
  END AS company_size
FROM licenses
WHERE company_name IS NOT NULL
GROUP BY year, company_name;
```

Grant `SELECT` on all four tables and four views to `anon` and `authenticated`.

- [x] **Step 5: Run schema tests**

Run: `node --test scripts/schema.test.mjs scripts/lib/test_backend.test.mjs`

Expected: PASS

- [ ] **Step 6: Commit** (only if authorized)

```bash
git add supabase/migrations/20260903000000_workshop.sql scripts/schema.test.mjs scripts/lib/test_backend.mjs
git commit -m "Add workshop schema, normalize functions, and analysis views"
```

---

### Task 4: ZIP loader

**Files:**
- Create: `scripts/load_us_zips.mjs`
- Create: `scripts/load_us_zips.test.mjs`
- Create: `fixtures/uszips.csv`
- Create: `scripts/lib/db.mjs`

**Interfaces:**
- Consumes: `parseCsv`, `buildInserts`, `startTestBackend`
- Produces:
  - `loadUsZips({ exec, query, csvText, source, version }) → Promise<{ rowCount: number }>`
  - CLI: `US_ZIPS_FILE` local zip or csv; `US_ZIPS_VERSION`; otherwise download `https://simplemaps.com/static/data/us-zips/${VERSION}/basic/simplemaps_uszips_basicv${VERSION}.zip` with a browser User-Agent and Referer `https://simplemaps.com/data/us-zips`. Detect latest version by scraping that page for `simplemaps_uszips_basicvX.Y.Z.zip` if `US_ZIPS_VERSION` unset; fallback version `1.95.1`. On download failure, exit 1 with retry instructions using `US_ZIPS_FILE`.
  - CLI uses `query` from `scripts/lib/db.mjs`: `connectFromEnv()` reads `DATABASE_URL`, returns `{ query, close }` using `pg`. `query` runs one string (may contain multiple statements) in a **single transaction**.

- [x] **Step 1: Write fixture + failing test**

`fixtures/uszips.csv` header must match SimpleMaps:

```
zip,lat,lng,city,state_id,state_name,zcta,parent_zcta,population,density,county_fips,county_name,county_weights,county_names_all,county_fips_all,imprecise,military,timezone
78701,30.26720,-97.74310,Austin,TX,Texas,TRUE,,1000,100.0,48453,Travis,{},Travis,48453,FALSE,FALSE,America/Chicago
33101,25.77530,-80.19370,Miami,FL,Florida,TRUE,,2000,200.0,12086,Miami-Dade,{},Miami-Dade,12086,FALSE,FALSE,America/New_York
```

`scripts/load_us_zips.test.mjs`:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startTestBackend } from './lib/test_backend.mjs'
import { loadUsZips } from './load_us_zips.mjs'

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
    const zips = await db.query('select count(*)::int as n from us_zips')
    assert.equal(zips.rows[0].n, 2)
    const loads = await db.query(
      `select dataset, year, row_count from dataset_loads where dataset = 'us_zips'`
    )
    assert.equal(loads.rows[0].year, null)
    assert.equal(Number(loads.rows[0].row_count), 2)
  } finally {
    await db.close()
  }
})
```

- [x] **Step 2: Run test to verify it fails**

Run: `node --test scripts/load_us_zips.test.mjs`

Expected: FAIL module not found.

- [x] **Step 3: Implement `loadUsZips`**

Inside `query`, run one script:

1. `BEGIN`
2. `CREATE TEMP TABLE _uszips_staging (... all TEXT columns matching csv header order ...)`
3. `buildInserts('_uszips_staging', parseCsv(csvText))`
4. `TRUNCATE us_zips`
5. Typed insert:

```sql
INSERT INTO us_zips (
  zip, lat, lng, city, state_id, state_name, zcta, parent_zcta,
  population, density, county_fips, county_name, county_weights,
  county_names_all, county_fips_all, imprecise, military, timezone
)
SELECT
  zip,
  NULLIF(lat, '')::numeric,
  NULLIF(lng, '')::numeric,
  city,
  state_id,
  state_name,
  zcta = 'TRUE',
  NULLIF(parent_zcta, ''),
  NULLIF(population, '')::integer,
  NULLIF(density, '')::numeric,
  NULLIF(county_fips, ''),
  NULLIF(county_name, ''),
  NULLIF(county_weights, '')::jsonb,
  NULLIF(county_names_all, ''),
  NULLIF(county_fips_all, ''),
  imprecise = 'TRUE',
  military = 'TRUE',
  NULLIF(timezone, '')
FROM _uszips_staging;
```

6. `DELETE FROM dataset_loads WHERE dataset = 'us_zips'`
7. `INSERT INTO dataset_loads (dataset, year, source, version, row_count, location_filter) SELECT 'us_zips', NULL, $source, $version, COUNT(*), NULL FROM us_zips`
8. `COMMIT`
9. Return `{ rowCount }` from `SELECT count(*) FROM us_zips`

Escape source/version as SQL literals via `quoteSql`. `exec` runs the full transaction script (possibly many statements). `query` runs the final `SELECT count(*)`. Add `exec(sql: string) => Promise<void>` to `startTestBackend` in this task (`engine.exec` or equivalent). `query` stays for SELECTs that return `{ rows }`.

CLI `scripts/load_us_zips.mjs`:
- `connectFromEnv()` from `db.mjs` (`pg.Client`, `BEGIN` not auto; `client.query(sql)`).
- Resolve csv text from file or download+unzip (`unzip` via `child_process` to a `mkdtemp` dir, read `uszips.csv`).
- Call `loadUsZips`.
- Print `zips_loaded` and SimpleMaps attribution URL `https://simplemaps.com/data/us-zips`.

`db.mjs`:

```js
import pg from 'pg'

export async function connectFromEnv() {
  const url = process.env.DATABASE_URL
  if (!url) {
    throw new Error('DATABASE_URL is not set')
  }
  const client = new pg.Client({ connectionString: url })
  await client.connect()
  return {
    query: (sql) => client.query(sql),
    exec: async (sql) => { await client.query(sql) },
    close: () => client.end(),
  }
}
```

- [x] **Step 4: Run ZIP tests**

Run: `node --test scripts/load_us_zips.test.mjs`

Expected: PASS

- [ ] **Step 5: Commit** (only if authorized)

```bash
git add scripts/load_us_zips.mjs scripts/load_us_zips.test.mjs scripts/lib/db.mjs scripts/lib/test_backend.mjs fixtures/uszips.csv
git commit -m "Add SimpleMaps US ZIP loader"
```

---

### Task 5: ASC loader (headers, xlsx, cluster)

**Files:**
- Create: `scripts/lib/asc_headers.mjs`
- Create: `scripts/lib/xlsx_to_csv.mjs`
- Create: `scripts/load_asc.mjs`
- Create: `scripts/load_asc.test.mjs`
- Create: `fixtures/asc_2025.csv`
- Create: `fixtures/asc_2026.csv`

**Interfaces:**
- Consumes: `parseCsv`, `buildInserts`, `parseLocation`, `rowMatchesLocation`, `quoteSql`, `startTestBackend`
- Produces:
  - `ASC_REQUIRED_HEADERS` — exact Excel names from the spec
  - `assertAscHeaders(headerRow: string[]): void` throws `missing ASC columns: ...`
  - `xlsxToCsv(buffer: Buffer): Promise<string>` first worksheet via exceljs
  - `loadAsc({ exec, query, csvText, year: number, location: string, source: string }) → Promise<{ licenseCount, appraiserCount, duplicateCount, location }>`
  - CLI: `--year` required, `--location` default `all`, last positional is the file path (`.xlsx` or `.csv`). Missing year, missing file, bad location, missing headers → exit 1. If location !== `all`, print to stderr: `warning: --location is not all; out-of-state or out-of-city licenses are dropped, so multi-state appraisers look more local than they are.`

- [x] **Step 1: Write fixtures and failing tests**

`fixtures/asc_2025.csv` (header = ASC Excel names):

```
Licensing State,State License Number,First Name,Middle Name,Last Name,Name Suffix,Effective Date of License,Expiration Date of License,License Certificate Type,Status,Company Name,Telephone Number,Street Address,City,State,County,Zip Code,Conforms to AQB Criteria,Disciplinary Action,Disciplinary Action Effective Date,Disciplinary Action Ending Date
TX,TX-1,Jane,,Doe,,2020-01-01,2026-01-01,Certified General,Active,Acme,5125551212,1 Main,Austin,TX,Travis,78701,Yes,,,
FL,FL-1,Jane,,Doe,,2019-01-01,2026-01-01,Certified General,Active,Acme,5125551212,1 Main,Austin,TX,Travis,78701,Yes,,,
TX,TX-2,DR. JAMES,Q,SMITH,JR.,2021-01-01,2026-01-01,Certified Residential,Active,Beta,not-a-phone,2 Main,Dallas,TX,Dallas,75201,Yes,,,
TX,TX-3,James,,Smith,,2022-01-01,2026-01-01,Licensed,Active,Beta,2145550000,2 Main,Dallas,TX,Dallas,75201,Yes,,,
TX,TX-4,Only,,Texas,,2023-01-01,2026-01-01,Licensed,Active,Solo,5125559999,3 Main,Austin,TX,Travis,78701,Yes,,,
```

`fixtures/asc_2026.csv` — one row: `FL,FL-9,Other,,Person,,2024-01-01,2027-01-01,Licensed,Active,...` (fill remaining columns empty as needed).

`scripts/load_asc.test.mjs`:

```js
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { startTestBackend } from './lib/test_backend.mjs'
import { loadAsc } from './load_asc.mjs'

const csv2025 = () =>
  readFileSync(new URL('../fixtures/asc_2025.csv', import.meta.url), 'utf8')
const csv2026 = () =>
  readFileSync(new URL('../fixtures/asc_2026.csv', import.meta.url), 'utf8')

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
      csvText: csv2025(),
      year: 2025,
      location: 'all',
      source: 'fixtures/asc_2025.csv',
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
      `select phone_number from licenses where license_number = 'TX-2'`
    )
    assert.equal(badPhone.rows[0].phone_number, null)
  })
})

test('reload 2025 does not delete 2026', async () => {
  await withDb(async (db) => {
    await loadAsc({
      exec: db.exec,
      query: db.query,
      csvText: csv2025(),
      year: 2025,
      location: 'all',
      source: '2025',
    })
    await loadAsc({
      exec: db.exec,
      query: db.query,
      csvText: csv2026(),
      year: 2026,
      location: 'all',
      source: '2026',
    })
    await loadAsc({
      exec: db.exec,
      query: db.query,
      csvText: csv2025(),
      year: 2025,
      location: 'all',
      source: '2025-again',
    })
    const y26 = await db.query(`select count(*)::int as n from licenses where year = 2026`)
    assert.equal(y26.rows[0].n, 1)
  })
})

test('--location TX keeps only TX licenses', async () => {
  await withDb(async (db) => {
    await loadAsc({
      exec: db.exec,
      query: db.query,
      csvText: csv2025(),
      year: 2025,
      location: 'TX',
      source: '2025',
    })
    const rows = await db.query(`select licensing_state from licenses`)
    assert.ok(rows.rows.every((r) => r.licensing_state === 'TX'))
    assert.equal(rows.rows.length, 4)
  })
})
```

- [x] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/load_asc.test.mjs`

Expected: FAIL module not found.

- [x] **Step 3: Implement loadAsc**

Header map in `asc_headers.mjs` — `ASC_REQUIRED_HEADERS` array of the 21 names from the spec. `assertAscHeaders` computes missing required names.

Pipeline inside one `exec` transaction string (build in JS, then `exec`):

1. `assertAscHeaders` on `parseCsv` header.
2. Map each data row to an object using header names. Skip rows that fail `rowMatchesLocation` (licensingState from `Licensing State`, cityName from `City`, addressState from `State`).
3. Dedup in JS by key `${year}|${licensingState}|${licenseNumber}` — later row wins; `duplicateCount` = number of dropped earlier rows.
4. Drop rows with empty licensing state or license number.
5. SQL:
   - `BEGIN`
   - `DELETE FROM licenses WHERE year = {year}`
   - `DELETE FROM appraisers WHERE year = {year}`
   - `DELETE FROM dataset_loads WHERE dataset = 'asc' AND year = {year}`
   - `INSERT INTO dataset_loads (...) VALUES (..., location_filter)` returning id — use a known uuid generated in JS (`randomUUID()`) as `loadId` and insert it.
   - `CREATE TEMP TABLE _asc_staging (all text columns for the 21 headers plus year text)`
   - `buildInserts('_asc_staging', [stagingHeader, ...stagingRows])` where staging rows include year as text
   - Typed insert into `licenses` with `appraiser_id` null, `load_id = loadId`, using `normalize_name`, `normalize_us_phone`, `normalize_zip`, `NULLIF(trim(...))::date` for dates (invalid dates: wrap with a SQL CASE/`to_date` that on error… **Postgres `::date` throws**. Avoid throws: use a SQL helper in the migration, added in this task if missing:

```sql
CREATE OR REPLACE FUNCTION try_date(src text)
RETURNS date LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  IF src IS NULL OR btrim(src) = '' THEN RETURN NULL; END IF;
  RETURN btrim(src)::date;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;
```

Add `try_date` to the workshop migration (edit `20260903000000_workshop.sql` — still one migration; this repo has no production data yet).

   - Insert appraisers:

```sql
INSERT INTO appraisers (
  load_id, year, first_name, last_name, match_key, match_method,
  identity_confidence, license_count, state_count, companies, phone_numbers,
  market_coverage, earliest_license_date, latest_expiration_date
)
SELECT
  '{loadId}'::uuid,
  year,
  MIN(first_name),
  MIN(last_name),
  appraiser_match_key(first_name, last_name) AS match_key,
  'exact_name',
  CASE
    WHEN COUNT(DISTINCT company_name) FILTER (WHERE company_name IS NOT NULL) = 0
     AND COUNT(DISTINCT phone_number) FILTER (WHERE phone_number IS NOT NULL) = 0
    THEN 'low'
    WHEN COUNT(DISTINCT company_name) FILTER (WHERE company_name IS NOT NULL) = 1
     AND COUNT(DISTINCT phone_number) FILTER (WHERE phone_number IS NOT NULL) = 1
    THEN 'high'
    WHEN COUNT(DISTINCT company_name) FILTER (WHERE company_name IS NOT NULL) <= 2
     AND COUNT(DISTINCT phone_number) FILTER (WHERE phone_number IS NOT NULL) <= 2
    THEN 'medium'
    ELSE 'low'
  END,
  COUNT(*),
  COUNT(DISTINCT licensing_state),
  COALESCE(array_agg(DISTINCT company_name) FILTER (WHERE company_name IS NOT NULL), '{}'),
  COALESCE(array_agg(DISTINCT phone_number) FILTER (WHERE phone_number IS NOT NULL), '{}'),
  CASE
    WHEN COUNT(DISTINCT licensing_state) >= 10 THEN 'national'
    WHEN COUNT(DISTINCT licensing_state) >= 3 THEN 'regional'
    ELSE 'local'
  END,
  MIN(effective_date),
  MAX(expiration_date)
FROM licenses
WHERE year = {year}
  AND first_name IS NOT NULL
  AND last_name IS NOT NULL
GROUP BY year, appraiser_match_key(first_name, last_name);
```

   - `UPDATE licenses l SET appraiser_id = a.id FROM appraisers a WHERE l.year = a.year AND appraiser_match_key(l.first_name, l.last_name) = a.match_key AND l.year = {year}`
   - `UPDATE dataset_loads SET row_count = (SELECT count(*) FROM licenses WHERE year = {year}) WHERE id = '{loadId}'`
   - `COMMIT`

Company normalize in the typed insert (same idea as the old SQL): strip trailing `LLC|INC|CORP|LTD|PC|PA|LP|LLP`, strip non-alphanumeric to space, collapse space, initcap; empty → null.

CLI: parse args (`--year`, `--location`, positional file). Read file. If path ends with `.xlsx`, `xlsxToCsv`. Call `loadAsc`. Print JSON or a one-line summary of the four result fields.

- [x] **Step 4: Run ASC tests**

Run: `node --test scripts/load_asc.test.mjs`

Expected: PASS

- [ ] **Step 5: Commit** (only if authorized)

```bash
git add scripts/lib/asc_headers.mjs scripts/lib/xlsx_to_csv.mjs scripts/load_asc.mjs scripts/load_asc.test.mjs fixtures/asc_2025.csv fixtures/asc_2026.csv supabase/migrations/20260903000000_workshop.sql
git commit -m "Add ASC Excel/CSV loader and appraiser clustering"
```

---

### Task 6: Dev boot, retire old SQL, README

**Files:**
- Create: `scripts/dev.mjs`
- Modify: `README.md` (replace)
- Delete: `migrations/asc_data_2025.sql`
- Modify: `.gitignore` if `migrations/` is now empty — delete the empty `migrations/` directory

**Interfaces:**
- Consumes: tinbase CLI / `tinbase/node`
- Produces: `pnpm dev` serves REST + Studio and prints `DATABASE_URL`, anon key, service_role key

- [x] **Step 1: Implement `scripts/dev.mjs`**

Use current tinbase Node API:

```js
import { createBackend } from 'tinbase'
import { serve, loadSupabaseProject } from 'tinbase/node'
```

`loadSupabaseProject(process.cwd())` then `createBackend({ ...project, jwtSecret: process.env.TINBASE_JWT_SECRET })`. `serve(backend, { port: Number(process.env.TINBASE_PORT ?? 54321) })`.

Discover a Postgres URL for loaders:
- If `backend` (or engine) exposes a connection string / socket path, write it to stdout as `DATABASE_URL=...`
- Native engine uses a unix socket: set `DATABASE_URL` to `postgres://postgres@/postgres?host=/absolute/socket/dir` (no TCP). Print how `pg` should connect.
- Also print Studio URL `http://127.0.0.1:${port}/_/`, REST `http://127.0.0.1:${port}/rest/v1/`, `anon` and `service_role` keys.

If the installed tinbase version already implements `npx tinbase start` with the same behavior, `dev.mjs` may `spawn` that CLI with `stdio: 'inherit'` **plus** a follow-up that writes `.env.local` keys — but loaders still need `DATABASE_URL`. Prefer `createBackend` so the socket/URL can be printed from the same process.

Handle SIGINT/SIGTERM: `backend.close()`, exit 0.

- [x] **Step 2: Manual smoke (not the unit suite)**

Run: `pnpm dev` (background). Confirm process listens. Ctrl-C. Do not load a real ASC dump in CI.

- [x] **Step 3: Replace README**

Title: ASC Data Workshop. Sections: what it is; requirements (Node 22, pnpm); `pnpm install && pnpm dev`; `pnpm load-zips`; `pnpm load-asc -- --year 2025 path/to/export.xlsx`; `--location` values and the multi-state warning; Studio login with service_role; SimpleMaps attribution link `https://simplemaps.com/data/us-zips`; local-dev only / registry PII; v1 matching is exact name per year. Do not document Census or a public UI as if they exist.

- [x] **Step 4: Delete `migrations/asc_data_2025.sql`**

- [x] **Step 5: Run the full test suite**

Run: `pnpm test`

Expected: all tests PASS (backend, csv, location, schema, zips, asc).

- [ ] **Step 6: Commit** (only if authorized)

```bash
git add scripts/dev.mjs README.md
git rm migrations/asc_data_2025.sql
git commit -m "Boot tinbase workshop and replace the old single-file SQL"
```

---

## Self-review

**Spec coverage**

| Spec item                                                            | Task                   |
| -------------------------------------------------------------------- | ---------------------- |
| tinbase + `supabase/migrations`                                      | 1, 3, 6                |
| `dataset_loads`, `licenses`, `appraisers`, `us_zips`                 | 3                      |
| views `licenses_active`, `asc_states`, `asc_cities`, `asc_companies` | 3                      |
| exact-name `match_key`, not grouped by state                         | 3, 5                   |
| confidence / market_coverage rules                                   | 5                      |
| `load-zips` SimpleMaps + attribution                                 | 4, 6                   |
| `load-asc --year` + `--location` + warning                           | 5                      |
| xlsx/csv, staging INSERT not COPY                                    | 2, 4, 5                |
| reload year isolation                                                | 5                      |
| Jr/James same key, bad phone → null                                  | 3, 5                   |
| two-state one appraiser                                              | 5                      |
| ephemeral tests, no real dumps                                       | 1–5                    |
| delete old SQL                                                       | 6                      |
| README / `.env.example` / gitignore                                  | 1, 6                   |
| Census, fuzzy dedup, public UI                                       | omitted (out of scope) |

**Types:** `startTestBackend` gains `exec` in Task 4; Task 5 uses `{ exec, query }`. `loadUsZips({ exec, query, csvText, source, version })`. `loadAsc({ exec, query, csvText, year, location, source })`.

## Shipped vs plan

What landed (and is checked off above) differs from the original file names and table shapes:

- `--location` became `--state` / `--city` (`scripts/lib/filters.mjs`, not `location.mjs`)
- ASC site dump is tab-separated text named `.xls` (`scripts/lib/asc_file.mjs`); fixtures are `.xlsx`, not `.csv`
- Import table is `asc_licenses_raw`; ZIP table is `us_zip_data`; log is `dataset_load`
- `appraisers` is a view over active `asc_licenses_raw` rows, not a second insert table
- Unique key is `(year, licensing_state, license_number, certification_type)`
- No `licenses_active` view; analysis views filter `lower(status) = 'active'` themselves
- No `company_size` (not an official dataset field)
- Closed sets are Postgres enums (`match_method`, `identity_confidence`, `market_coverage`, `certification_type`, `dataset_kind`)
- Migration is `supabase/migrations/20260903100751_workshop.sql` (tinbase `db diff`), not `20260903000000_workshop.sql`
- `try_date` is `LANGUAGE sql` (ISO and US `MM/DD/YYYY`); pgmem cannot run the plpgsql version
- ZIP loader accepts a `.zip`, unzipped folder, or `uszips.csv`
- README does not pin a Node version; agent notes live in `AGENTS.md`
