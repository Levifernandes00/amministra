// Readers for the ESA files: monthly bills ("Numero Fattura;Codice Utenza;Data Scadenza;Importo") and the
// meter-code table ("Codice Utenza,Cosa è?,Chiesa con codice").

import type { PosTransaction } from './pos'

/** Splits one CSV line, honouring double quotes. */
function splitCsvLine(line: string, sep: string) {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') { cur += '"'; i++ } else quoted = !quoted
    } else if (ch === sep && !quoted) { out.push(cur); cur = '' } else cur += ch
  }
  out.push(cur)
  return out.map(s => s.trim())
}

const lines = (text: string) => text.replace(/^﻿/, '').split(/\r?\n/).filter(l => l.trim())
const headerOf = (text: string) => (lines(text)[0] || '').toLowerCase()

export const isBillsCsv = (text: string) => /numero\s*fattura/.test(headerOf(text)) && /codice\s*utenza/.test(headerOf(text))
export const isUtilitiesCsv = (text: string) => /codice\s*utenza/.test(headerOf(text)) && /chiesa/.test(headerOf(text))

/** "162,00" / "1.162,00" → 162 / 1162. */
function amount(text: string) {
  const clean = text.replace(/[€\s]/g, '')
  const normalized = clean.includes(',') ? clean.replace(/\./g, '').replace(',', '.') : clean
  const n = Number(normalized)
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0
}

/** "08/10/2026" → "2026-10-08". */
function isoDate(text: string) {
  const p = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/)
  return p ? `${p[3]}-${p[2].padStart(2, '0')}-${p[1].padStart(2, '0')}` : ''
}

/** ESA bills: the kind comes from the meter code (E… electricity, G… gas) or else from the file name. */
export function parseBillsCsv(text: string, fileName = ''): PosTransaction[] {
  const rows = lines(text)
  const sep = rows[0].includes(';') ? ';' : ','
  const head = splitCsvLine(rows[0], sep).map(h => h.toLowerCase())
  const col = (re: RegExp) => head.findIndex(h => re.test(h))
  const c = { num: col(/numero/), code: col(/codice/), due: col(/scadenza/), amount: col(/importo/) }
  const fileKind = /gas/i.test(fileName) ? 'gas' : /luce/i.test(fileName) ? 'luce' : undefined
  return rows.slice(1).flatMap(row => {
    const cells = splitCsvLine(row, sep)
    const number = (cells[c.num] || '').replace(/^n\.?\s*/i, '').trim()
    const code = (cells[c.code] || '').trim()
    const due = isoDate(cells[c.due] || '')
    const net = amount(cells[c.amount] || '')
    if (!number || !due || !net) return []
    const kind = /^g/i.test(code) ? 'gas' as const : /^e/i.test(code) ? 'luce' as const : fileKind
    return [{
      id: `bill:${number}`, source: 'bill' as const, kind, code,
      date: due, payDate: due, comune: code, gross: net, fee: 0, net, description: `Fattura ${number}`,
    }]
  })
}

export type UtilityRow = { code: string; name: string; church: string }

/** The meter-code table; placeholder rows like "xxx" are skipped. */
export function parseUtilitiesCsv(text: string): UtilityRow[] {
  const rows = lines(text)
  const sep = rows[0].includes(';') ? ';' : ','
  const head = splitCsvLine(rows[0], sep).map(h => h.toLowerCase())
  const col = (re: RegExp) => head.findIndex(h => re.test(h))
  const c = { code: col(/codice/), name: col(/cosa|descr/), church: col(/chiesa/) }
  return rows.slice(1).flatMap(row => {
    const cells = splitCsvLine(row, sep)
    const code = (cells[c.code] || '').trim()
    if (!code || /^x+$/i.test(code)) return []
    return [{ code, name: c.name >= 0 ? cells[c.name] || '' : '', church: c.church >= 0 ? cells[c.church] || '' : '' }]
  })
}
