import { test } from 'node:test'
import assert from 'node:assert/strict'
import { STATE_BORDERS, areAdjacent, describeGeography } from './geo.mjs'

// The table is written one direction only, so this is the test that makes the
// other direction real: a typo like listing NJ under NY but not NY under NJ
// would otherwise make adjacency depend on argument order.
test('the adjacency closure is symmetric', () => {
  for (const [state, neighbours] of STATE_BORDERS) {
    for (const other of neighbours) {
      assert.ok(
        STATE_BORDERS.get(other)?.has(state),
        `${state} borders ${other} but ${other} does not border ${state}`,
      )
    }
  }
})

// Published figures, independent of this table: the contiguous 48 plus DC
// share 109 land borders, and Missouri and Tennessee are tied for the most
// neighbours at 8 each. A typo that invented or dropped a border moves one of
// these.
test('the table matches the published border counts', () => {
  assert.equal(STATE_BORDERS.size, 49, '48 contiguous states plus DC; AK and HI border nothing')
  let directed = 0
  for (const n of STATE_BORDERS.values()) directed += n.size
  assert.equal(directed / 2, 109)
  const most = [...STATE_BORDERS].filter(([, n]) => n.size === 8).map(([s]) => s).sort()
  assert.deepEqual(most, ['MO', 'TN'])
})

test('every key is a two-letter code and no state borders itself', () => {
  for (const [state, neighbours] of STATE_BORDERS) {
    assert.match(state, /^[A-Z]{2}$/)
    assert.ok(!neighbours.has(state), `${state} borders itself`)
  }
})

test('areAdjacent knows the pair that started this', () => {
  assert.equal(areAdjacent('NJ', 'NY'), true)
  assert.equal(areAdjacent('NY', 'NJ'), true)
})

test('areAdjacent rejects genuinely distant states', () => {
  assert.equal(areAdjacent('OR', 'FL'), false)
  assert.equal(areAdjacent('CA', 'TX'), false)
  // Adjacent to a shared neighbour is not adjacent.
  assert.equal(areAdjacent('CA', 'UT'), false)
})

// Four Corners: these meet at a point, not along a line. Every standard
// adjacency list counts them, and so does this one -- asserted so the choice
// is visible rather than incidental.
test('Four Corners states count as adjacent', () => {
  assert.equal(areAdjacent('AZ', 'CO'), true)
  assert.equal(areAdjacent('NM', 'UT'), true)
})

test('a state is not adjacent to itself', () => {
  assert.equal(areAdjacent('TX', 'TX'), false)
})

test('areAdjacent is null-safe and case/whitespace tolerant', () => {
  assert.equal(areAdjacent(null, 'NY'), false)
  assert.equal(areAdjacent('NJ', undefined), false)
  assert.equal(areAdjacent('', ''), false)
  assert.equal(areAdjacent(' nj ', 'ny'), true)
  assert.equal(areAdjacent('ZZ', 'NY'), false)
})

// Alaska and Hawaii border nothing, so they must come back false rather than
// throwing on a missing key.
test('non-contiguous states border nothing', () => {
  assert.equal(areAdjacent('AK', 'WA'), false)
  assert.equal(areAdjacent('HI', 'CA'), false)
})

test('describeGeography names the border relationship and the distance', () => {
  assert.equal(
    describeGeography('NJ', 'NY', 152),
    'NJ and NY share a border; homes are about 152 miles apart',
  )
  assert.equal(
    describeGeography('OR', 'FL', 2680),
    'OR and FL do not share a border; homes are about 2680 miles apart',
  )
  assert.equal(describeGeography('TX', 'TX', 4), 'same home state (TX); homes are about 4 miles apart')
})

// The line is omitted rather than filled with "(unknown)": a distance the
// model reads as unknown is fine, but a line that LOOKS like a measurement
// when there is none would be treated as evidence.
test('describeGeography returns null when nothing is known', () => {
  assert.equal(describeGeography(null, null, null), null)
  assert.equal(describeGeography(undefined, undefined, undefined), null)
})

test('describeGeography still reports states when the distance is missing', () => {
  assert.equal(describeGeography('NJ', 'NY', null), 'NJ and NY share a border')
})

test('describeGeography still reports distance when a state is missing', () => {
  assert.equal(describeGeography('NJ', null, 12), 'homes are about 12 miles apart')
})

test('a zero-mile distance is reported, not swallowed as falsy', () => {
  assert.equal(describeGeography('NJ', 'NJ', 0), 'same home state (NJ); homes are about 0 miles apart')
})

// --- street similarity ------------------------------------------------------
//
// Reported in words rather than as the raw score: a model handed "0.71" has to
// invent a scale to read it, and invents a different one each time.

test('describeGeography bands the street similarity into words', () => {
  assert.match(describeGeography('FL', 'FL', 0, 0.92), /the same street address$/)
  assert.match(describeGeography('FL', 'FL', 0, 0.62), /variants of one address$/)
  assert.match(describeGeography('FL', 'FL', 3, 0.10), /different street addresses$/)
})

test('the street band is omitted when either address is missing', () => {
  assert.equal(describeGeography('FL', 'FL', 0, null), 'same home state (FL); homes are about 0 miles apart')
  assert.equal(describeGeography('FL', 'FL', 0, undefined), 'same home state (FL); homes are about 0 miles apart')
})

// 0.0 is a real measurement -- two completely unlike addresses -- not absence.
test('a zero street similarity is reported, not swallowed as falsy', () => {
  assert.match(describeGeography('NJ', 'NY', 152, 0), /different street addresses$/)
})

test('street similarity alone still produces a line', () => {
  assert.equal(describeGeography(null, null, null, 0.95), 'the same street address')
})

// --- shared addresses are offices -------------------------------------------
//
// The prompt used to assert that "two people almost never share a street
// address". Measured on the live registry that is false where it is dangerous:
// 5.9% of street addresses and 7.0% of PO boxes are on file for more than one
// person, and the busiest street address carries 82. Those are offices, and a
// shared office proves nothing -- the same trap as the shared phone number.

// A bare count, no adjective: occupancy is graduated (57,392 addresses hold one
// person, 721 hold three to five, eleven hold sixteen or more), so a cut-off
// that labelled everything above it "an office" made a four-person firm read
// like a tower block -- and the model dismissed a real match on that basis.
// The scale lives in the system prompt; this line supplies the number.
test('a matching address reports how many appraisers share it', () => {
  assert.match(describeGeography('OR', 'OR', 0, 0.95, 82),
    /that address is on file for 82 appraisers in total$/)
  assert.match(describeGeography('OR', 'OR', 0, 0.95, 4),
    /that address is on file for 4 appraisers in total$/)
})

test('the count carries no verdict of its own', () => {
  assert.doesNotMatch(describeGeography('OR', 'OR', 0, 0.95, 82), /office|not a home|proves/)
})

// One holder means the address is this person's alone -- there is no sharing to
// report, and a "1 appraiser" line would read as a hedge on a clean match.
test('a matching address held by one person reports no count', () => {
  for (const holders of [null, undefined, 1]) {
    assert.doesNotMatch(describeGeography('OR', 'OR', 0, 0.95, holders), /on file for/)
  }
})

// The count answers "what does sharing this address prove?" -- with nothing
// shared there is no question to answer, and the note would only confuse.
test('the count never appears when the addresses differ', () => {
  assert.doesNotMatch(describeGeography('OR', 'CA', 500, 0.1, 82), /on file for/)
  assert.doesNotMatch(describeGeography('OR', 'CA', 500, 0.6, 82), /on file for/)
})
