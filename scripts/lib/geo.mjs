/**
 * Geography for Stage 2: which states touch, and how far apart two homes are.
 *
 * Why a hardcoded table here when the given-name alias table was deleted for
 * being hardcoded: the two are not the same kind of thing. Given names are an
 * open set -- every spelling, nickname and transliteration a human might use,
 * unbounded and unknowable, which is exactly why an 84-row table bought 67
 * merges out of 87k licences and had to go. State borders are a CLOSED set:
 * 50 states plus DC, 109 land borders, unchanged since 1959 and not subject to
 * new data. Enumerating a closed set is data; enumerating an open one is
 * guessing.
 *
 * What this is for: the model has no reliable knowledge of US geography, and
 * it shows. Asked about a pair homed in Ringwood NJ and Greenfield NY, it
 * called them "different, distant states" -- they share a border. Appraisers
 * routinely work a market that crosses a state line, so a same-name pair in
 * bordering states is a materially different case from one in Oregon and
 * Florida, and the model cannot tell them apart on its own.
 */

// One direction only. The symmetric closure is built below and asserted in the
// tests, so a missing reverse entry is a test failure rather than a silent
// asymmetry. Four Corners states (AZ/CO, NM/UT) meet at a point rather than
// along a line; they are included, as every standard adjacency list does.
// Alaska and Hawaii border nothing and are deliberately absent.
const BORDERS = {
  AL: 'FL GA MS TN',
  AR: 'LA MS MO OK TN TX',
  AZ: 'CA CO NM NV UT',
  CA: 'AZ NV OR',
  CO: 'AZ KS NE NM OK UT WY',
  CT: 'MA NY RI',
  DC: 'MD VA',
  DE: 'MD NJ PA',
  FL: 'AL GA',
  GA: 'AL FL NC SC TN',
  IA: 'IL MN MO NE SD WI',
  ID: 'MT NV OR UT WA WY',
  IL: 'IA IN KY MO WI',
  IN: 'IL KY MI OH',
  KS: 'CO MO NE OK',
  KY: 'IL IN MO OH TN VA WV',
  LA: 'AR MS TX',
  MA: 'CT NH NY RI VT',
  MD: 'DC DE PA VA WV',
  ME: 'NH',
  MI: 'IN OH WI',
  MN: 'IA ND SD WI',
  MO: 'AR IA IL KS KY NE OK TN',
  MS: 'AL AR LA TN',
  MT: 'ID ND SD WY',
  NC: 'GA SC TN VA',
  ND: 'MN MT SD',
  NE: 'CO IA KS MO SD WY',
  NH: 'MA ME VT',
  NJ: 'DE NY PA',
  NM: 'AZ CO OK TX UT',
  NV: 'AZ CA ID OR UT',
  NY: 'CT MA NJ PA VT',
  OH: 'IN KY MI PA WV',
  OK: 'AR CO KS MO NM TX',
  OR: 'CA ID NV WA',
  PA: 'DE MD NJ NY OH WV',
  RI: 'CT MA',
  SC: 'GA NC',
  SD: 'IA MN MT NE ND WY',
  TN: 'AL AR GA KY MO MS NC VA',
  TX: 'AR LA NM OK',
  UT: 'AZ CO ID NM NV WY',
  VA: 'DC KY MD NC TN WV',
  VT: 'MA NH NY',
  WA: 'ID OR',
  WI: 'IA IL MI MN',
  WV: 'KY MD OH PA VA',
  WY: 'CO ID MT NE SD UT',
}

/** state -> Set of bordering states, symmetric. */
export const STATE_BORDERS = (() => {
  const out = new Map()
  const add = (a, b) => {
    if (!out.has(a)) out.set(a, new Set())
    out.get(a).add(b)
  }
  for (const [state, list] of Object.entries(BORDERS)) {
    for (const other of list.split(' ')) {
      add(state, other)
      add(other, state)
    }
  }
  return out
})()

/**
 * Do two states share a border? `false` for a state with itself, and for any
 * unknown or missing code -- callers distinguish "not adjacent" from "unknown"
 * by checking the inputs, not by a third return value.
 */
export function areAdjacent(a, b) {
  if (!a || !b) return false
  const x = String(a).trim().toUpperCase()
  const y = String(b).trim().toUpperCase()
  if (x === y) return false
  return STATE_BORDERS.get(x)?.has(y) ?? false
}

/**
 * A one-line description of the geographic relationship between two homes,
 * for the prompt. Returns null when neither states nor distance are known, so
 * the caller can omit the block entirely rather than print "(unknown)" noise.
 *
 * `distanceMiles` comes from SQL (haversine over the ZIP centroids in
 * us_zip_data); it is null whenever either ZIP is missing or unmatched, which
 * is roughly 7% of active licences.
 */
export function describeGeography(stateA, stateB, distanceMiles, streetSimilarity, addressHolders) {
  const parts = []
  if (stateA && stateB) {
    if (stateA === stateB) parts.push(`same home state (${stateA})`)
    else if (areAdjacent(stateA, stateB)) parts.push(`${stateA} and ${stateB} share a border`)
    else parts.push(`${stateA} and ${stateB} do not share a border`)
  }
  if (distanceMiles !== null && distanceMiles !== undefined) {
    parts.push(`homes are about ${Math.round(distanceMiles)} miles apart`)
  }
  // Trigram similarity of the two normalised street addresses. Reported in
  // words, not as a bare number: a model handed "0.71" has to invent a scale
  // to interpret it, and will invent a different one each time. The bands are
  // wide on purpose -- this is a hint pointing at the two addresses printed
  // above, which the model can read for itself.
  if (streetSimilarity !== null && streetSimilarity !== undefined) {
    const matches = streetSimilarity >= 0.85
    parts.push(matches ? 'the same street address'
      : streetSimilarity >= 0.5 ? 'street addresses that look like variants of one address'
      : 'different street addresses')
    // Only meaningful when the addresses actually match: it answers "so what
    // does sharing this address prove?".
    //
    // Reported as a bare count, with no adjective attached. Occupancy is
    // graduated, not binary -- 57,392 addresses in the registry hold one
    // person, 2,782 hold two, 721 hold three to five, and eleven hold sixteen
    // or more -- so a rule that called everything above a cut-off "an office"
    // flattened a four-person firm into a tower block, and the model duly
    // dismissed a real match. The scale belongs in the system prompt, where it
    // can be graduated; this line's job is to supply the number.
    if (matches && addressHolders !== null && addressHolders !== undefined && addressHolders >= 2) {
      parts.push(`that address is on file for ${addressHolders} appraisers in total`)
    }
  }
  return parts.length ? parts.join('; ') : null
}
