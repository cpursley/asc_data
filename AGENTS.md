# Repository Guidelines

Local toolkit for exploring ASC Federal Registry dumps. Node, pnpm, [tinbase](https://github.com/tinbase/tinbase). Humans use [README.md](README.md); this file is for coding agents.

**Platform support.** `pnpm dev` picks its engine per platform: native embedded Postgres on macOS/Linux, PGlite (WASM) on Windows, where the native engine cannot run. Studio and REST work on both. Native boot reads its own `NATIVE_DATA_DIR/postmaster.pid` to find the exact ephemeral tinbase `tb-*` socket, validates the recorded data directory and socket, then publishes a short, deterministic per-project runtime symlink under the system temporary directory. Loaders use that URL automatically when `DATABASE_URL` is absent. An explicit TCP URL or a live Unix-socket URL remains authoritative; only a missing or dead generated `tb-*` socket directly under the current system temporary directory falls back to the project link, so an old local `.env` value survives native restarts without redirecting an unrelated path. PGlite runs in-process and never opens a wire socket, so it has no usable `DATABASE_URL` and the loaders are macOS/Linux only. Force the PGlite path from macOS/Linux with `TINBASE_ENGINE=wasm pnpm dev` (also accepts `pglite`); force native with `TINBASE_ENGINE=native`. Engine selection logic lives in `scripts/lib/engine.mjs` (`selectEngineKind`, `supportsDatabaseUrl`).

Treat tinbase as a **local Supabase**: same `supabase/migrations/` layout, REST at `http://127.0.0.1:54321/rest/v1/`, Studio at `/_/`, `anon` / `service_role` JWTs. Query it with supabase-js, REST, or `DATABASE_URL`. Keep `pnpm dev` running.

Limitations vs hosted Supabase / `supabase start`: one process (no Docker stack); on the native engine, Postgres is a unix socket, not TCP (the PGlite engine has no socket at all — it runs in-process, see Platform support above); **tinbase 0.10.x has no `/mcp` route** (missing key → 401 from the API-key gate; valid key → `404 Unknown endpoint`). Do not point the official local Supabase MCP URL (`http://127.0.0.1:54321/mcp`) or `mcp.supabase.com` at this process. No PostGIS.

## Setup

**Upgrading a checkout that predates the smart-dedup branch: `rm -rf .tinbase` and reload.** The workshop migration (`supabase/migrations/20260903100751_workshop.sql`) was edited in place rather than superseded by a new file — a deliberate consolidation, not an accident. tinbase's migration ledger keys on the version prefix and stores no checksum, so a `.tinbase` created before the change already has `20260903100751` recorded and skips the rewritten body entirely. The failure is silent at `pnpm dev` and only surfaces later, after `pnpm load-asc` has already committed its import, as `refresh_appraisers() does not exist`. Do not try to patch a stale database; drop it.

```bash
rm -rf .tinbase          # ONLY when upgrading an existing checkout (see above)
pnpm install
pnpm dev                 # leave running — Studio http://127.0.0.1:54321/_/
```

`pnpm dev` prints the engine it picked, `anon` key, and `service_role` key (Studio login is the **full** `service_role` token — it wraps in the terminal). What else it prints, and whether loaders work, depends on the engine (see Platform support above):

| Engine                                     | `DATABASE_URL`                                                  | Loaders (`load-asc` / `load-zips` / `dedup-ai`) |
| ------------------------------------------ | --------------------------------------------------------------- | ----------------------------------------------- |
| native (macOS/Linux)                       | short stable runtime-link URL printed; `.env` override optional | work                                            |
| pglite (Windows, or `TINBASE_ENGINE=wasm`) | no usable URL — no wire socket exists                           | do not work                                     |

See `.env.example` and the environment variable table below.

Loaders need `pnpm dev` already up on the native engine:

```bash
pnpm load-zips
# or, after a manual SimpleMaps download:
# US_ZIPS_FILE=~/Downloads/simplemaps_uszips_basicv1.zip pnpm load-zips
# (.zip, unzipped folder, or uszips.csv)
pnpm load-asc --year YYYY path/to/asc_export.xls
```

ASC dumps from the site are usually **tab-separated text named `.xls`**. Real `.xlsx` also works. Do not require a conversion step. Filter with `--state TX` and optional `--city Austin` (`--city` requires `--state`). Default is the full file.

### Environment variables

| Variable                 | Purpose                                                                                                                                                 | Default                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `TINBASE_ENGINE`         | Force the engine: `native`, or `wasm`/`pglite`                                                                                                          | per platform (see above)                        |
| `TINBASE_PORT`           | HTTP port for Studio and REST                                                                                                                           | `54321`                                         |
| `TINBASE_JWT_SECRET`     | Optional stable signing secret; absent means a new ephemeral secret and new keys each boot                                                              | generated each boot                             |
| `DATABASE_URL`           | Optional loader override; absent/dead generated current-temp `tb-*` URLs use this project's short stable native socket. Explicit TCP/live Unix URLs win | stable URL printed by `pnpm dev` on native only |
| `DEDUP_PROVIDER`         | `lmstudio`, `fireworks`, or `openai` (generic OpenAI-compat); never inferred from a key. `--model` overrides the provider default.                      | `lmstudio`                                      |
| `LM_STUDIO_URL`          | OpenAI-compat base URL (`http://127.0.0.1:1234/v1`); legacy `ws://` origins are rewritten                                                               | `http://127.0.0.1:1234/v1`                      |
| `LM_STUDIO_ALLOW_REMOTE` | Permit non-loopback LM Studio; remote URLs must be `https://`                                                                                           | `0`                                             |
| `LM_STUDIO_MODEL`        | LM Studio model id                                                                                                                                      | `qwen/qwen3.8-27b`                              |
| `LM_STUDIO_TIMEOUT_MS`   | Per-pair budget for one verdict; `--timeout` (seconds) overrides it                                                                                     | `300000` (5 min)                                |
| `LM_STUDIO_MAX_TOKENS`   | Ceiling on tokens the model may GENERATE per verdict; `--max-tokens` overrides it. Not the model's context length, which is set in LM Studio itself     | `1024`                                          |
| `FIREWORKS_API_KEY`      | Fireworks bearer token; required for a non-dry-run Fireworks run                                                                                        | (none)                                          |
| `FIREWORKS_MODEL`        | Fireworks model id                                                                                                                                      | `accounts/fireworks/models/deepseek-v4-flash-0731` |
| `FIREWORKS_BASE_URL`     | Override; must be HTTPS                                                                                                                                 | `https://api.fireworks.ai/inference/v1`         |
| `LLM_BASE_URL`           | Base URL for `--provider openai` / `DEDUP_PROVIDER=openai`; HTTPS except loopback                                                                        | (required for openai)                           |
| `LLM_API_KEY`            | Bearer token for the generic OpenAI-compat provider                                                                                                     | (required for a real openai run)                |
| `LLM_MODEL`              | Model id for the generic OpenAI-compat provider; `--model` overrides                                                                                    | (required for openai)                           |
| `US_ZIPS_FILE`           | Local SimpleMaps ZIP/folder/csv for `pnpm load-zips`                                                                                                    | (download over network)                         |

Reset: stop `pnpm dev`, `rm -rf .tinbase`, start again, reload data. The two engines keep
separate data directories — `.tinbase/pgdata` (native) and `.tinbase/pglite` (PGlite) — so
removing only one resets that engine without disturbing the other; `rm -rf .tinbase`
destroys both.

## Commands

| Command                                 | Purpose                                                                                                                                                                                     |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install`                          | Install deps (pnpm only)                                                                                                                                                                    |
| `pnpm dev`                              | tinbase + schema + Studio                                                                                                                                                                   |
| `pnpm load-zips`                        | SimpleMaps US ZIPs into `us_zip_data`                                                                                                                                                       |
| `pnpm load-asc --year YYYY file.xls`    | ASC dump into `asc_licenses_raw`, then refreshes `appraisers`                                                                                                                               |
| `pnpm dedup-ai --year YYYY [--dry-run] [--provider …]` | Stage 2: LLM arbitration (LM Studio default; Fireworks via `--provider fireworks`) over ambiguous Stage-1 pairs, then refreshes `appraisers`. Sampling with `--limit` needs `--shuffle` to be representative — query order groups pairs by name |
| `pnpm keys`                             | Print the anon / service_role keys for Studio sign-in, without booting the stack                                                                                                            |
| `pnpm test`                             | Node test runner (`scripts/**/*.test.mjs`)                                                                                                                                                  |
| `pnpm exec tinbase db diff -f <name>`   | Capture live schema delta as a timestamped migration                                                                                                                                        |

## Layout

- `supabase/migrations/20260903100751_workshop.sql` — the whole schema lives in this single migration (timestamp prefix is whatever `tinbase db diff` stamped it with). Do not invent `YYYYMMDD000000` names; capture a future schema change with `tinbase db diff -f <name>`, which stamps a new migration file. tinbase schema-diff does not emit functions/views; append those to the CLI-stamped file if needed.
- `scripts/load_asc.mjs`, `scripts/load_us_zips.mjs` — loaders
- `scripts/lib/` — ZIP CSV, ASC file sniff (xlsx / TSV `.xls`), `--state`/`--city` filters, test backend
- `scripts/dev.mjs` — tinbase boot (native Postgres on macOS/Linux, PGlite on Windows; see `scripts/lib/engine.mjs`)
- `fixtures/` — tiny `.xlsx` (ASC) and `uszips.csv` (ZIP) for tests
- `data/` — public ASC registry exports (e.g. clustered `appraisers` CSVs); fine to commit

## Schema

**Tables singular, views (and matviews) plural** except `asc_licenses_raw` and `us_zip_data`.

| Table                        | Notes                                                                                                                                                          |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `asc_licenses_raw`           | one ASC registry line (the import)                                                                                                                             |
| `us_zip_data`                | SimpleMaps ZIP reference                                                                                                                                       |
| `dataset_load`               | import log                                                                                                                                                     |
| `appraiser_match_decision`   | Stage-2 verdicts on ambiguous Stage-1 cluster pairs                                                                                                            |
| `appraiser_clusters`         | matview backing `appraisers`; one row per cluster. `member_keys` lists the Stage-1 keys that folded in, so an AI merge names its parts instead of erasing them. `licenses` is jsonb `{state, number, type, expires}` |
| `appraiser_license_clusters` | matview; one row per license carrying the canonical, post-arbitration `cluster_key`. The rollups count people from here                                        |

Pipeline: `asc_licenses_raw` (one row per license) → `appraiser_state_identities` (view; one row per person, per state — folds two license numbers issued by the same board that share a numeric core into one identity holding two certificate levels, e.g. Licensed + Certified Residential) → `appraiser_licenses` (view; unnests state identities back to one row per license, carrying the identity's key) → `appraiser_license_clusters` (**materialized view**; one row per license plus the canonical `cluster_key`, where the transitive closure over `appraiser_match_decision` is computed — once, for everyone) → `appraiser_clusters` (**materialized view**; one row per cluster, aggregated from it) → `appraisers` (plain view; `SELECT * FROM appraiser_clusters`, so it appears in `information_schema.tables` and Studio's Table Editor, unlike a matview). `asc_states`, `asc_cities`, and `asc_companies` are ordinary views over `appraiser_license_clusters`, so `COUNT(DISTINCT cluster_key)` is the same definition of "an appraiser" that `appraisers` uses. They previously counted `appraiser_match_key(first_name, last_name)` over `asc_licenses_raw` — the original exact-name key — which gave a schema with two contradictory answers for the same state. `appraiser_match_key` is now unused by any view; do not reintroduce it for counting. The ASC loader maintains `dataset_load` and `asc_licenses_raw`; the ZIP loader maintains `dataset_load` and `us_zip_data`; deduplication writes `appraiser_match_decision`. Analysis views keep `lower(status) = 'active'`.

`asc_licenses_raw` natural unique key is `(year, licensing_state, license_number, certification_type)`. Same number in one state can be two rows (e.g. Licensed + Certified Residential). Do not unique on number alone.

### `appraisers` is a VIEW over the `appraiser_clusters` MATERIALIZED VIEW — refresh it after a manual write

`appraisers` used to be a plain view straight over the pipeline; every read against that — `select *`, a point lookup, even `LIMIT 100` — cost about the same regardless of the predicate once `match_key` became a derived, non-indexable expression. `appraiser_clusters` materializes that same SELECT so `match_key` is a real, indexed column, and `appraisers` is now `SELECT * FROM appraiser_clusters` — a plain view again, but over stored rows. It is a view (not a matview) specifically so it still shows up in `information_schema.tables` and Studio's Table Editor; a matview named `appraisers` does not, and Studio would silently drop it from the list.

The cost of that speed: **`appraiser_clusters` does not see a write until something refreshes it, and `appraisers` reads straight through to it.** `public.refresh_appraisers()` does the refresh (it tries `REFRESH ... CONCURRENTLY` and falls back to a plain `REFRESH` when concurrent refresh isn't possible, e.g. before the first populate) — it targets `appraiser_clusters` under the hood, but the function name stays `refresh_appraisers()` since that's the relation callers actually care about. `load_asc.mjs` and `dedup_ai.mjs` both call it automatically when they finish, so a normal `pnpm load-asc` / `pnpm dedup-ai` run never needs a manual refresh. You only need to call `select public.refresh_appraisers();` yourself if you write to `asc_licenses_raw` or `appraiser_match_decision` some other way — most commonly hand-entering a `manual` verdict in Studio. Forgetting does not error: `appraisers` just keeps showing the pre-write state, silently, until it is refreshed.

### Identity key and grain

`appraiser_state_identities` computes the identity key over state identities, not raw licenses — see the migration's `appraiser_state_identities` view for the authoritative logic. `given_name` is `appraiser_given_name(first_name)`: lowercase, first whitespace token, `IMMUTABLE`, reads no table — there is no nickname resolution (the `given_name_alias` table this project started with was removed; no finite alias list covers real name variation, and nickname matching now lives in Stage 2 candidate generation instead, see below). `surname` is `lower(btrim(last_name))`.

Three more parts are appended, each computed once per `(year, given_name, surname)` group and left empty (`''`) unless that group actually needs it:

- `middle_sig` — a middle initial (or `?` if missing) — only when the group has more than one distinct initial.
- `home_state_sig` — `address_state` (or `?` if missing) — only when the group has more than one distinct value. Licensing state **never** enters the key — `address_state` (home/mailing address) is the geographic discriminator, so a national appraiser holds licenses in dozens of states from one home address and stays one cluster.
- `suffix_sig` — a generational suffix (`JR`, `SR`, `II`...) (or `?` if missing) — only when the group has at least one recorded suffix at all (`>= 1`, not `> 1`: an unmarked father and a `Jr` son is exactly one non-null suffix in the group, and that alone must split them).

If two identities still collide on every one of those parts *and* hold a license in the same licensing state — which, given one identity per person per state, means the file has given us no evidence at all to separate them — a home-city tie-breaker (`city_sig`) is added, armed only inside that specific conflict. If even that does not resolve it, the residual is split maximally, one cluster per state identity (`same_state_split = true`, `identity_confidence = 'low'`); this is meant to fire rarely.

Phone and company are **never** merge evidence: a shared phone means a shared office, not a shared person; they are conflict signal and display context only. Do not group by licensing state. Cross-year identity remains out of scope unless asked.

`appraisers` also carries one address per cluster (`street_address`, `city`, `state`, `zip_code`, `county`, plus a composed `full_address`). All five come from a single **home anchor** license, never mixed across rows: the license whose `address_state` equals its own `licensing_state`, falling back to the most recently effective license when no such license exists. Address plays no role in identity beyond `home_state_sig` and, inside a same-state conflict, `city_sig` — an appraiser who moves does not split into two people.

### Stage 2 (`pnpm dedup-ai`)

Optional. Default is loopback LM Studio via the OpenAI-compatible HTTP API. Fireworks is explicit opt-in (`DEDUP_PROVIDER=fireworks` or `--provider fireworks`). It can only re-merge clusters that Stage 1 split — it can never split a Stage-1 cluster. A non-loopback LM Studio server requires explicit `LM_STUDIO_ALLOW_REMOTE=1` and `https://`. A remote LM Studio or Fireworks endpoint receives names, addresses, companies, and licence evidence, but never phone numbers. A `FIREWORKS_API_KEY` alone does not select Fireworks. SQL proposes candidate sources and `tierOf()` classifies the pairs that are eligible for inference (`scripts/lib/dedup_queue.mjs`):

| Arbitration tier       | Rule                                                                                                                       | Default            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| `missing_middle`       | at least one side lacks a middle name                                                                                      | on                 |
| `missing_suffix`       | at least one side lacks a suffix in a suffix-contested group                                                               | on                 |
| `name_similar`         | different given names, same surname + home state, names alike by soundex, dmetaphone, trigram similarity, or edit distance | on                 |
| `possible_upgrade`     | a `same_state_split` residual pair whose certification types differ                                                        | on                 |
| `middle_only`          | same join as `name_similar`, but not alike by those measures and middle initials agree                                     | off — `--wide`     |
| `same_state_residual`  | a `same_state_split` residual pair whose certification types match                                                         | off — `--wide`     |
| `same_middle_diff_geo` | matching middle signatures with different home-state signatures                                                            | off — `--wide-geo` |

Two hard rules sit underneath the tiers: two clusters whose licensing states overlap are never paired, *except* when at least one side is a `same_state_split` residual (Stage 1's last-resort, no-evidence split) — that one case is deliberately allowed to overlap on state, since it is exactly the pair Stage 1 had no evidence to separate. `possible_upgrade` vs. `same_state_residual` is decided by certification type because this registry issues a **brand-new license number** when an appraiser upgrades certification levels, so a different number in the same state is not by itself proof of two different people.

Phonetic/edit-distance name matching (soundex, dmetaphone, trigram similarity, levenshtein) is used only to **propose** `name_similar` / `middle_only` candidates — never in the Stage-1 identity key. Putting it in the key would be far too blunt: `jane`, `john`, `joan`, `juan`, `june`, and `jim` all share a soundex code, so a key built that way would silently merge unrelated people.

Stage 2 records verdicts in `appraiser_match_decision`, scoped to the ASC `load_id`; a decision from an older reload cannot affect the current year's clusters. Before refreshing, invalid manual constraints stop the refresh rather than publishing an unsafe clustering. `appraisers` unions Stage-1 clusters connected by a `same` verdict (`source = 'manual'` or `confidence >= 0.85`) into one row and marks it `match_method = 'ai_arbitrated'`. The `0.85` trust threshold is the current uncalibrated operating threshold, not a measured optimum.

`appraiser_match_conflicts` is a diagnostic **view**, not a queue or history table. It is normally empty. Rows appear only when operator-authored `manual` same decisions form an impossible component: the component also contains a manual `different` decision, has incompatible explicit suffixes or middle initials, or would combine distinct identities from the same licensing state. `refresh_appraisers()` then raises instead of publishing that component; inspect the view, correct the manual decisions, and refresh again. Rejected or contradictory AI proposals do not appear there—the resolver drops unsafe AI edges back to safe manual components or singletons automatically.

`--wide` opts into the `middle_only` and `same_state_residual` tiers. `--wide-geo` separately opts into
`same_middle_diff_geo`, which remains opt-in pending a labelled evaluation.
Provider concurrency is configuration-dependent: the model and server may queue
or run requests concurrently, so do not assume that requests serialize. Address
occupancy counts distinct Stage-1 identity clusters at a normalized home
address, not license rows. The two-holder interpretation and the `0.85`/`0.5`
street-similarity bands are heuristics, not calibrated boundaries.

Postgres enums (closed sets):

| Type                  | Values                                                   | Used on                               |
| --------------------- | -------------------------------------------------------- | ------------------------------------- |
| `match_method`        | `name_middle_geo`, `ai_arbitrated`                       | `appraisers.match_method`             |
| `match_verdict`       | `same`, `different`                                      | `appraiser_match_decision.verdict`    |
| `decision_source`     | `ai`, `manual`                                           | `appraiser_match_decision.source`     |
| `identity_confidence` | `high`, `medium`, `low`                                  | `appraisers.identity_confidence`      |
| `market_coverage`     | `local`, `regional`, `national`                          | `appraisers.market_coverage`          |
| `certification_type`  | `Certified General`, `Certified Residential`, `Licensed` | `asc_licenses_raw.certification_type` |
| `dataset_kind`        | `asc`, `us_zips`                                         | `dataset_load.dataset`                |

Leave `asc_licenses_raw.status` and `aqb_compliant` as text: this dump is all Active/Yes, but ASC can add other labels.

`normalize_name(text)` title-cases a raw name, strips honorifics and generational suffixes and stray leading/trailing punctuation, and collapses whitespace. Apostrophes are removed everywhere (`O'Brien` → `Obrien`), which is deliberate and keeps matching consistent. It also fixes two measured bugs: a surname like `ADAMSON, IV` no longer leaves a trailing comma once the suffix is stripped, and a parenthetical or quoted nickname (`CONNLEY (PETE)`) no longer leaks into the middle-name token.

`try_date(text)` maps ASC date strings to `date`: ISO `YYYY-MM-DD` or US `MM/DD/YYYY`; blank or junk → null so one bad cell does not abort the load.

Dataset enum values stay `'asc'` and `'us_zips'` (those are load names, not table names).

## Tests

`startTestBackend()` is in-process PGlite (no `.tinbase/` on disk) and applies every `supabase/migrations/*.sql`. `pnpm dev` uses native Postgres on macOS/Linux and PGlite (`.tinbase/pglite`) on Windows — see Platform support above.

```bash
pnpm test
```

Do not point tests at the developer `.tinbase/` dir.

## Do not

- Commit `.env`, `.tinbase/`, or SimpleMaps zip files (ASC registry exports under `data/` are public and OK to commit)
- Use `\copy` / `COPY FROM STDIN`
- Add PostGIS unless asked
- Forget that `appraiser_clusters` (not `appraisers`) is materialized — see "`appraisers` is a VIEW over the `appraiser_clusters` MATERIALIZED VIEW" above
- Hand-write `YYYYMMDD000000_*.sql` timestamps
- Mention third-party sample projects in docs or comments
- Run `git commit` / `git push` unless the user authorizes it in that session
