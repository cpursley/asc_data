# ASC Smart Dedup Implementation Plan

> **Historical.** This records the design as planned on 2026-09-03. Several decisions changed
> during implementation — most notably the `given_name_alias` table was removed and phonetic
> matching moved into Stage 2 candidate generation. See `AGENTS.md` and
> `docs/dedup-architecture.md` for current behaviour.

> **Checklist note (verified 2026-09-04):** Task-level boxes below remain historical because
> several planned RED runs, staging steps, live-data checks, and implementation details were
> superseded or were not rerun. Only the final criteria directly established by the current
> automated suite are checked retrospectively.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace exact-name appraiser clustering with a deterministic identity key that splits over-merged common names, plus an optional local-LLM stage that re-merges what the key split too eagerly.

**Architecture:** Stage 1 is pure SQL. Identity is a computed key, so `GROUP BY` is the clustering — no self-join, no union-find over 87k rows. Stage 2 is a Node script that sends only intra-name-group ambiguous pairs to LM Studio and writes verdicts to a table; the `appraisers` view merges confirmed verdicts via a recursive CTE. Stage 1 is fully useful with an empty decision table.

**Tech Stack:** Node 22+, pnpm, tinbase 0.10.2 (native Postgres 17 for dev, PGlite/PG 18.3 in-memory for tests), `pg_trgm` + `fuzzystrmatch`, `@lmstudio/sdk` against a local LM Studio.

> **Amendment (Task 7):** Stage 2 uses the official `@lmstudio/sdk`, not plain `fetch`. The client is injected so tests stay offline. Default model is `qwen/qwen3.8-27b` — LM Studio documents structured output as unreliable below ~7B parameters, so `gemma-4-e2b` is not a safe default. See `.superpowers/sdd/2026-09-03-asc-smart-dedup/task-7-brief.md` for the implemented version.

**Spec:** `docs/superpowers/specs/2026-09-03-asc-smart-dedup-design.md`

## Global Constraints

- **Never run `git commit` or `git push`.** Chase must authorize each commit in the moment. Steps below say `git add` only; leave the commit for when he says so. No AI attribution in any message.
- `asc_licenses_raw` is the only import grain. Do not add columns to it, do not write to it, do not change the loaders.
- Clustering is **within one `year`**. Every group, join, and unique key includes `year`. Cross-year identity is out of scope.
- Phone and company are **never merge evidence** — in this registry a shared phone means a shared office. They may be displayed as context and used as conflict signals only.
- Licensing state must **never** enter the identity key. A national appraiser holds 51 licenses across 51 licensing states from one home address. `address_state` (home/mailing) is the geographic discriminator.
- Tables singular, views plural, except `asc_licenses_raw` and `us_zip_data`.
- All analysis views filter `lower(status) = 'active'`.
- Do not hand-write `YYYYMMDD000000_*.sql` migration names. The new migration was stamped in Task 2 as **`supabase/migrations/20260903125047_smart_dedup.sql`**; every later task appends to that same file. Note that `tinbase db diff` cannot run while `pnpm dev` is up — the CLI spawns its own native postgres against the same `.tinbase/pgdata` the dev server locks, and it ignores `--database-url`. Task 2 worked around this by diffing against a throwaway PGlite data dir; later tasks need no diff at all, since functions, views, grants and seed data are hand-written.
- Do not edit `supabase/migrations/20260903100751_workshop.sql`. It stays as-is.
- Never commit real ASC dumps, `.env`, or `.tinbase/`.
- Do not mention third-party sample projects in docs or comments.
- `first_name`, `middle_name`, `last_name` in `asc_licenses_raw` are already `normalize_name()`-processed, so they are INITCAP'd (`Andrew Dudley`). All key logic lowercases explicitly.
- AI confidence threshold is `0.85`, defined once and shared by the view and the script.

---

## File Structure

| File                                          | Responsibility                                                           |
| --------------------------------------------- | ------------------------------------------------------------------------ |
| `scripts/lib/test_backend.mjs`                | Modify: PGlite engine instead of pgmem                                   |
| `supabase/migrations/<stamp>_smart_dedup.sql` | Create: all new tables, enums, functions, views                          |
| `scripts/lib/lmstudio.mjs`                    | Create: typed LM Studio client, one responsibility — classify one pair   |
| `scripts/lib/dedup_queue.mjs`                 | Create: candidate-pair SQL + tiering, no I/O                             |
| `scripts/dedup_ai.mjs`                        | Create: CLI orchestration, concurrency, upsert                           |
| `scripts/dedup.test.mjs`                      | Create: Stage-1 key + `appraisers` behavior                              |
| `scripts/lib/lmstudio.test.mjs`               | Create: client against a stub HTTP server                                |
| `scripts/lib/dedup_queue.test.mjs`            | Create: queue tiering                                                    |
| `scripts/schema.test.mjs`                     | Modify: update the one assertion that pins `match_method = 'exact_name'` |
| `scripts/lib/db.mjs`                          | Modify: forward query parameters                                         |
| `docs/dedup-architecture.md`                  | Create: illustrated overview for a semi-technical reader                 |
| `AGENTS.md`, `README.md`                      | Modify: document the two stages, link the overview                       |

---

### Task 1: Swap the test backend from pgmem to PGlite

Nothing else in this plan can be tested until this lands. pgmem has no `soundex`, no `similarity`, no `fuzzystrmatch`, and no `generate_series`. PGlite gives real Postgres 18.3 in-memory with `pg_trgm` and `fuzzystrmatch` preloaded by tinbase, booting in about a second.

**Files:**
- Modify: `scripts/lib/test_backend.mjs`

**Interfaces:**
- Consumes: nothing.
- Produces: `startTestBackend()` — unchanged signature, returns `{ query(sql), exec(sql), close() }`. Every later task depends on this exact shape.

- [ ] **Step 1: Write the failing test**

Create `scripts/lib/test_backend_engine.test.mjs`:

```javascript
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startTestBackend } from './test_backend.mjs'

test('test backend is real Postgres with fuzzy-matching extensions', async () => {
  const db = await startTestBackend()
  try {
    const { rows } = await db.query(`
      select soundex('Smith') = soundex('Smyth')            as soundex_works,
             levenshtein('Smith', 'Smyth')                  as lev,
             similarity('john smith', 'jon smith') >= 0.5   as trigram_works,
             (select count(*) from generate_series(1, 10))  as series
    `)
    assert.equal(rows[0].soundex_works, true)
    assert.equal(Number(rows[0].lev), 1)
    assert.equal(rows[0].trigram_works, true)
    assert.equal(Number(rows[0].series), 10)
  } finally {
    await db.close()
  }
})
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `pnpm exec node --test scripts/lib/test_backend_engine.test.mjs`
Expected: FAIL — `function soundex(text) does not exist`.

- [ ] **Step 3: Switch the engine**

In `scripts/lib/test_backend.mjs`, change the import and the engine construction:

```javascript
import { createBackend, createPgliteEngine } from 'tinbase'
```

```javascript
export async function startTestBackend() {
  // PGlite (WASM Postgres) with no dataDir: in-memory, nothing on disk.
  // tinbase preloads pg_trgm and fuzzystrmatch, which pgmem cannot provide.
  const engine = await createPgliteEngine()
  const backend = await createBackend({ engine })
```

Leave the rest of the function — the `db` wrapper and the migration loop — exactly as it is.

Also update the file's header comment: the engine is PGlite, not pgmem.

- [ ] **Step 4: Run the new test to verify it passes**

Run: `pnpm exec node --test scripts/lib/test_backend_engine.test.mjs`
Expected: PASS.

- [ ] **Step 5: Run the whole existing suite unchanged**

Run: `pnpm test`
Expected: all pre-existing tests still PASS. This is the checkpoint that proves the swap is a swap and not a rewrite. If any pre-existing test fails, fix the engine wiring — do **not** weaken the test.

One known difference to watch: PGlite's `query()` rejects multiple statements in one call. If a pre-existing test sends two statements separated by `;`, split it into two `query()` calls or use `exec()`.

- [ ] **Step 6: Stage the change**

```bash
git add scripts/lib/test_backend.mjs scripts/lib/test_backend_engine.test.mjs
```

Do not commit. Report to Chase that Task 1 is staged and the suite is green.

---

### Task 2: `given_name_alias` table and `appraiser_given_name()`

**Files:**
- Create: `supabase/migrations/<stamp>_smart_dedup.sql` (stamped by the CLI in Step 1)
- Create: `scripts/dedup.test.mjs`

**Interfaces:**
- Consumes: `startTestBackend()` from Task 1.
- Produces:
  - Table `given_name_alias(variant text PK, canonical text NOT NULL, source text NOT NULL DEFAULT 'seed')`
  - `appraiser_given_name(first_name text) RETURNS text` — lowercases, takes the first whitespace token, resolves through `given_name_alias`. `STABLE` (reads a table), not `IMMUTABLE`.

- [ ] **Step 1: Stamp the migration file**

The new tables must exist in the live database first, then the CLI names the migration. `pnpm dev` should already be running.

```bash
export PGHOST="$(ls -dt ${TMPDIR}tb-* | head -1)"
psql -U postgres -d postgres -c "
create table if not exists public.given_name_alias (
  variant text not null primary key,
  canonical text not null,
  source text not null default 'seed'
);"
pnpm exec tinbase db diff -f smart_dedup
ls supabase/migrations/
```

Expected: a new `supabase/migrations/<timestamp>_smart_dedup.sql` containing the `given_name_alias` table.

**Known failure, and the workaround actually used.** `tinbase db diff` cannot run while
`pnpm dev` is up: the CLI unconditionally spawns its own native postgres against the same
`.tinbase/pgdata` directory the dev server holds a lock on, and `db diff` does not honour
`--database-url`. Rather than stopping the dev server (which holds the loaded 87k-row
dataset), create the table in a throwaway PGlite data dir and diff against that:

```bash
pnpm exec tinbase db diff -f smart_dedup --engine wasm
```

Same CLI, same diff algorithm, same filename stamping — it just never touches the live
data dir. This produced `supabase/migrations/20260903125047_smart_dedup.sql`, containing
only the `given_name_alias` table.

Do not hand-write the filename. From here on, "the smart_dedup migration" means that file.
Append to it; never create another. Later tasks do NOT need `db diff` at all, since
functions, views, grants and seed data are hand-written anyway.

Side effect to remember: this leaves an empty `given_name_alias` in the LIVE database.
Task 9 must drop it before applying the migration there, or the `CREATE TABLE` collides.

- [ ] **Step 2: Write the failing test**

Create `scripts/dedup.test.mjs`:

```javascript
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

test('appraiser_given_name folds nicknames and multi-token first names', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select appraiser_given_name('Andy')           as nickname,
             appraiser_given_name('Andrew')         as canonical,
             appraiser_given_name('Andrew Dudley')  as two_token,
             appraiser_given_name('Bob')            as bob,
             appraiser_given_name(null)             as missing
    `)
    assert.equal(rows[0].nickname, 'andrew')
    assert.equal(rows[0].canonical, 'andrew')
    assert.equal(rows[0].two_token, 'andrew')
    assert.equal(rows[0].bob, 'robert')
    assert.equal(rows[0].missing, null)
  })
})
```

- [ ] **Step 3: Run it to verify it fails**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: FAIL — `function appraiser_given_name(text) does not exist`.

- [ ] **Step 4: Append the seed data and function to the smart_dedup migration**

```sql
-- Nickname aliases. Hand-checked seed data, deliberately small: a wrong entry
-- merges two real people everywhere it applies. Soundex and trigram are used
-- offline to propose additions, never evaluated per row in a view.
INSERT INTO given_name_alias (variant, canonical) VALUES
  ('andy', 'andrew'),
  ('bob', 'robert'),
  ('bobby', 'robert'),
  ('rob', 'robert'),
  ('robbie', 'robert'),
  ('bill', 'william'),
  ('billy', 'william'),
  ('will', 'william'),
  ('willie', 'william'),
  ('jim', 'james'),
  ('jimmy', 'james'),
  ('mike', 'michael'),
  ('mickey', 'michael'),
  ('dave', 'david'),
  ('davey', 'david'),
  ('dick', 'richard'),
  ('rick', 'richard'),
  ('ricky', 'richard'),
  ('rich', 'richard'),
  ('chuck', 'charles'),
  ('charlie', 'charles'),
  ('chas', 'charles'),
  ('tom', 'thomas'),
  ('tommy', 'thomas'),
  ('dan', 'daniel'),
  ('danny', 'daniel'),
  ('joe', 'joseph'),
  ('joey', 'joseph'),
  ('steve', 'steven'),
  ('stephen', 'steven'),
  ('ed', 'edward'),
  ('eddie', 'edward'),
  ('tony', 'anthony'),
  ('ken', 'kenneth'),
  ('kenny', 'kenneth'),
  ('ron', 'ronald'),
  ('ronnie', 'ronald'),
  ('don', 'donald'),
  ('donnie', 'donald'),
  ('greg', 'gregory'),
  ('jeff', 'jeffrey'),
  ('geoffrey', 'jeffrey'),
  ('nick', 'nicholas'),
  ('matt', 'matthew'),
  ('ben', 'benjamin'),
  ('doug', 'douglas'),
  ('phil', 'phillip'),
  ('philip', 'phillip'),
  ('larry', 'lawrence'),
  ('laurence', 'lawrence'),
  ('terry', 'terrence'),
  ('jerry', 'gerald'),
  ('gerry', 'gerald'),
  ('fred', 'frederick'),
  ('walt', 'walter'),
  ('art', 'arthur'),
  ('vince', 'vincent'),
  ('cathy', 'catherine'),
  ('kathy', 'catherine'),
  ('katherine', 'catherine'),
  ('kate', 'catherine'),
  ('katie', 'catherine'),
  ('liz', 'elizabeth'),
  ('betty', 'elizabeth'),
  ('sue', 'susan'),
  ('susie', 'susan'),
  ('peggy', 'margaret'),
  ('maggie', 'margaret'),
  ('meg', 'margaret'),
  ('patty', 'patricia'),
  ('trish', 'patricia'),
  ('debbie', 'deborah'),
  ('debra', 'deborah'),
  ('jenny', 'jennifer'),
  ('jen', 'jennifer'),
  ('becky', 'rebecca'),
  ('barb', 'barbara'),
  ('vicki', 'victoria'),
  ('cindy', 'cynthia'),
  ('mandy', 'amanda'),
  ('connie', 'constance'),
  ('judy', 'judith'),
  ('marty', 'martin'),
  ('hank', 'henry');

-- Canonical given name: lowercase, first whitespace token, alias-resolved.
-- STABLE (not IMMUTABLE) because it reads given_name_alias.
CREATE OR REPLACE FUNCTION appraiser_given_name(first_name text)
RETURNS text
LANGUAGE sql
STABLE
AS $fn$
    SELECT CASE
        WHEN t.tok IS NULL OR t.tok = '' THEN NULL
        ELSE COALESCE(
            (SELECT a.canonical FROM given_name_alias a WHERE a.variant = t.tok),
            t.tok
        )
    END
    FROM (SELECT split_part(lower(btrim(first_name)), ' ', 1) AS tok) t;
$fn$;
```

The bar for inclusion is strict: a variant qualifies only if it is **rarely a legal
given name in its own right** AND **maps to exactly one canonical**. Excluded on that
test: Jack, Ted, Nancy, Carol, Dorothy, Christine, Gus, Jon, Johnny, Jamie, Drew, Frank
(all commonly someone's actual first name), and Chris, Pat, Sam, Alex, Sandy, Beth, Tina
(all unisex or multi-canonical — folding `pat` into `patrick` merges every Patricia).

This bar is deliberately conservative, and the reason is structural: **the alias table is
the only mechanism that joins across different given names.** Stage 2 compares clusters
only within a single `(given_name, surname)` group, so it can never re-unite an `alex`
with an `alexander`. A missing alias is therefore permanent — but it is also merely the
status quo, since today's exact-name rule already splits them. A *wrong* alias, by
contrast, is a new systematic merge of two different people, invisible wherever both
names occur. Status quo beats regression.

The list holds **spelling variants and unambiguous diminutives only**. Names that are
commonly a person's actual given name are deliberately excluded even when they can
also be a nickname — Jack, Ted, Nancy, Carol, Dorothy, Christine, Gus. Folding those
would merge two different people, which is the exact failure this whole design exists
to prevent; a split is recoverable by Stage 2, a wrong merge is invisible. Spelling
pairs that ARE the same name (`stephen`/`steven`, `philip`/`phillip`,
`geoffrey`/`jeffrey`, `laurence`/`lawrence`, `katherine`/`catherine`, `debra`/`deborah`)
stay. Every entry is one-hop: no canonical value appears as a variant, so a single
lookup resolves fully.

- [ ] **Step 5: Run the test to verify it passes**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: PASS.

- [ ] **Step 6: Run the full suite**

Run: `pnpm test`
Expected: everything PASS.

- [ ] **Step 7: Stage**

```bash
git add supabase/migrations/ scripts/dedup.test.mjs
```

---

### Task 3: `appraiser_middle_token()`

**Files:**
- Modify: `supabase/migrations/<stamp>_smart_dedup.sql` (append)
- Modify: `scripts/dedup.test.mjs` (append a test)

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces: `appraiser_middle_token(first_name text, middle_name text) RETURNS text` — the lowercased middle name, or the remainder of a multi-token first name when `middle_name` is null. `IMMUTABLE`.

- [ ] **Step 1: Write the failing test**

Append to `scripts/dedup.test.mjs`:

```javascript
test('appraiser_middle_token prefers middle_name and falls back to the first-name remainder', async () => {
  await withDb(async (db) => {
    const { rows } = await db.query(`
      select appraiser_middle_token('Andrew', 'Dudley')       as explicit,
             appraiser_middle_token('Andrew Dudley', null)    as from_first,
             appraiser_middle_token('Andrew', null)           as none,
             appraiser_middle_token('Andrew', '  ')           as blank,
             appraiser_middle_token('Andrew', 'J')            as initial
    `)
    assert.equal(rows[0].explicit, 'dudley')
    assert.equal(rows[0].from_first, 'dudley')
    assert.equal(rows[0].none, null)
    assert.equal(rows[0].blank, null)
    assert.equal(rows[0].initial, 'j')
  })
})
```

- [ ] **Step 2: Run it to verify it fails**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: FAIL — `function appraiser_middle_token(text, text) does not exist`.

- [ ] **Step 3: Append the function to the smart_dedup migration**

```sql
-- Middle token from either field. The ASC first-name column sometimes carries
-- two tokens ("Andrew Dudley"); token one is the given name, the rest is the
-- middle name.
CREATE OR REPLACE FUNCTION appraiser_middle_token(first_name text, middle_name text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $fn$
    SELECT COALESCE(
        NULLIF(btrim(lower(middle_name)), ''),
        NULLIF(
            btrim(substr(
                lower(btrim(first_name)),
                length(split_part(lower(btrim(first_name)), ' ', 1)) + 1
            )),
            ''
        )
    );
$fn$;
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: PASS.

- [ ] **Step 5: Stage**

```bash
git add supabase/migrations/ scripts/dedup.test.mjs
```

---

### Task 4: `appraiser_licenses` view — the Stage-1 key

The heart of the plan. Signatures are computed **per name group**, so a discriminator only splits where the group actually disagrees.

**Files:**
- Modify: `supabase/migrations/<stamp>_smart_dedup.sql` (append)
- Modify: `scripts/dedup.test.mjs` (append)

**Interfaces:**
- Consumes: `appraiser_given_name(text)`, `appraiser_middle_token(text, text)`.
- Produces: view `appraiser_licenses` with columns `id, year, licensing_state, certification_type, first_name, middle_name, last_name, company_name, phone_number, city_name, address_state, effective_date, expiration_date, given_name, surname, middle_token, middle_variants, home_state_variants, middle_sig, home_state_sig, match_key`.

- [ ] **Step 1: Write the failing test**

Append to `scripts/dedup.test.mjs`. This is the pair of behaviors the whole design turns on — a common name splitting, and a national appraiser not splitting.

```javascript
const LOAD = '00000000-0000-4000-8000-0000000000aa'

async function seed(db, rows) {
  await db.query(`
    insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
    values ('${LOAD}', 'asc', 2026, 't', 't', 0, 'all')
  `)
  const values = rows
    .map(
      (r, i) =>
        `('${LOAD}', 2026, '${r.lic}', '${i + 1}', 'Certified General', 'Active',
          ${r.first == null ? 'null' : `'${r.first}'`},
          ${r.middle == null ? 'null' : `'${r.middle}'`},
          '${r.last}',
          ${r.state == null ? 'null' : `'${r.state}'`},
          ${r.city == null ? 'null' : `'${r.city}'`})`,
    )
    .join(',')
  await db.query(`
    insert into asc_licenses_raw (
      load_id, year, licensing_state, license_number, certification_type, status,
      first_name, middle_name, last_name, address_state, city_name
    ) values ${values}
  `)
}

test('a common name with conflicting middle initials and home states splits', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'CA', first: 'John', middle: 'William', last: 'Smith', state: 'CA', city: 'San Diego' },
      { lic: 'CA', first: 'John', middle: 'Jacob',   last: 'Smith', state: 'CA', city: 'Diamond Springs' },
      { lic: 'MS', first: 'John', middle: 'Bryan',   last: 'Smith', state: 'MS', city: 'Pearl' },
      { lic: 'NM', first: 'John', middle: 'Daniel',  last: 'Smith', state: 'NM', city: 'Las Cruces' },
    ])
    const { rows } = await db.query(
      `select distinct match_key from appraiser_licenses order by match_key`
    )
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['john|smith|b|MS', 'john|smith|d|NM', 'john|smith|j|CA', 'john|smith|w|CA'],
    )
  })
})

test('a national appraiser stays one cluster across many licensing states', async () => {
  await withDb(async (db) => {
    const states = ['TX', 'CA', 'FL', 'NY', 'OH', 'GA', 'NC', 'MI', 'WA', 'AZ']
    await seed(
      db,
      states.map((s) => ({
        lic: s, first: 'Gerald', middle: 'Lee', last: 'Rasmussen', state: 'UT', city: 'Provo',
      })),
    )
    const { rows } = await db.query(
      `select distinct match_key from appraiser_licenses`
    )
    assert.equal(rows.length, 1, 'licensing state must never enter the identity key')
    assert.equal(rows[0].match_key, 'gerald|rasmussen||')
  })
})

test('a missing middle name becomes the ? bucket only when the group disagrees', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Alan', middle: 'Ray',  last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'TX', first: 'Alan', middle: 'Kurt', last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Alan', middle: null,   last: 'Poe', state: 'TX', city: 'Austin' },
    ])
    const { rows } = await db.query(
      `select match_key, count(*) n from appraiser_licenses group by 1 order by 1`
    )
    assert.deepEqual(
      rows.map((r) => r.match_key),
      ['alan|poe|?|', 'alan|poe|k|', 'alan|poe|r|'],
    )
  })
})
```

```javascript
test('a nickname and its canonical form land in one cluster', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Andy',   middle: null, last: 'Kepchar', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Andrew', middle: null, last: 'Kepchar', state: 'TX', city: 'Austin' },
    ])
    const { rows } = await db.query(`select distinct match_key from appraiser_licenses`)
    assert.equal(rows.length, 1, 'given_name_alias must fold andy into andrew')
    assert.equal(rows[0].match_key, 'andrew|kepchar||')
  })
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: FAIL — `relation "appraiser_licenses" does not exist`.

- [ ] **Step 3: Append the view to the smart_dedup migration**

```sql
-- One row per active license with the evidence behind its identity assignment.
-- Signatures are computed per (year, given_name, surname) group so a
-- discriminator splits only where the group actually disagrees. This keeps
-- Stage 1 a GROUP BY: no self-join, no pairwise comparison.
CREATE VIEW appraiser_licenses AS
WITH base AS (
  SELECT
    l.id, l.year, l.licensing_state, l.certification_type,
    l.first_name, l.middle_name, l.last_name,
    l.company_name, l.phone_number, l.city_name, l.address_state,
    l.effective_date, l.expiration_date,
    appraiser_given_name(l.first_name)                  AS given_name,
    lower(btrim(l.last_name))                           AS surname,
    appraiser_middle_token(l.first_name, l.middle_name) AS middle_token
  FROM asc_licenses_raw l
  WHERE lower(l.status) = 'active'
    AND l.first_name IS NOT NULL
    AND l.last_name IS NOT NULL
),
grp AS (
  SELECT
    year, given_name, surname,
    count(DISTINCT left(middle_token, 1)) FILTER (WHERE middle_token IS NOT NULL)  AS middle_variants,
    count(DISTINCT address_state)         FILTER (WHERE address_state IS NOT NULL) AS home_state_variants
  FROM base
  GROUP BY year, given_name, surname
)
SELECT
  b.id, b.year, b.licensing_state, b.certification_type,
  b.first_name, b.middle_name, b.last_name,
  b.company_name, b.phone_number, b.city_name, b.address_state,
  b.effective_date, b.expiration_date,
  b.given_name, b.surname, b.middle_token,
  g.middle_variants, g.home_state_variants,
  s.middle_sig, s.home_state_sig,
  b.given_name || '|' || b.surname || '|' || s.middle_sig || '|' || s.home_state_sig AS match_key
FROM base b
JOIN grp g
  ON g.year = b.year AND g.given_name = b.given_name AND g.surname = b.surname
CROSS JOIN LATERAL (
  SELECT
    CASE WHEN g.middle_variants > 1
         THEN COALESCE(left(b.middle_token, 1), '?') ELSE '' END AS middle_sig,
    CASE WHEN g.home_state_variants > 1
         THEN COALESCE(b.address_state, '?')        ELSE '' END AS home_state_sig
) s;

GRANT SELECT ON appraiser_licenses TO anon, authenticated;
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: PASS, all three tests.

- [ ] **Step 5: Run the full suite**

Run: `pnpm test`
Expected: PASS.

- [ ] **Step 6: Stage**

```bash
git add supabase/migrations/ scripts/dedup.test.mjs
```

---

### Task 5: Rebuild `appraisers` on the new key

**Files:**
- Modify: `supabase/migrations/<stamp>_smart_dedup.sql` (append)
- Modify: `scripts/schema.test.mjs` — one existing assertion changes
- Modify: `scripts/dedup.test.mjs` (append)

**Interfaces:**
- Consumes: view `appraiser_licenses`.
- Produces: view `appraisers` with columns `year, first_name, middle_name, last_name, match_key, match_method, identity_confidence, license_count, state_count, companies, phone_numbers, market_coverage, earliest_license_date, latest_expiration_date`.

Note for the implementer: `scripts/schema.test.mjs` currently asserts `match_method = 'exact_name'` and `identity_confidence = 'low'` for a Jane Doe fixture. Both change here. That test is being *updated to the new contract*, not deleted — keep it asserting the same clustering behavior (two states, one appraiser).

- [ ] **Step 1: Write the failing test**

Append to `scripts/dedup.test.mjs`:

```javascript
test('appraisers reports evidence-based confidence and the new match method', async () => {
  await withDb(async (db) => {
    await seed(db, [
      // unambiguous name: no other Quill in the year
      { lic: 'TX', first: 'Marisol', middle: 'Ann', last: 'Quill', state: 'TX', city: 'Austin' },
      // ambiguous group: two middles present, one missing
      { lic: 'TX', first: 'Alan', middle: 'Ray',  last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Alan', middle: 'Kurt', last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'NM', first: 'Alan', middle: null,   last: 'Poe', state: 'TX', city: 'Austin' },
    ])
    const { rows } = await db.query(`
      select match_key, match_method, identity_confidence, license_count
      from appraisers order by match_key
    `)
    const by = Object.fromEntries(rows.map((r) => [r.match_key, r]))

    assert.equal(by['marisol|quill||'].identity_confidence, 'high')
    assert.equal(by['marisol|quill||'].match_method, 'name_middle_geo')

    assert.equal(by['alan|poe|r|'].identity_confidence, 'medium')
    assert.equal(by['alan|poe|?|'].identity_confidence, 'low',
      'a missing discriminator is a residual bucket awaiting arbitration')
  })
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: FAIL — `identity_confidence` values come from the old phone/company heuristic.

- [ ] **Step 3: Append the enum values and the rebuilt view**

Order matters here, and the reason is not obvious: Postgres forbids *using* an enum value in the same transaction that added it ("unsafe use of new value of enum type"). The migration runner may wrap this file in a transaction, so `ALTER TYPE ... ADD VALUE` followed by `'name_middle_geo'::match_method` in the same file will fail. Rebuild the type instead. The old type must lose its dependent view first, which is why `DROP VIEW` comes before it.

```sql
-- Column shape changes, so this is DROP + CREATE, not CREATE OR REPLACE.
-- It also has to precede the enum rebuild: the old view depends on the type.
DROP VIEW IF EXISTS appraisers;

-- Rebuild rather than ALTER TYPE ... ADD VALUE, which cannot be used in the
-- same transaction that adds it. 'exact_name' is retained so any existing
-- stored value stays valid, but Stage 1 no longer emits it.
ALTER TYPE match_method RENAME TO match_method_old;
CREATE TYPE match_method AS ENUM ('exact_name', 'name_middle_geo', 'ai_arbitrated');
DROP TYPE match_method_old;

CREATE VIEW appraisers AS
SELECT
  year,
  MIN(first_name)  AS first_name,
  MIN(middle_name) AS middle_name,
  MIN(last_name)   AS last_name,
  match_key,
  'name_middle_geo'::match_method AS match_method,
  -- Confidence describes how much the identity evidence settled, not firm size.
  CASE
    WHEN MAX(middle_variants) <= 1 AND MAX(home_state_variants) <= 1 THEN 'high'
    WHEN MIN(middle_sig) = '?' OR MIN(home_state_sig) = '?'          THEN 'low'
    ELSE 'medium'
  END::identity_confidence AS identity_confidence,
  COUNT(*)                          AS license_count,
  COUNT(DISTINCT licensing_state)   AS state_count,
  COALESCE(
    string_to_array(
      string_agg(DISTINCT company_name, chr(31)) FILTER (WHERE company_name IS NOT NULL),
      chr(31)),
    ARRAY[]::text[])                AS companies,
  COALESCE(
    string_to_array(
      string_agg(DISTINCT phone_number, chr(31)) FILTER (WHERE phone_number IS NOT NULL),
      chr(31)),
    ARRAY[]::text[])                AS phone_numbers,
  CASE
    WHEN COUNT(DISTINCT licensing_state) >= 10 THEN 'national'
    WHEN COUNT(DISTINCT licensing_state) >= 3  THEN 'regional'
    ELSE 'local'
  END::market_coverage              AS market_coverage,
  MIN(effective_date)               AS earliest_license_date,
  MAX(expiration_date)              AS latest_expiration_date
FROM appraiser_licenses
GROUP BY year, match_key;

GRANT SELECT ON appraisers TO anon, authenticated;
```

`DROP TYPE match_method_old` succeeds because no *table column* uses the type — only the `appraisers` view did, and it was dropped on the line above. If Postgres still reports a dependency, identify it with `\dT+ match_method_old` before changing anything else.

- [ ] **Step 4: Update the existing schema test to the new contract**

In `scripts/schema.test.mjs`, in `'two-state licenses cluster to one appraiser'`, change the two assertions:

```javascript
    assert.equal(rows[0].match_method, 'name_middle_geo')
    assert.equal(rows[0].identity_confidence, 'high')
```

Jane Doe is now unambiguous — one name group, no competing middle or home state — so `high` is correct. The clustering assertions (`license_count === 2`, `state_count === 2`) stay exactly as they are; those are the behavior that must not regress.

- [ ] **Step 5: Run the full suite**

Run: `pnpm test`
Expected: PASS.

- [ ] **Step 6: Stage**

```bash
git add supabase/migrations/ scripts/dedup.test.mjs scripts/schema.test.mjs
```

---

### Task 6: `appraiser_match_decision` and transitive re-merge

**Files:**
- Modify: `supabase/migrations/<stamp>_smart_dedup.sql` (append)
- Modify: `scripts/dedup.test.mjs` (append)

**Interfaces:**
- Consumes: view `appraiser_licenses`, view `appraisers`.
- Produces:
  - enums `match_verdict('same','different')`, `decision_source('ai','manual')`
  - table `appraiser_match_decision(id, year, key_a, key_b, verdict, confidence, model, reasoning, source, decided_at)`, unique on `(year, key_a, key_b)`, check `key_a < key_b`
  - `appraisers` re-merges Stage-1 clusters across confirmed decisions

- [ ] **Step 1: Write the failing test**

Append to `scripts/dedup.test.mjs`:

```javascript
async function decide(db, { a, b, verdict, confidence, source = 'ai' }) {
  await db.query(`
    insert into appraiser_match_decision (year, key_a, key_b, verdict, confidence, model, source)
    values (2026, '${a}', '${b}', '${verdict}', ${confidence}, 'test-model', '${source}')
  `)
}

// A '?' bucket only exists when the name group holds at least TWO distinct
// middle initials. With one, middle_variants is 1, the signature stays empty,
// and every row collapses into a single cluster — so a two-row fixture cannot
// exercise the missing-middle case at all. Every fixture below therefore
// carries Ray, Kurt, and a missing middle.
const POE = [
  { lic: 'TX', first: 'Alan', middle: 'Ray',  last: 'Poe', state: 'TX', city: 'Austin' },
  { lic: 'OK', first: 'Alan', middle: 'Kurt', last: 'Poe', state: 'TX', city: 'Austin' },
  { lic: 'NM', first: 'Alan', middle: null,   last: 'Poe', state: 'TX', city: 'Austin' },
]

test('a confirmed decision re-merges two Stage-1 clusters', async () => {
  await withDb(async (db) => {
    await seed(db, POE)
    // Stage 1 alone: three clusters (?, k, r)
    let { rows } = await db.query(`select count(*) n from appraisers`)
    assert.equal(Number(rows[0].n), 3)

    await decide(db, { a: 'alan|poe|?|', b: 'alan|poe|r|', verdict: 'same', confidence: 0.95 })

    ;({ rows } = await db.query(
      `select match_key, match_method, license_count from appraisers order by match_key`))
    assert.equal(rows.length, 2)
    assert.equal(rows[0].match_key, 'alan|poe|?|', 'canonical key is the lexicographic minimum')
    assert.equal(rows[0].match_method, 'ai_arbitrated')
    assert.equal(Number(rows[0].license_count), 2)
  })
})

test('low-confidence and different verdicts never merge', async () => {
  await withDb(async (db) => {
    await seed(db, POE)
    await decide(db, { a: 'alan|poe|?|', b: 'alan|poe|r|', verdict: 'same', confidence: 0.5 })
    const { rows } = await db.query(`select count(*) n from appraisers`)
    assert.equal(Number(rows[0].n), 3, 'below the 0.85 threshold nothing merges')
  })
})

test('a manual verdict merges regardless of confidence', async () => {
  await withDb(async (db) => {
    await seed(db, POE)
    await decide(db, {
      a: 'alan|poe|?|', b: 'alan|poe|r|', verdict: 'same', confidence: null, source: 'manual',
    })
    const { rows } = await db.query(`select count(*) n from appraisers`)
    assert.equal(Number(rows[0].n), 2)
  })
})

test('merges are transitive across three clusters', async () => {
  await withDb(async (db) => {
    await seed(db, [
      { lic: 'TX', first: 'Alan', middle: 'Ray',  last: 'Poe', state: 'TX', city: 'Austin' },
      { lic: 'OK', first: 'Alan', middle: 'Rex',  last: 'Poe', state: 'OK', city: 'Tulsa' },
      { lic: 'NM', first: 'Alan', middle: null,   last: 'Poe', state: 'NM', city: 'Taos' },
    ])
    const { rows: pre } = await db.query(`select match_key from appraisers order by 1`)
    assert.equal(pre.length, 3)
    // A-B and B-C decided; A-C never compared, but must still land together.
    await decide(db, { a: pre[0].match_key, b: pre[1].match_key, verdict: 'same', confidence: 0.9 })
    await decide(db, { a: pre[1].match_key, b: pre[2].match_key, verdict: 'same', confidence: 0.9 })
    const { rows } = await db.query(`select match_key, license_count from appraisers`)
    assert.equal(rows.length, 1)
    assert.equal(Number(rows[0].license_count), 3)
  })
})

test('the pair key is canonically ordered', async () => {
  await withDb(async (db) => {
    await assert.rejects(
      () => db.query(`
        insert into appraiser_match_decision (year, key_a, key_b, verdict, source)
        values (2026, 'zz|z||', 'aa|a||', 'same', 'manual')
      `),
      /appraiser_match_decision_key_order/,
    )
  })
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: FAIL — `relation "appraiser_match_decision" does not exist`.

- [ ] **Step 3: Append the table and the merged view**

```sql
CREATE TYPE match_verdict AS ENUM ('same', 'different');
CREATE TYPE decision_source AS ENUM ('ai', 'manual');

-- Verdicts on ambiguous Stage-1 cluster pairs. One row per pair per year.
-- A manual 'different' row is the "keep separate" exclusion, so no second
-- table is needed. Rejected verdicts are kept for audit.
create table "public"."appraiser_match_decision" (
  "id" uuid not null default gen_random_uuid(),
  "year" integer not null,
  "key_a" text not null,
  "key_b" text not null,
  "verdict" match_verdict not null,
  "confidence" numeric(4,3),
  "model" text,
  "reasoning" text,
  "source" decision_source not null default 'ai',
  "decided_at" timestamp with time zone not null default now()
);

alter table "public"."appraiser_match_decision"
  add constraint "appraiser_match_decision_pkey" PRIMARY KEY (id);

alter table "public"."appraiser_match_decision"
  add constraint "appraiser_match_decision_pair_key" UNIQUE (year, key_a, key_b);

alter table "public"."appraiser_match_decision"
  add constraint "appraiser_match_decision_key_order" CHECK (key_a < key_b);

alter table "public"."appraiser_match_decision"
  add constraint "appraiser_match_decision_confidence_range"
  CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1));

DROP VIEW IF EXISTS appraisers;

CREATE VIEW appraisers AS
WITH RECURSIVE confirmed AS (
  -- 0.85 is the AI trust threshold; manual verdicts bypass it.
  SELECT year, key_a, key_b
  FROM appraiser_match_decision
  WHERE verdict = 'same'
    AND (source = 'manual' OR confidence >= 0.85)
),
edge AS (
  SELECT year, key_a AS a, key_b AS b FROM confirmed
  UNION ALL
  SELECT year, key_b AS a, key_a AS b FROM confirmed
),
reach (year, node, root) AS (
  SELECT year, a, a FROM edge
  UNION
  SELECT e.year, e.b, r.root
  FROM edge e
  JOIN reach r ON e.year = r.year AND e.a = r.node
),
-- Edges are symmetric, so every root reaching a node is in its component:
-- MIN over those roots is the component's canonical key for every member.
canon AS (
  SELECT year, node, MIN(root) AS canonical_key
  FROM reach
  GROUP BY year, node
),
assigned AS (
  SELECT
    al.*,
    COALESCE(c.canonical_key, al.match_key) AS cluster_key,
    (c.canonical_key IS NOT NULL)           AS arbitrated
  FROM appraiser_licenses al
  LEFT JOIN canon c ON c.year = al.year AND c.node = al.match_key
)
SELECT
  year,
  MIN(first_name)  AS first_name,
  MIN(middle_name) AS middle_name,
  MIN(last_name)   AS last_name,
  cluster_key      AS match_key,
  CASE WHEN bool_or(arbitrated)
       THEN 'ai_arbitrated'::match_method
       ELSE 'name_middle_geo'::match_method END AS match_method,
  CASE
    WHEN bool_or(arbitrated)                                          THEN 'high'
    WHEN MAX(middle_variants) <= 1 AND MAX(home_state_variants) <= 1  THEN 'high'
    WHEN MIN(middle_sig) = '?' OR MIN(home_state_sig) = '?'           THEN 'low'
    ELSE 'medium'
  END::identity_confidence AS identity_confidence,
  COUNT(*)                        AS license_count,
  COUNT(DISTINCT licensing_state) AS state_count,
  COALESCE(
    string_to_array(
      string_agg(DISTINCT company_name, chr(31)) FILTER (WHERE company_name IS NOT NULL),
      chr(31)),
    ARRAY[]::text[])              AS companies,
  COALESCE(
    string_to_array(
      string_agg(DISTINCT phone_number, chr(31)) FILTER (WHERE phone_number IS NOT NULL),
      chr(31)),
    ARRAY[]::text[])              AS phone_numbers,
  CASE
    WHEN COUNT(DISTINCT licensing_state) >= 10 THEN 'national'
    WHEN COUNT(DISTINCT licensing_state) >= 3  THEN 'regional'
    ELSE 'local'
  END::market_coverage            AS market_coverage,
  MIN(effective_date)             AS earliest_license_date,
  MAX(expiration_date)            AS latest_expiration_date
FROM assigned
GROUP BY year, cluster_key;

GRANT SELECT ON appraisers TO anon, authenticated;
GRANT SELECT ON appraiser_match_decision, given_name_alias TO anon, authenticated;
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm exec node --test scripts/dedup.test.mjs`
Expected: PASS, all five tests.

- [ ] **Step 5: Run the full suite**

Run: `pnpm test`
Expected: PASS.

- [ ] **Step 6: Stage**

```bash
git add supabase/migrations/ scripts/dedup.test.mjs
```

---

### Task 7: LM Studio client

**Files:**
- Create: `scripts/lib/lmstudio.mjs`
- Create: `scripts/lib/lmstudio.test.mjs`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `checkServer(baseUrl) -> Promise<{ ok: boolean, models: string[], error?: string }>`
  - `classifyPair(pair, opts) -> Promise<{ verdict: 'same'|'different', confidence: number, reasoning: string }>` where `pair` is `{ a, b }` and each side is `{ name, middle, homeCity, homeState, companies, licensingStates, certTypes }`; `opts` is `{ baseUrl, model, timeoutMs, fetchImpl }`
  - `SYSTEM_PROMPT` (exported for inspection and testing)

Tests use a stub HTTP server. They must never require LM Studio to be running.

- [ ] **Step 1: Write the failing test**

Create `scripts/lib/lmstudio.test.mjs`:

```javascript
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { classifyPair, checkServer, SYSTEM_PROMPT } from './lmstudio.mjs'

async function withStub(handler, fn) {
  const server = createServer(handler)
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`
  try {
    return await fn(baseUrl)
  } finally {
    await new Promise((r) => server.close(r))
  }
}

function reply(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

const PAIR = {
  a: { name: 'Alan Poe', middle: 'ray', homeCity: 'Austin', homeState: 'TX',
       companies: ['Poe Appraisal'], licensingStates: ['TX'], certTypes: ['Certified General'] },
  b: { name: 'Alan Poe', middle: null, homeCity: 'Austin', homeState: 'TX',
       companies: [], licensingStates: ['OK'], certTypes: ['Certified General'] },
}

test('classifyPair returns a typed verdict', async () => {
  await withStub(
    (req, res) =>
      reply(res, {
        choices: [
          { message: { content: JSON.stringify({ verdict: 'same', confidence: 0.93, reasoning: 'same city and surname' }) } },
        ],
      }),
    async (baseUrl) => {
      const out = await classifyPair(PAIR, { baseUrl, model: 'stub' })
      assert.equal(out.verdict, 'same')
      assert.equal(out.confidence, 0.93)
      assert.match(out.reasoning, /same city/)
    },
  )
})

test('classifyPair rejects an out-of-range confidence', async () => {
  await withStub(
    (req, res) =>
      reply(res, {
        choices: [{ message: { content: JSON.stringify({ verdict: 'same', confidence: 7, reasoning: 'x' }) } }],
      }),
    async (baseUrl) => {
      await assert.rejects(
        () => classifyPair(PAIR, { baseUrl, model: 'stub' }),
        /confidence/,
      )
    },
  )
})

test('classifyPair rejects malformed JSON rather than guessing', async () => {
  await withStub(
    (req, res) => reply(res, { choices: [{ message: { content: 'definitely the same person' } }] }),
    async (baseUrl) => {
      await assert.rejects(() => classifyPair(PAIR, { baseUrl, model: 'stub' }), /parse/i)
    },
  )
})

test('classifyPair honours its timeout', async () => {
  await withStub(
    () => {}, // never responds
    async (baseUrl) => {
      await assert.rejects(
        () => classifyPair(PAIR, { baseUrl, model: 'stub', timeoutMs: 100 }),
        /timeout|abort/i,
      )
    },
  )
})

test('checkServer reports unreachable rather than throwing', async () => {
  const out = await checkServer('http://127.0.0.1:1/v1')
  assert.equal(out.ok, false)
  assert.ok(out.error)
})

test('the system prompt encodes the shared-office-phone rule', async () => {
  assert.match(SYSTEM_PROMPT, /phone/i)
  assert.match(SYSTEM_PROMPT, /same firm|colleague|office/i)
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec node --test scripts/lib/lmstudio.test.mjs`
Expected: FAIL — cannot find module `./lmstudio.mjs`.

- [ ] **Step 3: Write the client**

Create `scripts/lib/lmstudio.mjs`:

```javascript
/**
 * LM Studio client. Talks the OpenAI-compatible chat-completions endpoint and
 * returns a schema-constrained verdict. Everything stays on this machine:
 * these rows carry real names, phone numbers, and home addresses.
 */

export const SYSTEM_PROMPT = `You decide whether two real-estate appraiser license records belong to the SAME person.

These records come from the ASC Federal Registry, which has no national person ID. One appraiser often holds licenses in several states.

Treat as evidence of the SAME person:
- A middle initial on one record matching a full middle name on the other (J / James).
- A common nickname of the same given name (Bob / Robert, Andy / Andrew).
- The same home city and state.
- The same company name.

Treat as evidence of DIFFERENT people:
- Two different full middle names (James / Robert).
- Home addresses in different, distant states with nothing else in common.

Important: a SHARED PHONE NUMBER is NOT evidence of the same person. In this registry a phone number usually belongs to an appraisal firm, so two records sharing a phone are most often colleagues or family members who work together. Never merge on a shared phone alone.

Being licensed in many states is normal and is NOT evidence of different people; a national appraiser holds one home address and dozens of licenses.

Answer only with the JSON object described by the schema.`

const RESPONSE_SCHEMA = {
  type: 'json_schema',
  json_schema: {
    name: 'appraiser_match_verdict',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['same', 'different'] },
        confidence: { type: 'number' },
        reasoning: { type: 'string' },
      },
      required: ['verdict', 'confidence', 'reasoning'],
      additionalProperties: false,
    },
  },
}

function describe(side, label) {
  return [
    `Record ${label}:`,
    `  Name: ${side.name}`,
    `  Middle name: ${side.middle ?? '(absent)'}`,
    `  Home: ${side.homeCity ?? '(unknown)'}, ${side.homeState ?? '(unknown)'}`,
    `  Companies: ${side.companies?.length ? side.companies.join('; ') : '(none listed)'}`,
    `  Licensed in: ${side.licensingStates?.join(', ') ?? '(unknown)'}`,
    `  Certifications: ${side.certTypes?.join(', ') ?? '(unknown)'}`,
  ].join('\n')
}

export function buildUserPrompt(pair) {
  return `${describe(pair.a, 'A')}\n\n${describe(pair.b, 'B')}\n\nAre these the same person?`
}

export async function checkServer(baseUrl, { fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const res = await fetchImpl(`${baseUrl}/models`, { signal: controller.signal })
    if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` }
    const body = await res.json()
    return { ok: true, models: (body.data ?? []).map((m) => m.id) }
  } catch (err) {
    return { ok: false, models: [], error: String(err.message ?? err) }
  } finally {
    clearTimeout(timer)
  }
}

export async function classifyPair(pair, opts = {}) {
  const {
    baseUrl = process.env.LM_STUDIO_URL ?? 'http://localhost:1234/v1',
    model = process.env.LM_STUDIO_MODEL ?? 'gemma-4-E2B',
    timeoutMs = 30000,
    fetchImpl = fetch,
  } = opts

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let res
  try {
    res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        model,
        temperature: 0.1,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: buildUserPrompt(pair) },
        ],
        response_format: RESPONSE_SCHEMA,
      }),
    })
  } finally {
    clearTimeout(timer)
  }

  if (!res.ok) throw new Error(`LM Studio returned HTTP ${res.status}`)
  const body = await res.json()
  const content = body?.choices?.[0]?.message?.content
  if (typeof content !== 'string') throw new Error('LM Studio returned no message content')

  let parsed
  try {
    parsed = JSON.parse(content)
  } catch {
    throw new Error(`could not parse verdict JSON: ${content.slice(0, 120)}`)
  }

  if (parsed.verdict !== 'same' && parsed.verdict !== 'different') {
    throw new Error(`unexpected verdict: ${parsed.verdict}`)
  }
  const confidence = Number(parsed.confidence)
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error(`confidence out of range: ${parsed.confidence}`)
  }
  return { verdict: parsed.verdict, confidence, reasoning: String(parsed.reasoning ?? '') }
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm exec node --test scripts/lib/lmstudio.test.mjs`
Expected: PASS, all six tests.

- [ ] **Step 5: Stage**

```bash
git add scripts/lib/lmstudio.mjs scripts/lib/lmstudio.test.mjs
```

---

### Task 8: Candidate queue and the `dedup-ai` CLI

**Files:**
- Create: `scripts/lib/dedup_queue.mjs`
- Create: `scripts/lib/dedup_queue.test.mjs`
- Create: `scripts/dedup_ai.mjs`
- Modify: `package.json` (add the `dedup-ai` script)

**Interfaces:**
- Consumes: `classifyPair`, `checkServer` from `scripts/lib/lmstudio.mjs`; view `appraiser_licenses`; table `appraiser_match_decision`.
- Produces:
  - `CANDIDATE_SQL` — parameterized on `$1 = year`, returning `key_a, key_b, tier, a_*, b_*` columns
  - `tierOf(pairRow) -> 'missing_middle' | 'same_middle_diff_geo' | 'skip'`
  - `toPair(row) -> { a, b }` shaped for `classifyPair`

- [ ] **Step 1: Write the failing test**

Create `scripts/lib/dedup_queue.test.mjs`:

```javascript
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { tierOf, toPair, CANDIDATE_SQL } from './dedup_queue.mjs'
import { startTestBackend } from './test_backend.mjs'

test('tierOf sends only plausible merges', () => {
  assert.equal(tierOf({ a_middle_sig: '?', b_middle_sig: 'r', a_home_sig: '', b_home_sig: '' }),
    'missing_middle')
  assert.equal(tierOf({ a_middle_sig: 'r', b_middle_sig: 'r', a_home_sig: 'TX', b_home_sig: 'OK' }),
    'same_middle_diff_geo')
  assert.equal(tierOf({ a_middle_sig: 'r', b_middle_sig: 'k', a_home_sig: 'TX', b_home_sig: 'TX' }),
    'skip', 'different explicit middle initials in one place are different people')
})

test('the candidate query pairs clusters inside one name group only', async () => {
  const db = await startTestBackend()
  try {
    await db.query(`
      insert into dataset_load (id, dataset, year, source, version, row_count, location_filter)
      values ('00000000-0000-4000-8000-0000000000bb', 'asc', 2026, 't', 't', 0, 'all')
    `)
    await db.query(`
      insert into asc_licenses_raw (
        load_id, year, licensing_state, license_number, certification_type, status,
        first_name, middle_name, last_name, address_state, city_name
      ) values
      ('00000000-0000-4000-8000-0000000000bb', 2026, 'TX', '1', 'Certified General', 'Active',
        'Alan', 'Ray', 'Poe', 'TX', 'Austin'),
      ('00000000-0000-4000-8000-0000000000bb', 2026, 'OK', '2', 'Certified General', 'Active',
        'Alan', 'Kurt', 'Poe', 'TX', 'Austin'),
      ('00000000-0000-4000-8000-0000000000bb', 2026, 'NM', '3', 'Certified General', 'Active',
        'Alan', null, 'Poe', 'TX', 'Austin'),
      ('00000000-0000-4000-8000-0000000000bb', 2026, 'NY', '4', 'Certified General', 'Active',
        'Zara', 'Q', 'Vex', 'NY', 'Albany')
    `)
    // Three Poe clusters (?, k, r) give three pairs. Zara Vex is alone in her
    // name group, so she never pairs with anyone.
    const { rows } = await db.query(CANDIDATE_SQL.replace('$1', '2026'))
    assert.equal(rows.length, 3, 'pairs form only inside one name group')
    assert.ok(
      rows.every((r) => r.key_a < r.key_b),
      'pairs come back canonically ordered',
    )
    const tiers = rows.map(tierOf).sort()
    assert.deepEqual(tiers, ['missing_middle', 'missing_middle', 'skip'],
      'k-vs-r is two explicit middle initials in one place: never asked')
    const pair = toPair(rows[0])
    assert.ok(pair.a.name && pair.b.name)
  } finally {
    await db.close()
  }
})
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm exec node --test scripts/lib/dedup_queue.test.mjs`
Expected: FAIL — cannot find module `./dedup_queue.mjs`.

- [ ] **Step 3: Write the queue module**

Create `scripts/lib/dedup_queue.mjs`:

```javascript
/**
 * Candidate selection for Stage 2. Pairs are only ever formed inside one
 * (year, given_name, surname) group, so this is never a global cross product.
 * Pure SQL plus pure functions: no I/O lives here.
 */

export const CANDIDATE_SQL = `
WITH cluster AS (
  SELECT
    year, given_name, surname, match_key, middle_sig, home_state_sig,
    MIN(first_name)  AS first_name,
    MIN(last_name)   AS last_name,
    MIN(middle_token) AS middle_token,
    MIN(city_name)   AS home_city,
    MIN(address_state) AS home_state,
    string_agg(DISTINCT company_name, '; ')    AS companies,
    string_agg(DISTINCT licensing_state, ', ') AS licensing_states,
    string_agg(DISTINCT certification_type::text, ', ') AS cert_types
  FROM appraiser_licenses
  WHERE year = $1
  GROUP BY year, given_name, surname, match_key, middle_sig, home_state_sig
)
SELECT
  a.year,
  a.match_key AS key_a, b.match_key AS key_b,
  a.middle_sig AS a_middle_sig, b.middle_sig AS b_middle_sig,
  a.home_state_sig AS a_home_sig, b.home_state_sig AS b_home_sig,
  a.first_name AS a_first, a.last_name AS a_last, a.middle_token AS a_middle,
  a.home_city AS a_city, a.home_state AS a_state,
  a.companies AS a_companies, a.licensing_states AS a_lic, a.cert_types AS a_cert,
  b.first_name AS b_first, b.last_name AS b_last, b.middle_token AS b_middle,
  b.home_city AS b_city, b.home_state AS b_state,
  b.companies AS b_companies, b.licensing_states AS b_lic, b.cert_types AS b_cert
FROM cluster a
JOIN cluster b
  ON a.year = b.year
 AND a.given_name = b.given_name
 AND a.surname = b.surname
 AND a.match_key < b.match_key
WHERE NOT EXISTS (
  SELECT 1 FROM appraiser_match_decision d
  WHERE d.year = a.year AND d.key_a = a.match_key AND d.key_b = b.match_key
)
ORDER BY a.match_key, b.match_key
`

/**
 * Which pairs are worth an inference call.
 * A pair whose two sides carry different explicit middle initials is
 * deterministically two people; asking the model wastes time and invites a
 * wrong merge.
 */
export function tierOf(row) {
  const am = row.a_middle_sig
  const bm = row.b_middle_sig
  if (am === '?' || bm === '?') return 'missing_middle'
  if (am === bm && row.a_home_sig !== row.b_home_sig) return 'same_middle_diff_geo'
  return 'skip'
}

function splitList(value) {
  return value ? value.split(/;\s*|,\s*/).filter(Boolean) : []
}

export function toPair(row) {
  return {
    a: {
      name: `${row.a_first ?? ''} ${row.a_last ?? ''}`.trim(),
      middle: row.a_middle,
      homeCity: row.a_city,
      homeState: row.a_state,
      companies: splitList(row.a_companies),
      licensingStates: splitList(row.a_lic),
      certTypes: splitList(row.a_cert),
    },
    b: {
      name: `${row.b_first ?? ''} ${row.b_last ?? ''}`.trim(),
      middle: row.b_middle,
      homeCity: row.b_city,
      homeState: row.b_state,
      companies: splitList(row.b_companies),
      licensingStates: splitList(row.b_lic),
      certTypes: splitList(row.b_cert),
    },
  }
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm exec node --test scripts/lib/dedup_queue.test.mjs`
Expected: PASS.

- [ ] **Step 5: Write the CLI**

Create `scripts/dedup_ai.mjs`. Follow the argument-parsing and `DATABASE_URL` style already used in `scripts/load_asc.mjs` and `scripts/lib/db.mjs`.

```javascript
#!/usr/bin/env node
/**
 * Stage 2: ask a local LM Studio model to arbitrate ambiguous Stage-1 cluster
 * pairs, and record the verdicts. Safe to re-run: already-decided pairs are
 * skipped unless --refresh, and manual verdicts are never overwritten.
 *
 *   pnpm dedup-ai --year 2026 [--limit 200] [--dry-run] [--refresh] [--concurrency 4]
 */
import { connectFromEnv } from './lib/db.mjs'
import { CANDIDATE_SQL, tierOf, toPair } from './lib/dedup_queue.mjs'
import { checkServer, classifyPair } from './lib/lmstudio.mjs'

const CONFIDENCE_THRESHOLD = 0.85

function parseArgs(argv) {
  const args = { concurrency: 4, dryRun: false, refresh: false, limit: null, year: null }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--year') args.year = Number(argv[++i])
    else if (arg === '--limit') args.limit = Number(argv[++i])
    else if (arg === '--concurrency') args.concurrency = Number(argv[++i])
    else if (arg === '--dry-run') args.dryRun = true
    else if (arg === '--refresh') args.refresh = true
    else throw new Error(`unknown argument: ${arg}`)
  }
  if (!Number.isInteger(args.year)) throw new Error('--year YYYY is required')
  return args
}

async function mapWithConcurrency(items, limit, worker) {
  const results = []
  let cursor = 0
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(runners)
  return results
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const baseUrl = process.env.LM_STUDIO_URL ?? 'http://localhost:1234/v1'
  const model = process.env.LM_STUDIO_MODEL ?? 'gemma-4-E2B'

  // Fail fast before doing any work.
  const health = await checkServer(baseUrl)
  if (!health.ok && !args.dryRun) {
    console.error(
      `LM Studio is not reachable at ${baseUrl} (${health.error}).\n` +
      `Start it: open LM Studio, Developer tab, Start Server; or run "lms server start".`,
    )
    process.exit(1)
  }

  const db = await connectFromEnv()
  try {
    let sql = CANDIDATE_SQL
    if (args.refresh) sql = sql.replace(/WHERE NOT EXISTS \([\s\S]*?\n\)/, '')
    const { rows } = await db.query(sql, [args.year])

    const queue = rows.filter((row) => tierOf(row) !== 'skip')
    const selected = args.limit ? queue.slice(0, args.limit) : queue

    console.log(
      `year ${args.year}: ${rows.length} undecided pairs, ` +
      `${queue.length} worth asking, ${selected.length} selected`,
    )
    if (args.dryRun) {
      for (const row of selected.slice(0, 20)) {
        console.log(`  ${tierOf(row).padEnd(22)} ${row.key_a}  <->  ${row.key_b}`)
      }
      return
    }

    let merged = 0
    let rejected = 0
    let failed = 0

    await mapWithConcurrency(selected, args.concurrency, async (row) => {
      let verdict
      try {
        verdict = await classifyPair(toPair(row), { baseUrl, model })
      } catch (err) {
        // A bad pair never aborts the batch.
        failed += 1
        console.warn(`  skipped ${row.key_a} <-> ${row.key_b}: ${err.message}`)
        return
      }
      // Manual verdicts win and are never overwritten.
      await db.query(
        `insert into appraiser_match_decision
           (year, key_a, key_b, verdict, confidence, model, reasoning, source)
         values ($1, $2, $3, $4, $5, $6, $7, 'ai')
         on conflict (year, key_a, key_b) do update
           set verdict = excluded.verdict,
               confidence = excluded.confidence,
               model = excluded.model,
               reasoning = excluded.reasoning,
               decided_at = now()
           where appraiser_match_decision.source = 'ai'`,
        [args.year, row.key_a, row.key_b, verdict.verdict,
         verdict.confidence, model, verdict.reasoning],
      )
      if (verdict.verdict === 'same' && verdict.confidence >= CONFIDENCE_THRESHOLD) merged += 1
      else rejected += 1
    })

    console.log(`merged ${merged}, rejected ${rejected}, failed ${failed}`)
    await db.query(`notify pgrst, 'reload schema'`)
  } finally {
    await db.close()
  }
}

main().catch((err) => {
  console.error(err.message)
  process.exit(1)
})
```

**Required companion change.** `scripts/lib/db.mjs` currently exports
`connectFromEnv()` whose wrapper is `query: (sql) => client.query(sql)` — it
drops the second argument, so parameterized queries silently lose their
values. Widen it, which is backwards compatible with every existing caller:

```javascript
  return {
    query: (sql, params) => client.query(sql, params),
    exec: async (sql) => { await client.query(sql) },
    close: () => client.end(),
  }
```

Do not invent a new connection pattern, and do not switch this file to a Pool.

- [ ] **Step 6: Write the manual-precedence test**

The spec requires that a manual verdict survives an AI re-run. That guarantee
lives in the `on conflict ... where appraiser_match_decision.source = 'ai'`
clause, so test the SQL directly. Append to `scripts/lib/dedup_queue.test.mjs`:

```javascript
test('an AI re-run never overwrites a manual verdict', async () => {
  const db = await startTestBackend()
  try {
    await db.query(`
      insert into appraiser_match_decision (year, key_a, key_b, verdict, source, reasoning)
      values (2026, 'alan|poe|?|', 'alan|poe|r|', 'different', 'manual', 'checked by hand')
    `)
    // Same upsert the CLI issues, with values inlined for the test backend.
    await db.query(`
      insert into appraiser_match_decision
        (year, key_a, key_b, verdict, confidence, model, reasoning, source)
      values (2026, 'alan|poe|?|', 'alan|poe|r|', 'same', 0.99, 'stub', 'model says same', 'ai')
      on conflict (year, key_a, key_b) do update
        set verdict = excluded.verdict,
            confidence = excluded.confidence,
            model = excluded.model,
            reasoning = excluded.reasoning,
            decided_at = now()
        where appraiser_match_decision.source = 'ai'
    `)
    const { rows } = await db.query(
      `select verdict, source, reasoning from appraiser_match_decision`)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].verdict, 'different', 'the manual verdict must stand')
    assert.equal(rows[0].source, 'manual')
    assert.equal(rows[0].reasoning, 'checked by hand')
  } finally {
    await db.close()
  }
})
```

Run: `pnpm exec node --test scripts/lib/dedup_queue.test.mjs`
Expected: PASS.

- [ ] **Step 7: Register the script**

In `package.json`, add to `scripts`:

```json
    "dedup-ai": "node --env-file-if-exists=.env scripts/dedup_ai.mjs",
```

- [ ] **Step 8: Verify the dry run against the live database**

With `pnpm dev` running and the migration applied:

```bash
pnpm dedup-ai --year 2026 --dry-run
```

Expected: a count near 8,767 undecided pairs and roughly 4,100 worth asking, then up to 20 sample pairs. No network call is made in dry-run mode.

- [ ] **Step 9: Run the full suite**

Run: `pnpm test`
Expected: PASS.

- [ ] **Step 10: Stage**

```bash
git add scripts/lib/dedup_queue.mjs scripts/lib/dedup_queue.test.mjs \
        scripts/dedup_ai.mjs scripts/lib/db.mjs package.json
```

---

### Task 9: Apply to the live database and document

**Files:**
- Modify: `AGENTS.md`
- Modify: `README.md`
- Create: `.env.example` additions

**Interfaces:**
- Consumes: everything above.
- Produces: no code.

- [ ] **Step 1: Apply the migration to the live 87k-row database**

All changes are new tables plus view replacements, so no reload is needed.

```bash
export PGHOST="$(ls -dt ${TMPDIR}tb-* | head -1)"
psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -f supabase/migrations/<stamp>_smart_dedup.sql
psql -U postgres -d postgres -c "notify pgrst, 'reload schema'"
```

If `given_name_alias` already exists from Task 2 Step 1, the `INSERT` will still apply; if the table was created twice, drop and re-run the file. Refresh Studio afterwards.

- [ ] **Step 2: Verify the real-data outcomes from the spec**

```bash
psql -U postgres -d postgres -c "
select count(*) as clusters from appraisers;
select match_key, license_count, state_count
  from appraisers where match_key like 'john|smith%' order by match_key;
select match_key, license_count, state_count
  from appraisers where match_key like 'gerald|rasmussen%';"
```

Expected: about 62,577 clusters; `john|smith` split into four; `gerald|rasmussen` a single cluster with 51 licenses across 51 licensing states. If the national appraiser split, stop — the key has regressed and licensing state has leaked into it.

- [ ] **Step 3: Add the LM Studio settings to `.env.example`**

```
# Stage 2 (optional): local LLM arbitration via LM Studio
LM_STUDIO_URL=http://localhost:1234/v1
LM_STUDIO_MODEL=gemma-4-E2B
```

- [ ] **Step 4: Update `AGENTS.md`**

Replace the paragraph that reads "`appraisers` is a view grouped by `(year, match_key)` with `match_key = lower(first)|lower(last)` and `match_method = exact_name`. Do not group by state. Fuzzy / cross-year identity is out of scope unless asked." with an accurate description:

- `appraiser_licenses` is the per-license evidence view; `appraisers` groups it by `(year, match_key)`.
- `match_key` is `given_name|surname|middle_sig|home_state_sig`. Signatures are per name group and empty when the group does not disagree.
- Licensing state never enters the key; `address_state` is the geographic discriminator.
- Phone and company are never merge evidence — a shared phone means a shared office.
- Stage 2 (`pnpm dedup-ai`) is optional and only ever re-merges.
- Cross-year identity remains out of scope.

Also update the tables list (`given_name_alias`, `appraiser_match_decision`), the views list (`appraiser_licenses`), the enum table (`match_verdict`, `decision_source`, the two new `match_method` values), the commands table (`pnpm dedup-ai`), and the Tests section — the backend is PGlite now, not pgmem, so the "some SQL is pgmem-shaped" caveat no longer applies.

- [ ] **Step 5: Update `README.md`**

In the step 5 table, add `appraiser_licenses`, `given_name_alias`, and `appraiser_match_decision`. Replace the sentence "Matching is exact normalized name within a year — not a full identity merge." with a short plain-language description of the two stages, and add an optional step 6 covering `pnpm dedup-ai` that says LM Studio must be running and that everything stays on the user's machine. Keep the README year-agnostic, keep tables column-aligned, and do not add a Node version line.

- [ ] **Step 6: Run the full suite one last time**

Run: `pnpm test`
Expected: PASS.

- [ ] **Step 7: Stage everything and report**

```bash
git add -A
git status
```

Report to Chase what is staged, and suggest a commit message. Do not commit.

---

### Task 10: Illustrated architecture overview

A short, diagram-led explanation for a semi-technical reader — someone who understands appraisers and spreadsheets but not recursive CTEs. Concise on purpose: this is the page you send someone, not a second spec.

**Files:**
- Create: `docs/dedup-architecture.md`
- Modify: `README.md` (link it)

**Interfaces:**
- Consumes: nothing.
- Produces: no code.

- [ ] **Step 1: Write the overview**

Create `docs/dedup-architecture.md` with exactly this content. The diagrams are Mermaid, which GitHub renders natively — no build step, no images to keep in sync.

````markdown
# How appraiser deduplication works

The ASC Federal Registry has no national ID for a person. It lists
**licenses**, not people. One appraiser licensed in six states appears as six
separate rows, and nothing in the file says they are the same human.

Working out who is who is the job this page describes.

## The core difficulty

Two opposite mistakes are possible, and fixing one usually worsens the other.

| Mistake           | What it looks like                               | How often               |
| ----------------- | ------------------------------------------------ | ----------------------- |
| **Over-merging**  | Four different John Smiths become one appraiser  | The common case         |
| **Under-merging** | Bob Smith and Robert Smith counted as two people | About 0.15% of licenses |

Matching names more loosely fixes under-merging and makes over-merging worse.
So we do not simply loosen the name match. We use the other columns in the
file to tell same-name people apart.

## Two stages

```mermaid
flowchart TD
    A["asc_licenses_raw<br/>87,424 license rows"] --> B["Stage 1 - rules only<br/>plain SQL, runs instantly"]
    B --> C["appraisers<br/>one row per person"]
    B -.->|"pairs it could not<br/>decide on its own"| D["Stage 2 - optional<br/>local AI on your machine"]
    D -.->|"verdicts"| C

    style B fill:#e8f0fe,stroke:#4285f4
    style D fill:#fef3e8,stroke:#f4a142
    style C fill:#e8f5e9,stroke:#34a853
```

**Stage 1 is the whole system on its own.** If you never run Stage 2, you
still get a clustering that is far better than matching on name alone. Stage 2
only ever *joins* records that Stage 1 separated too eagerly - it can never
split people apart behind your back.

## Stage 1: building an identity key

Each license gets a short text key. Licenses with identical keys are the same
person. That is the entire rule, which is why it is fast and easy to check.

```mermaid
flowchart LR
    A["given name<br/><i>nicknames folded:<br/>andy to andrew</i>"] --> B["surname"]
    B --> C["middle initial<br/><i>only if this name<br/>is ambiguous</i>"]
    C --> D["home state<br/><i>only if this name<br/>is ambiguous</i>"]
    D --> E["andrew - kepchar - j - TX"]

    style E fill:#e8f0fe,stroke:#4285f4
```

The two "only if ambiguous" parts are what make this work. If there is exactly
one Marisol Quill in the file, her key stays plain and nothing can split her.
The extra detail is added **only** when several people share a name and it is
actually needed to tell them apart.

### Worked example: telling four people apart

Four licenses, one name. Today they collapse into a single "appraiser":

| Licensed in | Middle name | Home city       | Key               |
| ----------- | ----------- | --------------- | ----------------- |
| CA          | William     | San Diego       | `john/smith/w/CA` |
| CA          | Jacob       | Diamond Springs | `john/smith/j/CA` |
| MS          | Bryan       | Pearl           | `john/smith/b/MS` |
| NM          | Daniel      | Las Cruces      | `john/smith/d/NM` |

Four different keys, so four different people. Correct.

(The real key separates its parts with a vertical bar rather than a slash;
slashes are used here only so the table renders.)

### Worked example: not splitting someone who travels

Gerald Rasmussen holds **51 licenses across 51 states**. He is one person with
one home address who happens to work nationally.

The key uses his **home** state, never the states he is licensed in. All 51
rows produce the same key and stay a single appraiser. This is the most
important thing the design gets right, and the first thing to check if the
numbers ever look wrong.

## Stage 2: what only a human or an AI can judge

Some cases genuinely cannot be decided by a rule.

```mermaid
flowchart TD
    A["Two records, same name,<br/>Stage 1 kept them apart"] --> B{"Different middle<br/>initials?"}
    B -->|"J vs R - yes"| C["Different people.<br/>Never asked."]
    B -->|"one is missing"| D["Ask the model"]
    B -->|"same initial,<br/>different home state"| D
    D --> E{"Confident<br/>it is one person?"}
    E -->|"85% or higher"| F["Merge"]
    E -->|"below that"| G["Leave separate,<br/>record why"]

    style C fill:#f1f3f4,stroke:#9aa0a6
    style F fill:#e8f5e9,stroke:#34a853
    style G fill:#f1f3f4,stroke:#9aa0a6
```

The classic case: one license says **James** and the other says **J**. Those
are compatible, not conflicting - but a rule cannot safely assume it.

Roughly 4,100 pairs per year get asked. Everything else is settled by rules.

The model runs **on your own machine** through LM Studio. No names, phone
numbers, or home addresses leave your computer. Every verdict is written down
with the model's reasoning, including the ones that were rejected, so you can
always see why two records were or were not joined. You can overrule any of
them, and a re-run will not undo your decision.

## What we deliberately do not do

**We never merge two records because they share a phone number.** In a normal
customer database a shared phone means one person. In this registry it means
one *office*. When we checked, the records sharing a phone and surname were
overwhelmingly colleagues and family members - Adam and David Thien, Amy and
Brian Long - not one person entered twice. Merging on a shared phone would
manufacture duplicates rather than remove them.

We also do not link people **across years**. Each yearly file is clustered on
its own.

## Reading the confidence column

| Value    | Meaning                                                                         |
| -------- | ------------------------------------------------------------------------------- |
| `high`   | The name is unique this year, or a person confirmed the match                   |
| `medium` | Others shared this name, and this person was separated by real evidence         |
| `low`    | Others shared this name, and the distinguishing detail is missing from the file |

`low` does not mean wrong. It means the registry did not give us enough to be
sure, and the record is a good candidate for Stage 2 or a human glance.
````

- [ ] **Step 2: Link it from the README**

In `README.md`, in the "Explore" section just after the table of tables and views, add one line:

```markdown
Curious how licenses become people? See [how deduplication works](docs/dedup-architecture.md).
```

Keep the README's existing tone and column alignment. Do not duplicate the explanation in the README itself — one link is enough.

- [ ] **Step 3: Check the diagrams render**

Mermaid blocks fail silently when the syntax is wrong, so confirm rather than assume. Open `docs/dedup-architecture.md` in a Markdown previewer that supports Mermaid, or push a branch and view it on GitHub. All three diagrams must draw. Avoid raw `|` characters inside Mermaid node labels and inside Markdown table cells; both break silently.

- [ ] **Step 4: Stage**

```bash
git add docs/dedup-architecture.md README.md
```

---

## Verification Checklist

Before declaring the work done:

- [x] `pnpm test` passes, including every pre-existing test.
- [x] `gerald|rasmussen` is one cluster with 51 licenses across 51 licensing states.
- [x] `john|smith` is four clusters.
- [ ] Live cluster count is near 62,577.
- [x] `appraisers` behaves correctly with an empty `appraiser_match_decision`.
- [x] A manual `different` row survives a `pnpm dedup-ai` re-run.
- [ ] `pnpm dedup-ai --dry-run` works with LM Studio stopped.
- [ ] `supabase/migrations/20260903100751_workshop.sql` is unmodified.
- [ ] `docs/dedup-architecture.md` renders all three Mermaid diagrams and is linked from the README.
- [x] Nothing has been committed without Chase's authorization.
