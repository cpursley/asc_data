/**
 * Candidate selection for Stage 2.
 *
 * Pairs are formed between clusters in the stored Stage-1 licence snapshot
 * (`appraiser_licenses_stage1`),
 * not between licences. One hard rule overrides every tier: two clusters whose
 * licensing states overlap are NEVER paired. A state board issues one identity
 * per person, so merging such a pair would put two identities from one state
 * into one cluster -- they are different people by construction, and asking the
 * model about them could only invite a wrong merge. Stage 1 spends three steps
 * keeping those apart; Stage 2 must not hand it back.
 *
 * Four sources are UNIONed together, each tagged with a `source_tier`:
 *
 *   same_name_group -- pairs inside one (year, given_name, surname) group.
 *                      Never a global cross product.
 *   name_similar     -- pairs across DIFFERENT given names, same surname and
 *                      home state, where the given names are similar by
 *                      soundex, dmetaphone, trigram similarity, or edit
 *                      distance. Catches typos (wiliam/william) and near
 *                      misses (jeff/jeffrey). Enabled by default.
 *   middle_only      -- pairs across different given names, same surname,
 *                      home state, and middle initial, but with NO name
 *                      similarity by any of the above measures. This is the
 *                      net for nickname pairs (bob/robert) that no phonetic
 *                      or edit-distance measure can catch, but its base rate
 *                      is low (mostly colleagues/relatives sharing a
 *                      surname), so it is off by default -- gated by the
 *                      caller behind --wide.
 *   same_state_split_pair -- pairs inside one (year, given_name, surname)
 *                      group, SAME licensing state, where at least one side
 *                      is a `same_state_split` identity: a Level-2 Step-3
 *                      residual that Stage 1 tore apart for lack of any
 *                      distinguishing evidence (see `dup6`/`final` in the
 *                      workshop migration). This is the ONE deliberate,
 *                      narrow exception to the shared-state rule above --
 *                      scoped tightly to identities Stage 1 itself flagged as
 *                      a no-evidence split, never to the general population.
 *                      `tierOf` below resolves it to `possible_upgrade`
 *                      (certification types differ -- the license-upgrade
 *                      signature) or `same_state_residual` (certification
 *                      types match -- weaker evidence, gated behind --wide).
 *
 * Pure SQL plus pure functions: no I/O lives here.
 */


// How many DISTINCT people have this address on file.
//
// The prompt used to tell the model that "two people almost never share a
// street address". Measured on the live registry that is false exactly where
// it is dangerous: 5.9% of street addresses and 7.0% of PO boxes are on file
// for more than one person, and the worst street address carries 82 of them.
// Those are offices, not homes -- the same trap as the shared phone number,
// which this registry records as a firm's switchboard.
//
// So the count is supplied rather than a warning. Two people at one address is
// a household or a partnership and means something; eighty-two is a building
// and means nothing. A number lets the model tell those apart; an adjective
// would not.
// Trigram similarity of the two home street addresses, 0..1, or NULL when
// either is missing.
//
// The street was not in the payload at all until now: the model saw "Home:
// city, state" and nothing more, so "same home address" meant "same town" --
// which for a common name in one metro area is close to no evidence. The
// street is the strongest single signal available, and it is the one the
// registry records most inconsistently ("1206 S 175 E" / "1206 South 175
// East"), so a raw equality test would throw most of its value away.
//
// Normalised to lowercase alphanumerics separated by single spaces before
// comparing, which collapses punctuation and case but deliberately not
// abbreviations -- expanding those needs a table of every US street-type and
// direction abbreviation, and trigram similarity already scores "s"/"south"
// as near rather than equal. The model is shown both raw streets as well, so
// it can judge the abbreviation itself.
//
// This is STAGE 2 ONLY. Street must never reach the Stage 1 identity key: a
// person who moved has two addresses and must still be one person.
const STREET_NORM = (side) =>
  `btrim(regexp_replace(lower(${side}.home_street), '[^a-z0-9]+', ' ', 'g'))`

const STREET_SIMILARITY = `CASE
      WHEN a.home_street IS NULL OR b.home_street IS NULL THEN NULL
      ELSE round(similarity(${STREET_NORM('a')}, ${STREET_NORM('b')})::numeric, 3)
    END AS street_similarity`

// Great-circle distance between the two home ZIP centroids, in miles.
//
// The model has no dependable grasp of US geography -- it described a NJ/NY
// pair as "different, distant states" -- so it is given the number rather than
// asked to estimate it. NULL whenever either side has no ZIP or the ZIP is not
// in us_zip_data (~7% of active licences), and the prompt simply omits the
// line in that case.
//
// Written out longhand rather than using earthdistance/cube: those are
// contrib extensions that PGlite does not ship, and this has to run on both
// engines. lat/lng are numeric(8,5); the trig functions take double
// precision, so the casts are explicit rather than leaning on an implicit
// one. `least(1, ...)` guards asin against a hair-over-1 argument from
// floating-point error on two identical points.
const HOME_DISTANCE_MILES = `CASE
      WHEN a.home_lat IS NULL OR b.home_lat IS NULL THEN NULL
      ELSE round((7917.5122 * asin(least(1, sqrt(
             power(sin(radians((b.home_lat - a.home_lat)::double precision) / 2), 2)
           + cos(radians(a.home_lat::double precision))
           * cos(radians(b.home_lat::double precision))
           * power(sin(radians((b.home_lng - a.home_lng)::double precision) / 2), 2)
      ))))::numeric, 0)
    END AS home_distance_miles`

const CANDIDATE_COLUMNS = `
    a.load_id,
    a.year,
    a.match_key AS key_a, b.match_key AS key_b,
    a.middle_sig AS a_middle_sig, b.middle_sig AS b_middle_sig,
    a.home_state_sig AS a_home_sig, b.home_state_sig AS b_home_sig,
    a.suffix_sig AS a_suffix_sig, b.suffix_sig AS b_suffix_sig,
    a.same_state_split AS a_same_state_split, b.same_state_split AS b_same_state_split,
    a.first_name AS a_first, a.last_name AS a_last, a.middle_token AS a_middle,
    a.suffix_token AS a_suffix,
    a.home_city AS a_city, a.home_state AS a_state, a.home_zip AS a_home_zip,
    a.companies AS a_companies, a.cert_types AS a_cert, a.licenses AS a_licenses,
    b.first_name AS b_first, b.last_name AS b_last, b.middle_token AS b_middle,
    b.suffix_token AS b_suffix,
    b.home_city AS b_city, b.home_state AS b_state, b.home_zip AS b_home_zip,
    b.companies AS b_companies, b.cert_types AS b_cert, b.licenses AS b_licenses,
    a.home_street AS a_street, b.home_street AS b_street,
    a.home_address AS a_address, b.home_address AS b_address,
    greatest(a.addr_holders, b.addr_holders) AS address_holders,
    ${HOME_DISTANCE_MILES},
    ${STREET_SIMILARITY}`

// Exported so --refresh can strip it by an exact, unambiguous string match
// instead of a paren-matching regex: with four of these clauses now present
// (one per source_tier), a regex hunting for "the next \n)" can walk past its
// own clause's close and eat a sibling CTE's closing paren instead. A literal
// split/join on this exact text has no such failure mode.
export const UNDECIDED_CLAUSE = `
  WHERE NOT EXISTS (
    SELECT 1 FROM appraiser_match_decision d
    WHERE d.load_id = a.load_id AND d.key_a = a.match_key AND d.key_b = b.match_key
  )`

// A refresh may replace model decisions, but a human decision remains a hard
// exclusion. Keep this text structurally identical to UNDECIDED_CLAUSE so it
// can replace every candidate tier with one exact split/join.
export const MANUAL_ONLY_CLAUSE = `
  WHERE NOT EXISTS (
    SELECT 1 FROM appraiser_match_decision d
    WHERE d.load_id = a.load_id AND d.key_a = a.match_key AND d.key_b = b.match_key
      AND d.source = 'manual'
  )`

// The hard same-state rule, applied to every tier. `&&` is array overlap: if
// the two clusters share even one licensing state, merging them would put two
// state identities of that state into one cluster, so the pair is never
// generated at all -- not generated and skipped, so no --refresh can revive it.
const DIFFERENT_STATES = `NOT (a.state_set && b.state_set)`

// The ONE deliberate, narrow exception to the rule above. `same_state_split`
// (carried through from `appraiser_state_identities`) is true only for
// identities Level 2 Step 3 tore apart because it ran out of any other
// evidence to split them on (see the `dup6`/`final` comment in the workshop
// migration) -- it is never true for an identity that was cleanly separated
// by middle name, home state, or city. Those step-3 residues are exactly the
// pairs `DIFFERENT_STATES` would otherwise hide from Stage 2 forever, so this
// clause requires the states to OVERLAP (the opposite of `DIFFERENT_STATES`)
// AND at least one side to be a step-3 residual. It does not touch
// `same_name_group` / `name_similar` / `middle_only` above, which keep the
// hard rule exactly as it was.
const SAME_STATE_SPLIT_EXCEPTION = `
  (a.state_set && b.state_set)
  AND (a.same_state_split OR b.same_state_split)`

// Any of soundex, dmetaphone, trigram similarity, or edit distance within 2.
const NAME_SIMILAR = `(
       soundex(a.given_name) = soundex(b.given_name)
    OR dmetaphone(a.given_name) = dmetaphone(b.given_name)
    OR similarity(a.given_name, b.given_name) >= 0.4
    OR levenshtein(a.given_name, b.given_name) <= 2
  )`

export const CANDIDATE_SQL = `
WITH cluster_aggregate AS (
  SELECT
    load_id, year, given_name, surname, match_key, middle_sig, home_state_sig, suffix_sig,
    MIN(first_name)  AS first_name,
    MIN(last_name)   AS last_name,
    MIN(middle_token) AS middle_token,
    -- The recorded generational suffix ('JR', 'III', ...) or NULL. Carried so
    -- toPair can show the model the very thing a missing_suffix pair is being
    -- asked about: without it, "Ronald Owens JR" and "Ronald Owens" reach the
    -- prompt as two byte-identical records and a father and son get merged at
    -- high confidence. NULL here is real evidence -- "no suffix recorded on
    -- this licence" -- not a missing field.
    MIN(suffix_token) AS suffix_token,
    array_agg(DISTINCT licensing_state)        AS state_set,
    string_agg(DISTINCT company_name, '; ') AS companies,
    string_agg(DISTINCT certification_type::text, ', ') AS cert_types,
    jsonb_agg(jsonb_build_object(
      'state', licensing_state,
      'number', license_number,
      'certification', certification_type::text,
      'effectiveDate', effective_date,
      'expirationDate', expiration_date
    ) ORDER BY licensing_state, license_number, certification_type) AS licenses,
    -- true if ANY state identity folded into this cluster is a Level-2
    -- Step-3 residual. A cluster this narrow (grouped by match_key, which a
    -- split identity carries alone) holds at most one underlying identity,
    -- so this is really just that identity's own flag -- bool_or is used
    -- only because it is the correct aggregate shape for a GROUP BY.
    bool_or(same_state_split)                  AS same_state_split
  FROM public.appraiser_licenses_stage1
  WHERE year = $1
  GROUP BY load_id, year, given_name, surname, match_key, middle_sig, home_state_sig, suffix_sig
),
-- Choose the home row once. Every address component and downstream geography
-- fact comes from this same licence, so the candidate can never contain a
-- synthetic street/city/state/ZIP assembled from unrelated rows.
cluster AS (
  SELECT
    g.*,
    h.home_street,
    h.home_city,
    h.home_state,
    h.home_zip,
    public.format_us_address(
      h.home_street, h.home_city, h.home_state, h.home_zip
    ) AS home_address
  FROM cluster_aggregate g
  CROSS JOIN LATERAL (
    SELECT
      l.street_address AS home_street,
      l.city_name AS home_city,
      l.address_state AS home_state,
      l.zip_code AS home_zip
    FROM public.appraiser_licenses_stage1 l
    WHERE l.load_id = g.load_id
      AND l.year = g.year
      AND l.match_key = g.match_key
    ORDER BY (l.address_state IS DISTINCT FROM l.licensing_state),
      l.effective_date DESC NULLS LAST,
      l.id
    LIMIT 1
  ) h
),
-- Attach the home ZIP's centroid. LEFT JOIN, never inner: a cluster with no
-- ZIP, or a ZIP absent from us_zip_data, must still be paired -- losing a
-- candidate here would silently shrink the queue.
-- Occupancy of every address in the year, keyed the same way both sides are.
address_occupancy AS (
  SELECT
    load_id,
    upper(btrim(regexp_replace(home_street, '[^a-zA-Z0-9]+', ' ', 'g')))
      || '|' || coalesce(home_zip, '') AS addr_key,
    count(DISTINCT match_key) AS holders
  FROM cluster
  WHERE year = $1 AND home_street IS NOT NULL
  GROUP BY load_id,
    upper(btrim(regexp_replace(home_street, '[^a-zA-Z0-9]+', ' ', 'g')))
      || '|' || coalesce(home_zip, '')
),
cluster_geo AS (
  SELECT c.*, z.lat AS home_lat, z.lng AS home_lng, o.holders AS addr_holders
  FROM cluster c
  LEFT JOIN us_zip_data z ON z.zip = c.home_zip
  LEFT JOIN address_occupancy o ON o.load_id = c.load_id AND o.addr_key =
    upper(btrim(regexp_replace(c.home_street, '[^a-zA-Z0-9]+', ' ', 'g')))
    || '|' || coalesce(c.home_zip, '')
),
same_name_group AS (
  SELECT
    'same_name_group' AS source_tier,${CANDIDATE_COLUMNS}
  FROM cluster_geo a
  JOIN cluster_geo b
    ON a.load_id = b.load_id
   AND a.year = b.year
   AND a.given_name = b.given_name
   AND a.surname = b.surname
   AND a.match_key < b.match_key
   AND ${DIFFERENT_STATES}
${UNDECIDED_CLAUSE}
),
name_similar AS (
  SELECT
    'name_similar' AS source_tier,${CANDIDATE_COLUMNS}
  FROM cluster_geo a
  JOIN cluster_geo b
    ON a.load_id = b.load_id
   AND a.year = b.year
   AND a.surname = b.surname
   AND COALESCE(NULLIF(a.home_state_sig, ''), a.home_state)
     = COALESCE(NULLIF(b.home_state_sig, ''), b.home_state)
   AND a.given_name <> b.given_name
   AND a.match_key < b.match_key
   AND ${DIFFERENT_STATES}
   AND ${NAME_SIMILAR}
${UNDECIDED_CLAUSE}
),
middle_only AS (
  SELECT
    'middle_only' AS source_tier,${CANDIDATE_COLUMNS}
  FROM cluster_geo a
  JOIN cluster_geo b
    ON a.load_id = b.load_id
   AND a.year = b.year
   AND a.surname = b.surname
   AND COALESCE(NULLIF(a.home_state_sig, ''), a.home_state)
     = COALESCE(NULLIF(b.home_state_sig, ''), b.home_state)
   AND a.given_name <> b.given_name
   AND a.match_key < b.match_key
   AND ${DIFFERENT_STATES}
   AND a.middle_token IS NOT NULL AND b.middle_token IS NOT NULL
   AND left(a.middle_token, 1) = left(b.middle_token, 1)
   AND NOT ${NAME_SIMILAR}
${UNDECIDED_CLAUSE}
),
same_state_split_pair AS (
  SELECT
    'same_state_split_pair' AS source_tier,${CANDIDATE_COLUMNS}
  FROM cluster_geo a
  JOIN cluster_geo b
    ON a.load_id = b.load_id
   AND a.year = b.year
   AND a.given_name = b.given_name
   AND a.surname = b.surname
   AND a.match_key < b.match_key
   AND ${SAME_STATE_SPLIT_EXCEPTION}
${UNDECIDED_CLAUSE}
)
SELECT * FROM same_name_group
UNION ALL
SELECT * FROM name_similar
UNION ALL
SELECT * FROM middle_only
UNION ALL
SELECT * FROM same_state_split_pair
ORDER BY key_a, key_b
`

/**
 * Which pairs are worth an inference call.
 *
 * TWO CHECKS ARE TERMINAL and run before everything else, because they are
 * the ones standing between this pipeline and a wrong merge -- the only
 * failure here that is both invisible and permanent, since Stage 2 can join
 * clusters but never split one:
 *
 *   different explicit generational suffixes (IV vs V) -- two people.
 *   different explicit middle initials       (c  vs m) -- two people.
 *
 * Both return 'skip' unconditionally: no `missing_*` tier can claim such a
 * pair first, and the `same_state_split` override further down cannot revive
 * it. That ordering IS the guarantee, and both halves of it were previously
 * broken. While the suffix test ran first but the middle test existed only
 * as a fall-off-the-end default, a pair like `a|black|c|NJ|?|` vs
 * `a|black|m|NC|JR|` -- two different middle initials AND two different home
 * states -- was claimed by 'missing_suffix' and asked anyway. And while the
 * `same_state_split` override ran last, it re-labelled an explicit IV-vs-V
 * pair as 'possible_upgrade' and queued it by default, contradicting the
 * unconditional skip promised in this very comment.
 *
 * The middle-initial test is scoped to pairs drawn from ONE (given_name,
 * surname) group -- source_tier 'same_name_group' / 'same_state_split_pair',
 * or a bare row carrying no source_tier at all. `middle_sig` is computed
 * inside a name group, and the cross-given-name tiers exist precisely to be
 * asked about: 'name_similar' is the jeff/jeffrey net, and 'middle_only'
 * already requires the two middle initials to MATCH, so it can never reach
 * this test with differing ones. Suffixes need no such scoping -- 'JR' means
 * the same thing in every group -- so that test is global.
 *
 * After those two, a '?' on either side (a license with no recorded suffix
 * or middle, grouped against one that has one) is the genuinely ambiguous
 * case and becomes its own askable tier, 'missing_middle' /
 * 'missing_suffix' -- the case a model can actually judge, now that
 * `toPair` and `describe()` put the suffix itself in front of it instead of
 * handing it two byte-identical records.
 *
 * Cross-given-name pairs (source_tier 'name_similar' or 'middle_only') are
 * always worth asking about -- that is the whole point of generating them --
 * so they fall back to their own source_tier label instead of 'skip' when
 * none of the checks below produce a more specific tier.
 *
 * A pair where either side is `same_state_split` (source_tier
 * 'same_state_split_pair', or a cross-state pair whose split fragments landed
 * in one of the tiers above) must not come back 'skip' merely for want of a
 * more specific tier. Stage 1 split that pair with NO evidence at all -- that
 * is precisely the case a model can help with, and letting it fall through to
 * 'skip' is the bug task-24 exists to fix. So the fall-through 'skip' below is
 * a candidate, not a final answer (the two terminal checks above are the final
 * answer, and this override never reaches them): if the pair would otherwise
 * skip and either side is a step-3 residual, it is reclassified by
 * certification type instead --
 * 'possible_upgrade' when the two sides' certification types DIFFER (the
 * license-upgrade signature: this registry issues a brand-new license number
 * when an appraiser upgrades from Licensed to Certified Residential/General),
 * or the weaker 'same_state_residual' when they match (more likely two
 * people who happen to share a level, e.g. father and son -- gated behind
 * --wide in `selectQueue`).
 */
// Two signatures CONFLICT only when both sides recorded something and the two
// somethings differ. '' means "this name group had nothing to say on this
// axis" and '?' means "not recorded on this side" -- neither is a conflict,
// and conflating them with one would skip the very pairs Stage 2 exists for.
function conflicts(a, b) {
  return Boolean(a) && Boolean(b) && a !== '?' && b !== '?' && a !== b
}

// Whether the pair's two sides come from ONE (given_name, surname) group, and
// so carry commensurable middle signatures. A bare row with no source_tier
// (unit fixtures, and any future caller that builds a row by hand) is treated
// as same-group: the conservative reading, since it can only ever skip more.
function sameNameGroup(row) {
  return !row.source_tier
    || row.source_tier === 'same_name_group'
    || row.source_tier === 'same_state_split_pair'
}

function rawTierOf(row) {
  const am = row.a_middle_sig
  const bm = row.b_middle_sig
  if (am === '?' || bm === '?') return 'missing_middle'
  if (row.a_suffix_sig === '?' || row.b_suffix_sig === '?') return 'missing_suffix'
  if (am === bm && row.a_home_sig !== row.b_home_sig) return 'same_middle_diff_geo'
  if (row.source_tier && row.source_tier !== 'same_name_group' && row.source_tier !== 'same_state_split_pair') {
    return row.source_tier
  }
  return 'skip'
}

function certTypeSet(value) {
  return new Set(splitList(value))
}

function sameCertTypes(row) {
  const a = certTypeSet(row.a_cert)
  const b = certTypeSet(row.b_cert)
  if (a.size !== b.size) return false
  for (const t of a) if (!b.has(t)) return false
  return true
}

export function tierOf(row) {
  // Terminal, and deliberately ahead of BOTH the missing_* tiers and the
  // same_state_split override below. Two explicit, different generational
  // suffixes -- or, inside one name group, two explicit, different middle
  // initials -- are two people by construction. Stage 1 split them on real
  // evidence; nothing downstream may put that question back to a model.
  if (conflicts(row.a_suffix_sig, row.b_suffix_sig)) return 'skip'
  if (sameNameGroup(row) && conflicts(row.a_middle_sig, row.b_middle_sig)) return 'skip'

  const tier = rawTierOf(row)
  if (tier !== 'skip') return tier
  if (!(row.a_same_state_split || row.b_same_state_split)) return 'skip'
  return sameCertTypes(row) ? 'same_state_residual' : 'possible_upgrade'
}

/**
 * Which candidate rows are worth an inference call, given whether the wide
 * tiers are enabled. Two tiers are gated behind { wide: true } (the CLI's
 * --wide), both because their base rate of a true match is low:
 *
 *   middle_only         -- nickname pairs like bob/robert, with no phonetic
 *                         or edit-distance similarity.
 *   same_state_residual -- step-3 residual pairs whose certification types
 *                         match. Weaker evidence than 'possible_upgrade'
 *                         (which stays on by default): same level, same
 *                         state, no other distinguishing evidence is at
 *                         least as consistent with two relatives sharing a
 *                         surname as with one person.
 *
 * same_middle_diff_geo is independently gated behind { wideGeo: true }
 * (--wide-geo). Its queue share is large and its measured value is not yet
 * established, so --wide must not enable it accidentally.
 */
export function selectQueue(rows, { wide = false, wideGeo = false } = {}) {
  return rows.filter((row) => {
    const tier = tierOf(row)
    if (tier === 'skip') return false
    if (!wideGeo && tier === 'same_middle_diff_geo') return false
    if (!wide && (row.source_tier === 'middle_only' || tier === 'same_state_residual')) return false
    return true
  })
}

function splitList(value) {
  return value ? value.split(/;\s*|,\s*/).filter(Boolean) : []
}

// A date column comes back as a JS Date from `pg` and as a string from PGlite.
// The Date is local midnight, so toISOString() would shift it a day west of
// UTC -- read the local components instead.
function isoDate(value) {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) {
    const pad = (n) => String(n).padStart(2, '0')
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
  }
  return String(value).slice(0, 10)
}

function licenseRows(value) {
  const rows = typeof value === 'string' ? JSON.parse(value) : value
  if (!Array.isArray(rows)) return []
  return rows.map((license) => ({
    state: license.state ?? null,
    number: license.number ?? null,
    certification: license.certification ?? null,
    effectiveDate: isoDate(license.effectiveDate),
    expirationDate: isoDate(license.expirationDate),
  }))
}

// `suffix` is not decoration. A 'missing_suffix' pair is
// on by default and is, by construction, two records that agree on every other
// field -- name, middle, city, state, company -- because `normalize_name` has
// already stripped the "Jr" out of last_name. Without the suffix in the
// payload the model is shown two identical records and asked whether they are
// the same person; it says yes, and a father and son are merged permanently.
// License jurisdictions, numbers, certifications, and dates stay aligned in
// `licenses`; flattened copies invite comparisons across unrelated rows.
export function toPair(row) {
  return {
    loadId: row.load_id,
    a: {
      name: `${row.a_first ?? ''} ${row.a_last ?? ''}`.trim(),
      middle: row.a_middle,
      suffix: row.a_suffix ?? null,
      street: row.a_street,
      address: row.a_address,
      homeCity: row.a_city,
      homeState: row.a_state,
      homeZip: row.a_home_zip,
      companies: splitList(row.a_companies),
      licenses: licenseRows(row.a_licenses),
    },
    b: {
      name: `${row.b_first ?? ''} ${row.b_last ?? ''}`.trim(),
      middle: row.b_middle,
      suffix: row.b_suffix ?? null,
      street: row.b_street,
      address: row.b_address,
      homeCity: row.b_city,
      homeState: row.b_state,
      homeZip: row.b_home_zip,
      companies: splitList(row.b_companies),
      licenses: licenseRows(row.b_licenses),
    },
    // Pair-level, not per-side: "how far apart" and "do these two states
    // touch" are properties of the pair. Kept out of the per-record blocks so
    // the two records stay directly comparable line for line.
    geo: {
      distanceMiles: row.home_distance_miles === null || row.home_distance_miles === undefined
        ? null
        : Number(row.home_distance_miles),
      streetSimilarity: row.street_similarity === null || row.street_similarity === undefined
        ? null
        : Number(row.street_similarity),
      addressHolders: row.address_holders === null || row.address_holders === undefined
        ? null
        : Number(row.address_holders),
    },
  }
}

/**
 * Deterministically shuffle a queue, for sampling with --limit.
 *
 * The candidate query orders by pair key, which groups adjacent results by
 * name, so `--limit 15` hands back fifteen consecutive "Aaron A..." rows.
 * That is a fine way to run a batch and a poor way to judge a model: the
 * README tells you to check a small sample before trusting a full year, and a
 * sample drawn from one corner of the alphabet cannot support that judgement.
 *
 * Seeded rather than Math.random so a sample is reproducible -- comparing two
 * prompt versions is only meaningful on the same pairs. Fisher-Yates with a
 * mulberry32 PRNG; the shuffle quality only has to beat "alphabetical".
 */
export function shuffleQueue(rows, seed = 1) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const out = rows.slice()
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}
