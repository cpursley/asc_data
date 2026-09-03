/**
 * @typedef {{ state: string | null, city: string | null }} GeoFilter
 */

/**
 * Normalize --state / --city flags.
 * @param {{ state?: string | null, city?: string | null }} flags
 * @returns {GeoFilter}
 */
export function parseGeoFilter(flags = {}) {
  const stateRaw = flags.state == null ? '' : String(flags.state).trim()
  const cityRaw = flags.city == null ? '' : String(flags.city).trim()
  const state = stateRaw === '' ? null : stateRaw.toUpperCase()
  const city = cityRaw === '' ? null : cityRaw

  if (state && !/^[A-Z]{2}$/.test(state)) {
    throw new Error(`invalid --state: ${flags.state}`)
  }
  if (city && !state) {
    throw new Error('--city requires --state')
  }
  return { state, city }
}

/**
 * @param {GeoFilter} filter
 * @returns {string}
 */
export function geoFilterLabel(filter) {
  if (filter.city && filter.state) return `state=${filter.state} city=${filter.city}`
  if (filter.state) return `state=${filter.state}`
  return 'all'
}

/**
 * @param {{ licensingState: string, cityName: string, addressState: string | null }} row
 * @param {GeoFilter} filter
 * @returns {boolean}
 */
export function rowMatchesFilter(row, filter) {
  if (!filter.state && !filter.city) return true
  if (filter.state && row.licensingState.toUpperCase() !== filter.state) {
    return false
  }
  if (!filter.city) return true
  const state = (row.addressState ?? row.licensingState).toUpperCase()
  const city = row.cityName.trim().toLowerCase()
  return city === filter.city.trim().toLowerCase() && state === filter.state
}
