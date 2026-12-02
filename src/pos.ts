// POS (SumUp) reconciliation: the bank statement has one credit per SumUp payout, while the
// POS file lists every single transaction with its payout date and church ("COMUNE").
// Bank data is never changed here: only which POS transactions make up a credit, plus manual adjustments.

export type PosTransaction = {
  id: string
  date: string // YYYY-MM-DD, day of the card payment
  payDate: string // YYYY-MM-DD, SumUp payout date
  comune: string
  gross: number
  fee: number
  net: number
  description: string
  movementId?: string // bank credit this transaction is matched to
  // Utility bills (ESA electricity/gas) are kept in the same list so payments split the same way:
  // payDate = due date, comune = church of the meter code (or the code itself if not assigned yet).
  source?: 'pos' | 'bill'
  kind?: 'luce' | 'gas'
  code?: string // meter code ("Codice Utenza")
}

export type PosAdjustment = { id: string; churchId: string; amount: number; note: string }

/** The movement fields POS matching needs. */
export type PosMovement = {
  id: string
  date: string
  amount: number
  direction: 'in' | 'out'
  description: string
  detail: string
  churchId: string
  posTxIds?: string[]
  posAdjustments?: PosAdjustment[]
  posChurchOverrides?: Record<string, string>
  posManual?: boolean
}

export type PosPart = { key: string; label: string; churchId: string; amount: number; count: number; adjustment: boolean }

export const round2 = (n: number) => Math.round(n * 100) / 100
const normalizeName = (s: string) => String(s || '').trim().replace(/\s+/g, ' ').toUpperCase()

/** A SumUp payout credit in the bank statement. */
export function isPosMovement(m: PosMovement) {
  return m.direction === 'in' && /sumup/i.test(`${m.description} ${m.detail}`)
}

/** A movement whose amount is split across churches by POS transactions/adjustments. */
export function isSplit(m: PosMovement) {
  return Boolean(m.posTxIds?.length || m.posAdjustments?.length)
}

/** "PAYOUT 201026" in the bank text is the SumUp payout date (20/10/2026). */
export function payoutDate(m: PosMovement) {
  const match = `${m.description} ${m.detail}`.match(/PAYOUT\s*(\d{2})(\d{2})(\d{2})\b/i)
  return match ? `20${match[3]}-${match[2]}-${match[1]}` : ''
}

/** "21.10.2026" (bank format) → "2026-10-21". */
export function bankDateISO(date: string) {
  const p = date.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/)
  return p ? `${p[3]}-${p[2].padStart(2, '0')}-${p[1].padStart(2, '0')}` : ''
}

export function addDays(iso: string, days: number) {
  const d = new Date(`${iso}T12:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

export const formatISO = (iso: string) => iso ? iso.split('-').reverse().join('/') : ''

/** Church for a POS "COMUNE": a manual choice on this movement first, then a church with the same name. */
export function resolveChurch(comune: string, churches: { id: string; name: string }[], overrides?: Record<string, string>) {
  const chosen = overrides?.[comune]
  if (chosen && churches.some(c => c.id === chosen)) return chosen
  return churches.find(c => normalizeName(c.name) === normalizeName(comune))?.id || ''
}

/** How a split movement is divided: one part per COMUNE (sum of net amounts) plus each adjustment. */
export function posSplit(m: PosMovement, txById: Map<string, PosTransaction>, churches: { id: string; name: string }[]) {
  const byComune = new Map<string, PosPart>()
  for (const id of m.posTxIds || []) {
    const tx = txById.get(id)
    if (!tx) continue
    const part = byComune.get(tx.comune) || {
      key: `c:${tx.comune}`, label: tx.comune, churchId: resolveChurch(tx.comune, churches, m.posChurchOverrides),
      amount: 0, count: 0, adjustment: false,
    }
    part.amount = round2(part.amount + tx.net)
    part.count++
    byComune.set(tx.comune, part)
  }
  const parts = [...byComune.values()].sort((a, b) => b.amount - a.amount)
  for (const adj of m.posAdjustments || []) {
    parts.push({
      key: `a:${adj.id}`, label: adj.note ? `Rettifica · ${adj.note}` : 'Rettifica',
      churchId: churches.some(c => c.id === adj.churchId) ? adj.churchId : '', amount: round2(adj.amount), count: 0, adjustment: true,
    })
  }
  const total = round2(parts.reduce((s, p) => s + p.amount, 0))
  return { parts, total, difference: round2(m.amount - total) }
}

/**
 * Matches SumUp credits to POS transactions not yet used by another credit.
 * Uses the PAYOUT date in the bank text; if totals differ, tries adding the whole previous/next payout day;
 * if still different, links the payout day anyway so the difference is visible and can be adjusted.
 * Without a PAYOUT code, accepts only a single payout day (bank date or up to 3 days before) with the exact total.
 * Skips credits already matched, given a church, or adjusted by hand.
 */
export function matchPosMovements<M extends PosMovement>(movements: M[], transactions: PosTransaction[]) {
  const owner = new Map<string, string>()
  for (const tx of transactions) if (tx.movementId) owner.set(tx.id, tx.movementId)
  const freeByDay = new Map<string, PosTransaction[]>()
  for (const tx of transactions) if (!tx.movementId && tx.source !== 'bill') freeByDay.set(tx.payDate, [...(freeByDay.get(tx.payDate) || []), tx])
  const free = (day: string) => (freeByDay.get(day) || []).filter(tx => !owner.has(tx.id))
  const sum = (txs: PosTransaction[]) => round2(txs.reduce((s, tx) => s + tx.net, 0))
  const fits = (txs: PosTransaction[], amount: number) => txs.length > 0 && Math.abs(sum(txs) - amount) < 0.005

  let matched = 0
  let mismatched = 0
  const linked = new Map<string, string[]>()
  const candidates = movements
    .filter(m => isPosMovement(m) && !isSplit(m) && !m.churchId && !m.posManual)
    .sort((a, b) => (bankDateISO(a.date) || a.date).localeCompare(bankDateISO(b.date) || b.date))

  for (const m of candidates) {
    const day = payoutDate(m)
    let chosen: PosTransaction[] = []
    let exact = false
    if (day) {
      const options = [[day], [addDays(day, -1), day], [day, addDays(day, 1)], [addDays(day, -1), day, addDays(day, 1)]]
        .map(days => days.flatMap(free))
      if (fits(options[0], m.amount)) { chosen = options[0]; exact = true }
      else {
        const hits = options.slice(1).filter(txs => free(day).length && fits(txs, m.amount))
        if (hits.length === 1) { chosen = hits[0]; exact = true }
        else chosen = free(day)
      }
    } else {
      const bank = bankDateISO(m.date)
      const hits = bank ? [0, -1, -2, -3].map(n => free(addDays(bank, n))).filter(txs => fits(txs, m.amount)) : []
      if (hits.length === 1) { chosen = hits[0]; exact = true }
    }
    if (!chosen.length) continue
    for (const tx of chosen) owner.set(tx.id, m.id)
    linked.set(m.id, chosen.map(tx => tx.id))
    if (exact) matched++; else mismatched++
  }

  if (!linked.size) return { movements, transactions, matched, mismatched }
  return {
    movements: movements.map(m => linked.has(m.id) ? { ...m, posTxIds: linked.get(m.id) } : m),
    transactions: transactions.map(tx => owner.has(tx.id) && !tx.movementId ? { ...tx, movementId: owner.get(tx.id) } : tx),
    matched, mismatched,
  }
}

// ---------- Utility bills (ESA) ----------

/**
 * An ESA payment: "… A SALDO FATTURE LUCE CON SCADENZA 08-10-2026 E 21-10-2026". The bank wraps lines mid-word,
 * so spaces are ignored. Returns the bill type and every due date listed, or null.
 */
export function billInfo(m: PosMovement): { kind: 'luce' | 'gas'; dueDates: string[] } | null {
  if (m.direction !== 'out') return null
  const text = `${m.description} ${m.detail}`.toUpperCase().replace(/\s+/g, '')
  const found = text.match(/FATTURE(LUCE|GAS)CONSCADENZA((?:\d{2}-\d{2}-\d{4}(?:E|,)?)+)/)
  if (!found) return null
  const dueDates = [...found[2].matchAll(/(\d{2})-(\d{2})-(\d{4})/g)].map(d => `${d[3]}-${d[2]}-${d[1]}`)
  return dueDates.length ? { kind: found[1] === 'LUCE' ? 'luce' : 'gas', dueDates } : null
}

export const isBillMovement = (m: PosMovement) => Boolean(billInfo(m))

/**
 * Links ESA payments to the bills of their type and due dates. All free bills of those due dates are taken;
 * when the total matches the payment it is complete, otherwise the difference stays visible (e.g. a due date
 * whose bill file was not imported yet: importing it later completes the payment by itself).
 * Skips payments adjusted by hand or given a single church.
 */
export function matchBillMovements<M extends PosMovement>(movements: M[], transactions: PosTransaction[]) {
  const owner = new Map<string, string>()
  for (const tx of transactions) if (tx.movementId) owner.set(tx.id, tx.movementId)
  const byId = new Map(transactions.map(tx => [tx.id, tx]))
  let matched = 0
  let mismatched = 0
  const linked = new Map<string, string[]>()
  for (const m of movements) {
    const info = billInfo(m)
    if (!info || m.posManual || m.churchId) continue
    const current = m.posTxIds || []
    const extra = transactions.filter(tx => tx.source === 'bill' && tx.kind === info.kind && !owner.has(tx.id) && info.dueDates.includes(tx.payDate))
    if (!extra.length) continue
    const ids = [...current, ...extra.map(tx => tx.id)]
    for (const tx of extra) owner.set(tx.id, m.id)
    linked.set(m.id, ids)
    const total = round2(ids.reduce((s, id) => s + (byId.get(id)?.net || 0), 0))
    if (Math.abs(total - m.amount) < 0.005) matched++; else mismatched++
  }
  if (!linked.size) return { movements, transactions, matched, mismatched }
  return {
    movements: movements.map(m => linked.has(m.id) ? { ...m, posTxIds: linked.get(m.id) } : m),
    transactions: transactions.map(tx => owner.has(tx.id) && !tx.movementId ? { ...tx, movementId: owner.get(tx.id) } : tx),
    matched, mismatched,
  }
}

/** Utility meter codes → church, managed in the "Utenze" page. */
export type Utility = { id: string; code: string; name: string; churchId: string }

/** Shows each bill under its meter's church name (so splits group by church); unknown codes keep the code. */
export function labelBills(transactions: PosTransaction[], utilities: Utility[], churches: { id: string; name: string }[]) {
  const churchOf = new Map(utilities.map(u => [normalizeName(u.code), churches.find(c => c.id === u.churchId)?.name || '']))
  let changed = false
  const next = transactions.map(tx => {
    if (tx.source !== 'bill' || !tx.code) return tx
    const comune = churchOf.get(normalizeName(tx.code)) || tx.code
    if (comune === tx.comune) return tx
    changed = true
    return { ...tx, comune }
  })
  return changed ? next : transactions
}

/** Keeps the two sides consistent: a transaction points to a credit only if that credit lists it. */
export function repairPosLinks<M extends PosMovement>(movements: M[], transactions: PosTransaction[]) {
  const listed = new Map<string, string>()
  for (const m of movements) for (const id of m.posTxIds || []) listed.set(id, m.id)
  let changed = false
  const next = transactions.map(tx => {
    const movementId = listed.get(tx.id)
    if (tx.movementId === movementId) return tx
    changed = true
    return { ...tx, movementId }
  })
  return changed ? next : transactions
}

/** Merges a freshly read POS file: transactions already known (same ID TRANSAZIONE) are kept as they are. */
export function mergePosTransactions(existing: PosTransaction[], incoming: PosTransaction[]) {
  const known = new Set(existing.map(tx => tx.id))
  const added: PosTransaction[] = []
  for (const tx of incoming) if (!known.has(tx.id)) { known.add(tx.id); added.push(tx) }
  return { transactions: [...existing, ...added], added: added.length, skipped: incoming.length - added.length }
}
