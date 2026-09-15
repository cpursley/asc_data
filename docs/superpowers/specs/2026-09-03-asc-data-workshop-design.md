# ASC Data Workshop

Date: 2026-09-03

A local data workshop for the Appraisal Subcommittee (ASC) Federal Registry: load yearly dumps, store licenses as facts, cluster them into unique appraisers, and query the result in tinbase Studio / REST.

v1 does exact-name clustering inside a year. Fuzzy dedup (name spelling, suffixes, different addresses) is a later plan. The schema leaves a seam for that matcher and does not implement it.

## Goal

Turn the current one-file SQL analysis into:

1. A tinbase project (current tinbase, Supabase-compatible migrations).
2. CLI loaders that convert and load the ASC Excel export and SimpleMaps US ZIP data.
3. An `appraisers` table: one person per year who may hold many licenses, including in multiple states.

Success for v1:

- `pnpm dev` boots tinbase with the schema applied.
- `pnpm load-zips` then `pnpm load-asc --year 2025 path/to/export.xlsx` produces queryable `licenses` and `appraisers`.
- One fixture person with a TX license and a FL license is a single `appraisers` row with `license_count = 2`.
- Reloading 2025 does not delete 2026.
- Studio at `/_/` is the UI. No public web app.

## Out of scope (v1)

- Fuzzy or cross-year identity matching.
- Census regions, Census ZCTA, or Census state population loaders.
- PostGIS / geography types.
- A custom frontend.
- Materialized views and refresh triggers.
- Hand-maintained region or state lists.

## Official and reference datasets

v1 loaders ingest only:

| Dataset              | Source                                                                   | Cadence                        |
| -------------------- | ------------------------------------------------------------------------ | ------------------------------ |
| ASC Federal Registry | User-supplied Excel export from the ASC site                             | One snapshot per calendar year |
| US ZIPs              | SimpleMaps free US Zips (production use requires their attribution link) | Current table; reload replaces |

Census Bureau files (regions/divisions, ZCTA gazetteer, ACS population, state estimates) are later loaders. The Census regions file is states only — it does not replace SimpleMaps.

## Architecture

```
ASC .xlsx       ──► load-asc   ──► staging (all text) ──► licenses ──► appraisers
SimpleMaps zip  ──► load-zips  ──► staging (all text) ──► us_zips
                                              │
                                              ▼
                                    tinbase (native Postgres)
                                    REST / Studio / views
```

- Schema lives in `supabase/migrations/*.sql` (portable to hosted Supabase).
- Runtime is current tinbase, default **native** engine (embedded Postgres 17 on macOS/Linux).
- No custom WASM engine adapter. No TCP socket shim.
- Loaders speak SQL through `DATABASE_URL` (psql or a small Node runner). The boot command prints/writes a usable URL. Native tinbase listens on a private unix socket; the wrapper records that as `DATABASE_URL`.
- Bulk load uses batched multi-row `INSERT`s into a temp staging table, then a typed `INSERT … SELECT`. Do not use `\copy` / `COPY FROM STDIN` (not portable across tinbase engines).
- Analysis is ordinary SQL **views**, not materialized views.

Replace `migrations/asc_data_2025.sql`. Its cleaning ideas (name, phone, ZIP) move into SQL functions used by the ASC loader’s typed insert. Its `GROUP BY first_name, last_name, state_code` is a bug relative to the goal and is not carried forward.

## Data model

UUID primary keys. Natural keys are unique indexes.

### `dataset_loads`

One row per successful import.

| Column            | Notes                                                          |
| ----------------- | -------------------------------------------------------------- |
| `id`              | uuid PK                                                        |
| `dataset`         | `asc` or `us_zips`                                             |
| `year`            | integer, required for `asc`, null for `us_zips`                |
| `source`          | filename or URL                                                |
| `version`         | SimpleMaps release, or ASC file basename                       |
| `row_count`       | rows loaded into the target table                              |
| `location_filter` | text, ASC only: the `--location` value used (`all` if omitted) |
| `loaded_at`       | timestamptz default now()                                      |

Unique: `(dataset, year)` where `year` is not null (ASC). Unique `dataset` where `year` is null (`us_zips` — one current ZIP load). Reloading 2025 replaces the existing `(asc, 2025)` row after swapping data.

### `licenses`

One ASC registry line. Grain: `(year, licensing_state, license_number)`.

Raw columns store the export as text (or the original string before parse). Normalized columns are what matching and views use. Never overwrite raw with normalized.

Minimum columns:

- Identity: `id`, `load_id` → `dataset_loads`, `appraiser_id` → `appraisers` (nullable until the cluster step, then required)
- Snapshot: `year`
- License: `licensing_state`, `license_number`, `certification_type`, `status`, `effective_date`, `expiration_date`, `aqb_compliant`
- Names raw + normalized: `first_name_raw`, `middle_name_raw`, `last_name_raw`, `suffix_raw`, `first_name`, `middle_name`, `last_name`
- Company/phone/address raw + normalized: `company_name_raw`, `company_name`, `phone_raw`, `phone_number`, `address_raw`, `city_raw`, `city_name`, `state_raw`, `address_state`, `county_raw`, `county_name`, `zip_raw`, `zip_code`
- Discipline: `disciplinary_action`, `disciplinary_start_date`, `disciplinary_end_date`

Header map (Excel → columns) lives in the loader, not in table names:

`Licensing State`, `State License Number`, `First Name`, `Middle Name`, `Last Name`, `Name Suffix`, `Effective Date of License`, `Expiration Date of License`, `License Certificate Type`, `Status`, `Company Name`, `Telephone Number`, `Street Address`, `City`, `State`, `County`, `Zip Code`, `Conforms to AQB Criteria`, `Disciplinary Action`, `Disciplinary Action Effective Date`, `Disciplinary Action Ending Date`.

Unique `(year, licensing_state, license_number)`. Duplicate keys in one file: last row wins; loader prints the count.

### `appraisers`

One unique person **in one year**. Not grouped by state.

| Column                                            | Notes                                                                 |
| ------------------------------------------------- | --------------------------------------------------------------------- |
| `id`                                              | uuid PK                                                               |
| `load_id`                                         | FK to `dataset_load`                                                  |
| `year`                                            | snapshot year                                                         |
| `first_name`, `last_name`                         | from the cluster (normalized)                                         |
| `match_key`                                       | v1: lower(first_name), a pipe, lower(last_name)                       |
| `match_method`                                    | default `'exact_name'`                                                |
| `identity_confidence`                             | `high` / `medium` / `low`                                             |
| `license_count`                                   | count of licenses in the cluster                                      |
| `state_count`                                     | distinct `licensing_state`                                            |
| `companies`                                       | text[] distinct non-null companies                                    |
| `phone_numbers`                                   | text[] distinct non-null phones                                       |
| `market_coverage`                                 | `national` if `state_count >= 10`, `regional` if `>= 3`, else `local` |
| `earliest_license_date`, `latest_expiration_date` | min effective / max expiration                                        |

Unique `(year, match_key)`.

**Confidence (v1, same idea as the old SQL, applied to the whole cluster):**

- `high` — one distinct company and one distinct phone
- `medium` — at most two companies and at most two phones
- `low` — otherwise (typical John Smith bucket)

Empty company/phone lists do not count as “one distinct.” If both company and phone are all null, confidence is `low`.

### `us_zips`

Current SimpleMaps reference. Not yearly. Columns match the free file, snake_case: `zip` PK, `lat`, `lng`, `city`, `state_id`, `state_name`, `zcta`, `parent_zcta`, `population`, `density`, `county_fips`, `county_name`, `county_weights` (jsonb), `county_names_all`, `county_fips_all`, `imprecise`, `military`, `timezone`. Numeric lat/lng, no geography type.

### Views

Ordinary views over `licenses` (and `us_zips` where population is needed). Filter with `year`. No region view in v1.

- `licenses_active` — `status` = Active (whatever the export uses; compare case-insensitively to `active`)
- `asc_states` — per year, licensing state: license count, distinct appraisers (`appraiser_id`), cert mix, population from `us_zips` rolled up by `state_id` where `zcta` is true, population per appraiser, appraisers per 100k
- `asc_cities` — per year, `(address_state, city_name)` joined to ZIP city population the same way
- `asc_companies` — per year, normalized company name: appraiser count, state count, cert mix, size bucket (`micro` < 5, `small` < 20, `medium` < 100, else `large`)

## Matching (v1 and the later seam)

v1 `match_key` is exact normalized first + last inside `year`. Normalization (SQL functions, immutable):

- Strip titles (`Dr`, `Mr`, `Mrs`, `Ms`, `Miss`) and suffixes (`Jr`, `Sr`, `II`, `III`, `IV`, `Esq`, `MAI`, etc.)
- Strip apostrophes; collapse whitespace; proper-case then match on lowercased key

**Not in v1:** middle name, suffix as part of the key, phone/company in the key, cross-year person ids, splitting low-confidence clusters.

Later dedup should only change how `match_key` / `match_method` are assigned (and may add an aliases table). License raw fields stay the source of truth.

## Load pipeline

### Boot

```
pnpm install
pnpm dev          # tinbase start, native engine, apply supabase/migrations
```

Writes/prints `DATABASE_URL`, anon key, service_role key. Persist keys with `TINBASE_JWT_SECRET` in `.env`. Data dir: `.tinbase/` (gitignored).

### `load-zips`

```
pnpm load-zips
US_ZIPS_FILE=~/Downloads/simplemaps_uszips_basicv1.95.1.zip pnpm load-zips
US_ZIPS_VERSION=1.95.1 pnpm load-zips
```

Download (or use local ZIP) → unzip `uszips.csv` → temp all-text staging → `TRUNCATE us_zips` → typed insert → `dataset_loads` for `us_zips`. One transaction. Record SimpleMaps version and source. If the download is blocked, fail with the local-file retry instructions.

### `load-asc`

```
pnpm load-asc -- --year 2025 path/to/export.xlsx
pnpm load-asc -- --year 2025 --location TX path/to/export.xlsx
pnpm load-asc -- --year 2025 --location "Austin, TX" path/to/export.xlsx
```

`--year` is required. `--location` defaults to `all`.

**Location parse**

| Value                  | Meaning                                                                                                   |
| ---------------------- | --------------------------------------------------------------------------------------------------------- |
| `all`                  | no filter                                                                                                 |
| two-letter code (`TX`) | keep rows whose licensing state equals that code (case-insensitive)                                       |
| `City, ST`             | keep rows whose normalized city equals City and whose address state (fallback: licensing state) equals ST |

Anything else is a hard error.

When `--location` is not `all`, print a warning: out-of-state (or out-of-city) licenses are dropped, so multi-state appraisers look more local than they are.

**Steps (one transaction)**

1. Read the `.xlsx` (first worksheet). Non-Excel paths fail.
2. Validate header row against the known ASC names (unknown extra columns ignored; missing required columns fail).
3. Apply `--location`.
4. Delete existing `licenses` for that `year`, then `appraisers` for that `year` (licenses reference appraisers).
5. Insert staging → typed `licenses` (`appraiser_id` null). Soft-parse dates, phones, ZIPs: bad values become null; raw kept.
6. Insert `appraisers` from `GROUP BY year, match_key` (only rows with non-null normalized first and last).
7. Set `licenses.appraiser_id`.
8. Insert/replace `dataset_loads` for `(asc, year)`.
9. Commit. Print license count, appraiser count, duplicate-key count, location filter.

Reload of 2025 never touches other years.

## Errors

Hard fail (non-zero): missing `--year`; file missing/unreadable; headers missing required ASC columns; `--location` parse fail; database unreachable; SimpleMaps download fail without `US_ZIPS_FILE`.

Soft: per-row parse failures → nulls; duplicate license keys in file → last wins, counted; `--location` ≠ `all` → warning.

A failed transaction leaves the previous snapshot in place.

## Testing

No real ASC dump in git. Use `fixtures/`:

- ASC Excel fixtures: at least one person with two states; one `JAMES JR.` / `James` pair that must share `match_key`; a bad phone; a TX-only extra person for location tests; two years as separate `.xlsx` files.
- Tiny ZIP CSV (a handful of rows including a TX and FL ZIP used by the ASC fixture).

Tests:

1. Two-state licenses → one appraiser, `license_count = 2`, `state_count = 2`.
2. Reload 2025 leaves 2026 row counts unchanged.
3. `--location TX` keeps only TX licenses.
4. `JAMES JR.` and `James` same `match_key`.
5. ZIP loader round-trip row count.
6. Location parser unit tests (`all`, `TX`, `Austin, TX`, reject `Austin`).

Unit tests for CSV parse, SQL quoting, name normalize, location parse. Loader/schema tests run against a throwaway tinbase (or `tinbase start --memory` / ephemeral data dir), not the developer’s `.tinbase/` dir.

## Repo layout

```
supabase/migrations/          schema + functions
scripts/load_asc              Node or bash entry
scripts/load_us_zips
scripts/lib/                  csv_to_inserts, xlsx, normalize helpers, location parse
scripts/dev.mjs               optional thin wrapper around tinbase start
fixtures/
docs/superpowers/specs/       this spec
README.md                     workshop usage, SimpleMaps attribution
.env.example                  TINBASE_JWT_SECRET, DATABASE_URL
```

`package.json`: Node 22+, current `tinbase`, scripts `dev`, `load-zips`, `load-asc`, `test`.

`.tinbase/` and `.env` are gitignored. Public ASC registry exports may live under `data/` and be committed. Keep SimpleMaps zip downloads out of the repo.

## Security / data

The registry includes names, phones, and addresses (public ASC Federal Registry data). v1 is a local workshop. REST is reachable on localhost; use the service role only on the machine running tinbase. Do not commit `.env` with a production JWT secret. RLS can stay open to `anon` for local read of these public-registry tables; document that this is local-dev only.

## Later plans (not this spec)

- Dedup: name variations, suffixes, address differences; possibly split low-confidence clusters; possibly join years on `match_key` as a hint, not a merge.
- Census loaders: state population estimates; `reg_div.txt` regions/divisions; ZCTA gazetteer + ACS population (ZIP ≠ ZCTA).
- `--location` that keeps all licenses for anyone who appears in the location.
- Public explorer UI.
