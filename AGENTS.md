# Repository Guidelines

Local toolkit for exploring ASC Federal Registry dumps. Node, pnpm, tinbase (native Postgres). Humans use [README.md](README.md); this file is for coding agents.

## Setup

```bash
pnpm install
pnpm dev                 # leave running — Studio http://127.0.0.1:54321/_/
```

`pnpm dev` prints `DATABASE_URL`, `anon` key, and `service_role` key. Studio login is the **full** `service_role` token (it wraps in the terminal). Put `DATABASE_URL` (and optionally `TINBASE_JWT_SECRET`) in `.env` so loaders in a second shell work. See `.env.example`.

Loaders need `pnpm dev` already up:

```bash
pnpm load-zips
# or, after a manual SimpleMaps download:
# US_ZIPS_FILE=~/Downloads/simplemaps_uszips_basicv1.zip pnpm load-zips
# (.zip, unzipped folder, or uszips.csv)
pnpm load-asc --year YYYY path/to/asc_export.xls
```

ASC dumps from the site are usually **tab-separated text named `.xls`**. Real `.xlsx` also works. Do not require a conversion step. Filter with `--state TX` and optional `--city Austin` (`--city` requires `--state`). Default is the full file.

Reset: stop `pnpm dev`, `rm -rf .tinbase`, start again, reload data.

## Commands

| Command                               | Purpose                                                       |
| ------------------------------------- | ------------------------------------------------------------- |
| `pnpm install`                        | Install deps (pnpm only)                                      |
| `pnpm dev`                            | tinbase + schema + Studio                                     |
| `pnpm load-zips`                      | SimpleMaps US ZIPs into `us_zip_data`                         |
| `pnpm load-asc --year YYYY file.xls`  | ASC dump into `asc_licenses_raw` (`appraisers` is a view)     |
| `pnpm test`                           | Node test runner (`scripts/**/*.test.mjs`)                    |
| `pnpm exec tinbase db diff -f <name>` | Capture live schema delta as a timestamped migration          |

## Layout

- `supabase/migrations/*_workshop.sql` — schema (timestamp prefix is whatever `tinbase db diff` stamped). Do not invent `YYYYMMDD000000` names; use `tinbase db diff -f <name>`. tinbase schema-diff does not emit functions/views; append those to the CLI-stamped file if needed.
- `scripts/load_asc.mjs`, `scripts/load_us_zips.mjs` — loaders
- `scripts/lib/` — ZIP CSV, ASC file sniff (xlsx / TSV `.xls`), `--state`/`--city` filters, test backend
- `scripts/dev.mjs` — native tinbase boot
- `fixtures/` — tiny `.xlsx` (ASC) and `uszips.csv` (ZIP). Never commit real dumps.

## Schema

**Tables singular, views (and matviews) plural** except `asc_licenses_raw` and `us_zip_data`.

| Table              | Notes                                      |
| ------------------ | ------------------------------------------ |
| `asc_licenses_raw` | one ASC registry line (the import)         |
| `us_zip_data`      | SimpleMaps ZIP reference                   |
| `dataset_load`     | import log                                 |

Views: `appraisers` (name clusters over active `asc_licenses_raw` rows), `asc_states`, `asc_cities`, `asc_companies`. Loaders **insert into `asc_licenses_raw` only**. Analysis views keep `lower(status) = 'active'`.

`asc_licenses_raw` natural unique key is `(year, licensing_state, license_number, certification_type)`. Same number in one state can be two rows (e.g. Licensed + Certified Residential). Do not unique on number alone.

`appraisers` is a view grouped by `(year, match_key)` with `match_key = lower(first)|lower(last)` and `match_method = exact_name`. Do not group by state. Fuzzy / cross-year identity is out of scope unless asked.

Postgres enums (closed sets):

| Type                  | Values                                                   | Used on                               |
| --------------------- | -------------------------------------------------------- | ------------------------------------- |
| `match_method`        | `exact_name`                                             | `appraisers.match_method`             |
| `identity_confidence` | `high`, `medium`, `low`                                  | `appraisers.identity_confidence`      |
| `market_coverage`     | `local`, `regional`, `national`                          | `appraisers.market_coverage`          |
| `certification_type`  | `Certified General`, `Certified Residential`, `Licensed` | `asc_licenses_raw.certification_type` |
| `dataset_kind`        | `asc`, `us_zips`                                         | `dataset_load.dataset`                |

Leave `asc_licenses_raw.status` and `aqb_compliant` as text: this dump is all Active/Yes, but ASC can add other labels.

`try_date(text)` maps ASC date strings to `date`: ISO `YYYY-MM-DD` or US `MM/DD/YYYY`; blank or junk → null so one bad cell does not abort the load.

Dataset enum values stay `'asc'` and `'us_zips'` (those are load names, not table names).

## Tests

`startTestBackend()` is in-process pgmem (no `.tinbase/` on disk) and applies every `supabase/migrations/*.sql`. Some SQL is pgmem-shaped (`LANGUAGE sql` instead of plpgsql, no `TEMP` tables). Dev uses native Postgres via `pnpm dev`.

```bash
pnpm test
```

Do not point tests at the developer `.tinbase/` dir.

## Do not

- Commit `.env`, `.tinbase/`, ASC dumps, or SimpleMaps zip files
- Use `\copy` / `COPY FROM STDIN`
- Add PostGIS or materialized views unless asked
- Hand-write `YYYYMMDD000000_*.sql` timestamps
- Mention third-party sample projects in docs or comments
- Run `git commit` / `git push` unless the user authorizes it in that session
