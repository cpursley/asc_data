# ASC Smart Dedup — Design

> **Historical.** This records the design as planned on 2026-09-03. Several decisions changed
> during implementation — most notably the `given_name_alias` table was removed and phonetic
> matching moved into Stage 2 candidate generation. See `AGENTS.md` and
> `docs/dedup-architecture.md` for current behaviour.

Date: 2026-09-03
Branch: `smart-dedup`
Status: approved for implementation planning

## Problem

`appraisers` clusters licenses by `appraiser_match_key(first, last)` —
`lower(first)|lower(last)` — within a single year. That rule fails in both
directions at once, and the dominant failure is over-merging.

Measurements against the live 2026 dump (87,424 active licenses, 57,554
clusters):

| Signal                                                             | Count  |
| ------------------------------------------------------------------ | ------ |
| Multi-license clusters                                             | 11,890 |
| ...with conflicting middle names                                   | 5,467  |
| ...spanning multiple home cities                                   | 5,077  |
| ...with conflicting phone or company                               | 3,522  |
| ...with home addresses in different states                         | 2,988  |
| Clusters sharing a name and licensing state but differing on phone | 307    |

`john|smith` is one cluster today. It is four people: two in California
(San Diego and Diamond Springs, different phones and firms), one in
Mississippi, one in New Mexico.

Under-merging is real but two orders of magnitude smaller. Of 573 license
pairs sharing a phone and surname while differing on given name, only 31 are
soundex-equal and about 100 are prefix nicknames (`alex`/`alexander`,
`andrew`/`andy`). That is roughly 0.15% of licenses.

## The signal that inverts the usual approach

CRM-style dedup treats a shared phone number as evidence of one person. In
this registry it is evidence of one *firm*. The remaining pairs above are
`adam`/`david` Thien, `amy`/`brian` Long, `alison`/`richard` Gentry,
`andrea`/`james` Rohde — family members and colleagues on an office line.

Phone and company are therefore **not** merge evidence here. Treating them as
such would manufacture duplicates. They remain useful as *conflict* signals
and as context for a human or model reading a cluster.

Field coverage over active rows, which sets the priority order:

| Field       | Coverage |
| ----------- | -------- |
| City        | 93%      |
| ZIP         | 93%      |
| Middle name | 81%      |
| Phone       | 55%      |
| Company     | 27%      |

Middle name is present on 81% of rows, disagrees inside 46% of multi-license
clusters, and is discarded entirely by the current key. It is the strongest
available discriminator and the core of this design.

## Non-goals

- Cross-year identity. Clustering stays within one `year`.
- Any change to `asc_licenses_raw`, the import grain, or the loaders.
- Phone or company as merge evidence.
- A review UI. Inspection happens in Studio.
- PostGIS, materialized views, Census data.

## Architecture

Two layers. Each is independently useful and independently inspectable.

```
asc_licenses_raw                unchanged, still the only import grain
        |
        v
appraiser_licenses              VIEW - one row per active license plus derived
        |                              identity evidence and its Stage-1 key
        v
[Stage 1: deterministic]        key equality, GROUP BY, no self-join
        |
        +--------------------->  appraiser_match_decision   TABLE
        |                              ^
        |                              |
        |                        [Stage 2: pnpm dedup-ai] --> LM Studio
        |                              |
        v                              v
appraisers                      VIEW - Stage-1 clusters merged by transitive
                                       closure of confirmed 'same' decisions
```

Stage 1 is complete on its own. With an empty decision table, `appraisers` is
already a better clustering than today. Stage 2 only ever re-joins clusters
Stage 1 split too eagerly; it never introduces a split.

Stage 1 deliberately errs toward splitting. A wrong split surfaces as a
candidate pair in the Stage 2 queue. A wrong merge is invisible.

## Stage 1: the identity key

The key replaces `lower(first)|lower(last)` with four components. Because
identity is decided by a computed key, `GROUP BY` *is* the clustering — there
is no pairwise join and no union-find over the full table.

**1. Canonical given name.** The ASC first-name field sometimes holds two
tokens (`andrew dudley`). Token one is the given name; the remainder folds
into the middle name. The given name is then mapped through
`given_name_alias` (`andy` -> `andrew`).

**2. Surname.** `lower(btrim(last_name))`.

**3. Middle signature.** Computed per name group, not per row. Within a
`(given_name, surname)` group, count the distinct middle initials among rows
that have one. If the group has 0 or 1 distinct initials the signature is
empty and middle name does not split anything. If the group disagrees, the
signature is the row's middle initial, or `?` when the row has no middle name.

This makes the middle name discriminate only where it is actually
informative, and keeps rows with a missing middle name identifiable — `?` is
precisely the population Stage 2 arbitrates.

**4. Home-state signature.** Same conditional treatment using
`address_state`, the appraiser's mailing state. Licensing state must never
enter the key: a national appraiser holds 51 licenses across 51 licensing
states from one home address.

### Validation

Prototyped against the live dump before adoption:

- `john|smith` -> 4 clusters: `b|MS`, `d|NM`, `j|CA`, `w|CA`. Correct.
- `gerald|rasmussen` -> 1 cluster, holding 51 licenses across 51 licensing
  states on a single home state. The national appraiser survives. Same for
  `hans|schmitter` and `travis|welch`.
- Total clusters 57,426 -> 62,577 (+9%). The 57,426 baseline is the current
  rule recomputed with token-split given names, so it is comparable like for
  like; the live `appraisers` view reports 57,554 on the raw first-name field.

Soundex and trigram are used offline to build and audit `given_name_alias`.
They are never evaluated per row inside a view; that is what keeps Stage 1 a
cheap `GROUP BY`.

## Stage 2: AI arbitration

Candidates are only cluster pairs *within one name group*. There are 8,767.

This scoping has a consequence worth stating plainly: **Stage 2 cannot join two
clusters that differ in given name.** An `alex` cluster and an `alexander`
cluster are never candidates for each other, because they are different name
groups. `given_name_alias` is therefore the *only* mechanism in the system that
merges across given names, and a name missing from it stays split permanently.
That is an acceptable floor — it is exactly what the current exact-name rule
already does — but it means the alias list must be curated conservatively
rather than relied on as a first draft that Stage 2 will clean up.
They tier by whether a merge is even plausible:

| Case                                               | Pairs  | Sent |
| -------------------------------------------------- | ------ | ---- |
| Missing middle name on one side                    | 1,529  | yes  |
| Same middle initial, different home state          | 2,586  | yes  |
| Different explicit middle initials, same geography | 526    | no   |
| Remainder                                          | ~4,126 | no   |

About 4,100 calls per year loaded.

`scripts/dedup_ai.mjs` selects the queue, calls LM Studio, and writes
verdicts. `scripts/lib/lmstudio.mjs` wraps the official `@lmstudio/sdk`, asking
for a schema-constrained answer via `respond(..., { structured: { type: 'json',
jsonSchema } })`, so verdicts arrive typed:

```
{ verdict: "same" | "different", confidence: 0.0-1.0, reasoning: string }
```

Temperature 0.1, with `maxTokens` set as a safeguard — LM Studio warns that a
model losing track of the schema can get stuck emitting an unclosed structure,
and that schema compliance holds only for *complete* generations. A `JSON.parse`
failure is therefore an expected runtime path, not a defensive flourish.

Each prompt carries both candidates' full evidence: complete names, home city
and state, companies, licensing states, certification types.

The SDK client is **injected** (`classifyPair(pair, { client })`) rather than
constructed inside the function, so the test suite runs fully offline against a
small fake — no LM Studio process, no loaded model, no skipped tests. That
injection is what buys back the testability the SDK would otherwise cost, since
it speaks a websocket protocol a stub HTTP server cannot imitate.

The system prompt is appraiser-specific and must state that a shared office
phone indicates colleagues rather than one person. A general-purpose model
will otherwise reproduce the CRM assumption this design rejects. It also
covers middle initials versus full middle names, generational suffixes, and
professional designations (MAI, SRA, SRPA).

Model is set by `LM_STUDIO_MODEL`, defaulting to `qwen/qwen3.8-27b`. A smaller
model is tempting — this is binary classification, not reasoning — but LM Studio
documents that structured output is unreliable "particularly [for] LLMs below 7B
parameters", and the whole stage depends on schema-constrained answers. Smaller
models stay reachable through the env var for speed experiments.

### Trust and idempotency

- Merges require `verdict = 'same'` and `confidence >= 0.85`.
- Every verdict is stored, including rejected ones, so the model's rejected
  merges remain auditable.
- `source = 'manual'` rows always win and are never overwritten by a re-run.
  A manual `different` row is the "keep separate" exclusion; no second table
  is needed.
- Re-runs skip already-decided pairs unless `--refresh`.

### Failure handling

- LM Studio unreachable: fail fast with a clear message before any work.
- Per-pair timeout or malformed response: drop that pair, continue the batch.
- A failed run never corrupts `appraisers`; undecided pairs simply stay at
  their Stage-1 assignment.
- Bounded concurrency, default 4.

## Schema

Tables singular, views plural, per existing convention.

**`given_name_alias`** (new table) — `variant` PK, `canonical`, `source`.
Committed seed data in the migration, not generated at runtime.

**`appraiser_match_decision`** (new table) — `year`, `key_a`, `key_b`,
`verdict`, `confidence`, `model`, `reasoning`, `source`, `decided_at`.
Unique on `(year, key_a, key_b)`, with a check enforcing `key_a < key_b` so a
pair has one canonical row.

**`appraiser_given_name(text)`**, **`appraiser_middle_token(first, middle)`**
(new functions) — token splitting and alias resolution. Now that the test
backend is PGlite rather than pgmem, these may be `plpgsql` where that reads
better.

**`appraiser_licenses`** (new view) — one row per active license with derived
given name, middle token, home state, both signatures, and its Stage-1 key.
This is the "why" view: when two licenses do not cluster, this shows which
signature differed.

**`appraisers`** (changed view) — same public column shape, grouped on the new
key, then merged across `appraiser_match_decision` where `verdict = 'same'`
via a recursive CTE. Transitive closure runs only over the few hundred
confirmed merges, not the full table. Column shape changes, so this is
`DROP VIEW` + `CREATE VIEW`, not `CREATE OR REPLACE`.

**Enums** — `match_method` gains `name_middle_geo` and `ai_arbitrated`.
`identity_confidence` is recomputed from real evidence; the current
phone/company-count heuristic measures firm size, not identity certainty.

`asc_states`, `asc_cities`, and `asc_companies` inherit the improved
clustering automatically through the shared match-key function.

## Test backend: pgmem to PGlite

pgmem cannot run any of this. Probed directly: `CREATE EXTENSION pg_trgm`
silently no-ops and yields no functions, `fuzzystrmatch` does not exist,
`soundex` / `levenshtein` / `metaphone` / `dmetaphone` / `similarity` are all
absent, and `generate_series` raises "Method not implemented".

`createPgliteEngine()` with no `dataDir` gives PostgreSQL 18.3 in-memory,
nothing on disk, ~1s boot, with `pg_trgm` and `fuzzystrmatch` preloaded by
tinbase. Verified live: `soundex('Smith') = soundex('Smyth') = S530`,
`dmetaphone('Catherine') = dmetaphone('Katherine') = K0RN`,
`levenshtein('Smith','Smyth') = 1`, `similarity('john smith','jon smith')
= 0.615`, plpgsql and `generate_series` both work.

`scripts/lib/test_backend.mjs` swaps engines. The existing 24 tests must pass
unchanged before any new SQL lands — that is the checkpoint proving the swap
is a swap and not a rewrite. The swap also retires the pgmem workarounds
already in the migration (`LANGUAGE sql` only, the `chr(31)` `string_agg`
trick).

## Tests

Fixture-driven, never against the real dump.

- `john smith` splits four ways.
- The 51-state national appraiser stays one cluster. This is the regression
  that matters most; fuzzy matching that breaks it is worse than no change.
- `andy` and `andrew` join via `given_name_alias`.
- A missing middle name splits in Stage 1, then a decision row re-merges it.
- A decision row merges transitively across three Stage-1 clusters.
- A manual `different` row survives an AI re-run.
- `normalize_*` and `try_date` behavior is unchanged.
- The LM Studio client is tested against a stub HTTP server. Tests stay
  offline and never require a loaded model.

## Rollout

All changes are DDL over views plus two new tables, so the live 87k-row
database needs no reload. New tables are stamped with
`tinbase db diff -f smart_dedup`; functions and views are appended by hand,
since schema-diff still does not emit them. `20260903100751_workshop.sql` is
left alone. After DDL, `NOTIFY pgrst, 'reload schema'` and refresh Studio.

## Risks

- **Over-splitting on missing middle names.** 3,958 name groups mix rows with
  and without a middle name. Stage 1 splits them; Stage 2 is what repairs it.
  Running Stage 1 alone leaves those split, which is the intended safe
  default but should be documented for anyone who skips the AI step.
- **Alias list quality.** A wrong entry merges two real people everywhere it
  applies. The seed list stays small, hand-checked, and committed as data
  rather than inferred at runtime.
- **Model self-reported confidence is not calibrated.** The 0.85 threshold is
  a starting point to validate against a hand-labeled sample, not a
  probability.
- **Home address is not stable.** Someone who moves mid-year may split. Within
  a single yearly snapshot this is rare.
