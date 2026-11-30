// Sector balances: each sector is a virtual account. Opening balance at a start date,
// then every bank movement is attributed to sectors through its church (or the churches of its POS split).
// Before expenses, a fixed share of each sector's deposits and SumUp income (30% by default) goes to a separate
// virtual account, the "Opera della pietà" fund (itself a sector). It is a calculation: no bank movement changes.

import { PosMovement, PosTransaction, bankDateISO, isSplit, posSplit, round2 } from './pos'

type Named = { id: string; name: string }
export type BalanceSector = Named & { openingBalance?: number }
export type BalanceChurch = Named & { sectorId?: string }
export type BalanceMovement = PosMovement & { categoryId: string; valueDate?: string }

/** Key used for movements without a church, or whose church has no sector. */
export const UNASSIGNED = ''
export const PIETA_LABEL = 'Opera della pietà, emergenze e altre'

/**
 * The rule: `percent` of each sector's income in `categoryIds` (deposits and SumUp) goes to the fund sector `sectorId`.
 * Sectors in `excludedSectorIds` (the AMM) do not pay it.
 */
export type PietaRule = { percent: number; sectorId: string; excludedSectorIds: string[]; categoryIds: string[] }

export type Flow = { in: number; out: number }

/** Why an income share of the period is (or is not) part of the 30% base. */
export type PietaStatus = 'included' | 'not-in-base' | 'no-voce' | 'excluded-sector' | 'fund' | 'unassigned' | 'no-fund'
export type PietaCheck = { categoryId: string; status: PietaStatus; amount: number }

export type SectorBalance = {
  sectorId: string
  opening: number
  initial: number // balance at the start of the period
  in: number // bank income of the period
  out: number // bank expenses of the period
  pieta: number // period share: negative = paid to the fund, positive = received by the fund
  pietaBase: number // period deposits + SumUp the share was calculated on (paying sectors)
  pietaFrom: Map<string, number> // fund only: sectorId → amount received in the period
  final: number // initial + in + pieta − out
  byChurch: Map<string, Flow> // churchId ('' = none)
  byCategory: Map<string, Flow> // categoryId ('' = none)
  byCategoryChurch: Map<string, Map<string, Flow>> // categoryId → churchId → flow
  pietaCheck: PietaCheck[] // period income per voce, with whether it counts for the 30% and why not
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
 * With a `pieta` rule, each sector (except the fund, the excluded ones and UNASSIGNED) pays `percent` of its income in
 * the chosen categories to the fund — both before the period (initial balances) and within it.
 */
export function sectorBalances(params: {
  movements: BalanceMovement[]
  sectors: BalanceSector[]
  churches: BalanceChurch[]
  txById: Map<string, PosTransaction>
  openingDate: string
  from: string
  to: string
  pieta?: PietaRule
}) {
  const { movements, sectors, churches, txById, openingDate, from, to, pieta } = params
  const sectorOf = new Map(churches.map(c => [c.id, sectors.some(s => s.id === c.sectorId) ? c.sectorId || UNASSIGNED : UNASSIGNED]))
  const rows = new Map<string, SectorBalance>()
  const row = (sectorId: string) => {
    let r = rows.get(sectorId)
    if (!r) {
      const opening = round2(sectors.find(s => s.id === sectorId)?.openingBalance || 0)
      r = {
        sectorId, opening, initial: opening, in: 0, out: 0, pieta: 0, pietaBase: 0, pietaFrom: new Map(), final: 0,
        byChurch: new Map(), byCategory: new Map(), byCategoryChurch: new Map(), pietaCheck: [], movements: 0,
      }
      rows.set(sectorId, r)
    }
    return r
  }
  for (const s of sectors) row(s.id)
  row(UNASSIGNED)

  const fund = pieta && pieta.percent > 0 && sectors.some(s => s.id === pieta.sectorId) ? pieta.sectorId : ''
  const excluded = new Set(pieta?.excludedSectorIds || [])
  const pays = (sectorId: string) => Boolean(fund) && sectorId !== fund && sectorId !== UNASSIGNED && !excluded.has(sectorId)
  const pietaCategories = new Set(pieta?.categoryIds || [])
  const statusOf = (sectorId: string, categoryId: string): PietaStatus =>
    sectorId === UNASSIGNED ? 'unassigned' : !fund ? 'no-fund' : sectorId === fund ? 'fund'
      : excluded.has(sectorId) ? 'excluded-sector' : !categoryId ? 'no-voce' : pietaCategories.has(categoryId) ? 'included' : 'not-in-base'
  const checks = new Map<string, Map<string, PietaCheck>>() // sectorId → status|categoryId → check
  // Income subject to the transfer, per sector, before and within the period (rounded once per sector at the end).
  const baseBefore = new Map<string, number>()
  const baseIn = new Map<string, number>()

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
      if (m.direction === 'in' && pays(sectorId) && pietaCategories.has(m.categoryId)) {
        const base = inPeriod ? baseIn : baseBefore
        base.set(sectorId, (base.get(sectorId) || 0) + share.amount)
      }
      if (!inPeriod) { r.initial = round2(r.initial + share.amount); continue }
      if (m.direction === 'in') {
        const status = statusOf(sectorId, m.categoryId || '')
        const key = `${status}|${m.categoryId || ''}`
        const list = checks.get(sectorId) || new Map<string, PietaCheck>()
        const check = list.get(key) || { categoryId: m.categoryId || '', status, amount: 0 }
        check.amount = round2(check.amount + share.amount)
        list.set(key, check)
        checks.set(sectorId, list)
      }
      addFlow(r.byChurch, share.churchId || '', m.direction, share.amount)
      addFlow(r.byCategory, m.categoryId || '', m.direction, share.amount)
      const perChurch = r.byCategoryChurch.get(m.categoryId || '') || new Map<string, Flow>()
      addFlow(perChurch, share.churchId || '', m.direction, share.amount)
      r.byCategoryChurch.set(m.categoryId || '', perChurch)
      if (m.direction === 'in') r.in = round2(r.in + share.amount); else r.out = round2(r.out - share.amount)
      touched.add(sectorId)
    }
    for (const sectorId of touched) row(sectorId).movements++
    if (inPeriod && touched.has(UNASSIGNED)) unassignedTodo++
  }

  // The share each sector gives to the fund, taken before expenses.
  let transferred = 0
  if (fund) {
    const fundRow = row(fund)
    const share = (n: number) => round2(n * pieta!.percent / 100)
    for (const [sectorId, base] of baseBefore) {
      const t = share(base)
      row(sectorId).initial = round2(row(sectorId).initial - t)
      fundRow.initial = round2(fundRow.initial + t)
    }
    for (const [sectorId, base] of baseIn) {
      const t = share(base)
      const r = row(sectorId)
      r.pietaBase = round2(base)
      if (!t) continue
      r.pieta = round2(r.pieta - t)
      fundRow.pieta = round2(fundRow.pieta + t)
      fundRow.pietaFrom.set(sectorId, round2((fundRow.pietaFrom.get(sectorId) || 0) + t))
      transferred = round2(transferred + t)
    }
  }

  for (const r of rows.values()) {
    r.final = round2(r.initial + r.in + r.pieta - r.out)
    r.pietaCheck = [...(checks.get(r.sectorId)?.values() || [])].sort((a, b) => b.amount - a.amount)
  }

  const list = [...rows.values()]
  const sum = (pick: (r: SectorBalance) => number) => round2(list.reduce((s, r) => s + pick(r), 0))
  const total = { opening: sum(r => r.opening), initial: sum(r => r.initial), in: sum(r => r.in), out: sum(r => r.out), final: sum(r => r.final) }
  return {
    rows: list,
    total,
    bank: { in: bankIn, out: bankOut },
    // The share moves money between sectors and the fund only, so the bank totals must match income/expenses.
    balanced: Math.abs(total.in - bankIn) < 0.005 && Math.abs(total.out - bankOut) < 0.005,
    unassignedTodo,
    transferred,
    pietaActive: Boolean(fund),
  }
}

/** First and last day of a month, as YYYY-MM-DD. */
export function monthRange(year: number, month: number) {
  const pad = (n: number) => String(n).padStart(2, '0')
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return { from: `${year}-${pad(month)}-01`, to: `${year}-${pad(month)}-${pad(last)}` }
}
