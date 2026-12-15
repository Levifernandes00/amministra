// Bank statement balances: the header of the bank's export ("Saldo iniziale", "Saldo contabile", "Data Contabile
// da … a …") and the account balance at any day, worked out from one imported statement plus the movements.

export type StatementHeader = {
  account?: string // "Conto Corrente n°"
  from?: string // YYYY-MM-DD, first booking day covered by the file
  to?: string // YYYY-MM-DD, last booking day covered by the file
  openingBalance?: number // "Saldo iniziale": balance before the first day
  closingBalance?: number // "Saldo contabile": balance after the last day
}

const round2 = (n: number) => Math.round(n * 100) / 100

/** "01.12.2026" / "1/12/2026" → "2026-12-01"; '' when not a date. */
export function statementDate(text: unknown) {
  const p = String(text ?? '').trim().match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/)
  return p ? `${p[3]}-${p[2].padStart(2, '0')}-${p[1].padStart(2, '0')}` : ''
}

/** "8853.27", "8.853,27", "8,853.27", "-12,5" → number; undefined when empty or not a number. */
export function statementAmount(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  let s = String(value ?? '').replace(/[€\s]/g, '')
  if (!s) return undefined
  const comma = s.lastIndexOf(',')
  const dot = s.lastIndexOf('.')
  if (comma >= 0 && dot >= 0) s = comma > dot ? s.replace(/\./g, '').replace(',', '.') : s.replace(/,/g, '')
  else if (comma >= 0) s = s.replace(',', '.')
  else if ((s.match(/\./g) || []).length > 1) s = s.replace(/\./g, '')
  const n = Number(s)
  return Number.isFinite(n) ? n : undefined
}

/** Reads the lines above the "Data Contabile" table. Fields that are missing are simply left out. */
export function readStatementHeader(rows: unknown[][], headerIndex: number): StatementHeader {
  const out: StatementHeader = {}
  for (const row of rows.slice(0, Math.max(0, headerIndex))) {
    const cells = row.map(c => String(c ?? '').trim())
    const label = cells[0].toLowerCase().replace(/\s+/g, ' ')
    const next = cells.slice(1).find(Boolean) || ''
    if (label.startsWith('conto corrente')) out.account = next
    else if (label.startsWith('data contabile da')) {
      const dates = cells.slice(1).map(statementDate).filter(Boolean)
      if (dates[0]) out.from = dates[0]
      if (dates[1]) out.to = dates[1]
    } else if (label.startsWith('saldo iniziale')) out.openingBalance = statementAmount(next)
    else if (label.startsWith('saldo contabile')) out.closingBalance = statementAmount(next)
  }
  return out
}

/** One imported statement whose opening balance is known: the starting point of every calculation. */
export type BalanceAnchor = { id: string; name: string; from: string; to?: string; openingBalance: number; closingBalance?: number }
type Flow = { date: string; amount: number; direction: 'in' | 'out' } // date: YYYY-MM-DD (booking date)

export const isAnchor = (r: Partial<BalanceAnchor>): r is BalanceAnchor => Boolean(r.from) && typeof r.openingBalance === 'number'

const net = (flows: Flow[], from: string, toExclusive: string) =>
  flows.reduce((s, f) => f.date >= from && f.date < toExclusive ? s + (f.direction === 'in' ? f.amount : -f.amount) : s, 0)

/**
 * Account balance at the start of `day` (before its movements). Uses the statement that starts closest before
 * the day (or, when the day is earlier than all of them, the first one, going backwards).
 */
export function balanceAt(day: string, anchors: BalanceAnchor[], flows: Flow[]) {
  if (!anchors.length) return null
  const sorted = [...anchors].sort((a, b) => a.from.localeCompare(b.from))
  const before = sorted.filter(a => a.from <= day).at(-1)
  const anchor = before || sorted[0]
  return round2(day >= anchor.from ? anchor.openingBalance + net(flows, anchor.from, day) : anchor.openingBalance - net(flows, day, anchor.from))
}

export const nextDay = (iso: string) => {
  const d = new Date(`${iso}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + 1)
  return d.toISOString().slice(0, 10)
}

export type PeriodBalances = {
  opening: number
  closing: number
  /** The imported statement that covers exactly this period, with its own balances, when there is one. */
  statement?: { name: string; openingDiff?: number; closingDiff?: number }
}

/** Opening and closing balance of the period [from, to] (both included); null without any statement balance. */
export function periodBalances(from: string, to: string, anchors: BalanceAnchor[], flows: Flow[]): PeriodBalances | null {
  const opening = balanceAt(from, anchors, flows)
  const closing = balanceAt(nextDay(to), anchors, flows)
  if (opening === null || closing === null) return null
  const exact = anchors.find(a => a.from === from && a.to === to)
  const result: PeriodBalances = { opening, closing }
  if (exact) {
    result.statement = {
      name: exact.name,
      openingDiff: round2(opening - exact.openingBalance),
      closingDiff: typeof exact.closingBalance === 'number' ? round2(closing - exact.closingBalance) : undefined,
    }
  }
  return result
}
