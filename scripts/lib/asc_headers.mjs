/** Exact ASC Excel header names (spec order). */
export const ASC_REQUIRED_HEADERS = [
  'Licensing State',
  'State License Number',
  'First Name',
  'Middle Name',
  'Last Name',
  'Name Suffix',
  'Effective Date of License',
  'Expiration Date of License',
  'License Certificate Type',
  'Status',
  'Company Name',
  'Telephone Number',
  'Street Address',
  'City',
  'State',
  'County',
  'Zip Code',
  'Conforms to AQB Criteria',
  'Disciplinary Action',
  'Disciplinary Action Effective Date',
  'Disciplinary Action Ending Date',
]

/**
 * @param {string[]} headerRow
 * @returns {void}
 */
export function assertAscHeaders(headerRow) {
  const present = new Set(headerRow)
  const missing = ASC_REQUIRED_HEADERS.filter((name) => !present.has(name))
  if (missing.length) {
    throw new Error(`missing ASC columns: ${missing.join(', ')}`)
  }
}
