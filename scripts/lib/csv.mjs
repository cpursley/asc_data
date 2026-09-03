/**
 * RFC 4180 CSV parser. Quoted fields may contain commas, doubled quotes, and newlines.
 * Blank lines are skipped.
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  const rows = []
  let row = []
  let field = ''
  let i = 0
  let inQuotes = false

  while (i < text.length) {
    const c = text[i]

    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"'
          i += 2
          continue
        }
        inQuotes = false
        i += 1
        continue
      }
      field += c
      i += 1
      continue
    }

    if (c === '"') {
      inQuotes = true
      i += 1
      continue
    }

    if (c === ',') {
      row.push(field)
      field = ''
      i += 1
      continue
    }

    if (c === '\r') {
      i += 1
      continue
    }

    if (c === '\n') {
      row.push(field)
      field = ''
      if (row.length > 1 || row[0] !== '') {
        rows.push(row)
      }
      row = []
      i += 1
      continue
    }

    field += c
    i += 1
  }

  // Final field/row (no trailing newline)
  if (inQuotes || field.length > 0 || row.length > 0) {
    row.push(field)
    if (row.length > 1 || row[0] !== '') {
      rows.push(row)
    }
  }

  return rows
}
