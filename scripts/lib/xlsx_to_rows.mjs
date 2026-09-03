import ExcelJS from 'exceljs'

function cellToText(value) {
  if (value == null || value === '') return ''
  if (value instanceof Date) {
    const y = value.getUTCFullYear()
    const m = String(value.getUTCMonth() + 1).padStart(2, '0')
    const d = String(value.getUTCDate()).padStart(2, '0')
    return `${y}-${m}-${d}`
  }
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (Array.isArray(value.richText)) {
      return value.richText.map((t) => t.text ?? '').join('')
    }
    if ('result' in value) return cellToText(value.result)
    if (typeof value.hyperlink === 'string' && value.text == null) {
      return value.hyperlink
    }
  }
  return String(value)
}

/**
 * First worksheet of an xlsx buffer as rows of text cells.
 * @param {Buffer} buffer
 * @returns {Promise<string[][]>}
 */
export async function xlsxToRows(buffer) {
  const workbook = new ExcelJS.Workbook()
  await workbook.xlsx.load(buffer)
  const sheet = workbook.worksheets[0]
  if (!sheet) return []

  let width = 0
  sheet.eachRow({ includeEmpty: true }, (row) => {
    if (row.cellCount > width) width = row.cellCount
  })
  if (width === 0) return []

  const rows = []
  sheet.eachRow({ includeEmpty: false }, (row) => {
    const cells = []
    for (let i = 1; i <= width; i++) {
      cells.push(cellToText(row.getCell(i).value))
    }
    rows.push(cells)
  })
  return rows
}
