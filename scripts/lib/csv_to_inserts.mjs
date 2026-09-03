const TABLE_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Quote a value as a SQL string literal (single quotes, doubled apostrophes).
 * @param {string} v
 * @returns {string}
 */
export function quoteSql(v) {
  return `'${String(v).replaceAll("'", "''")}'`
}

/**
 * Build batched INSERT statements from CSV-style rows (header + data).
 * @param {string} table
 * @param {string[][]} rows
 * @param {number} [batchSize=1000]
 * @returns {string}
 */
export function buildInserts(table, rows, batchSize = 1000) {
  if (!TABLE_NAME_RE.test(table)) {
    throw new Error(`unsafe table name: ${table}`)
  }

  if (!rows.length) {
    return ''
  }

  const header = rows[0]
  const colCount = header.length
  const statements = []
  let batch = []

  const flush = () => {
    if (!batch.length) return
    statements.push(
      `INSERT INTO ${table} VALUES\n${batch.join(',\n')};`
    )
    batch = []
  }

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    if (row.length !== colCount) {
      throw new Error(
        `ragged row at line ${i + 1}: expected ${colCount} columns, got ${row.length}`
      )
    }
    batch.push(`(${row.map(quoteSql).join(',')})`)
    if (batch.length >= batchSize) {
      flush()
    }
  }

  flush()
  return statements.join('\n')
}
