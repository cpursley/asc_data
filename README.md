# ASC Data Workshop

A local toolkit for exploring the [Appraisal Subcommittee Federal Registry](https://www.asc.gov/appraiser) real estate appraiser licensing data.

The registry has no national person ID. One appraiser often holds several licenses. This workshop loads a yearly dump, clusters licenses into unique **appraisers**, and lets you browse the result in a spreadsheet-like UI.

## What you need

- **Node.js** — [nodejs.org](https://nodejs.org)
- **pnpm** — in a terminal: `npm install -g pnpm`
- An ASC export from the [ASC appraiser search](https://www.asc.gov/appraiser/advanced) (chose `.xls` option)
- A computer that can stay on while the database runs (this is local, not a website)

## 1. Install

In this project folder:

```bash
pnpm install
```

Wait until it finishes with no errors.

## 2. Start the database

```bash
pnpm dev
```

Leave this terminal open. You should see:

- **Studio** — `http://127.0.0.1:54321/_/`
- **REST** — `http://127.0.0.1:54321/rest/v1/`
- **anon** and **service_role** keys (long tokens)
- **DATABASE_URL** — copy this if the load commands in step 4 ask for it

Copy the **service_role** key in full (it wraps across lines). Partial paste fails with “Invalid API key”.

## 3. Open the UI (tinbase Studio)

1. In a browser, go to [http://127.0.0.1:54321/_/](http://127.0.0.1:54321/_/)
2. Sign in with the **service_role** key from the `pnpm dev` terminal
3. Use **Table Editor** to open tables after you load data

This UI is the app. There is no separate website.

## 4. Load data

Open a **second** terminal in this folder. Keep `pnpm dev` running in the first.

If loaders complain that `DATABASE_URL` is missing, copy it from the `pnpm dev` output into a `.env` file (see `.env.example`) and retry.

**ZIP codes** (needed for state/city population stats). Free SimpleMaps data; [attribution required](https://simplemaps.com/data/us-zips):

```bash
pnpm load-zips
```

If the download is blocked, download the free ZIP (basic option) in a browser from [simplemaps.com/data/us-zips](https://simplemaps.com/data/us-zips), then:

```bash
US_ZIPS_FILE=~/Downloads/simplemaps_uszips_basicv1.zip pnpm load-zips
```

That path can be the `.zip`, the unzipped folder, or `uszips.csv` inside it.

**ASC registry** (the file from the ASC site; replace the year and path):

```bash
pnpm load-asc --year 2026 ~/Downloads/asc_data_09_2026.xls
```

`.xls` (tab-separated text) and `.xlsx` both work. Reloading the same year replaces that year only; other years stay.

Optional: load one state, or a city in a state (out-of-area licenses are dropped, so multi-state appraisers look more local than they are):

```bash
pnpm load-asc --year 2026 --state TX ~/Downloads/asc_data_09_2026.xls
pnpm load-asc --year 2026 --state TX --city Austin ~/Downloads/asc_data_09_2026.xls
```

## 5. Explore

Back in Studio, open:

Tables are singular and views are plural, except `asc_licenses_raw` and `us_zip_data`.

| Name               | Kind  | What it is                              |
| ------------------ | ----- | --------------------------------------- |
| `asc_licenses_raw` | table | One row per registry line               |
| `appraisers`       | view  | Name clusters for that year             |
| `us_zip_data`      | table | ZIP reference (population, city, state) |
| `dataset_load`     | table | Import log                              |
| `asc_states`       | view  | Counts and density by state             |
| `asc_cities`       | view  | Counts by city                          |
| `asc_companies`    | view  | Counts by company                       |

`appraisers` is a projection of active `asc_licenses_raw` rows. Closed fields are Postgres enums: `match_method`, `identity_confidence` (`high` / `medium` / `low`), `market_coverage`, `certification_type`, `dataset_kind`. Low confidence usually means a common name. Matching is exact normalized name within a year — not a full identity merge.

## Reset

Stop `pnpm dev` (Ctrl-C). Delete the local database with `rm -rf .tinbase`, then start again from step 2 and reload data.

## Notes

- Registry rows include names, phones, and addresses. This runs on your machine only.
- Do not commit dumps, `.env`, or `.tinbase/`.
- Production use of SimpleMaps free ZIP data requires a link to [simplemaps.com/data/us-zips](https://simplemaps.com/data/us-zips).

## License

[MIT](LICENSE)
