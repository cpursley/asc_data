# Data model

What each table and view holds, and the one operational rule worth knowing.

Naming: tables are singular, views and materialized views are plural — except
`asc_licenses_raw` and `us_zip_data`, which are named for what they are.

## Objects

| Name                         | Kind    | What it is                                                        |
| ---------------------------- | ------- | ----------------------------------------------------------------- |
| `asc_licenses_raw`           | table   | One row per registry line                                         |
| `us_zip_data`                | table   | ZIP reference — population, city, state, lat/lng                  |
| `dataset_load`               | table   | Import log                                                        |
| `appraiser_match_decision`   | table   | Verdicts from the optional AI review, merges and rejections alike |
| `appraiser_match_conflicts`  | view    | Invalid manual match components that block a refresh              |
| `appraiser_state_identities` | view    | One row per person, per state                                     |
| `appraiser_licenses`         | view    | One row per active license, with its identity fields              |
| `appraiser_license_clusters` | matview | One row per license, tagged with the person it belongs to         |
| `appraiser_clusters`         | matview | One row per person. The stored result                             |
| `appraisers`                 | view    | What you query. `SELECT * FROM appraiser_clusters`                |
| `asc_states`                 | view    | Counts and density by state                                       |
| `asc_cities`                 | view    | Counts by city                                                    |
| `asc_companies`              | view    | Counts by company                                                 |

The pipeline runs left to right:

```
asc_licenses_raw → appraiser_state_identities → appraiser_licenses
                 → appraiser_license_clusters → appraiser_clusters → appraisers
```

The ASC loader maintains its `dataset_load` record and the corresponding rows in
`asc_licenses_raw`. The ZIP loader maintains its `dataset_load` record and
`us_zip_data`. The optional deduplication command writes
`appraiser_match_decision`; all remaining objects are derived. Every identity
view filters `lower(status) = 'active'`.

`asc_states`, `asc_cities` and `asc_companies` count `DISTINCT cluster_key` from
`appraiser_license_clusters` — the same definition of "an appraiser" that
`appraisers` uses, so a state's count in one place matches the other.

## Refreshing

`appraisers` is a plain view over `appraiser_clusters`, a **materialized view**.
That is why browsing and querying it in Studio is fast, and it is also the one
thing that can surprise you: a materialized view shows whatever it last saw. If
the data underneath changes and nothing refreshes it, `appraisers` keeps
returning the old answer, with no error.

`pnpm load-asc` and `pnpm dedup-ai` both refresh on the way out, so a normal
workflow never has to think about it. It matters only when you write to
`asc_licenses_raw` or `appraiser_match_decision` yourself — hand-entering a
`manual` verdict in Studio's Table Editor, say. After a write like that:

```sql
SELECT public.refresh_appraisers();
```

(`appraiser_clusters` is a matview rather than being named `appraisers` directly
because Postgres does not list materialized views in `information_schema.tables`,
and Studio's Table Editor reads that. A matview called `appraisers` would simply
not appear.)

## Columns worth knowing on `appraisers`

**`licenses`** — jsonb array of `{state, number, type, expires}` for every
active license on the person, ordered by state, type, number. The registry key
is not the number alone; state and certification type travel with it. Analysis
still joins `appraiser_license_clusters` when you need the rest of the row.

**`member_keys`** — the Stage 1 cluster keys that make up this row. One element
means Stage 1 settled the person on its own; more than one means the AI review
joined them, and names exactly which. A merge describes its own parts rather
than erasing them:

```sql
SELECT match_key, member_keys FROM appraisers
 WHERE array_length(member_keys, 1) > 1;   -- every AI merge, for review
```

**`identity_confidence`** — `high` / `medium` / `low`. See
[how deduplication works](dedup-architecture.md#reading-the-confidence-column).
`low` does not mean wrong; it means the registry did not record the detail that
would settle it.

**`match_method`** — how the row was assembled: `name_middle_geo` for Stage 1
alone, `ai_arbitrated` when the review step joined clusters.

**`full_address`** — a standardized `street, city, ST ZIP` string, composed from
the same license the component address columns come from, so it can never
disagree with them.

Closed fields are Postgres enums: `match_method`, `identity_confidence`,
`market_coverage`, `certification_type`, `dataset_kind`.
