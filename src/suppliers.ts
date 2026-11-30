// Recurring suppliers (e.g. landlords): the payee name in a bank payment gives its church and, optionally, its voce.
// Rules only fill empty fields: a church or voce chosen by hand is never overwritten.

export type Supplier = {
  id: string
  name: string // as it appears in the bank "Beneficiario"/"Creditore" field
  churchId: string
  categoryId: string
  keywords: string // voce is set only if the bank text contains one of these (comma separated); empty = always
}

/** The fields supplier rules read and fill. */
export type SupplierMovement = {
  direction: 'in' | 'out'
  description: string
  detail: string
  churchId: string
  categoryId: string
  posTxIds?: string[]
}

/** Rent table: church → landlord. Loaded once as rules with the voce "AFFITTO". */
export const presetRentSuppliers: Array<[church: string, supplier: string]> = [
  ['01-0055 - CERENZIA', 'CAVALLARO LUCIA'],
  ['01-0062 - GUARDIA PIEMONTESE', 'ZILEMA'],
  ['01-0013 - COLLECCHIO (PARMA)', 'IMMOBILIARE GIARDINO'],
  ['01-0014 - CODOGNO', 'RHANNOUDI KHALID'],
  ['01-0019 - SESTO SAN GIOVANNI (MILANO)', 'KIMA'],
  ['01-0030 - FIRENZE', 'BOCCI GIUSEPPE E PROIETTI ELETTRA'],
  ['01-0042 - BUSTO ARSIZIO', 'MINELLI'],
  ['01-0045 - PIACENZA', 'AUSER PIACENZA'],
  ['01-0048 - TORRE BOLDONE (BERGAMO)', 'VANALI'],
  ["01-0050 - PORTOFERRAIO (ISOLA D'ELBA)", 'NUOVA GERECO'],
  ['01-0060 - INVERIGO', 'CREMNAGO'],
  ["01-0063 - BARBERINO VAL D'ELSA (SIENA)", 'PETS'],
  ['01-0064 - BIANZONE (SONDRIO)', 'FUTURA BIANZONE'],
  ['01-0052 - LODI', 'CONDOMINIO ARIETE'],
  // In the statement this payee appears as "A.S.P. ITIS" (no "TRIESTE"), so the rule uses "ITIS".
  ['01-0065 - TRIESTE', 'ITIS'],
  ['01-0059 - RONCADE', 'BELLARDO MARCO'],
  ['01-0066 - FERRARA', 'AZIONI COOPERATIVA'],
  ['01-0021 - SPINETTA MARENGO (ALESSANDRIA)', 'BELLO'],
  ['01-0022 - BEINETTE (MONDOVI)', 'VAPA'],
  ['01-0031 - AOSTA', 'CONDOMINIO ARCO DAUGUSTO'],
  ['01-0058 - BIELLA', 'STS ELETTRONICA'],
  ['01-0025 - MESSINA', 'CALIO ROSARIO'],
  ['01-0038 - RAGUSA', 'BATTAGLIA'],
  ['01-0061 - PALERMO', 'TINNIRELLO'],
  ['01-0020 - CAMPOBASSO - PETRELLA TIFERNINA', 'COMUNE DI PETRELLA'],
]

export const rentKeywords = 'affitto, canone'

/** Uppercase letters/digits only, accents and punctuation removed ("D'AUGUSTO" → "DAUGUSTO"), single spaces. */
export function normalizeWords(s: string) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase()
    .replace(/[^A-Z0-9\s]/g, '').replace(/\s+/g, ' ').trim()
}

/** Same, without any spaces: the bank wraps lines mid-word ("AF FITTO"). */
const compact = (s: string) => normalizeWords(s).replace(/\s/g, '')

/** The payee: "_Beneficiario : X _…" or "_Creditore : X _…"; the whole text when neither field is there. */
export function payeeText(m: SupplierMovement) {
  const text = `${m.description} ${m.detail}`
  const field = text.match(/_\s*(?:Beneficiario|Creditore)\s*:\s*(.*?)(?=\s_\S|$)/i)
  return normalizeWords(field ? field[1] : text)
}

export const isFeeRow = (m: SupplierMovement) => /^\s*commission/i.test(m.description)

/** Supplier whose whole name appears in the payee as whole words; the longest name wins. */
export function matchSupplier(m: SupplierMovement, suppliers: Supplier[]) {
  if (m.direction !== 'out') return undefined
  const payee = ` ${payeeText(m)} `
  let best: Supplier | undefined
  for (const s of suppliers) {
    const words = normalizeWords(s.name).split(' ').filter(Boolean)
    if (!words.length) continue
    const pattern = new RegExp(`\\s${words.join('\\s*')}\\s`)
    if (pattern.test(payee) && (!best || normalizeWords(s.name).length > normalizeWords(best.name).length)) best = s
  }
  return best
}

/** True when the voce may be set: no keywords, or the bank text (spaces ignored) contains one of them. */
export function keywordsMatch(m: SupplierMovement, keywords: string) {
  const list = keywords.split(/[,;\n]+/).map(compact).filter(Boolean)
  if (!list.length) return true
  const text = compact(`${m.description} ${m.detail}`)
  return list.some(k => text.includes(k))
}

/** Movement fields the automatic income voci need. */
export type IncomeMovement = { direction: 'in' | 'out'; description: string; detail: string; categoryId: string }

/** Cash or cheque deposits in the statement ("Versamento contanti…", "Versamento di contante o valori assimilati", "Versamento assegni…"). */
const isDeposit = (m: IncomeMovement) => /versament[oi]\b.*\b(contant|assegn|valori|sportello)/i.test(`${m.description} ${m.detail}`)
const isSumUp = (m: IncomeMovement) => /sumup/i.test(`${m.description} ${m.detail}`)

/**
 * Gives a voce to income that has none: SumUp payouts → POS, cash/cheque deposits → DEPOSITI.
 * Voci already chosen are never changed.
 */
export function applyIncomeVoci<M extends IncomeMovement>(movements: M[], posCategoryId: string, depositCategoryId: string) {
  let filled = 0
  const next = movements.map(m => {
    if (m.direction !== 'in' || m.categoryId) return m
    const categoryId = isSumUp(m) ? posCategoryId : isDeposit(m) ? depositCategoryId : ''
    if (!categoryId) return m
    filled++
    return { ...m, categoryId }
  })
  return { movements: filled ? next : movements, filled }
}

/**
 * Fills church (and voce when allowed) on payments to known suppliers.
 * Every fee row ("Commissioni…") gets the fee voce and the fee church (e.g. ADM), with or without a known supplier;
 * without a fee church it falls back to the supplier's church.
 */
export function applySupplierRules<M extends SupplierMovement>(movements: M[], suppliers: Supplier[], feeCategoryId: string, feeChurchId = '') {
  let filled = 0
  const next = movements.map(m => {
    if (m.direction !== 'out' || m.posTxIds?.length || (m.churchId && m.categoryId)) return m
    const supplier = matchSupplier(m, suppliers)
    const fee = isFeeRow(m)
    if (!supplier && !fee) return m
    const churchId = m.churchId || (fee && feeChurchId) || supplier?.churchId || ''
    const categoryId = m.categoryId || (fee ? feeCategoryId : supplier && keywordsMatch(m, supplier.keywords) ? supplier.categoryId : '')
    if (churchId === m.churchId && categoryId === m.categoryId) return m
    filled++
    return { ...m, churchId, categoryId }
  })
  return { movements: filled ? next : movements, filled }
}
