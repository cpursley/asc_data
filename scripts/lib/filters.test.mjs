import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseGeoFilter, rowMatchesFilter, geoFilterLabel } from './filters.mjs'

test('empty flags mean all', () => {
  assert.deepEqual(parseGeoFilter({}), { state: null, city: null })
  assert.equal(geoFilterLabel({ state: null, city: null }), 'all')
})

test('parses --state', () => {
  assert.deepEqual(parseGeoFilter({ state: 'tx' }), { state: 'TX', city: null })
  assert.equal(geoFilterLabel({ state: 'TX', city: null }), 'state=TX')
})

test('--city requires --state', () => {
  assert.throws(() => parseGeoFilter({ city: 'Austin' }), /--city requires --state/)
})

test('rejects bad --state', () => {
  assert.throws(() => parseGeoFilter({ state: 'Texas' }), /invalid --state/)
})

test('state filter uses licensing state', () => {
  const filter = parseGeoFilter({ state: 'TX' })
  assert.equal(
    rowMatchesFilter(
      { licensingState: 'TX', cityName: 'Dallas', addressState: 'TX' },
      filter,
    ),
    true,
  )
  assert.equal(
    rowMatchesFilter(
      { licensingState: 'FL', cityName: 'Dallas', addressState: 'TX' },
      filter,
    ),
    false,
  )
})

test('city filter uses city and address state with licensing fallback', () => {
  const filter = parseGeoFilter({ state: 'TX', city: 'Austin' })
  assert.equal(geoFilterLabel(filter), 'state=TX city=Austin')
  assert.equal(
    rowMatchesFilter(
      { licensingState: 'TX', cityName: 'Austin', addressState: 'TX' },
      filter,
    ),
    true,
  )
  assert.equal(
    rowMatchesFilter(
      { licensingState: 'TX', cityName: 'Austin', addressState: null },
      filter,
    ),
    true,
  )
  assert.equal(
    rowMatchesFilter(
      { licensingState: 'TX', cityName: 'Dallas', addressState: 'TX' },
      filter,
    ),
    false,
  )
})
