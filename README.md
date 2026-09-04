# ASC Data Workshop

A local toolkit for exploring the [Appraisal Subcommittee Federal Registry](https://www.asc.gov/appraiser) real estate appraiser licensing data. The studio runs on Supabase-compatible [tinbase](https://github.com/tinbase/tinbase). An optional final matching step uses [LM Studio](https://lmstudio.ai) to arbitrate cases the SQL cannot settle on its own.

The registry has no national person ID. One appraiser often holds several licenses. This workshop loads a yearly dump, clusters licenses into unique **appraisers**, and lets you browse the result in Studio.

Everything runs on your machine by default. There is no hosted website. Stage 2
can use a remote LM Studio server only when you explicitly opt in; see
[Optional: AI-assisted review](#6-optional-ai-assisted-review).

## What you need

- **Node.js** — [nodejs.org](https://nodejs.org)
- **pnpm** — in a terminal: `npm install -g pnpm`
- An ASC export from the [ASC appraiser search](https://www.asc.gov/appraiser/advanced) (choose the `.xls` option)

## 1. Install

In this project folder:

```bash
pnpm install
```

## 2. Start the database

```bash
pnpm dev
```

Leave this terminal open. On the native engine, it also prints `DATABASE_URL` alongside the Studio URL, REST URL, and **anon** and **service_role** keys.

### Platform support

| Platform     | `pnpm dev`, Studio, REST | `load-asc` / `load-zips` / `dedup-ai`     |
| ------------ | ------------------------ | ----------------------------------------- |
| macOS, Linux | yes (native Postgres)    | yes                                       |
| Windows      | yes (PGlite/WASM)        | **no** — PGlite serves no Postgres socket |

`pnpm dev` picks the engine automatically: embedded Postgres on macOS and Linux, PGlite (Postgres compiled to WASM) on Windows, where the native engine cannot run. The loaders talk the Postgres wire protocol over `DATABASE_URL`; PGlite runs in-process and never opens that socket, so on Windows there is no usable `DATABASE_URL` and the loaders have nothing to connect to. Studio and REST are unaffected. To try the Windows engine path from macOS or Linux, set `TINBASE_ENGINE=wasm` before `pnpm dev`.

## 3. Open Studio

Go to [http://127.0.0.1:54321/_/](http://127.0.0.1:54321/_/) and sign in with the **service_role** key. Copy it in full — it wraps across lines, and a partial paste fails with "Invalid API key".

Lost the key once the banner scrolled away? With a configured
`TINBASE_JWT_SECRET`, `pnpm keys` prints the same keys again. Without one, the
current boot's random secret cannot be recreated after the banner is gone;
restart `pnpm dev` and copy the newly printed service_role key.

The keys are JWTs signed with `TINBASE_JWT_SECRET`. When it is set, the same
keys remain valid across restarts; changing it invalidates every key at once.
When it is absent, `pnpm dev` generates a new ephemeral secret for that boot,
so the anon and service_role keys change on every restart and you must re-copy
the service_role key into Studio. The banner says which case is active.

tinbase speaks the same REST API as local Supabase, so PostgREST clients (including supabase-js) work. This build does **not** serve the Supabase MCP URL (`/mcp`).

## 4. Load data

Open a **second** terminal in this folder, keeping `pnpm dev` running in the first. On macOS and Linux, loaders automatically use this checkout's short, deterministic runtime socket link, so `DATABASE_URL` does not need to be copied into `.env` after a restart. You may set `DATABASE_URL` to deliberately use another database: an explicit TCP URL or a live Unix-socket URL takes precedence. A stale tinbase `tb-*` socket URL from the current system temporary directory falls back to the project link.

**ZIP codes** — needed for state and city population stats. Free SimpleMaps data, [attribution required](https://simplemaps.com/data/us-zips):

```bash
pnpm load-zips
```

If the download is blocked, get the free basic ZIP from [simplemaps.com/data/us-zips](https://simplemaps.com/data/us-zips) and point at it — the `.zip`, the unzipped folder, or `uszips.csv` inside it all work:

```bash
US_ZIPS_FILE=~/Downloads/simplemaps_uszips_basicv1.zip pnpm load-zips
```

**ASC registry** — the file from the ASC site:

```bash
pnpm load-asc --year 2026 ~/Downloads/asc_data_09_2026.xls
```

`.xls` (tab-separated text) and `.xlsx` both work. Reloading a year replaces that year only.

Optionally load one state, or a city within a state. Out-of-area licenses are dropped, so multi-state appraisers will look more local than they are:

```bash
pnpm load-asc --year 2026 --state TX ~/Downloads/asc_data_09_2026.xls
pnpm load-asc --year 2026 --state TX --city Austin ~/Downloads/asc_data_09_2026.xls
```

## 5. Explore

In Studio's Table Editor, start with **`appraisers`** — one row per person, with their licenses, states, home address and confidence. Then `asc_states`, `asc_cities` and `asc_companies` for rollups, and `appraiser_licenses` to see the individual licenses behind a person.

- [Data model](docs/data-model.md) — every table and view, and when you need to refresh
- [How deduplication works](docs/dedup-architecture.md) — how licenses become people

## 6. Optional: AI-assisted review

Step 5 produces a complete Stage 1 result on its own. Some same-name cases stay
genuinely ambiguous — no middle initial on file, or two home states with nothing
else to go on. This step asks a model through [LM Studio](https://lmstudio.ai) to
weigh in on those cases. It can only join two clusters, never split one.

Setup is the same on Windows and macOS, but `pnpm dedup-ai` needs a running `pnpm dev` and its `DATABASE_URL`, so it works on macOS and Linux only — see [Platform support](#platform-support).

1. Install and open [LM Studio](https://lmstudio.ai).
2. Get the default model: `lms get qwen/qwen3.8-27b`, or search `qwen/qwen3.8-27b` in the Discover tab.
3. Start its server — Developer tab → Start Server, or `lms server start`.
4. Set `LM_STUDIO_URL` and `LM_STUDIO_MODEL` in `.env` (see `.env.example`).
   Loopback URLs are the default. A non-loopback server requires both
   `LM_STUDIO_ALLOW_REMOTE=1` and a `wss://` URL; do not expose an unencrypted
   remote WebSocket.
5. Count what is pending. This makes no inference or classification calls. It
   may perform a bounded LM Studio health check, but still completes when the
   local server is unavailable, so it works before the steps above are finished:

```bash
pnpm dedup-ai --year 2026 --dry-run
```

6. Check the model on a small random sample and read its reasoning:

```bash
pnpm dedup-ai --year 2026 --limit 15 --shuffle
```

7. When the verdicts look sound, run it for real. Runtime depends on the model,
   hardware, server configuration, and queue size; use the dry run and a timed
   sample to estimate your run:

```bash
pnpm dedup-ai --year 2026
```

Re-running is safe; decided pairs are skipped. `--wide` opts into the
`middle_only` and `same_state_residual` tiers. `--wide-geo` separately opts into
`same_middle_diff_geo`, which remains disabled pending a labelled evaluation.
`--concurrency` is configuration-dependent: the SDK/model/server combination
may queue or run requests concurrently, so this project does not assume that
LM Studio serializes them. See [running the AI review](docs/ai-review.md) for
every flag, how to choose a model, what to do when a run fails, and how to
overrule a verdict.

## Stage 2 safety and evidence notes

Decisions are scoped to the specific ASC `load_id`; a decision from an older
reload cannot affect the current year's clusters. Before refreshing the
materialized appraiser views, the database validates manual constraints. An
invalid manual constraint stops the refresh so it cannot publish an unsafe
clustering.

Address occupancy is the number of distinct Stage-1 identity clusters using
the normalized home address, not a count of license rows. The two-holder
interpretation and the 0.85/0.5 street-similarity bands are operational
heuristics, not calibrated boundaries. Likewise, 0.85 is the current
uncalibrated trust threshold for accepting an AI `same` verdict, not a measured
optimum.

## Reset

Stop `pnpm dev` (Ctrl-C), then `rm -rf .tinbase`. Start again from step 2 and reload.

## Notes

- Registry rows include names, phones and addresses. Processing stays on your
  machine by default. If you explicitly opt into a remote LM Studio endpoint,
  the Stage 2 evidence payload sends names, addresses, companies, and licence
  evidence to that trusted endpoint over `wss://`; phone numbers are never
  included in the model payload.
- Do not commit dumps, `.env`, or `.tinbase/`.
- Production use of SimpleMaps free ZIP data requires a link to [simplemaps.com/data/us-zips](https://simplemaps.com/data/us-zips).

## License

[MIT](LICENSE)
