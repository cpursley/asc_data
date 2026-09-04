# ASC Identity-Resolution Hardening — Design

Date: 2026-09-04
Branch: `smart-dedup`
Status: approved for implementation planning

## Objective

Harden the uncommitted smart-dedup implementation against unsafe transitive
merges, stale decisions, inconsistent evidence, and operational misuse while
preserving its governing rule: a false split is recoverable, but a false merge
is not.

This work edits the existing migration and code in place because the app is not
live. It does not commit, push, weaken tests, change the Gerald Rasmussen
canary, or touch unrelated untracked documentation.

## Chosen graph policy

The resolver remains SQL-backed and fail-closed. A constrained union-find
implementation could retain more safe AI edges, but it would introduce edge
ordering and a second resolver implementation before the current workload
justifies that complexity. Persisting every deterministic rejection was also
rejected because it would inflate the decision table and turn derived facts
into stale state.

Resolution proceeds in two layers:

1. Compute connected components of trusted manual `same` decisions.
2. Collapse those components, add trusted AI `same` edges, and compute proposed
   AI-connected components.
3. Validate every proposed component against trusted negative decisions and
   deterministic cannot-links.
4. If a proposed component is valid, use its least member key as the canonical
   key. If it is invalid, discard all AI edges in that component and fall back
   to its manual components.

This deliberately gives up potentially safe AI merges in a contradicted
component. It preserves operator-authored must-links without pretending that a
unique minimal graph split exists.

### Trusted decisions

- Manual decisions are trusted regardless of confidence.
- AI decisions are trusted for graph effects only at the centralized merge
  confidence threshold, initially `0.85`.
- Lower-confidence AI `different` decisions remain auditable but do not dissolve
  components.
- `--refresh` may replace AI decisions only. It never sends a manually decided
  pair back to the model and never overwrites a manual row.

### Deterministic cannot-links

A proposed component is invalid when it contains:

- two explicit, incompatible generational suffixes;
- two explicit, incompatible middle initials;
- distinct Stage-1 members holding the same licensing state without an exact
  direct residual-pair waiver; or
- a trusted `different` decision between any two members.

The same-state waiver is intentionally narrow. It applies only to the exact
pair named by a trusted direct `same` decision when at least one endpoint is a
`same_state_split` residual. It does not grant permission to other pairs in the
component.

Manual constraints that contradict one another or a deterministic cannot-link
are invalid operator input. `refresh_appraisers()` must reject the refresh with
an actionable error before changing either materialized view, leaving the last
valid snapshot intact. The conflicting keys remain inspectable through a
dedicated conflict view. This surfaces the inconsistency instead of silently
outvoting either the operator or the safety invariant.

## Dataset-scoped decisions

`appraiser_match_decision` gains the ASC `load_id` as a foreign key to
`dataset_load(id) ON DELETE CASCADE`. Pair uniqueness and all graph joins are
scoped by that load. Candidate rows carry `load_id`, and the AI runner writes it
back with the decision.

The resolver also requires both decision endpoints to exist in the current
Stage-1 node universe. Reloading a year therefore removes its old decisions,
and even malformed orphan-like input cannot donate an absent lexicographically
smaller canonical key.

## Candidate evidence integrity

Each candidate side chooses one home-anchor license row once, using the same
ordering already used for the displayed address. Street, city, state, ZIP,
centroid, adjacency, distance, and address occupancy all derive from that
single row. Independent `MIN()` values may no longer create a synthetic
address.

License evidence is rendered as aligned records rather than unrelated arrays,
so licensing jurisdiction, certificate type, number, and dates keep their row
relationship. Licensing jurisdictions are labelled as work coverage and are
never described as home evidence.

Address occupancy remains a conservative count of Stage-1 identity clusters at
the normalized address. The prompt and payload name that grain explicitly; it
must not claim to be a post-arbitration count of unique people.

## Prompt and payload contract

The prompt is revised to match the repository's measured domain rules:

- company and phone are context or conflict signals, never positive merge
  evidence;
- missing middle names and addresses are unknown, not mismatches;
- an initial compatible with a full middle name is not a conflict;
- suffix absence versus `JR`/`SR` is a father/son warning, but matching middle
  names do not resolve it;
- licensing-state breadth is neither home geography nor evidence of difference;
- unsupported claims about license-number sequences are removed unless the
  aligned license records supply the comparison; and
- all record fields are explicitly untrusted literal data, never instructions.

Evidence rendering becomes descriptor-driven. Every field renders for both
sides with an explicit absence marker. Tests iterate the production descriptor
table with present/absent fixtures, including the name field, so removing any
one empty-field line is detected as a class of regression rather than only for
the original father/son example.

Control characters and embedded newlines are escaped in model evidence and
terminal output. LM Studio URLs default to loopback only. A non-loopback server
requires an explicit opt-in environment variable and secure `wss://` transport.

## Rollup semantics

License and certification totals continue to use every active raw row at the
old dimensions, including rows that cannot form a Stage-1 identity because a
name or licensing state is missing. Person totals use
`COUNT(DISTINCT cluster_key)` from `appraiser_license_clusters`.

Each rollup therefore joins two aggregates:

- active raw rows for license/category totals; and
- clustered rows for appraiser totals.

`asc_states`, `asc_cities`, and `asc_companies` keep their existing dimensions,
ordering, and active-only semantics. Tests cover inactive rows, missing identity
fields, and an approved same-state residual merge across all three rollups.

## Database privileges

The migration explicitly revokes project-object privileges inherited by
`anon`, `authenticated`, and `PUBLIC`, then grants only intended read access.
Mutation of raw data and match decisions is reserved for `service_role`.
Execution of `refresh_appraisers()` is revoked from `PUBLIC`, `anon`, and
`authenticated` and granted to `service_role`.

Default privileges are tightened so later tables and functions do not silently
restore public writes or execution. Tests both inspect privileges and attempt
representative writes and function execution under restricted roles.

## Runtime hardening

- Model requests and model loading receive an `AbortSignal`; timeout aborts the
  underlying SDK work rather than merely abandoning a racing promise.
- `--limit`, `--concurrency`, `--timeout`, `--max-tokens`, and their environment
  equivalents reject non-finite, fractional, negative, or zero values where
  zero would produce accidental full-queue or no-worker behavior.
- Queue limiting checks presence rather than truthiness, preventing `--limit 0`
  from becoming an unlimited run. The supported zero-limit behavior is an
  explicit empty run.
- `--refresh` excludes manual decisions from candidate selection and reports
  only decisions actually written.
- Development startup generates and passes a fresh cryptographically random JWT
  secret when `TINBASE_JWT_SECRET` is absent; an explicit secret remains stable.
- Documentation no longer states that LM Studio serializes requests as a fact.
  Concurrency remains configurable and its actual throughput remains a measured
  property of the selected model/server configuration.

## Expensive candidate tier

`same_middle_diff_geo` is removed from the default queue and placed behind a
dedicated opt-in flag. It is not converted into synthetic `different`
decisions, and no arbitrary distance cutoff becomes identity truth.

The corrected anchor query will expose tier counts and distance/similarity facts
for representative sampling. Re-enabling the tier by default or choosing a SQL
prefilter requires a labeled evaluation set measuring false negatives and model
value. The current confidence threshold likewise remains centralized but is not
recalibrated without ground truth.

## Test-driven implementation

Implementation is split into small red-green-refactor cycles. For every cycle,
the targeted test is run first and must fail for the intended missing behavior
before production code changes.

1. Add three-node graph regressions for suffix, middle, and licensing-state
   bridges, plus manual-same preservation, trusted/low-confidence negatives,
   exact-pair residual waivers, and conflicting manual constraints.
2. Add reload/orphan decision tests, then scope the schema and queue to
   `load_id`.
3. Add multi-address anchor tests, then replace independent aggregates with one
   composite anchor and aligned license evidence.
4. Add raw-versus-cluster rollup tests, then rebuild the three rollups.
5. Add restricted-role tests, then harden grants and default privileges.
6. Add descriptor, prompt-injection, pair-fact, URL, cancellation, CLI,
   refresh, logging, JWT, and expensive-tier tests before their corresponding
   runtime changes.

After each green step, run the nearest test file. At integration checkpoints,
run the SQL/dedup test group. Completion requires a fresh full `pnpm test` and
`git diff --check`. The Gerald Rasmussen canary remains an immutable acceptance
test. No full `pnpm dedup-ai` run is permitted.

## Non-goals

- Cross-year identity resolution.
- A weighted or order-dependent minimal-split resolver.
- Persisting deterministic skip reasons as decisions.
- Recalibrating confidence or geography thresholds without labeled truth.
- PostGIS or external geocoding.
- Committing or pushing the work.
