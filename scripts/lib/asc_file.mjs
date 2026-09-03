import { parseCsv } from './csv.mjs'
import { xlsxToRows } from './xlsx_to_rows.mjs'

function isXlsxZip(buffer) {
  return buffer.length >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b
}

function isOleCompound(buffer) {
  return (
    buffer.length >= 4 &&
    buffer[0] === 0xd0 &&
    buffer[1] === 0xcf &&
    buffer[2] === 0x11 &&
    buffer[3] === 0xe0
  )
}

function parseTsv(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((line) => line.split('\t').map((cell) => cell.replace(/^\uFEFF/, '')))
}

/**
 * Turn an ASC dump (real xlsx, or the site's tab-separated ".xls") into rows.
 * @param {Buffer} buffer
 * @returns {Promise<string[][]>}
 */
export async function ascFileToRows(buffer) {
  if (isOleCompound(buffer)) {
    throw new Error(
      'binary .xls is not supported; ASC downloads are tab-separated text even when named .xls',
    )
  }
  if (isXlsxZip(buffer)) {
    return xlsxToRows(buffer)
  }
  const text = buffer.toString('utf8')
  const first = (text.split(/\r?\n/).find((l) => l !== '') ?? '')
  const tabs = first.split('\t').length
  const commas = first.split(',').length
  if (tabs >= commas && tabs > 1) {
    return parseTsv(text)
  }
  return parseCsv(text)
}
