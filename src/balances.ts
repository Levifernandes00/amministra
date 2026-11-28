// Sector balances: each sector is a virtual account. Opening balance at a start date,
// then every bank movement is attributed to sectors through its church (or the churches of its POS split).

import { PosMovement, PosTransaction, bankDateISO, isSplit, posSplit, round2 } from './pos'

type Named = { id: string; name: string }
export type BalanceSector = Named & { openingBalance?: number }
export type BalanceChurch = Named & { sectorId?: string }
export type BalanceMovement = PosMovement & { categoryId: string; valueDate?: string }

/** Key used for movements without a church, or whose church has no sector. */
export const UNASSIGNED = ''

export type Flow = { in: number; out: number }
export type SectorBalance = {
  sectorId: string
  opening: number
  initial: number // balance at the start of the period
  in: number
  out: number
  final: number
  byChurch: Map<string, Flow> // churchId ('' = none)
  byCategory: Map<string, Flow> // categoryId ('' = none)
  movements: number // movements of the period touching this sector
}

/** A movement's signed shares per church: the whole amount, or one share per POS split part (+ unresolved difference). */
function shares(m: BalanceMovement, txById: Map<string, PosTransaction>, churches: Named[]) {
  const sign = m.direction === 'in' ? 1 : -1
  if (!isSplit(m)) return [{ churchId: m.churchId, amount: sign * m.amount }]
  const { parts, difference } = posSplit(m, txById, churches)
  const list = parts.map(p => ({ churchId: p.churchId, amount: sign * p.amount }))
  if (difference !== 0) list.push({ churchId: '', amount: sign * difference })
  return list
}

const emptyFlow = (): Flow => ({ in: 0, out: 0 })
function addFlow(map: Map<string, Flow>, key: string, direction: 'in' | 'out', amount: number) {
  const flow = map.get(key) || emptyFlow()
  // Amounts are signed (+in, −out); a negative adjustment on a credit lowers "in" instead of counting as "out".
  if (direction === 'in') flow.in = round2(flow.in + amount)
  else flow.out = round2(flow.out - amount)
  map.set(key, flow)
}

/**
 * Balances for every sector (plus UNASSIGNED) over the period [from, to] (YYYY-MM-DD, inclusive).
 * Movements before openingDate are ignored; those between openingDate and the day before `from` build the initial balance.
 */
export function sectorBalances(params: {
  movements: BalanceMovement[]
  sectors: BalanceSector[]
  churches: BalanceChurch[]
  txById: Map<string, PosTransaction>
  openingDate: string
  from: string
  to: string
}) {
  const { movements, sectors, churches, txById, openingDate, from, to } = params
  const sectorOf = new Map(churches.map(c => [c.id, sectors.some(s => s.id === c.sectorId) ? c.sectorId || UNASSIGNED : UNASSIGNED]))
  const rows = new Map<string, SectorBalance>()
  const row = (sectorId: string) => {
    let r = rows.get(sectorId)
    if (!r) {
      const opening = round2(sectors.find(s => s.id === sectorId)?.openingBalance || 0)
      r = { sectorId, opening, initial: opening, in: 0, out: 0, final: 0, byChurch: new Map(), byCategory: new Map(), movements: 0 }
      rows.set(sectorId, r)
    }
    return r
  }
  for (const s of sectors) row(s.id)
  row(UNASSIGNED)

  let bankIn = 0
  let bankOut = 0
  let unassignedTodo = 0
  for (const m of movements) {
    const date = bankDateISO(m.date)
    if (!date || date < openingDate || date > to) continue
    const inPeriod = date >= from
    if (inPeriod) { if (m.direction === 'in') bankIn = round2(bankIn + m.amount); else bankOut = round2(bankOut + m.amount) }
    const touched = new Set<string>()
    for (const share of shares(m, txById, churches)) {
      const sectorId = sectorOf.get(share.churchId) ?? UNASSIGNED
      const r = row(sectorId)
      if (!inPeriod) { r.initial = round2(r.initial + share.amount); continue }
      addFlow(r.byChurch, share.churchId || '', m.direction, share.amount)
      addFlow(r.byCategory, m.categoryId || '', m.direction, share.amount)
      if (m.direction === 'in') r.in = round2(r.in + share.amount); else r.out = round2(r.out - share.amount)
      touched.add(sectorId)
    }
    for (const sectorId of touched) row(sectorId).movements++
    if (inPeriod && touched.has(UNASSIGNED)) unassignedTodo++
  }
  for (const r of rows.values()) r.final = round2(r.initial + r.in - r.out)

  const list = [...rows.values()]
  const sum = (pick: (r: SectorBalance) => number) => round2(list.reduce((s, r) => s + pick(r), 0))
  const total = { opening: sum(r => r.opening), initial: sum(r => r.initial), in: sum(r => r.in), out: sum(r => r.out), final: sum(r => r.final) }
  return {
    rows: list,
    total,
    bank: { in: bankIn, out: bankOut },
    balanced: Math.abs(total.in - bankIn) < 0.005 && Math.abs(total.out - bankOut) < 0.005,
    unassignedTodo,
  }
}

/** First and last day of a month, as YYYY-MM-DD. */
export function monthRange(year: number, month: number) {
  const pad = (n: number) => String(n).padStart(2, '0')
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return { from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-${pad(last)}` }
}
