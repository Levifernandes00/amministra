import { ChangeEvent, DragEvent, Fragment, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { HistoryEntry } from './merge'
import { UtilityRow, isBillsCsv, isUtilitiesCsv, parseBillsCsv, parseUtilitiesCsv } from './bills'
import { DriveStatus, useDriveSync } from './useDriveSync'
import { Attachment, AttachmentTarget, attachmentFolder, attachmentsOf, driveFileUrl, driveFolderUrl, formatBytes } from './attachments'
import { AttachmentsApi, useAttachments } from './useAttachments'
import * as XLSX from 'xlsx'
import { BalanceAnchor, isAnchor, periodBalances, readStatementHeader } from './statement'
import {
  PeriodValue, calendarDays, formatRange, lastDays, monthOf, monthTitle, periodDays, periodLabel, rangeLabel, rangeOf, shiftPeriod,
  todayISO, weekOf,
} from './period'
import {
  PosAdjustment, PosTransaction, Utility, addDays, bankDateISO, billInfo, formatISO, isPosMovement, isSplit, labelBills,
  matchBillMovements, matchPosMovements, mergePosTransactions, payoutDate, posSplit, repairPosLinks, round2,
} from './pos'
import { PIETA_LABEL, PietaRule, PietaStatus, SectorBalance as SectorBalanceRow, UNASSIGNED, monthRange, sectorBalances } from './balances'
import {
  Supplier, applyIncomeVoci, applySupplierRules, isFeeRow, looksLikeContractCode, matchSupplier, normalizeWords, presetRentSuppliers,
  rentKeywords, undoUnmatchedChurches,
} from './suppliers'

import { Person, accessEnabled, accessFor, personId } from './access'
import { useInstall } from './install'
import { applyTheme, savedTheme } from './theme'
import { matchesSearch } from './search'
import { SIGA_STATUSES, SigaStatus, sigaLabel, sigaStatusOf, sigaTotals } from './siga'

type Entity = { id: string; name: string; sectorId?: string; groupId?: string; cards?: string[]; openingBalance?: number }
type GroupKind = 'in' | 'out' | 'both'
type Group = { id: string; name: string; kind: GroupKind }
type Movement = {
  id: string
  date: string
  valueDate: string
  amount: number
  direction: 'in' | 'out'
  description: string
  detail: string
  churchId: string
  categoryId: string
  importId: string
  // POS split (bank fields above are never changed): matched POS transactions, manual adjustments,
  // church chosen for a POS "COMUNE" not found by name, and whether the match was set by hand.
  posTxIds?: string[]
  posAdjustments?: PosAdjustment[]
  posChurchOverrides?: Record<string, string>
  posManual?: boolean
  sigaStatus?: SigaStatus // entered in SIGA? missing = "Non fatto"
}
type ImportRecord = {
  id: string; name: string; month: string; count: number; createdAt: string
  // Bank statement header (when the file has it): account, booking days covered and the balances before/after them.
  account?: string; from?: string; to?: string; openingBalance?: number; closingBalance?: number
}
type DataState = {
  churches: Entity[]
  sectors: Entity[]
  categories: Entity[]
  groups: Group[]
  movements: Movement[]
  imports: ImportRecord[]
  posTransactions: PosTransaction[] // SumUp transactions and ESA utility bills (source: 'bill')
  utilities: Utility[] // ESA meter code → church ("Utenze" page)
  suppliers: Supplier[]
  supplierFeeCategoryId: string // voce for every "Commissioni" row
  commissionsAllRows?: boolean // migration done: fee voce applies to all commissions (default IMPOSTE E TASSE)
  feeChurchId: string // church for every "Commissioni" row (default ADM)
  commissionsAdm?: boolean // migration done: commissions moved to the fee church
  openingDate: string // YYYY-MM-DD: sector opening balances (Entity.openingBalance) are at this date
  // "Opera della pietà, emergenze e altre": this % of each sector's income in these voci (deposits and SumUp)
  // goes, before expenses, to the fund — a sector of its own. The excluded sectors (AMM) do not pay it.
  pietaPercent: number
  pietaSectorId: string // '' = automatic: the sector named "Opera della pietà"
  pietaExcludedSectorIds: string[] | null // null = automatic: the sector named AMM or ADM
  pietaCategoryIds: string[]
  pietaFund?: boolean // migration done: fund sector created, base = deposits + SumUp
  incomeVoci?: boolean // migration done: SumUp → POS and cash deposits → DEPOSITI on income without a voce
  supplierMatch?: boolean // migration done: code-only "voce only if" moved to the supplier's contract condition
  attachments?: Attachment[] // files on Drive: attachments of movements, suppliers, meters, and imported files
  people?: Person[] // who sees which screens ("Accessi"); empty = everyone sees everything
  driveFolderId?: string // the Drive folder that holds the shared data file (where attachments go)
  driveFolders?: Record<string, string> // its subfolders by path ("Allegati/Movimenti/2026-12" → folder id)
}
/** What the attachments window is about. */
type AttachContext = { target: AttachmentTarget; targetId: string; title: string; subtitle: string; label: string | string[]; folderKey: string }
const defaultOpeningDate = '2026-01-01'
/** What completeness and splits need to look up. */
type Lookup = Pick<DataState, 'categories' | 'groups' | 'churches'> & { txById: Map<string, PosTransaction> }

const churchNames = [
  'ADM', '01-0002 - BELVEDERE MARITTIMO', '01-0003 - BELVEDERE MARITTIMO - MALAFARINA',
  '01-0007 - CHORIO', '01-0009 - LIONI', '01-0010 - TRENTOLA DUCENTA (AVERSA)',
  '01-0011 - BARONISSI (SALERNO)', '01-0041 - STATTE (TARANTO)', '01-0055 - CERENZIA',
  '01-0062 - GUARDIA PIEMONTESE', '01-0012 - ALTEDO (BOLOGNA)', '01-0013 - COLLECCHIO (PARMA)',
  '01-0014 - CODOGNO', '01-0017 - GENOVA', '01-0019 - SESTO SAN GIOVANNI (MILANO)',
  '01-0030 - FIRENZE', '01-0042 - BUSTO ARSIZIO', '01-0045 - PIACENZA',
  '01-0048 - TORRE BOLDONE (BERGAMO)', "01-0050 - PORTOFERRAIO (ISOLA D'ELBA)",
  "01-0060 - INVERIGO", "01-0063 - BARBERINO VAL D'ELSA (SIENA)", '01-0064 - BIANZONE (SONDRIO)',
  '01-0052 - LODI', '01-0018 - SAN GIORGIO BIGARELLO (MANTOVA)', '01-0035 - DUEVILLE',
  '01-0036 - OPPEANO (VERONA)', '01-0065 - TRIESTE', '01-0059 - RONCADE', '01-0066 - FERRARA',
  '01-0068 - TRENTO', '01-0021 - SPINETTA MARENGO (ALESSANDRIA)', '01-0022 - BEINETTE (MONDOVI)',
  '01-0023 - PIANEZZA (TORINO)', '01-0031 - AOSTA', '01-0058 - BIELLA', '01-0000 - PIA_new 01',
  '01-0000 - PIA_new 02', '01-0025 - MESSINA', '01-0038 - RAGUSA', '01-0061 - PALERMO',
  '01-0001 - SPOLTORE (PESCARA)', '01-0015 - ROMA', '01-0020 - CAMPOBASSO - PETRELLA TIFERNINA',
  '01-0049 - ROSETO DEGLI ABRUZZI', '01-0051 - TERAMO', '01-0067 - FROSINONE',
]

const categoryNames = [
  'ENTRATE · DEPOSITI', 'ENTRATE · POS', 'ENTRATE · BONIFICI', 'ENTRATE · COSTRUZIONE',
  'ENTRATE · FONDO BIBLICO', 'GIROCONTI · COSTRUZIONE', 'GIROCONTI · PIETÀ',
  'GIROCONTI · FONDO BIBLICO', 'SPESE · AFFITTO', 'SPESE · SICUREZZA',
  'SPESE · ENERGIA, GAS E ACQUA', 'SPESE · SPESE VARIE', 'SPESE · IMPOSTE E TASSE',
  'SPESE · RISTRUTTURAZIONI', 'ACQUISTI · RAGUSA', 'ACQUISTI · PALERMO',
]

const sectors: Entity[] = [
  ...['Nord', 'Centro', 'Sud', 'Isole'].map((name, i) => ({ id: `s${i + 1}`, name })),
  { id: 's-pieta', name: 'OPERA DELLA PIETÀ' }, // the fund that receives 30% of each sector's deposits and SumUp
]
const churches: Entity[] = churchNames.map((name, i) => ({
  id: `c${i + 1}`, name,
  sectorId: i === 0 ? '' : i < 36 ? (i < 15 ? 's3' : i < 31 ? 's1' : 's1') : i < 40 ? 's4' : i < 47 ? 's2' : 's3',
}))
// Churches added later; the startup migration adds them to saved data too.
const extraChurches: Entity[] = [{ id: 'c-malta', name: 'MALTA', sectorId: '' }]
churches.push(...extraChurches)
const defaultGroupKind = (name: string): GroupKind => {
  const n = name.trim().toUpperCase()
  return n.startsWith('ENTRATE') ? 'in' : n.startsWith('GIROCONTI') ? 'both' : 'out'
}
const groupKinds: GroupKind[] = ['in', 'out', 'both']
const groupKindLabel: Record<GroupKind, string> = { in: 'Entrate', out: 'Uscite', both: 'Entrambi' }

/** Splits "GRUPPO · voce" names into explicit groups. Categories without the separator stay ungrouped. */
function splitCategoryGroups(list: Entity[]) {
  const groups: Group[] = []
  const categories = list.map(c => {
    const at = c.name.indexOf(' · ')
    if (at < 0) return c
    const groupName = c.name.slice(0, at).trim()
    let group = groups.find(g => g.name.toUpperCase() === groupName.toUpperCase())
    if (!group) {
      group = { id: `g${groups.length + 1}`, name: groupName, kind: defaultGroupKind(groupName) }
      groups.push(group)
    }
    return { ...c, name: c.name.slice(at + 3).trim(), groupId: group.id }
  })
  return { groups, categories }
}

const { groups, categories } = splitCategoryGroups(categoryNames.map((name, i) => ({ id: `v${i + 1}`, name })))

/** Voce by its short name (e.g. "AFFITTO"), preferring the one in the given group. */
function findCategory(list: Entity[], groupsList: Group[], name: string, groupName?: string) {
  const matches = list.filter(c => normalizeWords(c.name) === normalizeWords(name))
  const group = groupName && groupsList.find(g => normalizeWords(g.name) === normalizeWords(groupName))
  return (group && matches.find(c => c.groupId === group.id)) || matches[0]
}

/** The rent table as supplier rules, linked to churches by name and to the voce SPESE · AFFITTO. */
function presetSuppliers(churchList: Entity[], categoryList: Entity[], groupsList: Group[]): Supplier[] {
  const rent = findCategory(categoryList, groupsList, 'AFFITTO', 'SPESE')
  return presetRentSuppliers.map(([church, name], i) => ({
    id: `sup-${i + 1}`, name,
    churchId: churchList.find(c => normalizeWords(c.name) === normalizeWords(church))?.id || '',
    categoryId: rent?.id || '', keywords: rentKeywords,
  }))
}

/** Default base of the 30% rule: deposits and SumUp (ENTRATE · DEPOSITI and ENTRATE · POS). */
function defaultPietaCategories(categoryList: Entity[], groupsList: Group[]) {
  return ['DEPOSITI', 'POS'].map(name => findCategory(categoryList, groupsList, name, 'ENTRATE')?.id).filter((id): id is string => Boolean(id))
}

const PIETA_FUND_NAME = 'OPERA DELLA PIETÀ'
const isFundName = (name: string) => /PIETA|OPERA/.test(normalizeWords(name))
const isAmmName = (name: string) => /^(AMM|ADM)\b/.test(normalizeWords(name))

/**
 * Voci in the 30% base. Matched by name as well as by id, so a voce deleted and created again, or a duplicate
 * with the same name (e.g. two "POS"), still counts. If a chosen voce no longer exists, DEPOSITI and POS are used.
 */
function pietaBaseCategories(data: Pick<DataState, 'categories' | 'pietaCategoryIds'>) {
  const chosen = data.pietaCategoryIds.map(id => data.categories.find(c => c.id === id))
  const names = new Set(chosen.filter((c): c is Entity => Boolean(c)).map(c => normalizeWords(c.name)))
  if (chosen.some(c => !c)) { names.add('DEPOSITI'); names.add('POS') }
  return data.categories.filter(c => names.has(normalizeWords(c.name))).map(c => c.id)
}

/** The 30% rule as the calculation needs it, resolving the automatic choices (fund by name, AMM/ADM excluded). */
function pietaRule(data: Pick<DataState, 'sectors' | 'categories' | 'pietaPercent' | 'pietaSectorId' | 'pietaExcludedSectorIds' | 'pietaCategoryIds'>): PietaRule {
  const sectorId = data.sectors.some(s => s.id === data.pietaSectorId) ? data.pietaSectorId : data.sectors.find(s => isFundName(s.name))?.id || ''
  const excludedSectorIds = (data.pietaExcludedSectorIds ?? data.sectors.filter(s => isAmmName(s.name)).map(s => s.id)).filter(id => id !== sectorId)
  return { percent: data.pietaPercent, sectorId, excludedSectorIds, categoryIds: pietaBaseCategories(data) }
}

/** ESA payments (electricity/gas bills) without a voce get SPESE · ENERGIA, GAS E ACQUA. */
function applyBillVoce(movements: Movement[], categoryList: Entity[], groupsList: Group[]) {
  const energia = findCategory(categoryList, groupsList, 'ENERGIA, GAS E ACQUA', 'SPESE')?.id
  if (!energia) return movements
  let changed = false
  const next = movements.map(m => {
    if (m.categoryId || !billInfo(m)) return m
    changed = true
    return { ...m, categoryId: energia }
  })
  return changed ? next : movements
}

/** [POS, DEPOSITI] voci of the ENTRATE group, for the automatic income voci. */
const incomeVociIds = (categoryList: Entity[], groupsList: Group[]): [string, string] => [
  findCategory(categoryList, groupsList, 'POS', 'ENTRATE')?.id || '',
  findCategory(categoryList, groupsList, 'DEPOSITI', 'ENTRATE')?.id || '',
]

const defaultFeeCategoryId = (categoryList: Entity[], groupsList: Group[]) =>
  findCategory(categoryList, groupsList, 'IMPOSTE E TASSE', 'SPESE')?.id || ''

const sampleDescriptions = [
  ['01.10.2026', 500, 'in', 'Versamento contanti su sportello automatico', 'Effettuato presso ATM 4192 · Mantova'],
  ['01.10.2026', 415, 'in', 'Versamento contanti su sportello automatico', 'Colletta settembre 2026'],
  ['01.10.2026', 65.61, 'out', 'Pagamento ADUE · Verisure Italy Srl', 'Mandato 071-2931286'],
  ['01.10.2026', 108.29, 'out', 'Pagamento ADUE · Verisure Italia Srl', 'Mandato 071-2834171'],
  ['01.10.2026', 0.9, 'out', 'Commissioni e spese ADUE', 'Verisure Italy Srl'],
  ['01.10.2026', 256.2, 'out', 'Pagamento bolletta CBILL', 'A.S.P. ITIS'],
  ['01.10.2026', 1.3, 'out', 'Commissione CBILL / PagoPA', 'A.S.P. ITIS'],
  ['01.10.2026', 3900, 'out', 'Bonifico istantaneo · ESA S.p.A.', 'Saldo fatture luce'],
] as const

const initialData: DataState = {
  churches, sectors, categories, groups,
  movements: sampleDescriptions.map((m, i) => ({
    id: `demo-${i}`, date: m[0], valueDate: m[0], amount: m[1], direction: m[2],
    description: m[3], detail: m[4], churchId: i === 0 ? 'c25' : '', categoryId: i === 0 ? 'v1' : '',
    importId: 'demo',
  })),
  imports: [{ id: 'demo', name: '1016 - 10.26.xlsx', month: 'Ottobre 2026', count: 8, createdAt: 'Oggi, 09:42' }],
  posTransactions: [],
  utilities: [],
  suppliers: presetSuppliers(churches, categories, groups),
  supplierFeeCategoryId: defaultFeeCategoryId(categories, groups),
  commissionsAllRows: true,
  incomeVoci: true,
  feeChurchId: churches.find(c => c.name === 'ADM')?.id || '',
  commissionsAdm: true,
  openingDate: defaultOpeningDate,
  pietaPercent: 30,
  pietaSectorId: '',
  pietaExcludedSectorIds: null,
  pietaCategoryIds: defaultPietaCategories(categories, groups),
  pietaFund: true,
}

const uid = () => `${Date.now()}-${Math.random().toString(36).slice(2)}`
const euro = new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' })
const cn = (...items: Array<string | false | undefined>) => items.filter(Boolean).join(' ')

function Icon({ name, size = 18 }: { name: string; size?: number }) {
  const paths: Record<string, ReactNode> = {
    grid: <><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></>,
    arrows: <><path d="M7 7h11l-3-3"/><path d="m18 7-3 3M17 17H6l3 3"/><path d="m6 17 3-3"/></>,
    church: <><path d="M3 21h18M5 21V10l7-5 7 5v11M9 21v-6h6v6M12 5V2M10 3h4"/></>,
    tags: <><path d="M20.6 13.6 11 4H4v7l9.6 9.6a2 2 0 0 0 2.8 0l4.2-4.2a2 2 0 0 0 0-2.8Z"/><circle cx="7.5" cy="7.5" r=".7" fill="currentColor"/></>,
    layers: <><path d="m12 2 9 5-9 5-9-5 9-5Z"/><path d="m3 12 9 5 9-5M3 17l9 5 9-5"/></>,
    upload: <><path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 15v5h16v-5"/></>,
    search: <><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></>,
    check: <path d="m5 12 4 4L19 6"/>,
    close: <><path d="m6 6 12 12M18 6 6 18"/></>,
    edit: <><path d="m4 20 4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z"/><path d="m14 7 3 3"/></>,
    trash: <><path d="M4 7h16M9 7V4h6v3M7 7l1 14h8l1-14M10 11v6M14 11v6"/></>,
    plus: <><path d="M12 5v14M5 12h14"/></>,
    file: <><path d="M6 2h8l4 4v16H6z"/><path d="M14 2v5h5M9 13h6M9 17h6"/></>,
    chevron: <path d="m9 18 6-6-6-6"/>,
    calendar: <><rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></>,
    chart: <><path d="M4 20V10M10 20V4M16 20v-7M21 20H3"/></>,
    wallet: <><path d="M4 7h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a1 1 0 0 1-1-1V7Z"/><path d="M4 7l11-3v3M16 13.5h.01"/></>,
    cloud: <path d="M7 18h10a4 4 0 0 0 .5-7.97A6 6 0 0 0 6 9.5 4.25 4.25 0 0 0 7 18Z"/>,
    clock: <><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></>,
    bolt: <path d="M13 3 5 13.5h6L10 21l8-10.5h-6L13 3Z"/>,
    moon: <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/>,
    sun: <><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4"/></>,
    checklist: <><path d="m4 6 1.5 1.5L8 5M4 12l1.5 1.5L8 11M4 18l1.5 1.5L8 17"/><path d="M12 6.5h8M12 12.5h8M12 18.5h8"/></>,
    people: <><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/></>,
    clip: <path d="m20 11.5-8.3 8.3a5 5 0 0 1-7.1-7.1l8.6-8.6a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.6a1.7 1.7 0 0 1-2.4-2.4l7.9-7.9"/>,
    external: <><path d="M14 4h6v6M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></>,
    receipt: <><path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Z"/><path d="M9 8h6M9 12h6M9 16h3"/></>,
  }
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{paths[name]}</svg>
}

const normalizeText = (s: string) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase()

/** Two bank rows are "the same" when all of these fields match. */
function movementKey(m: Movement) {
  return [m.date, m.valueDate, Number(m.amount).toFixed(2), m.direction, m.description, m.detail].map(normalizeText).join('|')
}

/**
 * Adds only rows not already stored. Identical rows inside the same file are legitimate
 * (e.g. two equal deposits on one day), so a key is added only beyond the copies already present.
 */
function mergeImported(existing: Movement[], incoming: Movement[]) {
  const stored = new Map<string, number>()
  for (const m of existing) stored.set(movementKey(m), (stored.get(movementKey(m)) || 0) + 1)
  const seen = new Map<string, number>()
  const added: Movement[] = []
  for (const m of incoming) {
    const key = movementKey(m)
    const n = (seen.get(key) || 0) + 1
    seen.set(key, n)
    if (n > (stored.get(key) || 0)) added.push(m)
  }
  return { added, skipped: incoming.length - added.length }
}

/**
 * Removes copies of the same row created by importing overlapping statements.
 * For each key, keeps as many copies as the largest count within a single import,
 * preferring the copies that are already categorized. List order is preserved.
 */
function dedupeMovements(movements: Movement[]) {
  const byKey = new Map<string, Movement[]>()
  for (const m of movements) byKey.set(movementKey(m), [...(byKey.get(movementKey(m)) || []), m])
  const drop = new Set<string>()
  const score = (m: Movement) => (m.churchId || isSplit(m) ? 1 : 0) + (m.categoryId ? 1 : 0) + (m.sigaStatus ? 1 : 0)
  for (const copies of byKey.values()) {
    if (copies.length < 2) continue
    const perImport = new Map<string, number>()
    for (const m of copies) perImport.set(m.importId, (perImport.get(m.importId) || 0) + 1)
    const keep = Math.max(...perImport.values())
    if (copies.length <= keep) continue
    const ranked = [...copies].sort((a, b) => score(b) - score(a))
    for (const m of ranked.slice(keep)) drop.add(m.id)
  }
  return drop.size ? movements.filter(m => !drop.has(m.id)) : movements
}

/** Card numbers are compared without spaces/dashes; masked digits (X) become "*". */
function normalizeCard(s: string) {
  const card = s.replace(/[\s-]/g, '').replace(/x/gi, '*')
  return /^[\d*]{8,}$/.test(card) ? card : ''
}

/** Reads every "carta n. 1234…" (also "carta n°", "carta nr", "carta:") in a movement's texts. */
const cardPattern = /carta\s*(?:n(?:r|°|o)?\.?|numero)?\s*[:.]?\s*([\dXx*][\dXx*\s-]{6,}[\dXx*])/gi

function extractCards(m: Movement) {
  const text = `${m.description} ${m.detail}`
  return [...text.matchAll(cardPattern)].map(match => normalizeCard(match[1])).filter(Boolean)
}

/** Wraps every "carta n. …" in the text in a <mark> so it stands out. */
function highlightCards(text: string): ReactNode {
  const parts: ReactNode[] = []
  let last = 0
  for (const match of text.matchAll(cardPattern)) {
    const at = match.index ?? 0
    if (!normalizeCard(match[1])) continue
    parts.push(text.slice(last, at), <mark key={at}>{match[0]}</mark>)
    last = at + match[0].length
  }
  parts.push(text.slice(last))
  return parts
}

/** Gives a church to movements that have none yet, when one of their cards belongs to a church. */
function applyCardRules(movements: Movement[], churches: Entity[]) {
  const owner = new Map<string, string>()
  for (const c of churches) for (const card of c.cards || []) owner.set(card, c.id)
  let assigned = 0
  const next = movements.map(m => {
    if (m.churchId || isSplit(m) || !owner.size) return m
    const churchId = extractCards(m).map(card => owner.get(card)).find(Boolean)
    if (!churchId) return m
    assigned++
    return { ...m, churchId }
  })
  return { movements: assigned ? next : movements, assigned }
}

const shortCard = (card: string) => `…${card.slice(-4)}`

/**
 * Brings saved data up to date: explicit groups (older data had them as name prefixes), churches added later,
 * POS transactions list, no duplicate rows, and POS links consistent on both sides.
 */
function migrate(data: DataState): DataState {
  const withGroups = Array.isArray(data.groups) ? data : { ...data, ...splitCategoryGroups(data.categories || []) }
  const names = new Set((withGroups.churches || []).map(c => normalizeText(c.name)))
  const churches = [...(withGroups.churches || []), ...extraChurches.filter(c => !names.has(normalizeText(c.name)))]
  const deduped = dedupeMovements(withGroups.movements || [])
  const hasSuppliers = Array.isArray(withGroups.suppliers)
  const loadedSuppliers = hasSuppliers ? withGroups.suppliers : presetSuppliers(churches, withGroups.categories, withGroups.groups)
  // Once: a "voce only if" made only of codes (e.g. Verisure "2931286") becomes the rule's contract condition.
  const suppliers = withGroups.supplierMatch ? loadedSuppliers
    : loadedSuppliers.map(s => !s.match && looksLikeContractCode(s.keywords) ? { ...s, match: s.keywords.trim(), keywords: '' } : s)
  const firstRun = !withGroups.commissionsAllRows
  const taxes = defaultFeeCategoryId(withGroups.categories, withGroups.groups)
  // Commissions now default to IMPOSTE E TASSE: the previous automatic default (SPESE VARIE) is switched once.
  const oldFee = hasSuppliers ? withGroups.supplierFeeCategoryId || '' : ''
  const supplierFeeCategoryId = firstRun ? taxes || oldFee : withGroups.supplierFeeCategoryId || ''
  const switched = firstRun && oldFee && taxes && oldFee !== taxes
    ? deduped.map(m => m.direction === 'out' && isFeeRow(m) && m.categoryId === oldFee ? { ...m, categoryId: taxes } : m)
    : deduped
  // Commissions now always go to ADM: once, those without a church or with the church set automatically
  // from the supplier move to ADM; a different church chosen by hand stays.
  const firstAdm = !withGroups.commissionsAdm
  const adm = churches.find(c => normalizeWords(c.name) === 'ADM')?.id || ''
  const feeChurchId = firstAdm ? adm : withGroups.feeChurchId || ''
  const toAdm = firstAdm && adm
    ? switched.map(m => m.direction === 'out' && isFeeRow(m) && (!m.churchId || m.churchId === matchSupplier(m, suppliers)?.churchId)
      ? { ...m, churchId: adm } : m)
    : switched
  // First time the rent table / commission rules are loaded: also fill the movements already saved (empty fields only).
  const ruled = hasSuppliers && !firstRun && !firstAdm ? deduped
    : applySupplierRules(toAdm, suppliers, supplierFeeCategoryId, feeChurchId).movements
  // Once: SumUp payouts and cash deposits already imported without a voce get POS / DEPOSITI.
  const withIncome = withGroups.incomeVoci ? ruled : applyIncomeVoci(ruled, ...incomeVociIds(withGroups.categories, withGroups.groups)).movements
  // Once: churches the old logic gave to payments without the rule's contract code are taken back.
  const movements = withGroups.supplierMatch ? withIncome : undoUnmatchedChurches(withIncome, suppliers).movements
  return pinPietaSectors({
    ...withGroups, churches, movements, suppliers, supplierFeeCategoryId, commissionsAllRows: true,
    feeChurchId, commissionsAdm: true, incomeVoci: true, supplierMatch: true,
    openingDate: withGroups.openingDate || defaultOpeningDate,
    pietaPercent: typeof withGroups.pietaPercent === 'number' ? withGroups.pietaPercent : 30,
    // Once: the fund becomes a sector of its own and the base becomes deposits + SumUp.
    ...(withGroups.pietaFund ? {
      pietaSectorId: withGroups.pietaSectorId || '',
      pietaExcludedSectorIds: withGroups.pietaExcludedSectorIds ?? null,
      pietaCategoryIds: Array.isArray(withGroups.pietaCategoryIds) ? withGroups.pietaCategoryIds : defaultPietaCategories(withGroups.categories, withGroups.groups),
    } : {
      sectors: (withGroups.sectors || []).some(s => isFundName(s.name))
        ? withGroups.sectors : [...(withGroups.sectors || []), { id: 's-pieta', name: PIETA_FUND_NAME }],
      pietaSectorId: '',
      pietaExcludedSectorIds: null,
      pietaCategoryIds: defaultPietaCategories(withGroups.categories, withGroups.groups),
    }),
    pietaFund: true,
    posTransactions: repairPosLinks(movements, withGroups.posTransactions || []),
    utilities: withGroups.utilities || [],
    attachments: withGroups.attachments || [],
  })
}

/**
 * Remembers the fund and the excluded sectors by id (found by name the first time), so sectors can be renamed
 * freely — e.g. the fund renamed to "AMM" keeps receiving the 30%.
 */
function pinPietaSectors(data: DataState): DataState {
  const rule = pietaRule(data)
  const pietaSectorId = rule.sectorId
  const pietaExcludedSectorIds = (data.pietaExcludedSectorIds ?? rule.excludedSectorIds).filter(id => id !== pietaSectorId && data.sectors.some(s => s.id === id))
  if (pietaSectorId === data.pietaSectorId && JSON.stringify(pietaExcludedSectorIds) === JSON.stringify(data.pietaExcludedSectorIds)) return data
  return { ...data, pietaSectorId, pietaExcludedSectorIds }
}

/** More than 2 decimals means the amount was misread by an older version (e.g. "1,768.77" read as 1,76877). */
const looksMisread = (amount: number) => Math.abs(amount * 100 - Math.round(amount * 100)) > 1e-6

const storeLocally = (value: DataState) => {
  try { localStorage.setItem('amministra-data', JSON.stringify(value)) } catch { /* storage full: data stays in memory and on Drive */ }
}

/**
 * App data, kept in this browser. `setData` marks a local change (to be sent to Drive);
 * `applyRemote` puts in data that came from Drive without marking it as a local change.
 */
function useStoredData() {
  const [data, setDataRaw] = useState<DataState>(() => {
    try { return migrate(JSON.parse(localStorage.getItem('amministra-data') || '')) } catch { return initialData }
  })
  const dirtyRef = useRef(false)
  const setData = (next: DataState | ((d: DataState) => DataState)) => {
    setDataRaw(prev => {
      const value = typeof next === 'function' ? next(prev) : next
      storeLocally(value)
      dirtyRef.current = true
      return value
    })
  }
  const applyRemote = useCallback((value: DataState) => {
    storeLocally(value)
    setDataRaw(value)
  }, [])
  return [data, setData, applyRemote, dirtyRef] as const
}

/** The screens, in menu order. "Accessi" is listed separately: only administrators see it. */
const PAGES = [
  { id: 'movements', label: 'Movimenti', icon: 'arrows' },
  { id: 'siga', label: 'Registrazione SIGA', icon: 'checklist' },
  { id: 'balances', label: 'Saldi', icon: 'wallet' },
  { id: 'report', label: 'Report', icon: 'chart' },
  { id: 'churches', label: 'Chiese', icon: 'church' },
  { id: 'categories', label: 'Voci contabili', icon: 'tags' },
  { id: 'suppliers', label: 'Fornitori', icon: 'receipt' },
  { id: 'utilities', label: 'Utenze', icon: 'bolt' },
  { id: 'sectors', label: 'Settori', icon: 'layers' },
  { id: 'history', label: 'Storico', icon: 'clock' },
] as const
const ACCESS_PAGE = { id: 'access', label: 'Accessi', icon: 'people' } as const
type PageId = (typeof PAGES)[number]['id'] | 'access'
/** Side menu sections: one is open at a time, so the menu stays short and readable on low screens. */
const NAV_SECTIONS: Array<{ title: string; icon: string; pages: PageId[] }> = [
  { title: 'Operazioni', icon: 'arrows', pages: ['movements', 'siga'] },
  { title: 'Analisi', icon: 'chart', pages: ['balances', 'report'] },
  { title: 'Anagrafiche', icon: 'church', pages: ['churches', 'sectors', 'categories', 'suppliers', 'utilities'] },
  { title: 'Controllo', icon: 'clock', pages: ['history', 'access'] },
]
const sectionOf = (page?: PageId) => NAV_SECTIONS.find(s => page && s.pages.includes(page))?.title || ''

function App() {
  const [data, setData, applyRemote, dirtyRef] = useStoredData()
  const [chosenPage, setPage] = useState<PageId>('movements')
  const [editingUtility, setEditingUtility] = useState<{ utility?: Utility; code?: string } | null>(null)
  const [openingOpen, setOpeningOpen] = useState(false)
  const [pietaOpen, setPietaOpen] = useState(false)
  const [editingSupplier, setEditingSupplier] = useState<{ supplier?: Supplier } | null>(null)
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [direction, setDirection] = useState('all')
  const [voce, setVoce] = useState('all')
  const [restrictCategories, setRestrictCategories] = useState(() => localStorage.getItem('amministra-restrict-categories') !== 'false')
  const [importOpen, setImportOpen] = useState(false)
  const [editing, setEditing] = useState<{ type: 'churches' | 'categories' | 'sectors'; entity?: Entity; groupId?: string } | null>(null)
  const [editingGroup, setEditingGroup] = useState<{ group?: Group } | null>(null)
  const [toast, setToast] = useState('')
  const [cardSuggestion, setCardSuggestion] = useState<{ cards: string[]; churchId: string; pending: number } | null>(null)
  const [declinedCards, setDeclinedCards] = useState<Set<string>>(() => new Set())
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [adjusting, setAdjusting] = useState<string | null>(null)
  const lookup = useMemo<Lookup>(() => ({
    categories: data.categories, groups: data.groups, churches: data.churches,
    txById: new Map(data.posTransactions.map(tx => [tx.id, tx])),
  }), [data.categories, data.groups, data.churches, data.posTransactions])
  const toggleExpanded = (id: string) => setExpanded(prev => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  })

  const notify = useCallback((message: string) => {
    setToast(message)
    window.setTimeout(() => setToast(''), 2600)
  }, [])

  const drive = useDriveSync({ data, applyRemote, dirtyRef, normalize: migrate, notify })
  const [driveOpen, setDriveOpen] = useState(false)
  const appInstall = useInstall()
  const [theme, setTheme] = useState(savedTheme)
  useEffect(() => applyTheme(theme), [theme])
  const themeAction = theme === 'dark' ? 'Passa al tema chiaro' : 'Passa al tema scuro'
  const files = useAttachments({
    dataFileId: drive.fileId, connected: drive.connected, mode: drive.mode, user: drive.user,
    folderId: data.driveFolderId || '',
    onFolderId: id => setData(d => d.driveFolderId === id ? d : { ...d, driveFolderId: id }),
    folders: data.driveFolders || {},
    onFolder: (path, id) => setData(d => d.driveFolders?.[path] === id ? d : { ...d, driveFolders: { ...d.driveFolders, [path]: id } }),
  })
  const [attachContext, setAttachContext] = useState<AttachContext | null>(null)
  const addAttachment = (attachment: Attachment) => setData(d => ({ ...d, attachments: [...(d.attachments || []), attachment] }))
  const dropAttachment = (id: string) => setData(d => ({ ...d, attachments: (d.attachments || []).filter(a => a.id !== id) }))
  const fileError = (e: unknown) => e instanceof Error ? e.message : 'Salvataggio su Drive non riuscito'

  const uploadAttachments = async (context: AttachContext, chosen: File[]) => {
    let saved = 0
    for (const file of chosen) {
      try {
        addAttachment(await files.upload({ file, target: context.target, targetId: context.targetId, label: context.label, folderKey: context.folderKey }))
        saved++
      } catch (e) { notify(fileError(e)); break }
    }
    if (saved) notify(saved === 1 ? 'Allegato salvato su Google Drive' : `${saved} allegati salvati su Google Drive`)
  }

  /** Off the app's list; on Drive it goes to the trash, or to "Rimossi" when someone else uploaded it. */
  const removeAttachment = async (attachment: Attachment, quiet = false) => {
    dropAttachment(attachment.id)
    const gone = await files.discard(attachment).catch(() => false)
    if (!quiet) notify(gone ? 'Allegato rimosso' : 'Allegato tolto dall\'app: il file resta nella cartella su Drive')
  }

  const replaceAttachment = async (context: AttachContext, old: Attachment, file: File) => {
    try {
      addAttachment(await files.upload({ file, target: context.target, targetId: context.targetId, label: context.label, folderKey: context.folderKey }))
    } catch (e) { notify(fileError(e)); return }
    await removeAttachment(old, true)
    notify('Allegato sostituito')
  }

  /** Keeps the original of every imported file on Drive (Importati/AAAA-MM), when Drive is connected. */
  const archiveImport = (file: File, importId: string, date?: string) => {
    if (!files.available) return
    files.upload({ file, target: 'import', targetId: importId, label: 'importazione', folderKey: date || '' })
      .then(attachment => {
        addAttachment(attachment)
        notify(`“${file.name}” salvato su Google Drive${attachment.folder.length ? ` in ${attachment.folder.join('/')}` : ' (cartella principale)'}`)
      })
      .catch(e => notify(`File importato, ma non salvato su Drive: ${fileError(e)}`))
  }
  // Back from Google's sign-in page: reopen the Drive window at "create / open file".
  useEffect(() => { if (drive.afterLogin) setDriveOpen(true) }, [drive.afterLogin])

  const setSigaStatus = (ids: string[], sigaStatus: SigaStatus) => {
    const chosen = new Set(ids)
    // "Non fatto" is the absence of a status, as in movements never marked.
    setData(d => ({ ...d, movements: d.movements.map(m => chosen.has(m.id) && sigaStatusOf(m) !== sigaStatus
      ? { ...m, sigaStatus: sigaStatus === 'todo' ? undefined : sigaStatus } : m) }))
    if (ids.length > 1) notify(`${ids.length} movimenti segnati “${sigaLabel[sigaStatus]}”`)
  }

  const updateMovement = (id: string, patch: Partial<Movement>) =>
    setData(d => ({ ...d, movements: d.movements.map(m => m.id === id ? { ...m, ...patch } : m) }))

  /** Manual church choice; if the movement has a card no church knows yet, offer to remember it. */
  const chooseChurch = (movement: Movement, churchId: string) => {
    updateMovement(movement.id, { churchId })
    if (!churchId) return
    const known = new Set(data.churches.flatMap(c => c.cards || []))
    const cards = [...new Set(extractCards(movement))]
      .filter(card => !known.has(card) && !declinedCards.has(`${card}|${churchId}`))
    if (!cards.length) return
    const pending = data.movements.filter(m => m.id !== movement.id && !m.churchId
      && extractCards(m).some(card => cards.includes(card))).length
    setCardSuggestion({ cards, churchId, pending })
  }

  const learnCards = () => {
    if (!cardSuggestion) return
    const { cards, churchId } = cardSuggestion
    const churches = data.churches.map(c => c.id === churchId ? { ...c, cards: [...new Set([...(c.cards || []), ...cards])] } : c)
    // Apply only the cards just learned, so the count reflects this choice.
    const { movements, assigned } = applyCardRules(data.movements, [{ id: churchId, name: '', cards }])
    setData(d => ({ ...d, churches, movements }))
    setCardSuggestion(null)
    const church = churches.find(c => c.id === churchId)
    notify(`Carta ${cards.map(shortCard).join(', ')} associata a ${church?.name}${assigned ? ` · ${assigned} movimenti aggiornati` : ''}`)
  }

  const declineCards = () => {
    if (!cardSuggestion) return
    const { cards, churchId } = cardSuggestion
    setDeclinedCards(prev => new Set([...prev, ...cards.map(card => `${card}|${churchId}`)]))
    setCardSuggestion(null)
  }

  // The page shows a month (default: the latest with movements), a week, a custom range or everything.
  const period = usePeriod(data.movements, true)
  const { from: periodFrom, to: periodTo } = period.range
  const periodAll = period.value.kind === 'all'
  // Oldest day first (ascending), whatever order the statements were imported in.
  // The sort is stable: movements of the same day keep the order of their file.
  const periodMovements = useMemo(() => (periodAll ? data.movements : data.movements.filter(m => {
    const day = bankDateISO(m.date)
    return day >= periodFrom && day <= periodTo
  })).map(m => ({ m, day: bankDateISO(m.date) })).sort((a, b) => a.day.localeCompare(b.day)).map(x => x.m),
  [data.movements, periodAll, periodFrom, periodTo])
  // Account balance at the start and end of the period, from the imported statements' "Saldo iniziale".
  const statements = useMemo(() => data.imports.filter(i => i.id !== 'demo' && isAnchor(i)) as BalanceAnchor[], [data.imports])
  const flows = useMemo(() => data.movements.filter(m => m.importId !== 'demo')
    .map(m => ({ date: bankDateISO(m.date), amount: m.amount, direction: m.direction })).filter(f => f.date), [data.movements])
  const balances = useMemo(() => period.valid ? periodBalances(periodFrom, periodTo, statements, flows) : null,
    [period.valid, periodFrom, periodTo, statements, flows])

  const filtered = useMemo(() => periodMovements.filter(m => {
    const categorized = isMovementComplete(m, lookup, restrictCategories)
    return matchesSearch(m, search)
      && (direction === 'all' || m.direction === direction)
      && (status === 'all' || (status === 'done' ? categorized : !categorized))
      && (voce === 'all' || m.categoryId === voce)
  }), [periodMovements, lookup, direction, restrictCategories, search, status, voce])

  const done = periodMovements.filter(m => isMovementComplete(m, lookup, restrictCategories)).length

  const importPos = (incoming: PosTransaction[]) => {
    const merged = mergePosTransactions(data.posTransactions, incoming)
    const result = matchPosMovements(data.movements, merged.transactions)
    setData(d => ({ ...d, movements: result.movements, posTransactions: result.transactions }))
    setImportOpen(false)
    notify([
      `${merged.added} transazioni POS importate`,
      merged.skipped && `${merged.skipped} già presenti`,
      result.matched && `${result.matched} accrediti ripartiti`,
      result.mismatched && `${result.mismatched} con totale diverso`,
    ].filter(Boolean).join(' · '))
  }

  /** ESA bill file (electricity or gas): bills are stored, shown under their meter's church and matched to payments. */
  const importBills = (incoming: PosTransaction[], fileName: string) => {
    const merged = mergePosTransactions(data.posTransactions, incoming)
    const labelled = labelBills(merged.transactions, data.utilities, data.churches)
    const result = matchBillMovements(data.movements, labelled)
    const movements = applyBillVoce(result.movements, data.categories, data.groups)
    setData(d => ({ ...d, movements, posTransactions: result.transactions }))
    setImportOpen(false)
    const kind = incoming[0]?.kind === 'gas' ? 'gas' : 'luce'
    const unknown = new Set(incoming.filter(b => !data.utilities.some(u => normalizeWords(u.code) === normalizeWords(b.code || ''))).map(b => b.code)).size
    notify([
      `${merged.added} fatture ${kind} importate${fileName ? ` da “${fileName}”` : ''}`,
      merged.skipped && `${merged.skipped} già presenti`,
      result.matched && `${result.matched} pagamenti ESA ripartiti`,
      result.mismatched && `${result.mismatched} con totale diverso`,
      unknown && `${unknown} codici utenza da assegnare (pagina Utenze)`,
    ].filter(Boolean).join(' · '))
  }

  /** "Codici utenze" table: meter code → church (by name). */
  const importUtilities = (rows: UtilityRow[]) => {
    let unknownChurch = 0
    const byCode = new Map(data.utilities.map(u => [normalizeWords(u.code), u]))
    for (const row of rows) {
      const church = data.churches.find(c => normalizeWords(c.name) === normalizeWords(row.church))
      if (!church && row.church) unknownChurch++
      const old = byCode.get(normalizeWords(row.code))
      byCode.set(normalizeWords(row.code), { id: old?.id || `ut-${row.code}`, code: row.code, name: row.name || old?.name || '', churchId: church?.id || old?.churchId || '' })
    }
    saveUtilities([...byCode.values()], `${rows.length} codici utenza importati${unknownChurch ? ` · ${unknownChurch} con chiesa non trovata` : ''}`)
    setImportOpen(false)
  }

  const saveUtilities = (utilities: Utility[], message: string) => {
    const labelled = labelBills(data.posTransactions, utilities, data.churches)
    const result = matchBillMovements(data.movements, labelled)
    setData(d => ({ ...d, utilities, posTransactions: result.transactions, movements: applyBillVoce(result.movements, d.categories, d.groups) }))
    notify(message)
  }

  /** Saves the POS side of a credit chosen by hand; the bank movement itself is not touched. */
  const savePosAdjust = (movementId: string, txIds: string[], adjustments: PosAdjustment[]) => {
    setData(d => {
      const movements = d.movements.map(m => m.id === movementId
        ? { ...m, posTxIds: txIds, posAdjustments: adjustments, posManual: true, churchId: txIds.length || adjustments.length ? '' : m.churchId }
        : m)
      return { ...d, movements, posTransactions: repairPosLinks(movements, d.posTransactions) }
    })
    setAdjusting(null)
    notify(txIds.length || adjustments.length ? 'Ripartizione salvata' : 'Abbinamento annullato')
  }

  /** Saves supplier rules and the commission voce/church, then fills existing movements that are still empty. */
  const saveSuppliers = (suppliers: Supplier[], feeCategoryId: string, feeChurchId: string, message: string) => {
    // A contract condition may have just been added: payments without that code lose the church given automatically.
    const undo = undoUnmatchedChurches(data.movements, suppliers)
    const { movements, filled } = applySupplierRules(undo.movements, suppliers, feeCategoryId, feeChurchId)
    setData(d => ({ ...d, suppliers, supplierFeeCategoryId: feeCategoryId, feeChurchId, movements }))
    notify([message, filled && `${filled} movimenti compilati`, undo.undone && `${undo.undone} senza il codice tornati senza chiesa`].filter(Boolean).join(' · '))
  }

  const saveSupplier = (supplier: Supplier) => {
    const exists = data.suppliers.some(s => s.id === supplier.id)
    saveSuppliers(exists ? data.suppliers.map(s => s.id === supplier.id ? supplier : s) : [...data.suppliers, supplier],
      data.supplierFeeCategoryId, data.feeChurchId, exists ? 'Fornitore aggiornato' : 'Fornitore aggiunto')
    setEditingSupplier(null)
  }

  const deleteSupplier = (supplier: Supplier) => {
    if (!window.confirm(`Eliminare il fornitore “${supplier.name}”? I movimenti già compilati restano come sono.`)) return
    setData(d => ({ ...d, suppliers: d.suppliers.filter(s => s.id !== supplier.id) }))
    notify('Fornitore eliminato')
  }

  const setPosPartChurch =(movement: Movement, partKey: string, churchId: string) => {
    if (partKey.startsWith('c:')) {
      const comune = partKey.slice(2)
      updateMovement(movement.id, { posChurchOverrides: { ...movement.posChurchOverrides, [comune]: churchId } })
    } else {
      const id = partKey.slice(2)
      updateMovement(movement.id, { posAdjustments: (movement.posAdjustments || []).map(a => a.id === id ? { ...a, churchId } : a) })
    }
  }
  const attachmentCounts = useMemo(() => {
    const count = new Map<string, number>()
    for (const a of data.attachments || []) count.set(`${a.target}:${a.targetId}`, (count.get(`${a.target}:${a.targetId}`) || 0) + 1)
    return count
  }, [data.attachments])
  const churchOf = (id: string) => data.churches.find(c => c.id === id)?.name || ''
  /** File name parts for a movement's attachment: its church and voce (when set), else the bank description. */
  const movementFileLabel = (m: Movement) => {
    const parts = [isSplit(m) ? '' : churchOf(m.churchId), m.categoryId ? categoryLabel(data, m.categoryId) : ''].filter(Boolean)
    return parts.length ? parts : [m.description]
  }
  const openMovementFiles = (m: Movement) => setAttachContext({
    target: 'movement', targetId: m.id, title: 'Allegati del movimento',
    subtitle: `${m.date} · ${m.description} · ${m.direction === 'in' ? '+' : '−'} ${euro.format(m.amount)}`,
    label: movementFileLabel(m), folderKey: bankDateISO(m.date) || m.date,
  })
  const attachmentCount = (movementId: string) => attachmentCounts.get(`movement:${movementId}`) || 0
  const incoming = periodMovements.filter(m => m.direction === 'in').reduce((s, m) => s + m.amount, 0)
  const outgoing = periodMovements.filter(m => m.direction === 'out').reduce((s, m) => s + m.amount, 0)

  const saveEntity = (name: string, linkId?: string, cards: string[] = []) => {
    if (!editing || !name.trim()) return
    const key = editing.type
    const id = editing.entity?.id || uid()
    const patch = {
      name: name.trim(),
      ...(key === 'churches' ? { sectorId: linkId, cards } : key === 'categories' ? { groupId: linkId } : {}),
    }
    const list = data[key]
    let next = editing.entity
      ? list.map(x => x.id === id ? { ...x, ...patch } : x)
      : [...list, { id, ...patch }]
    let extra = ''
    if (key === 'churches') {
      // One card = one church: a card typed here is taken away from any other church.
      const moved = next.filter(c => c.id !== id && c.cards?.some(card => cards.includes(card)))
      next = next.map(c => c.id !== id && c.cards ? { ...c, cards: c.cards.filter(card => !cards.includes(card)) } : c)
      const { movements, assigned } = applyCardRules(data.movements, next)
      setData(d => ({ ...d, churches: next, movements }))
      if (moved.length) extra += ` · carta tolta da ${moved.map(c => c.name).join(', ')}`
      if (assigned) extra += ` · ${assigned} movimenti assegnati da carta`
    } else {
      setData(d => ({ ...d, [key]: next }))
    }
    setEditing(null)
    notify((editing.entity ? 'Modifica salvata' : 'Nuovo elemento aggiunto') + extra)
  }

  const saveGroup = (name: string, kind: GroupKind) => {
    if (!editingGroup || !name.trim()) return
    const existing = editingGroup.group
    setData(d => ({
      ...d,
      groups: existing
        ? d.groups.map(g => g.id === existing.id ? { ...g, name: name.trim(), kind } : g)
        : [...d.groups, { id: uid(), name: name.trim(), kind }],
    }))
    setEditingGroup(null)
    notify(existing ? 'Gruppo aggiornato' : 'Nuovo gruppo aggiunto')
  }

  const setGroupKind = (id: string, kind: GroupKind) =>
    setData(d => ({ ...d, groups: d.groups.map(g => g.id === id ? { ...g, kind } : g) }))

  const deleteGroup = (group: Group) => {
    if (!window.confirm(`Eliminare il gruppo “${group.name}”? Le sue voci resteranno, senza gruppo.`)) return
    setData(d => ({
      ...d,
      groups: d.groups.filter(g => g.id !== group.id),
      categories: d.categories.map(c => c.groupId === group.id ? { ...c, groupId: '' } : c),
    }))
    notify('Gruppo eliminato')
  }

  const deleteEntity = (type: 'churches' | 'categories' | 'sectors', entity: Entity) => {
    if (!window.confirm(`Eliminare “${entity.name}”?`)) return
    setData(d => ({
      ...d,
      [type]: d[type].filter(x => x.id !== entity.id),
      churches: type === 'sectors' ? d.churches.map(c => c.sectorId === entity.id ? { ...c, sectorId: '' } : c) : d.churches,
      movements: d.movements.map(m => ({
        ...m,
        churchId: type === 'churches' && m.churchId === entity.id ? '' : m.churchId,
        categoryId: type === 'categories' && m.categoryId === entity.id ? '' : m.categoryId,
      })),
    }))
    notify('Elemento eliminato')
  }

  const access = accessFor(data.people, drive.email)
  const nav = [...PAGES, ACCESS_PAGE].filter(item => access.can(item.id))
  // A screen that is not allowed is never shown: fall back to the first allowed one.
  const page = nav.some(item => item.id === chosenPage) ? chosenPage : nav[0]?.id
  const [openSection, setOpenSection] = useState(() => sectionOf(page))
  // Going to a screen opens its section.
  useEffect(() => { setOpenSection(sectionOf(page)) }, [page])

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><Icon name="grid" size={17}/></div><span>Amministra</span></div>
      <nav>
        {NAV_SECTIONS.map(section => {
          const items = section.pages.flatMap(id => nav.filter(item => item.id === id))
          const open = openSection === section.title
          const current = items.some(item => item.id === page)
          return items.length > 0 && <div key={section.title} className={cn('nav-section', open && 'open')}>
            <button type="button" className={cn('nav-title', current && 'current')} aria-expanded={open} onClick={() => setOpenSection(open ? '' : section.title)}>
              <Icon name={section.icon}/><span>{section.title}</span><i><Icon name="chevron" size={14}/></i>
            </button>
            {items.map(item => <button key={item.id} title={item.label} onClick={() => setPage(item.id)}
              className={cn('nav-item', page === item.id && 'active')}>
              <Icon name={item.icon}/><span>{item.label}</span>
              {item.id === 'movements' && <b>{data.movements.length}</b>}
            </button>)}
          </div>
        })}
      </nav>
      <button type="button" className={cn('sidebar-bottom drive-status', drive.status)} onClick={() => setDriveOpen(true)}>
        <div className="storage"><Icon name={drive.connected ? 'cloud' : 'check'} size={14}/><span>{driveStatusTitle(drive.status, drive.connected)}</span></div>
        <p>{driveStatusText(drive.status, drive.connected, drive.lastSync, drive.error)}</p>
      </button>
    </aside>

    <PhoneNav sections={NAV_SECTIONS.map(section => ({ ...section, items: section.pages.flatMap(id => nav.filter(item => item.id === id)) })).filter(section => section.items.length > 0)}
      page={page} onPage={id => { setPage(id); window.scrollTo(0, 0) }}/>

    <main>
      <header className="topbar">
        <div className="mobile-brand"><div className="brand-mark"><Icon name="grid" size={16}/></div>Amministra</div>
        {(page === 'movements' || page === 'siga') && <div className="period">
          <span>Periodo</span>
          <PeriodPicker period={period} statements={statements} compact/>
        </div>}
        <button className={cn('drive-top', drive.status)} title={driveStatusTitle(drive.status, drive.connected)} onClick={() => setDriveOpen(true)}><Icon name="cloud" size={17}/></button>
        <button type="button" className="theme-toggle" title={themeAction} aria-label={themeAction} onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}><Icon name={theme === 'dark' ? 'sun' : 'moon'} size={17}/></button>
        {access.can('movements') && <button className="primary" onClick={() => setImportOpen(true)}><Icon name="upload" size={17}/> Importa estratto</button>}
      </header>

      {!page ? <NoAccess email={drive.email} onConnect={() => setDriveOpen(true)}/>
      : page === 'siga' ? <SigaPage movements={periodMovements} data={data} lookup={lookup} onStatus={setSigaStatus} attachmentCount={attachmentCount} onAttach={openMovementFiles}/>
      : page === 'access' ? <AccessPage people={data.people || []} email={drive.email} userName={drive.user} connected={drive.connected}
        onChange={(people, message) => { setData(d => ({ ...d, people })); notify(message) }} onConnect={() => setDriveOpen(true)}/>
      : page === 'movements' ? <>
        <section className="page-heading">
          <div><p className="eyebrow">RICONCILIAZIONE MENSILE</p><h1>Movimenti bancari</h1><p>Assegna una chiesa e una voce contabile a ogni movimento.</p></div>
          <div className="progress-card">
            <div><strong>{done} di {periodMovements.length}</strong><span>categorizzati</span></div>
            <div className="progress-track"><i style={{ width: `${periodMovements.length ? done / periodMovements.length * 100 : 0}%` }}/></div>
          </div>
        </section>

        <section className="stats">
          <Stat label="Saldo iniziale" value={balances ? euro.format(balances.opening) : '—'} tone="neutral" {...balanceNote(balances, 'opening', periodFrom)}/>
          <Stat label="Entrate" value={euro.format(incoming)} note={`${periodMovements.filter(m => m.direction === 'in').length} operazioni`} tone="green"/>
          <Stat label="Uscite" value={euro.format(outgoing)} note={`${periodMovements.filter(m => m.direction === 'out').length} operazioni`} tone="red"/>
          <Stat label="Saldo finale" value={balances ? euro.format(balances.closing) : '—'} tone="blue" {...balanceNote(balances, 'closing', periodTo, incoming - outgoing)}/>
          <Stat label="Movimenti" value={String(periodMovements.length)} note={`${periodMovements.length - done} da completare`} tone="neutral"/>
        </section>

        <section className="table-card">
          <div className="toolbar">
            <div className="search"><Icon name="search" size={17}/><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Cerca descrizione o importo..."/></div>
            <div className="filters">
              <label className="category-rule" title="Disattiva per scegliere qualsiasi voce">
                <input type="checkbox" checked={restrictCategories} onChange={e => {
                  setRestrictCategories(e.target.checked)
                  localStorage.setItem('amministra-restrict-categories', String(e.target.checked))
                }}/>
                <span>Voci suggerite</span>
              </label>
              <VoceFilter data={data} value={voce} onChange={setVoce}/>
              <select value={direction} onChange={e => setDirection(e.target.value)}><option value="all">Tutti i tipi</option><option value="in">Entrate</option><option value="out">Uscite</option></select>
              <select value={status} onChange={e => setStatus(e.target.value)}><option value="all">Tutti gli stati</option><option value="todo">Da categorizzare</option><option value="done">Completati</option></select>
            </div>
          </div>
          <div className="table-wrap">
            <table className="movements-table">
              <colgroup><col className="col-date"/><col/><col className="col-amount"/><col className="col-church"/><col className="col-voce"/><col className="col-status"/></colgroup>
              <thead><tr><th>Data</th><th>Descrizione</th><th>Importo</th><th>Chiesa</th><th>Voce contabile</th><th>Stato</th></tr></thead>
              <tbody>{filtered.map(m => {
                const complete = isMovementComplete(m, lookup, restrictCategories)
                const split = isSplit(m) ? posSplit(m, lookup.txById, data.churches) : null
                const missingChurches = split ? split.parts.filter(p => !p.churchId).length : 0
                const bill = billInfo(m) // ESA electricity/gas payment, split over its bills
                const canAdjustPos = isPosMovement(m) || Boolean(bill) || Boolean(split)
                const splitName = bill ? 'Ripartizione fatture' : 'Ripartizione POS'
                const misread = looksMisread(m.amount)
                const supplier = expanded.has(m.id) ? matchSupplier(m, data.suppliers) : undefined
                const fits = (c: Entity) => !restrictCategories || isCategoryEligible(c, data.groups, m.direction)
                const selectedCategory = data.categories.find(c => c.id === m.categoryId)
                const categoryIsEligible = selectedCategory && fits(selectedCategory)
                const ungrouped = data.categories.filter(c => fits(c) && !data.groups.some(g => g.id === c.groupId))
                const open = expanded.has(m.id)
                const cards = [...new Set(extractCards(m))]
                const source = data.imports.find(i => i.id === m.importId)
                return <Fragment key={m.id}><tr className={cn(open && 'is-open', categoryIsEligible && voceTone(data, m))}>
                  <td className="date-cell">{m.date}</td>
                  <td><button type="button" className="description" aria-expanded={open} onClick={() => toggleExpanded(m.id)}
                    title={[m.description, m.detail].filter(Boolean).join('\n')}>
                    <span className="description-text"><strong>{m.description}{attachmentCount(m.id) > 0 && <span className="clip-badge" title="Allegati su Google Drive"><Icon name="clip" size={12}/>{attachmentCount(m.id)}</span>}</strong><span>{m.detail}</span></span>
                    <span className="description-chevron"><Icon name="chevron" size={14}/></span>
                  </button></td>
                  <td className={cn('amount', m.direction === 'in' ? 'positive' : 'negative')}>{m.direction === 'in' ? '+' : '−'} {euro.format(m.amount)}
                    {misread && <span className="amount-warning" title="Importo letto male da una versione precedente: elimina la riga e reimporta l'estratto">Importo da verificare</span>}</td>
                  <td>{split
                    ? <button type="button" className={cn('split-button', (missingChurches > 0 || split.difference !== 0) && 'warn')} onClick={() => setExpanded(prev => new Set(prev).add(m.id))}>
                        <strong>{(() => {
                          const churchParts = split.parts.filter(p => !p.adjustment).length
                          const adjustmentParts = split.parts.length - churchParts
                          return [churchParts && `${churchParts} ${churchParts === 1 ? 'chiesa' : 'chiese'}`,
                            adjustmentParts && `${adjustmentParts} ${adjustmentParts === 1 ? 'rettifica' : 'rettifiche'}`].filter(Boolean).join(' + ')
                        })()}</strong>
                        <span>{split.difference !== 0 ? `Differenza ${euro.format(split.difference)}` : missingChurches ? `${missingChurches} da assegnare` : splitName}</span>
                      </button>
                    : <select className={cn('row-select', !m.churchId && 'empty')} value={m.churchId} onChange={e => chooseChurch(m, e.target.value)}><option value="">Seleziona chiesa</option>{data.churches.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>}</td>
                  <td><select className={cn('row-select', !categoryIsEligible && 'empty')} value={categoryIsEligible ? m.categoryId : ''} onChange={e => updateMovement(m.id, { categoryId: e.target.value })}>
                    <option value="">Seleziona voce</option>
                    {data.groups.map(g => {
                      const items = data.categories.filter(c => c.groupId === g.id && fits(c))
                      return items.length ? <optgroup key={g.id} label={g.name}>{items.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup> : null
                    })}
                    {ungrouped.length > 0 && <optgroup label="Senza gruppo">{ungrouped.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>}
                  </select></td>
                  <td><span className={cn('status-pill', complete && 'complete')}>{complete ? <><Icon name="check" size={12}/> Completo</> : 'Da fare'}</span></td>
                </tr>
                {open && <tr className="detail-row"><td colSpan={6}>
                  <div className={cn('detail-panel', m.direction === 'in' ? 'in' : 'out')}>
                    <strong>{highlightCards(m.description)}</strong>
                    {m.detail ? <p>{highlightCards(m.detail)}</p> : <p className="muted">Nessun dettaglio nell'estratto.</p>}
                    <button type="button" className="secondary attach-button" onClick={() => openMovementFiles(m)}><Icon name="clip" size={15}/>{attachmentCount(m.id) ? `Allegati (${attachmentCount(m.id)})` : 'Allega file'}</button>
                    <dl>
                      <div><dt>Data contabile</dt><dd>{m.date}</dd></div>
                      <div><dt>Data valuta</dt><dd>{m.valueDate || '—'}</dd></div>
                      <div><dt>Importo</dt><dd className={m.direction === 'in' ? 'positive' : 'negative'}>{m.direction === 'in' ? '+' : '−'} {euro.format(m.amount)}</dd></div>
                      {cards.map(card => {
                        const owner = data.churches.find(c => c.cards?.includes(card))
                        return <div key={card}><dt>Carta {shortCard(card)}</dt><dd>{owner ? owner.name : 'Non associata a una chiesa'}</dd></div>
                      })}
                      {source && <div><dt>File importato</dt><dd>{source.name}</dd></div>}
                      {payoutDate(m) && <div><dt>Pagamento POS</dt><dd>{formatISO(payoutDate(m))}</dd></div>}
                      {supplier && <div><dt>Fornitore</dt><dd>{supplier.name}</dd></div>}
                    </dl>
                    {(() => {
                      const changes = drive.history.filter(h => h.movementIds?.includes(m.id)).slice(-3).reverse()
                      return changes.length > 0 && <ul className="movement-history">
                        {changes.map(h => <li key={h.id}><b>{h.user}</b> · {formatDateTime(h.at)} — {h.text.replace(/^Movimento .*?: /, '')}</li>)}
                      </ul>
                    })()}
                    {misread && <p className="pos-note warn">Questo importo è stato letto male da una versione precedente (es. 1.768,77 € letto come 1,77 €). Elimina la riga e reimporta l'estratto.</p>}
                    {canAdjustPos && <div className="pos-split">
                      <div className="pos-split-head">
                        <strong>{splitName}{bill && ` · ${bill.kind} · scadenze ${bill.dueDates.map(formatISO).join(', ')}`}</strong>
                        <button type="button" className={split && split.difference === 0 ? 'secondary' : 'primary'} onClick={() => setAdjusting(m.id)}>{bill ? 'Aggiusta fatture' : 'Aggiusta POS'}</button>
                      </div>
                      {split ? <>
                        <table className="pos-table"><tbody>
                          {split.parts.map(part => <tr key={part.key}>
                            <td>
                              <select className={cn('row-select', !part.churchId && 'empty')} value={part.churchId} onChange={e => setPosPartChurch(m, part.key, e.target.value)}>
                                <option value="">Seleziona chiesa</option>{data.churches.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                              </select>
                              <small>{part.adjustment ? part.label : [
                                normalizeText(part.label) !== normalizeText(data.churches.find(c => c.id === part.churchId)?.name || '') && (bill ? `Codice utenza: ${part.label}` : `Nel file POS: ${part.label}`),
                                bill ? `${part.count} ${part.count === 1 ? 'fattura' : 'fatture'}` : `${part.count} ${part.count === 1 ? 'transazione' : 'transazioni'}`,
                                !part.churchId && 'chiesa non trovata',
                              ].filter(Boolean).join(' · ')}</small>
                            </td>
                            <td className="pos-amount">{euro.format(part.amount)}</td>
                          </tr>)}
                        </tbody></table>
                        <div className="pos-totals">
                          <span>{bill ? 'Pagamento estratto' : 'Accredito estratto'} <b>{euro.format(m.amount)}</b></span>
                          <span>{bill ? 'Fatture' : 'POS'} <b>{euro.format(split.total)}</b></span>
                          <span className={split.difference === 0 ? 'ok' : 'warn'}>Differenza <b>{euro.format(split.difference)}</b></span>
                        </div>
                      </> : <p className="pos-note">{data.posTransactions.length
                        ? bill ? `Nessuna fattura ${bill.kind} con scadenza ${bill.dueDates.map(formatISO).join(' o ')}. Importa il file delle fatture ESA di quel mese, oppure usa “Aggiusta fatture”.`
                          : `Nessuna transazione POS abbinata${payoutDate(m) ? ` per il pagamento del ${formatISO(payoutDate(m))}` : ''}. Usa “Aggiusta POS” per sceglierle.`
                        : bill ? 'Importa il file delle fatture ESA (CSV) per ripartire questo pagamento per chiesa.'
                          : 'Importa il file POS (foglio “Transazioni”) per ripartire questo accredito per chiesa.'}</p>}
                    </div>}
                  </div>
                </td></tr>}
                </Fragment>
              })}</tbody>
            </table>
            {!filtered.length && <div className="empty-state"><Icon name="search" size={28}/><strong>Nessun movimento trovato</strong><span>Prova a modificare i filtri di ricerca.</span></div>}
          </div>
          <div className="table-footer"><span>{filtered.length} movimenti visualizzati</span><span>Le modifiche vengono salvate automaticamente</span></div>
        </section>
      </> : page === 'balances' ? <BalancesPage data={data} lookup={lookup} onOpening={() => setOpeningOpen(true)} onPieta={() => setPietaOpen(true)}/>
      : page === 'report' ? <ReportPage data={data} lookup={lookup} onPieta={() => setPietaOpen(true)}/>
      : page === 'history' ? <HistoryPage history={drive.history} connected={drive.connected} onConnect={() => setDriveOpen(true)}/>
      : page === 'utilities' ? <UtilitiesPage data={data}
        onAttach={u => setAttachContext({ target: 'utility', targetId: u.id, title: 'Documenti dell\'utenza', subtitle: `${u.code}${u.name ? ` · ${u.name}` : ''}`, label: [u.code, churchOf(u.churchId)], folderKey: u.code })}
        onAdd={code => setEditingUtility({ code })}
        onEdit={utility => setEditingUtility({ utility })}
        onDelete={utility => {
          if (!window.confirm(`Eliminare il codice utenza “${utility.code}”? Le sue fatture resteranno senza chiesa.`)) return
          saveUtilities(data.utilities.filter(u => u.id !== utility.id), 'Codice utenza eliminato')
        }}
        onImport={() => setImportOpen(true)}/>
      : page === 'suppliers' ? <SuppliersPage data={data}
        onAttach={s => setAttachContext({ target: 'supplier', targetId: s.id, title: 'Documenti del fornitore', subtitle: s.name, label: [s.name, churchOf(s.churchId), categoryLabel(data, s.categoryId)], folderKey: s.name })}
        onAdd={() => setEditingSupplier({})}
        onEdit={supplier => setEditingSupplier({ supplier })}
        onDelete={deleteSupplier}
        onFeeCategory={id => saveSuppliers(data.suppliers, id, data.feeChurchId, 'Voce commissioni aggiornata')}
        onFeeChurch={id => saveSuppliers(data.suppliers, data.supplierFeeCategoryId, id, 'Chiesa commissioni aggiornata')}/>
      : page === 'categories' ? <CategoriesPage data={data}
        onAddGroup={() => setEditingGroup({})}
        onEditGroup={group => setEditingGroup({ group })}
        onDeleteGroup={deleteGroup}
        onSetGroupKind={setGroupKind}
        onAdd={groupId => setEditing({ type: 'categories', groupId })}
        onEdit={entity => setEditing({ type: 'categories', entity })}
        onDelete={entity => deleteEntity('categories', entity)}/>
      : <RegistryPage type={page} data={data} lookup={lookup} onAdd={() => setEditing({ type: page })} onEdit={entity => setEditing({ type: page, entity })} onDelete={entity => deleteEntity(page, entity)}/>}
    </main>

    {importOpen && <ImportModal onClose={() => setImportOpen(false)} onArchive={archiveImport} archiving={files.available} onImportPos={importPos} onImportBills={importBills} onImportUtilities={importUtilities} onImport={(movements, record) => {
      const kept = data.movements.filter(m => m.importId !== 'demo')
      const merged = mergeImported(kept, movements)
      const sumup = matchPosMovements(merged.added, data.posTransactions)
      // ESA payments are split over their bills before supplier rules run (rules skip split payments).
      const esa = matchBillMovements(sumup.movements, sumup.transactions)
      const pos = { ...esa, matched: sumup.matched, mismatched: sumup.mismatched }
      const carded = applyCardRules(applyBillVoce(esa.movements, data.categories, data.groups), data.churches)
      const assigned = carded.assigned
      const supplied = applySupplierRules(carded.movements, data.suppliers, data.supplierFeeCategoryId, data.feeChurchId)
      const income = applyIncomeVoci(supplied.movements, ...incomeVociIds(data.categories, data.groups))
      const added = income.movements
      const filled = supplied.filled + income.filled
      const skipped = merged.skipped
      setImportOpen(false)
      // Show what the file covers: the statement's own days, or the month of its first new movement.
      const firstDay = bankDateISO((added[0] || movements[0]).date)
      if (record.from && record.to) period.set(rangeOf(record.from, record.to))
      else if (firstDay) period.set(monthOf(firstDay))
      if (!added.length) {
        // Nothing new, but the statement's balances are still useful (once per account and period).
        const known = data.imports.some(i => i.from === record.from && i.to === record.to && (i.account || '') === (record.account || ''))
        if (isAnchor(record) && !known) {
          setData(d => ({ ...d, imports: [{ ...record, count: 0 }, ...d.imports.filter(i => i.id !== 'demo')] }))
          notify('Nessun movimento nuovo: salvati solo i saldi dell’estratto')
        } else notify('Nessun movimento nuovo: tutte le righe erano già presenti')
        return
      }
      setData(d => ({
        ...d,
        movements: [...added, ...d.movements.filter(m => m.importId !== 'demo')],
        imports: [{ ...record, count: added.length }, ...d.imports.filter(i => i.id !== 'demo')],
        posTransactions: pos.transactions,
      }))
      notify([
        `${added.length} movimenti importati`,
        skipped && `${skipped} doppioni ignorati`,
        assigned && `${assigned} chiese da carta`,
        filled && `${filled} compilati in automatico`,
        pos.matched && `${pos.matched} accrediti POS ripartiti`,
        pos.mismatched && `${pos.mismatched} POS con totale diverso`,
        esa.matched && `${esa.matched} pagamenti ESA ripartiti`,
        esa.mismatched && `${esa.mismatched} ESA con totale diverso`,
      ].filter(Boolean).join(' · '))
    }}/>}
    {adjusting && (() => {
      const movement = data.movements.find(m => m.id === adjusting)
      return movement && <PosAdjustModal movement={movement} data={data} lookup={lookup}
        onClose={() => setAdjusting(null)} onSave={(txIds, adjustments) => savePosAdjust(movement.id, txIds, adjustments)}/>
    })()}
    {editing && <EntityModal type={editing.type} entity={editing.entity} initialGroupId={editing.groupId} sectors={data.sectors} groups={data.groups} onClose={() => setEditing(null)} onSave={saveEntity}/>}
    {attachContext && <AttachmentsModal context={attachContext} files={files} connected={drive.connected}
      folderId={data.driveFolders?.[`${data.driveFolderId}:${attachmentFolder(attachContext.target, attachContext.folderKey).join("/")}`] || data.driveFolderId || ''}
      list={attachmentsOf(data.attachments, attachContext.target, attachContext.targetId)}
      onUpload={chosen => uploadAttachments(attachContext, chosen)}
      onReplace={(old, file) => replaceAttachment(attachContext, old, file)}
      onRemove={attachment => {
        if (window.confirm(`Rimuovere “${attachment.originalName || attachment.name}”?`)) removeAttachment(attachment)
      }}
      onConnect={() => { setAttachContext(null); setDriveOpen(true) }}
      onClose={() => setAttachContext(null)}/>}
    {driveOpen && <DriveModal drive={drive} onClose={() => { setDriveOpen(false); drive.clearAfterLogin() }}/>}
    {pietaOpen && <PietaModal data={data} onClose={() => setPietaOpen(false)} onSave={patch => {
      setData(d => ({ ...d, ...patch }))
      setPietaOpen(false)
      notify(`${PIETA_LABEL}: regola aggiornata`)
    }}/>}
    {openingOpen && <OpeningModal data={data} onClose={() => setOpeningOpen(false)} onSave={(openingDate, amounts) => {
      setData(d => ({ ...d, openingDate, sectors: d.sectors.map(s => ({ ...s, openingBalance: amounts[s.id] || 0 })) }))
      setOpeningOpen(false)
      notify('Saldi di apertura salvati')
    }}/>}
    {editingUtility && <UtilityModal utility={editingUtility.utility} initialCode={editingUtility.code} data={data}
      onClose={() => setEditingUtility(null)}
      onSave={utility => {
        const exists = data.utilities.some(u => u.id === utility.id)
        saveUtilities(exists ? data.utilities.map(u => u.id === utility.id ? utility : u) : [...data.utilities, utility], exists ? 'Utenza aggiornata' : 'Utenza aggiunta')
        setEditingUtility(null)
      }}/>}
    {editingSupplier && <SupplierModal supplier={editingSupplier.supplier} data={data}
      onClose={() => setEditingSupplier(null)} onSave={saveSupplier}/>}
    {editingGroup && <GroupModal group={editingGroup.group} onClose={() => setEditingGroup(null)} onSave={saveGroup}/>}
    {cardSuggestion && <div className={cn('card-suggestion', toast && 'above-toast')} role="dialog" aria-label="Ricordare la carta?">
      <div className="card-suggestion-text">
        <strong>Carta {cardSuggestion.cards.map(shortCard).join(', ')} trovata nel movimento</strong>
        <span>Ricordarla per {data.churches.find(c => c.id === cardSuggestion.churchId)?.name}?</span>
        {cardSuggestion.pending > 0 && <small>{cardSuggestion.pending === 1 ? '1 altro movimento senza chiesa la contiene' : `${cardSuggestion.pending} altri movimenti senza chiesa la contengono`}</small>}
      </div>
      <div className="card-suggestion-actions">
        <button className="secondary" onClick={declineCards}>No</button>
        <button className="primary" onClick={learnCards}>Ricorda</button>
      </div>
    </div>}
    {appInstall.mode && !cardSuggestion && <div className={cn('card-suggestion install-card', toast && 'above-toast')} role="dialog" aria-label="Installa Amministra">
      <img src="/icons/icon-192.png" alt="" width={44} height={44}/>
      <div className="card-suggestion-text">
        <strong>Installa Amministra</strong>
        <span>{appInstall.mode === 'button' ? 'Aprila come un\'app, con la sua icona e la sua finestra.'
          : 'Tocca Condividi e poi “Aggiungi alla schermata Home” per averla come app.'}</span>
      </div>
      <div className="card-suggestion-actions">
        <button className="secondary" onClick={appInstall.later}>{appInstall.mode === 'button' ? 'Non ora' : 'Ho capito'}</button>
        {appInstall.mode === 'button' && <button className="primary" onClick={appInstall.install}>Installa</button>}
      </div>
    </div>}
    {toast && <div className="toast"><Icon name="check" size={16}/>{toast}</div>}
  </div>
}

type NavItem = { id: PageId; label: string; icon: string }

/** Phones: the sections in a bar at the bottom; a section with several screens opens them in a small sheet. */
function PhoneNav({ sections, page, onPage }: { sections: Array<{ title: string; icon: string; items: NavItem[] }>; page?: PageId; onPage: (id: PageId) => void }) {
  const [open, setOpen] = useState('')
  const shown = sections.find(s => s.title === open)
  const go = (id: PageId) => { setOpen(''); onPage(id) }
  return <div className="phone-nav">
    {shown && <>
      <div className="phone-nav-shade" onClick={() => setOpen('')}/>
      <div className="phone-nav-sheet" id="phone-nav-sheet" role="group" aria-label={shown.title}>
        {shown.items.map(item => <button type="button" key={item.id} className={cn(page === item.id && 'active')} aria-current={page === item.id ? 'page' : undefined} onClick={() => go(item.id)}>
          <Icon name={item.icon} size={20}/>{item.label}
        </button>)}
      </div>
    </>}
    <nav aria-label="Menu">
      {sections.map(s => <button type="button" key={s.title} className={cn((open ? open === s.title : s.items.some(i => i.id === page)) && 'active')}
        aria-expanded={s.items.length > 1 ? open === s.title : undefined} onClick={() => s.items.length === 1 ? go(s.items[0].id) : setOpen(open === s.title ? '' : s.title)}>
        <Icon name={s.icon} size={21}/><span>{s.title}</span>
      </button>)}
    </nav>
  </div>
}

/** Shown when access control is on and this person has no screens (or is not signed in yet). */
function NoAccess({ email, onConnect }: { email: string; onConnect: () => void }) {
  return <section className="registry-card no-access"><div className="empty-state"><Icon name="people" size={28}/>
    {email ? <><strong>Non hai ancora accesso a nessuna schermata</strong><span>Chiedi a un amministratore di aggiungere {email} nella schermata Accessi.</span></>
      : <><strong>Accedi con Google per vedere le tue schermate</strong><span>L'accesso alle schermate dipende dal tuo account Google.</span><button className="primary" onClick={onConnect}>Google Drive</button></>}
  </div></section>
}

/** "01.10.2026" → "Giovedì 1 ottobre 2026"; a date that cannot be read is shown as it is. */
function dayTitle(date: string) {
  const iso = bankDateISO(date)
  if (!iso) return date || 'Senza data'
  const text = new Date(`${iso}T12:00:00`).toLocaleDateString('it-IT', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  return text[0].toUpperCase() + text.slice(1)
}

function SigaPage({ movements, data, lookup, onStatus, attachmentCount, onAttach }: {
  movements: Movement[]; data: DataState; lookup: Lookup; onStatus: (ids: string[], status: SigaStatus) => void
  attachmentCount: (movementId: string) => number; onAttach: (m: Movement) => void
}) {
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState<SigaStatus | 'all'>('all')
  const [church, setChurch] = useState('all')
  const [direction, setDirection] = useState('all')
  const [voce, setVoce] = useState('all')
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set())
  const [byDay, setByDay] = useState(() => localStorage.getItem('amministra-siga-by-day') === 'true')
  const [closedDays, setClosedDays] = useState<Set<string>>(() => new Set())
  const rows = useMemo(() => movements.map(m => {
    // A split row stays one row: it lists all of its churches.
    const ids = isSplit(m) ? [...new Set(posSplit(m, lookup.txById, data.churches).parts.map(p => p.churchId))] : [m.churchId]
    return { m, churchIds: ids, churches: ids.map(id => data.churches.find(c => c.id === id)?.name || '').filter(Boolean) }
  }), [movements, lookup, data.churches])
  const visible = rows.filter(({ m, churchIds }) => matchesSearch(m, search)
    && (status === 'all' || sigaStatusOf(m) === status)
    && (church === 'all' || churchIds.includes(church))
    && (voce === 'all' || m.categoryId === voce)
    && (direction === 'all' || m.direction === direction))
  // Only rows on screen can be changed together, so a filter never leaves hidden rows selected.
  const chosen = visible.filter(r => selected.has(r.m.id)).map(r => r.m.id)
  const allChosen = visible.length > 0 && chosen.length === visible.length
  const totals = sigaTotals(movements)
  const tones: Record<SigaStatus, string> = { todo: 'red', pending: 'amber', done: 'green' }
  const flip = (id: string) => (prev: Set<string>) => {
    const next = new Set(prev)
    if (next.has(id)) next.delete(id); else next.add(id)
    return next
  }
  // The rows arrive in date order, so the days do too.
  const days = [...visible.reduce((map, row) => map.set(row.m.date, [...(map.get(row.m.date) || []), row]), new Map<string, typeof visible>())]
  const renderRow = ({ m, churches }: (typeof visible)[number]) => {
            const open = expanded.has(m.id)
            const files = attachmentCount(m.id)
            return <Fragment key={m.id}><tr className={cn(open && 'is-open', selected.has(m.id) && 'selected', sigaStatusOf(m) !== 'todo' && voceTone(data, m))}>
            <td className="siga-check"><input type="checkbox" aria-label={`Seleziona ${m.date} ${m.description}`} checked={selected.has(m.id)} onChange={() => setSelected(flip(m.id))}/></td>
            <td className="date-cell">{m.date}</td>
            <td><button type="button" className="description" aria-expanded={open} onClick={() => setExpanded(flip(m.id))} title={[m.description, m.detail].filter(Boolean).join('\n')}>
              <span className="description-text"><strong>{m.description}{files > 0 && <span className="clip-badge" title="Allegati su Google Drive"><Icon name="clip" size={12}/>{files}</span>}</strong><span>{m.detail}</span></span>
              <span className="description-chevron"><Icon name="chevron" size={14}/></span>
            </button></td>
            <td className={cn('amount', m.direction === 'in' ? 'positive' : 'negative')}>{m.direction === 'in' ? '+' : '−'} {euro.format(m.amount)}</td>
            <td className="siga-text" title={churches.join('\n')}>{churches.length > 1 ? `${churches.length} chiese` : churches[0] || <span className="siga-missing">Da assegnare</span>}</td>
            <td className="siga-text">{categoryLabel(data, m.categoryId) || <span className="siga-missing">Da assegnare</span>}</td>
            <td><select aria-label={`Stato SIGA: ${m.date} ${m.description}`} className={cn('row-select siga-select', sigaStatusOf(m))} value={sigaStatusOf(m)} onChange={e => onStatus([m.id], e.target.value as SigaStatus)}>
              {SIGA_STATUSES.map(s => <option key={s} value={s}>{sigaLabel[s]}</option>)}
            </select></td>
          </tr>
          {open && <tr className="detail-row"><td colSpan={7}><SigaDetail m={m} data={data} lookup={lookup} files={files} onAttach={() => onAttach(m)}/></td></tr>}
          </Fragment>
  }
  return <>
    <section className="page-heading">
      <div><p className="eyebrow">CONSOLIDAMENTO</p><h1>Registrazione SIGA</h1><p>Segna quali movimenti sono già stati registrati sul SIGA.</p></div>
      <div className="progress-card">
        <div><strong>{totals.done.count} di {movements.length}</strong><span>registrati</span></div>
        <div className="progress-track"><i style={{ width: `${movements.length ? totals.done.count / movements.length * 100 : 0}%` }}/></div>
      </div>
    </section>
    <section className="stats siga-stats">
      {SIGA_STATUSES.map(s => <Stat key={s} label={sigaLabel[s]} value={String(totals[s].count)} tone={tones[s]}
        note={`Entrate ${euro.format(totals[s].in)} · Uscite ${euro.format(totals[s].out)}`}/>)}
    </section>
    <section className="table-card">
      <div className="toolbar siga-toolbar">
        <div className="search"><Icon name="search" size={17}/><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Cerca descrizione o importo..."/></div>
        <div className="filters">
          <label className="category-rule"><input type="checkbox" checked={byDay} onChange={e => {
            setByDay(e.target.checked)
            localStorage.setItem('amministra-siga-by-day', String(e.target.checked))
          }}/><span>Raggruppa per giorno</span></label>
          <select aria-label="Stato SIGA" value={status} onChange={e => setStatus(e.target.value as SigaStatus | 'all')}><option value="all">Tutti gli stati</option>{SIGA_STATUSES.map(s => <option key={s} value={s}>{sigaLabel[s]}</option>)}</select>
          <select aria-label="Chiesa" value={church} onChange={e => setChurch(e.target.value)}><option value="all">Tutte le chiese</option><option value="">Senza chiesa</option>{data.churches.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select>
          <VoceFilter data={data} value={voce} onChange={setVoce}/>
          <select aria-label="Tipo" value={direction} onChange={e => setDirection(e.target.value)}><option value="all">Tutti i tipi</option><option value="in">Entrate</option><option value="out">Uscite</option></select>
        </div>
      </div>
      {chosen.length > 0 && <div className="siga-bulk" role="group" aria-label="Cambia i movimenti selezionati">
        <strong>{chosen.length === 1 ? '1 selezionato' : `${chosen.length} selezionati`}</strong>
        <span>Segna come</span>
        {SIGA_STATUSES.map(s => <button type="button" key={s} className="secondary" onClick={() => { onStatus(chosen, s); setSelected(new Set()) }}>{sigaLabel[s]}</button>)}
        <button type="button" className="link-button" onClick={() => setSelected(new Set())}>Annulla selezione</button>
      </div>}
      <div className="table-wrap">
        <table className="siga-table">
          <colgroup><col className="siga-col-check"/><col className="siga-col-date"/><col/><col className="siga-col-amount"/><col className="siga-col-church"/><col className="siga-col-voce"/><col className="siga-col-status"/></colgroup>
          <thead><tr>
            <th className="siga-check"><input type="checkbox" aria-label="Seleziona tutti i movimenti visualizzati" checked={allChosen} onChange={() => setSelected(allChosen ? new Set() : new Set(visible.map(r => r.m.id)))}/></th>
            <th>Data</th><th>Descrizione</th><th className="siga-amount">Importo</th><th>Chiesa</th><th>Voce contabile</th><th>Stato SIGA</th>
          </tr></thead>
          <tbody>{!byDay ? visible.map(renderRow) : days.map(([day, list]) => {
            const closed = closedDays.has(day)
            const ids = list.map(row => row.m.id)
            const all = ids.every(id => selected.has(id))
            const sums = Object.values(sigaTotals(list.map(row => row.m)))
            const income = sums.reduce((n, t) => n + t.in, 0)
            const expenses = sums.reduce((n, t) => n + t.out, 0)
            const doneCount = list.filter(row => sigaStatusOf(row.m) === 'done').length
            return <Fragment key={day}>
              <tr className="siga-day">
                <td className="siga-check"><input type="checkbox" aria-label={`Seleziona tutti i movimenti del ${day}`} checked={all} onChange={() => setSelected(prev => {
                  const next = new Set(prev)
                  for (const id of ids) if (all) next.delete(id); else next.add(id)
                  return next
                })}/></td>
                <td colSpan={6}><div>
                  <button type="button" aria-expanded={!closed} onClick={() => setClosedDays(flip(day))}><span className="description-chevron"><Icon name="chevron" size={14}/></span><strong>{dayTitle(day)}</strong></button>
                  <span>{list.length === 1 ? '1 movimento' : `${list.length} movimenti`}</span>
                  {income > 0 && <span className="positive">+ {euro.format(income)}</span>}
                  {expenses > 0 && <span className="negative">− {euro.format(expenses)}</span>}
                  <span className={cn('siga-day-done', doneCount === list.length && 'complete')}>{doneCount} di {list.length} registrati</span>
                </div></td>
              </tr>
              {!closed && list.map(renderRow)}
            </Fragment>
          })}</tbody>
        </table>
        {!visible.length && <div className="empty-state"><Icon name="search" size={28}/><strong>Nessun movimento trovato</strong><span>Prova a cambiare il periodo o i filtri.</span></div>}
      </div>
      <div className="table-footer"><span>{visible.length} movimenti visualizzati</span><span>Le modifiche vengono salvate automaticamente</span></div>
    </section>
  </>
}

/** Everything needed to enter the movement in SIGA. Church and voce are changed in Movimenti. */
function SigaDetail({ m, data, lookup, files, onAttach }: { m: Movement; data: DataState; lookup: Lookup; files: number; onAttach: () => void }) {
  const churchName = (id: string) => data.churches.find(c => c.id === id)?.name || ''
  const split = isSplit(m) ? posSplit(m, lookup.txById, data.churches) : null
  const source = data.imports.find(i => i.id === m.importId)
  return <div className={cn('detail-panel', m.direction)}>
    <strong>{highlightCards(m.description)}</strong>
    {m.detail ? <p>{highlightCards(m.detail)}</p> : <p className="muted">Nessun dettaglio nell'estratto.</p>}
    <button type="button" className="secondary attach-button" onClick={onAttach}><Icon name="clip" size={15}/>{files ? `Allegati (${files})` : 'Allega file'}</button>
    <dl>
      <div><dt>Data contabile</dt><dd>{m.date}</dd></div>
      <div><dt>Data valuta</dt><dd>{m.valueDate || '—'}</dd></div>
      <div><dt>Importo</dt><dd className={m.direction === 'in' ? 'positive' : 'negative'}>{m.direction === 'in' ? '+' : '−'} {euro.format(m.amount)}</dd></div>
      {!split && <div><dt>Chiesa</dt><dd>{churchName(m.churchId) || 'Da assegnare'}</dd></div>}
      <div><dt>Voce contabile</dt><dd>{categoryLabel(data, m.categoryId) || 'Da assegnare'}</dd></div>
      {source && <div><dt>File importato</dt><dd>{source.name}</dd></div>}
    </dl>
    {split && <div className="pos-split">
      <div className="pos-split-head"><strong>Divisione per chiesa</strong></div>
      <table className="pos-table"><tbody>{split.parts.map(part => <tr key={part.key}>
        <td>{churchName(part.churchId) || `Da assegnare: ${part.label}`}{part.adjustment && <small>{part.label}</small>}</td>
        <td className="pos-amount">{euro.format(part.amount)}</td>
      </tr>)}</tbody></table>
      {split.difference !== 0 && <p className="pos-note warn">Differenza con l'importo del movimento: {euro.format(split.difference)}</p>}
    </div>}
  </div>
}

function AccessPage({ people, email, userName, connected, onChange, onConnect }: {
  people: Person[]; email: string; userName: string; connected: boolean
  onChange: (people: Person[], message: string) => void; onConnect: () => void
}) {
  const [newEmail, setNewEmail] = useState('')
  const [newName, setNewName] = useState('')
  const me = personId(email)
  const id = personId(newEmail)
  const duplicate = people.some(p => p.id === id)
  const update = (person: Person) => onChange(people.map(p => p.id === person.id ? person : p), 'Accessi aggiornati')
  const heading = <section className="page-heading registry-heading">
    <div><p className="eyebrow">CONFIGURAZIONE</p><h1>Accessi</h1><p>Scegli quali schermate vede ogni persona.</p></div>
  </section>
  if (!accessEnabled(people)) return <>{heading}
    <section className="registry-card"><div className="empty-state access-start"><Icon name="people" size={28}/>
      <strong>Il controllo degli accessi non è attivo</strong>
      <span>Ora tutti vedono tutte le schermate. Se lo attivi diventi amministratore, e gli altri non vedono nulla finché non li aggiungi.</span>
      {connected && email ? <button className="primary" onClick={() => {
        if (window.confirm(`Attivare il controllo degli accessi? ${email} sarà amministratore; le altre persone non vedranno nessuna schermata finché non le aggiungi.`)) {
          onChange([...people.filter(p => p.id !== me), { id: me, name: userName, admin: true, pages: [] }], 'Controllo degli accessi attivato')
        }
      }}>Attiva come {email}</button> : <button className="primary" onClick={onConnect}>Collega Google Drive</button>}
    </div></section></>
  return <>{heading}
    <section className="table-card">
      <form className="toolbar access-form" onSubmit={e => {
        e.preventDefault()
        if (!id || duplicate) return
        onChange([...people, { id, name: newName.trim(), admin: false, pages: [] }], 'Persona aggiunta: ora scegli le sue schermate')
        setNewEmail(''); setNewName('')
      }}>
        <input type="email" required aria-label="E-mail Google" placeholder="E-mail Google" value={newEmail} onChange={e => setNewEmail(e.target.value)}/>
        <input aria-label="Nome" placeholder="Nome (facoltativo)" value={newName} onChange={e => setNewName(e.target.value)}/>
        <button className="primary" disabled={!id || duplicate}><Icon name="plus" size={16}/> Aggiungi persona</button>
        {duplicate && <span className="field-hint error">Questa persona è già nell'elenco.</span>}
      </form>
      <div className="table-wrap">
        <table className="access-table">
          <thead><tr><th>Persona</th><th>Amministratore</th>{PAGES.map(p => <th key={p.id}>{p.label}</th>)}<th/></tr></thead>
          <tbody>{people.map(p => {
            const self = p.id === me // you cannot lock yourself out, so there is always an administrator
            return <tr key={p.id}>
              <td><strong>{p.name || p.id}{self && ' (tu)'}</strong>{p.name && <span>{p.id}</span>}</td>
              <td data-label="Amministratore"><input type="checkbox" aria-label={`${p.id}: amministratore`} checked={p.admin} disabled={self} onChange={e => update({ ...p, admin: e.target.checked })}/></td>
              {PAGES.map(page => <td key={page.id} data-label={page.label}><input type="checkbox" aria-label={`${p.id}: ${page.label}`} disabled={p.admin} checked={p.admin || p.pages.includes(page.id)}
                onChange={e => update({ ...p, pages: e.target.checked ? [...p.pages, page.id] : p.pages.filter(x => x !== page.id) })}/></td>)}
              <td className="row-actions">{!self && <button type="button" className="danger" aria-label={`Togli ${p.id}`} onClick={() => {
                if (window.confirm(`Togliere ${p.name || p.id}? Non vedrà più nessuna schermata.`)) onChange(people.filter(x => x.id !== p.id), 'Persona tolta')
              }}><Icon name="trash" size={16}/></button>}</td>
            </tr>
          })}</tbody>
        </table>
      </div>
      <p className="access-note">Gli amministratori vedono tutto e gestiscono questa schermata. Le schermate sono solo nascoste: chi ha il file condiviso su Drive può comunque aprirlo.</p>
    </section>
  </>
}

function AttachButton({ count, onClick }: { count: number; onClick: () => void }) {
  return <button title={count ? `${count} documenti su Google Drive` : 'Allega documenti'} className={cn('attach-count', count > 0 && 'has')} onClick={onClick}>
    <Icon name="clip" size={17}/>{count > 0 && <span>{count}</span>}
  </button>
}

function AttachmentsModal({ context, files, connected, folderId, list, onUpload, onReplace, onRemove, onConnect, onClose }: {
  context: AttachContext; files: AttachmentsApi; connected: boolean; folderId: string; list: Attachment[]
  onUpload: (files: File[]) => void; onReplace: (old: Attachment, file: File) => void; onRemove: (a: Attachment) => void
  onConnect: () => void; onClose: () => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const replaceInput = useRef<HTMLInputElement>(null)
  const [replacing, setReplacing] = useState<Attachment | null>(null)
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState('')
  const choose = (chosen: FileList | null) => { if (chosen?.length) onUpload([...chosen]) }
  const authorize = async () => {
    setError('')
    try { await files.authorizeFolder() } catch (e) { setError(e instanceof Error ? e.message : 'Autorizzazione non riuscita') }
  }
  const when = (iso: string) => new Date(iso).toLocaleString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal">
      <div className="modal-header"><div><span>GOOGLE DRIVE</span><h2>{context.title}</h2><p>{context.subtitle}</p></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body">
        {!connected ? <div className="info-box"><Icon name="cloud" size={17}/><div><strong>Google Drive non collegato</strong>
          <span>I documenti vengono salvati nella cartella “Amministra” su Drive, accanto ai dati. Collega Drive per usarli.</span>
          <button className="primary" type="button" onClick={onConnect}>Collega Google Drive</button></div></div>
        : <>
          {files.needFolder && <div className="balance-note warn attach-authorize">
            <span>Per salvare file serve un permesso in più: scegli una volta la cartella “Amministra” (quella con il file dei dati).</span>
            <button className="primary" type="button" disabled={files.busy} onClick={authorize}>Scegli la cartella</button>
          </div>}
          {files.folderNotice && <div className="balance-note warn attach-authorize"><span>{files.folderNotice}</span></div>}
          <div className={cn('dropzone compact', dragging && 'dragging')} onDragOver={e => { e.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)}
            onDrop={e => { e.preventDefault(); setDragging(false); choose(e.dataTransfer.files) }} onClick={() => !files.busy && input.current?.click()}>
            <input ref={input} type="file" multiple hidden onChange={(e: ChangeEvent<HTMLInputElement>) => { choose(e.target.files); e.target.value = '' }}/>
            <div className="upload-icon"><Icon name={files.busy ? 'cloud' : 'upload'} size={22}/></div>
            <strong>{files.busy ? 'Salvataggio su Drive…' : 'Trascina qui i file o clicca per sceglierli'}</strong>
            <small>PDF, foto, fogli di calcolo · massimo 25 MB per file</small>
          </div>
          <input ref={replaceInput} type="file" hidden onChange={(e: ChangeEvent<HTMLInputElement>) => {
            const file = e.target.files?.[0]
            if (file && replacing) onReplace(replacing, file)
            setReplacing(null); e.target.value = ''
          }}/>
        </>}
        {error && <div className="error-box">{error}</div>}
        <div className="attach-list">
          {list.map(a => <div className="attach-row" key={a.id}>
            <div className="entity-icon"><Icon name="file"/></div>
            <div className="entity-name"><strong title={a.name}>{a.originalName || a.name}</strong>
              <span>{formatBytes(a.size)} · {a.createdBy} · {when(a.createdAt)}{a.folder.length ? ` · ${a.folder.join(' / ')}` : ''}</span></div>
            <div className="row-actions">
              <a className="icon-link" title="Apri su Google Drive" href={driveFileUrl(a.fileId)} target="_blank" rel="noreferrer"><Icon name="external" size={17}/></a>
              {connected && <button title="Sostituisci con un altro file" disabled={files.busy} onClick={() => { setReplacing(a); replaceInput.current?.click() }}><Icon name="upload" size={17}/></button>}
              <button title="Rimuovi" className="danger" disabled={files.busy} onClick={() => onRemove(a)}><Icon name="trash" size={17}/></button>
            </div>
          </div>)}
          {!list.length && <div className="empty-state"><Icon name="clip" size={26}/><strong>Nessun documento</strong><span>I file aggiunti qui si aprono con Google Drive.</span></div>}
        </div>
      </div>
      <div className="modal-footer">
        {connected && folderId && <a className="secondary button-link" href={driveFolderUrl(folderId)} target="_blank" rel="noreferrer"><Icon name="external" size={15}/>Apri la cartella su Drive</a>}
        <button className="secondary" onClick={onClose}>Chiudi</button>
      </div>
    </div>
  </div>
}

function Stat({ label, value, note, tone, noteTone, title }: { label: string; value: string; note: string; tone: string; noteTone?: 'ok' | 'bad'; title?: string }) {
  return <div className="stat-card" title={title}><div className={cn('stat-dot', tone)}/><div><span>{label}</span><strong>{value}</strong><small className={noteTone}>{note}</small></div></div>
}

/** Note under "Saldo iniziale/finale": the check against the statement of exactly this period, or where it comes from. */
function balanceNote(b: ReturnType<typeof periodBalances>, which: 'opening' | 'closing', day: string, change?: number) {
  if (!b) return { note: 'Importa un estratto con il saldo iniziale', title: 'Il saldo si calcola dal “Saldo iniziale” scritto in testa al file della banca.' }
  const diff = which === 'opening' ? b.statement?.openingDiff : b.statement?.closingDiff
  const at = which === 'opening' ? `al ${formatISO(day)} (inizio giornata)` : `al ${formatISO(day)} (fine giornata)`
  if (diff !== undefined) {
    return diff === 0
      ? { note: '✓ Uguale all’estratto', noteTone: 'ok' as const, title: `${b.statement!.name}: saldo ${at}` }
      : { note: `Differenza con l’estratto: ${euro.format(diff)}`, noteTone: 'bad' as const, title: `${b.statement!.name}: saldo ${at}` }
  }
  return { note: change === undefined ? `Saldo ${at}` : `Variazione ${change >= 0 ? '+' : ''}${euro.format(change)}`, title: `Saldo ${at}, calcolato dagli estratti importati` }
}

function RegistryPage({ type, data, lookup, onAdd, onEdit, onDelete }: {
  type: 'churches' | 'categories' | 'sectors'; data: DataState; lookup: Lookup; onAdd: () => void; onEdit: (x: Entity) => void; onDelete: (x: Entity) => void
}) {
  const [query, setQuery] = useState('')
  const meta = {
    churches: { eyebrow: 'ANAGRAFICHE', title: 'Chiese', text: 'Gestisci le chiese e assegna ciascuna al settore di competenza.', button: 'Aggiungi chiesa', icon: 'church' },
    categories: { eyebrow: 'CONFIGURAZIONE', title: 'Voci contabili', text: 'Personalizza le categorie disponibili per classificare entrate e uscite.', button: 'Aggiungi voce', icon: 'tags' },
    sectors: { eyebrow: 'ORGANIZZAZIONE', title: 'Settori', text: 'Crea i settori territoriali da associare alle chiese.', button: 'Aggiungi settore', icon: 'layers' },
  }[type]
  const items = data[type].filter(x => x.name.toLowerCase().includes(query.toLowerCase()))
  return <>
    <section className="page-heading registry-heading">
      <div><p className="eyebrow">{meta.eyebrow}</p><h1>{meta.title}</h1><p>{meta.text}</p></div>
      <button className="primary" onClick={onAdd}><Icon name="plus" size={17}/>{meta.button}</button>
    </section>
    <section className="registry-card">
      <div className="registry-tools">
        <div className="search"><Icon name="search" size={17}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder={`Cerca in ${meta.title.toLowerCase()}...`}/></div>
        <span>{data[type].length} elementi</span>
      </div>
      <div className="registry-list">
        {items.map(item => {
          const sector = data.sectors.find(s => s.id === item.sectorId)
          const usage = type === 'churches' ? data.movements.filter(m => movementChurchIds(m, lookup).includes(item.id)).length
            : type === 'categories' ? data.movements.filter(m => m.categoryId === item.id).length
            : data.churches.filter(c => c.sectorId === item.id).length
          return <div className="registry-row" key={item.id}>
            <div className="entity-icon"><Icon name={meta.icon}/></div>
            <div className="entity-name"><strong>{item.name}</strong>
              <span>{type === 'churches' ? `${sector?.name || 'Nessun settore'} · ${item.cards?.length ? `Carte: ${item.cards.map(shortCard).join(', ')}` : 'Nessuna carta'}` : type === 'sectors' ? `${usage} chiese associate` : `${usage} movimenti associati`}</span>
            </div>
            {type === 'churches' && <span className={cn('sector-badge', !sector && 'muted')}>{sector?.name || 'Da assegnare'}</span>}
            <div className="row-actions"><button title="Modifica" onClick={() => onEdit(item)}><Icon name="edit" size={17}/></button><button title="Elimina" className="danger" onClick={() => onDelete(item)}><Icon name="trash" size={17}/></button></div>
          </div>
        })}
      </div>
    </section>
  </>
}

function CategoriesPage({ data, onAddGroup, onEditGroup, onDeleteGroup, onSetGroupKind, onAdd, onEdit, onDelete }: {
  data: DataState
  onAddGroup: () => void; onEditGroup: (g: Group) => void; onDeleteGroup: (g: Group) => void
  onSetGroupKind: (id: string, kind: GroupKind) => void
  onAdd: (groupId?: string) => void; onEdit: (x: Entity) => void; onDelete: (x: Entity) => void
}) {
  const [query, setQuery] = useState('')
  const q = query.trim().toLowerCase()
  const matches = (c: Entity) => c.name.toLowerCase().includes(q)
  const ungrouped = data.categories.filter(c => !data.groups.some(g => g.id === c.groupId))
  type Section = { group?: Group; items: Entity[] }
  const all: Section[] = [
    ...data.groups.map(group => ({ group, items: data.categories.filter(c => c.groupId === group.id) })),
    ...(ungrouped.length ? [{ items: ungrouped }] : []),
  ]
  const sections = all
    .map(s => ({ ...s, items: q && !s.group?.name.toLowerCase().includes(q) ? s.items.filter(matches) : s.items }))
    .filter(s => !q || s.items.length || s.group?.name.toLowerCase().includes(q))

  return <>
    <section className="page-heading registry-heading">
      <div><p className="eyebrow">CONFIGURAZIONE</p><h1>Voci contabili</h1><p>Organizza le voci in gruppi e indica per ogni gruppo se vale per entrate, uscite o entrambe.</p></div>
      <div className="heading-actions">
        <button className="secondary" onClick={onAddGroup}><Icon name="plus" size={17}/>Aggiungi gruppo</button>
        <button className="primary" onClick={() => onAdd()}><Icon name="plus" size={17}/>Aggiungi voce</button>
      </div>
    </section>
    <section className="registry-card">
      <div className="registry-tools">
        <div className="search"><Icon name="search" size={17}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Cerca voci o gruppi..."/></div>
        <span>{data.groups.length} gruppi · {data.categories.length} voci</span>
      </div>
      {sections.map(({ group, items }) => <div className="group-section" key={group?.id || 'none'}>
        <div className="group-header">
          <div className="group-title"><strong>{group?.name || 'Senza gruppo'}</strong><span>{items.length} voci</span></div>
          {group ? <>
            <div className="kind-toggle" role="radiogroup" aria-label={`Tipo del gruppo ${group.name}`}>
              {groupKinds.map(kind => <button key={kind} role="radio" aria-checked={group.kind === kind}
                className={cn(kind, group.kind === kind && 'active')} onClick={() => onSetGroupKind(group.id, kind)}>{groupKindLabel[kind]}</button>)}
            </div>
            <div className="row-actions">
              <button title="Aggiungi voce al gruppo" onClick={() => onAdd(group.id)}><Icon name="plus" size={17}/></button>
              <button title="Modifica gruppo" onClick={() => onEditGroup(group)}><Icon name="edit" size={17}/></button>
              <button title="Elimina gruppo" className="danger" onClick={() => onDeleteGroup(group)}><Icon name="trash" size={17}/></button>
            </div>
          </> : <span className="group-note">Proposte sia per entrate sia per uscite</span>}
        </div>
        <div className="registry-list">
          {items.map(item => {
            const usage = data.movements.filter(m => m.categoryId === item.id).length
            return <div className="registry-row" key={item.id}>
              <div className="entity-icon"><Icon name="tags"/></div>
              <div className="entity-name"><strong>{item.name}</strong><span>{usage} movimenti associati</span></div>
              <div className="row-actions"><button title="Modifica" onClick={() => onEdit(item)}><Icon name="edit" size={17}/></button><button title="Elimina" className="danger" onClick={() => onDelete(item)}><Icon name="trash" size={17}/></button></div>
            </div>
          })}
          {!items.length && <p className="group-empty">Nessuna voce in questo gruppo.</p>}
        </div>
      </div>)}
      {!sections.length && <div className="empty-state"><Icon name="search" size={28}/><strong>Nessuna voce trovata</strong><span>Prova a modificare la ricerca.</span></div>}
    </section>
  </>
}

const formatDateTime = (iso: string) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : new Intl.DateTimeFormat('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(d)
}
const formatTime = (d: Date) => new Intl.DateTimeFormat('it-IT', { hour: '2-digit', minute: '2-digit' }).format(d)

function driveStatusTitle(status: DriveStatus, connected: boolean) {
  if (!connected) return status === 'connecting' ? 'Collegamento a Drive…' : 'Salvataggio locale attivo'
  return { off: 'Google Drive', connecting: 'Collegamento a Drive…', saving: 'Salvataggio su Drive…', saved: 'Salvato su Google Drive', reconnect: 'Drive da riconnettere', error: 'Errore Google Drive' }[status]
}

function driveStatusText(status: DriveStatus, connected: boolean, lastSync: Date | null, error: string) {
  if (!connected) return 'I dati restano su questo browser. Clicca per collegare Google Drive.'
  if (status === 'reconnect') return "L'accesso a Google è scaduto: clicca per rinnovarlo. Le modifiche restano qui intanto."
  if (status === 'error') return error || 'Riprovo tra poco.'
  return lastSync ? `Ultima sincronizzazione alle ${formatTime(lastSync)}` : 'Sincronizzazione in corso'
}

type DriveSync = ReturnType<typeof useDriveSync<DataState>>

function DriveModal({ drive, onClose }: { drive: DriveSync; onClose: () => void }) {
  const [step, setStep] = useState<'main' | 'choose'>(drive.afterLogin ? 'choose' : 'main')
  const [busy, setBusy] = useState(false)
  const run = async (action: () => Promise<unknown>) => { setBusy(true); try { await action() } finally { setBusy(false) } }
  const openShared = () => run(async () => {
    const id = await drive.pickFile()
    if (id && window.confirm('I dati di questo browser verranno sostituiti da quelli del file condiviso. Continuare?') && await drive.openFile(id)) onClose()
  })
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal small-modal">
      <div className="modal-header"><div><span>CONDIVISIONE</span><h2>Google Drive</h2><p>I dati dell'app in un file condiviso su Drive: più persone vedono e modificano gli stessi dati.</p></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body drive-body">
        {!drive.configured ? <div className="info-box"><Icon name="cloud" size={17}/><div><strong>Google Drive non ancora configurato</strong>
          <span>Servono VITE_GOOGLE_CLIENT_ID, VITE_GOOGLE_API_KEY e VITE_GOOGLE_APP_ID nel file .env (e nelle Environment Variables di Vercel). Intanto i dati restano su questo browser.</span></div></div>
        : drive.connected ? <>
          <dl className="drive-facts">
            <div><dt>Stato</dt><dd>{driveStatusTitle(drive.status, true)}</dd></div>
            <div><dt>Account</dt><dd>{drive.user || '—'}</dd></div>
            <div><dt>Ultima sincronizzazione</dt><dd>{drive.lastSync ? formatTime(drive.lastSync) : '—'}</dd></div>
          </dl>
          {drive.error && <div className="error-box">{drive.error}</div>}
          <p className="pos-note">Le modifiche si salvano da sole dopo pochi secondi e quelle degli altri arrivano ogni 20 secondi. Se due persone lavorano insieme le modifiche si uniscono; lo storico registra chi ha fatto cosa.</p>
          <p className="pos-note">{drive.mode === 'server'
            ? 'Accesso salvato in modo sicuro: si rinnova da solo, non serve riconnettersi.'
            : drive.mode === 'browser' ? "Qui l'accesso dura un'ora: quando scade basta un clic nell'app. Sul sito pubblicato su Vercel si rinnova da solo." : ''}</p>
          <div className="drive-actions">
            {drive.status === 'reconnect' && <button className="primary" disabled={busy} onClick={() => run(drive.reconnect)}>Rinnova accesso</button>}
            <button className="secondary" disabled={busy} onClick={() => run(drive.syncNow)}>Sincronizza ora</button>
            {!drive.fileId.startsWith('fake-') && <a className="secondary" href={`https://drive.google.com/file/d/${drive.fileId}/view`} target="_blank" rel="noreferrer">Apri su Drive</a>}
            <button className="secondary danger-text" disabled={busy} onClick={() => { if (window.confirm('Scollegare Google Drive da questo browser? I dati restano qui e sul file Drive.')) { drive.disconnect(); onClose() } }}>Scollega</button>
          </div>
        </> : step === 'main' ? <>
          <p className="pos-note">Accedi con il tuo account Google. L'app potrà vedere solo il proprio file di dati, non il resto del tuo Drive.{drive.mode === 'server' && ' Si accede una volta sola: poi l\'accesso si rinnova da solo.'}</p>
          {drive.error && <div className="error-box">{drive.error}</div>}
          <div className="drive-actions"><button className="primary" disabled={busy} onClick={() => run(async () => { if (await drive.signIn()) setStep('choose') })}>Accedi con Google</button></div>
        </> : <>
          <p className="pos-note">Collegato come <b>{drive.user}</b>. Cosa vuoi fare?</p>
          {drive.error && <div className="error-box">{drive.error}</div>}
          <div className="drive-choices">
            <button type="button" className="drive-choice" disabled={busy} onClick={() => run(async () => { if (await drive.createFile()) onClose() })}>
              <strong>Crea il file su Drive</strong><span>Sei la prima persona: i dati di questo browser vanno in Drive, cartella “Amministra”. Poi condividi la cartella con gli altri come Editor.</span>
            </button>
            <button type="button" className="drive-choice" disabled={busy} onClick={openShared}>
              <strong>Apri il file condiviso</strong><span>Qualcuno ha già creato il file e l'ha condiviso con te: sceglilo (“amministra-dati.json”). I dati di questo browser verranno sostituiti.</span>
            </button>
          </div>
        </>}
      </div>
      <div className="modal-footer"><button className="secondary" onClick={onClose}>Chiudi</button></div>
    </div>
  </div>
}

function HistoryPage({ history, connected, onConnect }: { history: HistoryEntry[]; connected: boolean; onConnect: () => void }) {
  const [query, setQuery] = useState('')
  const [person, setPerson] = useState('')
  const people = [...new Set(history.map(h => h.user))].sort()
  const q = query.trim().toLowerCase()
  const items = history.filter(h => (!person || h.user === person) && (!q || h.text.toLowerCase().includes(q))).slice().reverse()
  const [limit, setLimit] = useState(200)
  return <>
    <section className="page-heading registry-heading">
      <div><p className="eyebrow">CONTROLLO</p><h1>Storico modifiche</h1><p>Chi ha cambiato cosa e quando, per tutte le persone che lavorano sul file condiviso.</p></div>
    </section>
    <section className="registry-card">
      {!connected ? <div className="empty-state"><Icon name="clock" size={28}/><strong>Storico disponibile con Google Drive</strong>
        <span>Lo storico viene salvato nel file condiviso su Drive.</span><button className="primary" onClick={onConnect}>Collega Google Drive</button></div>
      : <>
        <div className="registry-tools">
          <div className="search"><Icon name="search" size={17}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Cerca nelle modifiche..."/></div>
          <div className="filters">
            <select value={person} onChange={e => setPerson(e.target.value)}><option value="">Tutte le persone</option>{people.map(p => <option key={p} value={p}>{p}</option>)}</select>
          </div>
          <span>{items.length} modifiche</span>
        </div>
        <ol className="history-list">
          {items.slice(0, limit).map(h => <li key={h.id}>
            <span className="history-when">{formatDateTime(h.at)}</span>
            <span className="history-who">{h.user}</span>
            <span className="history-what">{h.text}</span>
          </li>)}
        </ol>
        {items.length > limit && <button type="button" className="link-button" onClick={() => setLimit(l => l + 200)}>Mostra altre modifiche</button>}
        {!items.length && <div className="empty-state"><Icon name="search" size={28}/><strong>Nessuna modifica trovata</strong><span>Prova a cambiare i filtri.</span></div>}
      </>}
    </section>
  </>
}

/** Period shared by Movimenti (which can also show everything), Saldi and Report. */
function usePeriod(movements: Movement[], allowAll = false) {
  const days = useMemo(() => new Set(movements.map(m => bankDateISO(m.date)).filter(Boolean)), [movements])
  const sorted = useMemo(() => [...days].sort(), [days])
  const latest = sorted.at(-1) || todayISO()
  const first = sorted[0] || latest
  const [chosen, setChosen] = useState<PeriodValue | null>(null)
  const value: PeriodValue = chosen && (allowAll || chosen.kind !== 'all') ? chosen : monthOf(latest)
  const range = value.kind === 'all' ? { from: first, to: latest } : { from: value.from, to: value.to }
  const valid = Boolean(range.from && range.to && range.from <= range.to)
  return { value, set: setChosen, range, valid, label: periodLabel(value), days, latest, allowAll }
}
type Period = ReturnType<typeof usePeriod>

const PERIOD_PRESETS: Array<{ kind: PeriodValue['kind']; label: string }> = [
  { kind: 'month', label: 'Mese' },
  { kind: 'week', label: 'Settimana' },
  { kind: 'last7', label: 'Ultimi 7 giorni' },
  { kind: 'custom', label: 'Personalizzato' },
  { kind: 'all', label: 'Tutti i movimenti' },
]

/** Arrows + a button that opens presets and an Italian range calendar. */
function PeriodPicker({ period, statements = [], compact }: { period: Period; statements?: BalanceAnchor[]; compact?: boolean }) {
  const { value, set, range, latest, allowAll } = period
  const [open, setOpen] = useState(false)
  const [customHint, setCustomHint] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    document.addEventListener('mousedown', down)
    document.addEventListener('keydown', key)
    return () => { document.removeEventListener('mousedown', down); document.removeEventListener('keydown', key) }
  }, [open])
  useEffect(() => { if (!open) setCustomHint(false) }, [open])
  const pick = (p: PeriodValue) => { set(p); setOpen(false) }
  // Day the presets start from: the latest movement when it is in the period shown, else the period's last day.
  const focus = value.kind === 'all' || (latest >= range.from && latest <= range.to) ? latest : range.to
  const preset = (kind: PeriodValue['kind']) => {
    if (kind === 'month') pick(monthOf(focus))
    else if (kind === 'week') pick(weekOf(focus))
    else if (kind === 'last7') pick(lastDays(todayISO()))
    else if (kind === 'all') pick({ kind: 'all', from: '', to: '' })
    else setCustomHint(true)
  }
  const step = (delta: 1 | -1) => set(shiftPeriod(value, delta))
  const unit = value.kind === 'month' ? 'Mese' : value.kind === 'week' ? 'Settimana' : 'Periodo'
  const sub = value.kind === 'last7' || value.kind === 'all' ? rangeLabel(range.from, range.to)
    : value.kind === 'month' ? '' : `${periodDays(value)} ${periodDays(value) === 1 ? 'giorno' : 'giorni'}`
  return <div className={cn('pp', compact && 'compact')} ref={box}>
    <div className="pp-bar">
      <button type="button" className="pp-step prev" title={`${unit} precedente`} disabled={value.kind === 'all'} onClick={() => step(-1)}><Icon name="chevron" size={15}/></button>
      <button type="button" className={cn('pp-trigger', open && 'open')} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(o => !o)} title={value.kind === 'all' ? undefined : formatRange({ ...value, ...range })}>
        <Icon name="calendar" size={15}/>
        <span><strong>{period.label}</strong>{sub && <small>{sub}</small>}</span>
        <i className="pp-caret"><Icon name="chevron" size={13}/></i>
      </button>
      <button type="button" className="pp-step" title={`${unit} successivo`} disabled={value.kind === 'all'} onClick={() => step(1)}><Icon name="chevron" size={15}/></button>
    </div>
    {open && <div className="pp-pop" role="dialog" aria-label="Scegli il periodo">
      <div className="pp-presets">
        <p>Periodo</p>
        {PERIOD_PRESETS.filter(x => allowAll || x.kind !== 'all').map(x => <button type="button" key={x.kind}
          className={cn(value.kind === x.kind && 'active', x.kind === 'custom' && customHint && 'hint')} onClick={() => preset(x.kind)}>{x.label}</button>)}
        {statements.length > 0 && <>
          <p>Estratti importati</p>
          {[...statements].sort((a, b) => b.from.localeCompare(a.from)).slice(0, 4).map(s => {
            const to = s.to || s.from
            const active = value.kind !== 'all' && range.from === s.from && range.to === to
            return <button type="button" key={s.id} className={cn('pp-statement', active && 'active')} title={s.name} onClick={() => pick(rangeOf(s.from, to))}>{rangeLabel(s.from, to)}</button>
          })}
        </>}
      </div>
      <RangeCalendar from={value.kind === 'all' ? '' : range.from} to={value.kind === 'all' ? '' : range.to} start={range.to || latest}
        marked={period.days} prompt={customHint} onPick={(from, to) => pick(rangeOf(from, to))}/>
    </div>}
  </div>
}

const WEEKDAYS = ['L', 'M', 'M', 'G', 'V', 'S', 'D']

/** Month grid (Monday first): click the first and the last day; hover previews the range. */
function RangeCalendar({ from, to, start, marked, prompt, onPick }: {
  from: string; to: string; start: string; marked: Set<string>; prompt: boolean; onPick: (from: string, to: string) => void
}) {
  const [view, setView] = useState(() => `${start.slice(0, 7)}-01`)
  const [anchor, setAnchor] = useState<string | null>(null)
  const [hover, setHover] = useState<string | null>(null)
  const today = todayISO()
  const [lo, hi] = anchor ? [anchor, hover || anchor].sort() : [from, to]
  const moveMonth = (delta: number) => setView(v => {
    const n = Number(v.slice(0, 4)) * 12 + Number(v.slice(5, 7)) - 1 + delta
    return `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, '0')}-01`
  })
  const click = (day: string) => {
    if (!anchor) { setAnchor(day); setHover(day); return }
    setAnchor(null)
    onPick(anchor, day)
  }
  return <div className="pp-cal" onMouseLeave={() => setHover(null)}>
    <div className="pp-cal-head">
      <button type="button" className="prev" title="Mese precedente" onClick={() => moveMonth(-1)}><Icon name="chevron" size={15}/></button>
      <strong>{monthTitle(view)}</strong>
      <button type="button" title="Mese successivo" onClick={() => moveMonth(1)}><Icon name="chevron" size={15}/></button>
    </div>
    <div className="pp-grid" role="grid">
      {WEEKDAYS.map((d, i) => <span key={i} className="pp-wd">{d}</span>)}
      {calendarDays(view).map(day => {
        const inRange = Boolean(lo && hi && day >= lo && day <= hi)
        return <button type="button" key={day} role="gridcell"
          className={cn('pp-day', day.slice(0, 7) !== view.slice(0, 7) && 'other', inRange && 'in', day === lo && 'start', day === hi && 'end',
            day === today && 'today', marked.has(day) && 'has')}
          aria-selected={inRange} aria-label={formatISO(day)}
          onClick={() => click(day)} onMouseEnter={() => anchor && setHover(day)}>{Number(day.slice(8))}</button>
      })}
    </div>
    <p className={cn('pp-cal-hint', (anchor || prompt) && 'active')}>
      {anchor ? `Dal ${formatISO(anchor)}: ora scegli l’ultimo giorno` : prompt ? 'Clicca il primo giorno, poi l’ultimo' : 'Clicca due giorni per un periodo personalizzato'}
    </p>
    <p className="pp-legend"><i/> giorni con movimenti</p>
  </div>
}

function useSectorBalances(data: DataState, lookup: Lookup, period: Period) {
  const rule = pietaRule(data)
  const ruleKey = JSON.stringify(rule)
  return useMemo(() => period.valid ? sectorBalances({
    movements: data.movements, sectors: data.sectors, churches: data.churches, txById: lookup.txById,
    openingDate: data.openingDate, from: period.range.from, to: period.range.to, pieta: rule,
  }) : null, // eslint-disable-next-line react-hooks/exhaustive-deps
  [data.movements, data.sectors, data.churches, data.openingDate, lookup.txById, period.range.from, period.range.to, period.valid, ruleKey])
}

const PIETA_STATUS_TEXT: Record<PietaStatus, string> = {
  included: '✓ inclusa nel 30%',
  'not-in-base': 'esclusa: voce non nella regola',
  'no-voce': 'esclusa: senza voce',
  'excluded-sector': 'esclusa: il settore non versa',
  fund: 'cassa: non versa a sé stessa',
  unassigned: 'esclusa: senza settore',
  'no-fund': 'nessuna cassa impostata',
}

/** Like the user's diagram: each sector's virtual account sends its share into the central "Opera della pietà" box. */
function PietaDiagram({ data, rule, rows, fundRow, sectorName }: {
  data: DataState; rule: PietaRule; rows: SectorBalanceRow[]; fundRow: SectorBalanceRow; sectorName: (id: string) => string
}) {
  const payers = rows.filter(r => r.sectorId !== rule.sectorId && r.sectorId !== UNASSIGNED && !rule.excludedSectorIds.includes(r.sectorId))
  const half = Math.ceil(payers.length / 2)
  const card = (r: SectorBalanceRow) => <div className="pieta-source" key={r.sectorId}>
    <strong>{sectorName(r.sectorId)}</strong>
    <span>Versamenti e SumUp {euro.format(r.pietaBase)}</span>
    <b>{r.pieta ? `${rule.percent}% → ${euro.format(-r.pieta)}` : '—'}</b>
  </div>
  const base = data.pietaCategoryIds.map(id => data.categories.find(c => c.id === id)?.name).filter(Boolean).join(' + ')
  return <div className="pieta-diagram" aria-label={`${PIETA_LABEL}: ${euro.format(fundRow.pieta)} nel periodo`}>
    <div className="pieta-sources">{payers.slice(0, half).map(card)}</div>
    <div className="pieta-center">
      <span>{rule.percent}% di {base || 'nessuna voce'}, prima delle spese</span>
      <strong>{PIETA_LABEL.replace('e altre', 'ed altri').toUpperCase()}</strong>
      <b>{euro.format(fundRow.pieta)}</b>
      <small>nel periodo · saldo della cassa {euro.format(fundRow.final)}</small>
    </div>
    <div className="pieta-sources">{payers.slice(half).map(card)}</div>
  </div>
}

/** Sector "virtual accounts": opening balance, flows of the selected period, final balance. */
function BalancesPage({ data, lookup, onOpening, onPieta }: { data: DataState; lookup: Lookup; onOpening: () => void; onPieta: () => void }) {
  const period = usePeriod(data.movements)
  const [openSector, setOpenSector] = useState<string | null>(null)
  const result = useSectorBalances(data, lookup, period)
  const rule = pietaRule(data)

  const sectorName = (id: string) => id === UNASSIGNED ? 'Non assegnato' : data.sectors.find(s => s.id === id)?.name || 'Settore eliminato'
  const churchName = (id: string) => id ? data.churches.find(c => c.id === id)?.name || 'Chiesa eliminata' : 'Senza chiesa'
  const money = (n: number, signed = false) => <span className={cn('money', signed && n < 0 && 'neg')}>{euro.format(n)}</span>
  // Sectors in name order, then the fund (it receives, not pays), then "Non assegnato".
  const order = (id: string) => id === UNASSIGNED ? 2 : id === rule.sectorId ? 1 : 0
  const rows = (result?.rows || []).filter(r => r.sectorId !== UNASSIGNED || r.initial || r.in || r.out)
    .sort((a, b) => order(a.sectorId) - order(b.sectorId) || sectorName(a.sectorId).localeCompare(sectorName(b.sectorId)))
  const fundRow = result?.rows.find(r => r.sectorId === rule.sectorId)
  const totalPaid = round2(rows.reduce((s, r) => s + (r.pieta < 0 ? -r.pieta : 0), 0))

  return <>
    <section className="page-heading registry-heading">
      <div><p className="eyebrow">CONTI VIRTUALI</p><h1>Saldi per settore</h1><p>Per ogni settore: saldo iniziale, entrate, il {rule.percent}% all'Opera della pietà (tolto prima delle spese), spese e saldo finale.</p></div>
      <div className="heading-actions">
        <button className="secondary" onClick={onPieta}><Icon name="edit" size={16}/>Regola {data.pietaPercent}%</button>
        <button className="secondary" onClick={onOpening}><Icon name="edit" size={16}/>Saldi di apertura</button>
      </div>
    </section>
    <section className="registry-card">
      <div className="registry-tools period-tools">
        <PeriodPicker period={period}/>
        <span>Apertura al {formatISO(data.openingDate)}</span>
      </div>
      {!period.valid && <p className="balance-note warn">Scegli un periodo valido (la data “dal” deve precedere la data “al”).</p>}
      {period.valid && period.range.from < data.openingDate && <p className="balance-note warn">Il periodo inizia prima della data di apertura: i movimenti prima del {formatISO(data.openingDate)} non sono conteggiati.</p>}
      {result && !result.pietaActive && rule.percent > 0 && <p className="balance-note warn">
        {PIETA_LABEL} ({rule.percent}%) non calcolata: manca la cassa. Crea un settore “Opera della pietà” nella pagina Settori, oppure sceglilo in “Regola {rule.percent}%”.</p>}
      {(() => {
        const fundName = data.sectors.find(s => s.id === rule.sectorId)?.name
        const twins = fundName ? data.sectors.filter(s => s.id !== rule.sectorId && normalizeWords(s.name) === normalizeWords(fundName)) : []
        return twins.length > 0 && <p className="balance-note warn">
          Ci sono due settori “{fundName}”: quello che riceve il {rule.percent}% è la cassa dell'Opera della pietà. Se sono la stessa cosa, sposta le chiese
          dell'altro settore (es. ADM) nella cassa dalla pagina Chiese e poi elimina l'altro settore dalla pagina Settori.</p>
      })()}
      {result && result.pietaActive && fundRow && <PietaDiagram data={data} rule={rule} rows={rows} fundRow={fundRow} sectorName={sectorName}/>}
      {result && <>
        <div className="table-wrap">
          <table className="balance-table sector-table">
            <thead><tr><th>Settore</th><th>Saldo iniziale</th><th>Entrate</th><th>{rule.percent}% Opera della pietà</th><th>Spese</th><th>Saldo finale</th></tr></thead>
            <tbody>{rows.map(r => {
              const isOpen = openSector === r.sectorId
              const unassigned = r.sectorId === UNASSIGNED
              const isFund = r.sectorId === rule.sectorId
              const note = unassigned ? `${result.unassignedTodo} movimenti senza chiesa o settore`
                : isFund ? `Cassa Opera della pietà: riceve il ${rule.percent}% dai settori`
                : rule.excludedSectorIds.includes(r.sectorId) ? `${r.movements} movimenti · non versa il ${rule.percent}%`
                : `${r.movements} movimenti nel periodo`
              return <Fragment key={r.sectorId || 'none'}>
                <tr className={cn(unassigned && 'unassigned', isFund && 'fund-row', isOpen && 'is-open')}>
                  <td><button type="button" className="sector-toggle" aria-expanded={isOpen} onClick={() => setOpenSector(isOpen ? null : r.sectorId)}>
                    <span className="description-chevron"><Icon name="chevron" size={14}/></span>
                    <span><strong>{sectorName(r.sectorId)}</strong><small>{note}</small></span>
                  </button></td>
                  <td data-label="Saldo iniziale">{money(r.initial, true)}</td>
                  <td data-label="Entrate" className="positive">{money(r.in)}</td>
                  <td data-label={`${rule.percent}% Opera della pietà`} className={cn('pieta-cell', r.pieta > 0 && 'received')}>{r.pieta ? <>{r.pieta > 0 ? '+' : '−'} {euro.format(Math.abs(r.pieta))}</> : '—'}</td>
                  <td data-label="Spese" className="negative">{money(r.out)}</td>
                  <td data-label="Saldo finale" className="final">{money(r.final, true)}</td>
                </tr>
                {isOpen && <tr className="detail-row"><td colSpan={6}>
                  <div className="balance-detail">
                    <div>
                      <h3>Per chiesa</h3>
                      {r.byChurch.size ? <table className="mini-table"><thead><tr><th></th><th>Entrate</th><th>Uscite</th><th>Netto</th></tr></thead><tbody>
                        {[...r.byChurch.entries()].sort((a, b) => churchName(a[0]).localeCompare(churchName(b[0]))).map(([id, f]) =>
                          <tr key={id || 'none'}><td>{churchName(id)}</td><td>{money(f.in)}</td><td>{money(f.out)}</td><td>{money(round2(f.in - f.out), true)}</td></tr>)}
                      </tbody></table> : <p className="pos-note">Nessun movimento nel periodo.</p>}
                    </div>
                    <div>
                      <h3>Per voce</h3>
                      {r.byCategory.size ? <table className="mini-table"><thead><tr><th></th><th>Entrate</th><th>Uscite</th></tr></thead><tbody>
                        {[...r.byCategory.entries()].sort((a, b) => (categoryLabel(data, a[0]) || '~').localeCompare(categoryLabel(data, b[0]) || '~')).map(([id, f]) =>
                          <tr key={id || 'none'}><td>{categoryLabel(data, id) || 'Senza voce'}</td><td>{money(f.in)}</td><td>{money(f.out)}</td></tr>)}
                        {r.pieta !== 0 && <tr className="pieta-row"><td>{PIETA_LABEL} ({rule.percent}%)</td><td>{r.pieta > 0 ? money(r.pieta) : '—'}</td><td>{r.pieta < 0 ? money(-r.pieta) : '—'}</td></tr>}
                      </tbody></table> : <p className="pos-note">Nessun movimento nel periodo.</p>}
                    </div>
                    {r.pietaCheck.length > 0 && <div className="pieta-check">
                      <h3>Base del {rule.percent}% — quali entrate contano</h3>
                      <table className="mini-table"><tbody>
                        {r.pietaCheck.map(c => <tr key={`${c.status}|${c.categoryId}`} className={c.status === 'included' ? 'included' : 'skipped'}>
                          <td>{c.categoryId ? categoryLabel(data, c.categoryId) || 'Voce eliminata' : 'Senza voce'}</td>
                          <td>{PIETA_STATUS_TEXT[c.status]}</td>
                          <td>{money(c.amount)}</td>
                        </tr>)}
                      </tbody></table>
                      <p className="pos-note">Contano solo le entrate con le voci della regola ({data.categories.filter(c => rule.categoryIds.includes(c.id)).map(c => categoryLabel(data, c.id)).join(', ') || 'nessuna'}): per cambiarle usa “Regola {rule.percent}%”.</p>
                    </div>}
                  </div>
                </td></tr>}
              </Fragment>
            })}</tbody>
            <tfoot><tr><td>Totale</td><td data-label="Saldo iniziale">{money(result.total.initial, true)}</td><td data-label="Entrate">{money(result.total.in)}</td><td data-label={`${rule.percent}% Opera della pietà`} className="pieta-cell">{totalPaid ? `${euro.format(totalPaid)} → cassa` : '—'}</td><td data-label="Spese">{money(result.total.out)}</td><td data-label="Saldo finale" className="final">{money(result.total.final, true)}</td></tr></tfoot>
          </table>
        </div>
        <div className="table-footer">
          <span className={result.balanced ? 'ok-text' : 'warn-text'}>{result.balanced
            ? `Quadratura con l'estratto: entrate ${euro.format(result.bank.in)} · spese ${euro.format(result.bank.out)}`
            : `Attenzione: i totali non coincidono con l'estratto (entrate ${euro.format(result.bank.in)} · spese ${euro.format(result.bank.out)})`}</span>
          <span>{formatISO(period.range.from)} – {formatISO(period.range.to)}</span>
        </div>
      </>}
    </section>
  </>
}

function OpeningModal({ data, onClose, onSave }: {
  data: DataState; onClose: () => void; onSave: (openingDate: string, amounts: Record<string, number>) => void
}) {
  const [date, setDate] = useState(data.openingDate)
  const [texts, setTexts] = useState<Record<string, string>>(() =>
    Object.fromEntries(data.sectors.map(s => [s.id, s.openingBalance ? String(s.openingBalance).replace('.', ',') : ''])))
  const amounts = Object.fromEntries(data.sectors.map(s => [s.id, parseSignedAmount(texts[s.id] || '')]))
  const total = round2(Object.values(amounts).reduce((s, n) => s + n, 0))
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal small-modal">
      <div className="modal-header"><div><span>CONTI VIRTUALI</span><h2>Saldi di apertura</h2><p>Il saldo di ogni settore alla data di partenza. Da lì in poi i saldi sono calcolati dai movimenti.</p></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body">
        <label className="field"><span>Data di partenza</span><input type="date" value={date} onChange={e => setDate(e.target.value)}/></label>
        <div className="opening-list">
          {data.sectors.map(s => <label key={s.id} className="opening-row"><span>{s.name}</span>
            <input className="pos-input amount-input" inputMode="decimal" placeholder="0,00" value={texts[s.id] || ''} onChange={e => setTexts(t => ({ ...t, [s.id]: e.target.value }))}/></label>)}
          {!data.sectors.length && <p className="pos-note">Nessun settore: creali nella pagina Settori.</p>}
        </div>
        <div className="opening-total"><span>Totale</span><b>{euro.format(total)}</b></div>
      </div>
      <div className="modal-footer"><button className="secondary" onClick={onClose}>Annulla</button><button className="primary" disabled={!date} onClick={() => onSave(date, amounts)}>Salva</button></div>
    </div>
  </div>
}

/**
 * Report for one sector over a period. The summary reads top to bottom like the user's diagram:
 * deposits and SumUp → minus the share for the Opera della pietà → what is left → other income → expenses → balance.
 */
function ReportPage({ data, lookup, onPieta }: { data: DataState; lookup: Lookup; onPieta: () => void }) {
  const period = usePeriod(data.movements)
  const result = useSectorBalances(data, lookup, period)
  const rule = pietaRule(data)
  const sorted = [...data.sectors].sort((a, b) => Number(a.id === rule.sectorId) - Number(b.id === rule.sectorId) || a.name.localeCompare(b.name))
  const [sectorChoice, setSectorChoice] = useState<string | null>(null)
  const sectorId = sectorChoice ?? sorted[0]?.id ?? UNASSIGNED
  const [openVoce, setOpenVoce] = useState<string | null>(null)
  const row = result?.rows.find(r => r.sectorId === sectorId)
  const sectorName = (id: string) => id === UNASSIGNED ? 'Non assegnato' : data.sectors.find(s => s.id === id)?.name || 'Settore eliminato'
  const churchName = (id: string) => id ? data.churches.find(c => c.id === id)?.name || 'Chiesa eliminata' : 'Senza chiesa'
  const money = (n: number, signed = false) => <span className={cn('money', signed && n < 0 && 'neg')}>{euro.format(n)}</span>
  const isFund = Boolean(result?.pietaActive) && sectorId === rule.sectorId
  const pays = Boolean(result?.pietaActive) && !isFund && sectorId !== UNASSIGNED && !rule.excludedSectorIds.includes(sectorId)
  const shareLabel = `${rule.percent}% ${PIETA_LABEL}`

  // Summary, in the order the money moves.
  type Step = { label: string; amount: number; kind: 'base' | 'minus' | 'plus' | 'result'; note?: string }
  const steps: Step[] = []
  if (row) {
    const share = round2(-row.pieta)
    const balance = round2(row.in + row.pieta - row.out)
    if (pays) {
      steps.push(
        { label: 'Versamenti e SumUp', amount: row.pietaBase, kind: 'base' },
        { label: shareLabel, amount: share, kind: 'minus', note: 'tolto prima delle spese, va alla cassa' },
        { label: 'Disponibile dopo il ' + rule.percent + '%', amount: round2(row.pietaBase - share), kind: 'result' },
        { label: 'Altre entrate', amount: round2(row.in - row.pietaBase), kind: 'plus', note: 'bonifici, fondo biblico…' },
        { label: 'Spese', amount: row.out, kind: 'minus' },
        { label: 'Saldo del periodo', amount: balance, kind: 'result' },
      )
    } else if (isFund) {
      steps.push(
        { label: `Ricevuto dai settori (${rule.percent}%)`, amount: row.pieta, kind: 'base' },
        { label: 'Altre entrate', amount: row.in, kind: 'plus' },
        { label: 'Spese', amount: row.out, kind: 'minus' },
        { label: 'Saldo del periodo', amount: balance, kind: 'result' },
      )
    } else {
      steps.push(
        { label: 'Entrate', amount: row.in, kind: 'base', note: sectorId === UNASSIGNED ? undefined : `non versa il ${rule.percent}%` },
        { label: 'Spese', amount: row.out, kind: 'minus' },
        { label: 'Saldo del periodo', amount: balance, kind: 'result' },
      )
    }
  }

  // Voci split into income and expenses (by their flow in the period), each grouped like the voci.
  type Line = { id: string; label: string; flow: { in: number; out: number } }
  const groupName = (id: string) => data.groups.find(g => g.id === data.categories.find(c => c.id === id)?.groupId)?.name || 'Senza gruppo'
  const lines: Line[] = [...(row?.byCategory.entries() || [])]
    .map(([id, flow]) => ({ id, label: data.categories.find(c => c.id === id)?.name || 'Senza voce', flow }))
  const side = (income: boolean) => {
    const own = lines.filter(l => (l.flow.in >= l.flow.out) === income)
    const titles = [...new Set(own.map(l => groupName(l.id)))].sort((a, b) => a === 'Senza gruppo' ? 1 : b === 'Senza gruppo' ? -1 : a.localeCompare(b))
    return titles.map(title => ({ title, lines: own.filter(l => groupName(l.id) === title).sort((a, b) => a.label.localeCompare(b.label)) }))
  }
  const incomeSections = side(true)
  const expenseSections = side(false)
  const sum = (ls: Line[], pick: 'in' | 'out') => round2(ls.reduce((s, l) => s + l.flow[pick], 0))

  const lineRows = (l: Line) => {
    const isOpen = openVoce === l.id
    const churches = [...(row?.byCategoryChurch.get(l.id)?.entries() || [])].sort((a, b) => (b[1].in + b[1].out) - (a[1].in + a[1].out))
    return <Fragment key={l.id || 'none'}>
      <tr className={cn(isOpen && 'is-open')}>
        <td><button type="button" className="sector-toggle" aria-expanded={isOpen} disabled={!churches.length} onClick={() => setOpenVoce(isOpen ? null : l.id)}>
          <span className="description-chevron">{churches.length > 0 && <Icon name="chevron" size={14}/>}</span>
          <span><strong>{l.label}</strong></span>
        </button></td>
        <td className="positive">{l.flow.in ? money(l.flow.in) : '—'}</td>
        <td className="negative">{l.flow.out ? money(l.flow.out) : '—'}</td>
        <td>{money(round2(l.flow.in - l.flow.out), true)}</td>
      </tr>
      {isOpen && churches.map(([key, f]) => <tr key={key || 'none'} className="report-church">
        <td>{churchName(key)}</td><td>{f.in ? money(f.in) : '—'}</td><td>{f.out ? money(f.out) : '—'}</td><td>{money(round2(f.in - f.out), true)}</td>
      </tr>)}
    </Fragment>
  }
  const section = (title: string, ls: Line[]) => <tbody key={title}>
    <tr className="report-group"><td colSpan={4}>{title}</td></tr>
    {ls.map(lineRows)}
    <tr className="report-subtotal"><td>Totale {title.toLowerCase()}</td><td>{money(sum(ls, 'in'))}</td><td>{money(sum(ls, 'out'))}</td><td>{money(round2(sum(ls, 'in') - sum(ls, 'out')), true)}</td></tr>
  </tbody>
  const pietaOpen = openVoce === '__pieta'
  const pietaRow = row && row.pieta !== 0 && <tbody key="pieta">
    <tr className="report-group pieta-group"><td colSpan={4}>{isFund ? `Ricevuto dai settori (${rule.percent}%)` : `${rule.percent}% Opera della pietà — prima delle spese`}</td></tr>
    <tr className={cn('pieta-row', pietaOpen && 'is-open')}>
      <td><button type="button" className="sector-toggle" aria-expanded={pietaOpen} disabled={!isFund} onClick={() => setOpenVoce(pietaOpen ? null : '__pieta')}>
        <span className="description-chevron">{isFund && <Icon name="chevron" size={14}/>}</span>
        <span><strong>{PIETA_LABEL}</strong><small>{isFund ? 'dai conti virtuali dei settori' : `${rule.percent}% di ${euro.format(row.pietaBase)} di versamenti e SumUp`}</small></span>
      </button></td>
      <td className="positive">{row.pieta > 0 ? money(row.pieta) : '—'}</td>
      <td className="negative">{row.pieta < 0 ? money(-row.pieta) : '—'}</td>
      <td>{money(row.pieta, true)}</td>
    </tr>
    {pietaOpen && [...row.pietaFrom.entries()].sort((a, b) => b[1] - a[1]).map(([id, amount]) => <tr key={id} className="report-church">
      <td>{sectorName(id)}</td><td>{money(amount)}</td><td>—</td><td>{money(amount)}</td>
    </tr>)}
  </tbody>

  const exportExcel = () => {
    if (!row) return
    const aoa: (string | number)[][] = [['Report per settore', sectorName(sectorId)], ['Periodo', period.label], []]
    for (const s of steps) aoa.push([s.kind === 'minus' ? `− ${s.label}` : s.kind === 'plus' ? `+ ${s.label}` : s.kind === 'result' ? `= ${s.label}` : s.label, s.kind === 'minus' ? -s.amount : s.amount])
    aoa.push([], ['Gruppo', 'Voce', 'Entrate', 'Uscite', 'Netto'])
    for (const s of incomeSections) for (const l of s.lines) aoa.push([s.title, l.label, l.flow.in, l.flow.out, round2(l.flow.in - l.flow.out)])
    if (row.pieta) aoa.push(['', `${rule.percent}% ${PIETA_LABEL}`, Math.max(row.pieta, 0), Math.max(-row.pieta, 0), row.pieta])
    for (const s of expenseSections) for (const l of s.lines) aoa.push([s.title, l.label, l.flow.in, l.flow.out, round2(l.flow.in - l.flow.out)])
    const sheet = XLSX.utils.aoa_to_sheet(aoa)
    sheet['!cols'] = [{ wch: 34 }, { wch: 46 }, { wch: 14 }, { wch: 14 }, { wch: 14 }]
    const book = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(book, sheet, 'Report')
    XLSX.writeFile(book, `Report ${sectorName(sectorId)} - ${period.label}.xlsx`.replace(/[\\/:*?"<>|]/g, '-'))
  }

  return <>
    <section className="page-heading registry-heading">
      <div><p className="eyebrow">ANALISI</p><h1>Report per settore</h1><p>Quanto ogni settore ha ricevuto, versato all'Opera della pietà e speso in ogni voce nel periodo scelto.</p></div>
      <div className="heading-actions">
        <button className="secondary" onClick={onPieta}><Icon name="edit" size={16}/>Regola {data.pietaPercent}%</button>
        <button className="primary" disabled={!row} onClick={exportExcel}><Icon name="file" size={16}/>Esporta Excel</button>
      </div>
    </section>
    <section className="registry-card">
      <div className="registry-tools period-tools">
        <label className="fee-setting"><span>Settore</span>
          <select className="row-select" value={sectorId} onChange={e => { setSectorChoice(e.target.value); setOpenVoce(null) }}>
            {sorted.map(s => <option key={s.id} value={s.id}>{s.name}{s.id === rule.sectorId ? ' (cassa)' : ''}</option>)}
            <option value={UNASSIGNED}>Non assegnato</option>
          </select>
        </label>
        <PeriodPicker period={period}/>
      </div>
      {!period.valid && <p className="balance-note warn">Scegli un periodo valido (la data “dal” deve precedere la data “al”).</p>}
      {!data.sectors.length && <p className="balance-note warn">Nessun settore: creali nella pagina Settori e assegna le chiese.</p>}
      {row && <>
        <ol className="waterfall">
          {steps.map((s, i) => <li key={i} className={s.kind}>
            <span className="waterfall-sign">{s.kind === 'minus' ? '−' : s.kind === 'plus' ? '+' : s.kind === 'result' ? '=' : ''}</span>
            <span className="waterfall-label">{s.label}{s.note && <small>{s.note}</small>}</span>
            <strong className={cn(s.kind === 'result' && s.amount < 0 && 'neg')}>{euro.format(s.amount)}</strong>
          </li>)}
        </ol>
        {lines.length || row.pieta ? <div className="table-wrap">
          <table className="balance-table report-table">
            <thead><tr><th>Voce</th><th>Entrate</th><th>Uscite</th><th>Netto</th></tr></thead>
            {incomeSections.map(s => section(s.title, s.lines))}
            {pietaRow}
            {expenseSections.map(s => section(s.title, s.lines))}
            <tfoot><tr><td>Saldo del periodo</td><td>{money(round2(row.in + Math.max(row.pieta, 0)))}</td><td>{money(round2(row.out + Math.max(-row.pieta, 0)))}</td><td>{money(round2(row.in + row.pieta - row.out), true)}</td></tr></tfoot>
          </table>
        </div> : <div className="empty-state"><Icon name="search" size={28}/><strong>Nessun movimento nel periodo</strong><span>Prova un altro mese o un altro settore.</span></div>}
        <div className="table-footer"><span>{row.movements} movimenti nel periodo · {sectorName(sectorId)}</span><span>{formatISO(period.range.from)} – {formatISO(period.range.to)}</span></div>
      </>}
    </section>
  </>
}

function PietaModal({ data, onClose, onSave }: {
  data: DataState; onClose: () => void
  onSave: (patch: Pick<DataState, 'pietaPercent' | 'pietaSectorId' | 'pietaExcludedSectorIds' | 'pietaCategoryIds'>) => void
}) {
  const [percentText, setPercentText] = useState(String(data.pietaPercent).replace('.', ','))
  const [sectorId, setSectorId] = useState(data.pietaSectorId)
  const [ids, setIds] = useState(() => new Set(pietaBaseCategories(data)))
  const [excluded, setExcluded] = useState(() => new Set(pietaRule(data).excludedSectorIds))
  const percent = parseAmount(percentText)
  const auto = pietaRule({ ...data, pietaSectorId: '' }).sectorId
  const fundId = sectorId || auto
  const toggle = (id: string, on: boolean) => setIds(prev => { const next = new Set(prev); if (on) next.add(id); else next.delete(id); return next })
  const toggleExcluded = (id: string, on: boolean) => setExcluded(prev => { const next = new Set(prev); if (on) next.add(id); else next.delete(id); return next })
  const groupsWithVoci = [...data.groups.map(g => ({ id: g.id, name: g.name })), { id: '', name: 'Senza gruppo' }]
    .map(g => ({ ...g, voci: data.categories.filter(c => g.id ? c.groupId === g.id : !data.groups.some(x => x.id === c.groupId)) }))
    .filter(g => g.voci.length)
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal pos-modal">
      <div className="modal-header"><div><span>REGOLA</span><h2>{PIETA_LABEL}</h2><p>Prima delle spese, ogni settore versa alla cassa dell'Opera della pietà questa parte dei suoi versamenti e SumUp. È un calcolo: i movimenti bancari non cambiano.</p></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body pos-modal-body">
        <label className="field"><span>Percentuale</span><input value={percentText} onChange={e => setPercentText(e.target.value)} inputMode="decimal"/></label>
        <label className="field"><span>Cassa che riceve</span>
          <select value={sectorId} onChange={e => setSectorId(e.target.value)}>
            <option value="">Automatico: {auto ? data.sectors.find(s => s.id === auto)?.name : 'nessun settore “Opera della pietà” trovato'}</option>
            {data.sectors.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <div className="field"><span>Settori che non versano</span>
          <section className="pos-day">
            {data.sectors.filter(s => s.id !== fundId).map(s => <label key={s.id} className="pos-tx">
              <input type="checkbox" checked={excluded.has(s.id)} onChange={e => toggleExcluded(s.id, e.target.checked)}/>
              <span className="pos-tx-name">{s.name}</span>
            </label>)}
          </section>
        </div>
        <div className="field"><span>Entrate su cui si calcola (versamenti e SumUp)</span>
          {groupsWithVoci.map(g => <section className="pos-day" key={g.id || 'none'}>
            <div className="pos-day-head"><strong>{g.name}</strong></div>
            {g.voci.map(v => <label key={v.id} className="pos-tx">
              <input type="checkbox" checked={ids.has(v.id)} onChange={e => toggle(v.id, e.target.checked)}/>
              <span className="pos-tx-name">{v.name}</span>
            </label>)}
          </section>)}
        </div>
      </div>
      <div className="modal-footer"><button className="secondary" onClick={onClose}>Annulla</button>
        <button className="primary" disabled={!(percent >= 0 && percent <= 100)} onClick={() => onSave({ pietaPercent: round2(percent), pietaSectorId: fundId, pietaExcludedSectorIds: [...excluded].filter(id => id !== fundId), pietaCategoryIds: [...ids] })}>Salva</button></div>
    </div>
  </div>
}

/** All voci as options, grouped like in the movements table. */
function categoryOptions(data: Pick<DataState, 'categories' | 'groups'>) {
  const ungrouped = data.categories.filter(c => !data.groups.some(g => g.id === c.groupId))
  return <>
    {data.groups.map(g => {
      const items = data.categories.filter(c => c.groupId === g.id)
      return items.length ? <optgroup key={g.id} label={g.name}>{items.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup> : null
    })}
    {ungrouped.length > 0 && <optgroup label="Senza gruppo">{ungrouped.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>}
  </>
}

function categoryLabel(data: Pick<DataState, 'categories' | 'groups'>, id: string) {
  const category = data.categories.find(c => c.id === id)
  if (!category) return ''
  const group = data.groups.find(g => g.id === category.groupId)
  return group ? `${group.name} · ${category.name}` : category.name
}

/** Filter by voce contabile, grouped like the choice in each row. */
function VoceFilter({ data, value, onChange }: { data: Pick<DataState, 'categories' | 'groups'>; value: string; onChange: (id: string) => void }) {
  const ungrouped = data.categories.filter(c => !data.groups.some(g => g.id === c.groupId))
  // A voce deleted while it was the filter goes back to "all" instead of leaving an empty list.
  const missing = value !== 'all' && value !== '' && !data.categories.some(c => c.id === value)
  useEffect(() => { if (missing) onChange('all') }, [missing, onChange])
  return <select aria-label="Voce contabile" value={value} onChange={e => onChange(e.target.value)}>
    <option value="all">Tutte le voci</option><option value="">Senza voce</option>
    {data.groups.map(g => {
      const items = data.categories.filter(c => c.groupId === g.id)
      return items.length > 0 && <optgroup key={g.id} label={g.name}>{items.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>
    })}
    {ungrouped.length > 0 && <optgroup label="Senza gruppo">{ungrouped.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</optgroup>}
  </select>
}

/**
 * Row colour from the voce. Income by name: deposits yellow, POS green, bank transfers blue, the rest light blue.
 * Expenses red, giroconti (groups valid both ways) violet. No voce = no colour.
 */
function voceTone(data: Pick<DataState, 'categories' | 'groups'>, m: Movement) {
  const category = data.categories.find(c => c.id === m.categoryId)
  if (!category) return ''
  const kind = data.groups.find(g => g.id === category.groupId)?.kind || m.direction
  if (kind !== 'in') return `voce-row voce-${kind}`
  const name = normalizeWords(category.name)
  return `voce-row voce-${/^DEPOSIT/.test(name) ? 'deposit' : /^POS\b/.test(name) ? 'pos' : /^BONIFIC/.test(name) ? 'transfer' : 'in'}`
}

function SuppliersPage({ data, onAdd, onEdit, onDelete, onFeeCategory, onFeeChurch, onAttach }: {
  data: DataState; onAdd: () => void; onEdit: (s: Supplier) => void; onDelete: (s: Supplier) => void
  onFeeCategory: (id: string) => void; onFeeChurch: (id: string) => void; onAttach: (s: Supplier) => void
}) {
  const [query, setQuery] = useState('')
  const q = normalizeWords(query)
  const churchName = (id: string) => data.churches.find(c => c.id === id)?.name || ''
  const items = data.suppliers
    .filter(s => !q || normalizeWords(`${s.name} ${churchName(s.churchId)} ${categoryLabel(data, s.categoryId)}`).includes(q))
    .sort((a, b) => a.name.localeCompare(b.name))
  const usage = useMemo(() => {
    const count = new Map<string, number>()
    for (const m of data.movements) {
      const s = matchSupplier(m, data.suppliers)
      if (s) count.set(s.id, (count.get(s.id) || 0) + 1)
    }
    return count
  }, [data.movements, data.suppliers])

  return <>
    <section className="page-heading registry-heading">
      <div><p className="eyebrow">AUTOMATISMI</p><h1>Fornitori</h1><p>Spese ripetitive già note, come gli affitti: il nome del beneficiario nell'estratto dà la chiesa e la voce.</p></div>
      <button className="primary" onClick={onAdd}><Icon name="plus" size={17}/>Aggiungi fornitore</button>
    </section>
    <section className="registry-card">
      <div className="registry-tools">
        <div className="search"><Icon name="search" size={17}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Cerca fornitore, chiesa o voce..."/></div>
        <label className="fee-setting" title="Vale per tutte le righe “Commissioni” dell'estratto, anche senza fornitore"><span>Voce per tutte le commissioni</span>
          <select className={cn('row-select', !data.supplierFeeCategoryId && 'empty')} value={data.supplierFeeCategoryId} onChange={e => onFeeCategory(e.target.value)}>
            <option value="">Nessuna (solo la chiesa)</option>{categoryOptions(data)}
          </select>
        </label>
        <label className="fee-setting" title="Tutte le righe “Commissioni” vanno su questa chiesa"><span>Chiesa per tutte le commissioni</span>
          <select className={cn('row-select', !data.feeChurchId && 'empty')} value={data.feeChurchId} onChange={e => onFeeChurch(e.target.value)}>
            <option value="">Quella del fornitore</option>{data.churches.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
      </div>
      <div className="registry-list">
        {items.map(s => {
          const church = churchName(s.churchId)
          const voce = categoryLabel(data, s.categoryId)
          const n = usage.get(s.id) || 0
          return <div className="registry-row" key={s.id}>
            <div className="entity-icon"><Icon name="receipt"/></div>
            <div className="entity-name"><strong>{s.name}</strong>
              <span>{s.match?.trim() ? `Solo per: ${s.match} · ` : ''}{church || 'Chiesa da scegliere'} · {voce || 'Nessuna voce'}</span>
            </div>
            <span className={cn('sector-badge', !n && 'muted')}>{n} {n === 1 ? 'movimento' : 'movimenti'}</span>
            <div className="row-actions"><AttachButton count={attachmentsOf(data.attachments, 'supplier', s.id).length} onClick={() => onAttach(s)}/><button title="Modifica" onClick={() => onEdit(s)}><Icon name="edit" size={17}/></button><button title="Elimina" className="danger" onClick={() => onDelete(s)}><Icon name="trash" size={17}/></button></div>
          </div>
        })}
        {!items.length && <div className="empty-state"><Icon name="search" size={28}/><strong>Nessun fornitore trovato</strong><span>Prova a modificare la ricerca.</span></div>}
      </div>
    </section>
  </>
}

/** ESA meter codes → church. Bills are split by these when their payment is matched. */
function UtilitiesPage({ data, onAdd, onEdit, onDelete, onImport, onAttach }: {
  data: DataState; onAdd: (code?: string) => void; onEdit: (u: Utility) => void; onDelete: (u: Utility) => void; onImport: () => void
  onAttach: (u: Utility) => void
}) {
  const [query, setQuery] = useState('')
  const q = normalizeWords(query)
  const bills = data.posTransactions.filter(t => t.source === 'bill')
  const billCount = (code: string) => bills.filter(b => normalizeWords(b.code || '') === normalizeWords(code)).length
  const known = new Set(data.utilities.map(u => normalizeWords(u.code)))
  const unknownCodes = [...new Set(bills.map(b => b.code || '').filter(c => c && !known.has(normalizeWords(c))))].sort()
  const churchName = (id: string) => data.churches.find(c => c.id === id)?.name || ''
  const items = data.utilities
    .filter(u => !q || normalizeWords(`${u.code} ${u.name} ${churchName(u.churchId)}`).includes(q))
    .sort((a, b) => a.code.localeCompare(b.code))
  return <>
    <section className="page-heading registry-heading">
      <div><p className="eyebrow">AUTOMATISMI</p><h1>Utenze luce e gas</h1><p>Ogni codice utenza ESA appartiene a una chiesa: le fatture di ogni mese vengono ripartite così quando arriva il pagamento.</p></div>
      <div className="heading-actions">
        <button className="secondary" onClick={onImport}><Icon name="upload" size={16}/>Importa codici o fatture</button>
        <button className="primary" onClick={() => onAdd()}><Icon name="plus" size={16}/>Aggiungi utenza</button>
      </div>
    </section>
    <section className="registry-card">
      {unknownCodes.length > 0 && <div className="balance-note warn">
        Codici nelle fatture senza chiesa: {unknownCodes.map(code => <button key={code} type="button" className="link-button inline" onClick={() => onAdd(code)}>{code}</button>)}
      </div>}
      <div className="registry-tools">
        <div className="search"><Icon name="search" size={17}/><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Cerca codice, utenza o chiesa..."/></div>
        <span>{data.utilities.length} codici · {bills.length} fatture importate</span>
      </div>
      <div className="registry-list">
        {items.map(u => {
          const n = billCount(u.code)
          return <div className="registry-row" key={u.id}>
            <div className="entity-icon"><Icon name="bolt"/></div>
            <div className="entity-name"><strong>{u.code}{u.name && ` · ${u.name}`}</strong><span>{churchName(u.churchId) || 'Chiesa da scegliere'}</span></div>
            <span className={cn('sector-badge', !n && 'muted')}>{n} {n === 1 ? 'fattura' : 'fatture'}</span>
            <div className="row-actions"><AttachButton count={attachmentsOf(data.attachments, 'utility', u.id).length} onClick={() => onAttach(u)}/><button title="Modifica" onClick={() => onEdit(u)}><Icon name="edit" size={17}/></button><button title="Elimina" className="danger" onClick={() => onDelete(u)}><Icon name="trash" size={17}/></button></div>
          </div>
        })}
        {!items.length && <div className="empty-state"><Icon name="bolt" size={28}/><strong>Nessuna utenza</strong><span>Importa il file “Codici utenze” con il pulsante in alto.</span></div>}
      </div>
    </section>
  </>
}

function UtilityModal({ utility, initialCode, data, onClose, onSave }: {
  utility?: Utility; initialCode?: string; data: DataState; onClose: () => void; onSave: (u: Utility) => void
}) {
  const [code, setCode] = useState(utility?.code || initialCode || '')
  const [name, setName] = useState(utility?.name || '')
  const [churchId, setChurchId] = useState(utility?.churchId || '')
  const duplicate = data.utilities.some(u => u.id !== utility?.id && normalizeWords(u.code) === normalizeWords(code))
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal small-modal">
      <div className="modal-header"><div><span>{utility ? 'MODIFICA' : 'NUOVA UTENZA'}</span><h2>{utility ? 'Modifica utenza' : 'Aggiungi utenza'}</h2></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body">
        <label className="field"><span>Codice utenza</span><input autoFocus value={code} onChange={e => setCode(e.target.value)} placeholder="Es. E2092292"/>
          {duplicate && <small className="field-hint error">Questo codice esiste già.</small>}</label>
        <label className="field"><span>Cosa è</span><input value={name} onChange={e => setName(e.target.value)} placeholder="Es. Luce Torino"/></label>
        <label className="field"><span>Chiesa</span><select value={churchId} onChange={e => setChurchId(e.target.value)}>
          <option value="">Seleziona chiesa</option>{data.churches.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
      </div>
      <div className="modal-footer"><button className="secondary" onClick={onClose}>Annulla</button>
        <button className="primary" disabled={!code.trim() || !churchId || duplicate} onClick={() => onSave({ id: utility?.id || `ut-${code.trim()}`, code: code.trim(), name: name.trim(), churchId })}>Salva</button></div>
    </div>
  </div>
}

function SupplierModal({ supplier, data, onClose, onSave }: {
  supplier?: Supplier; data: DataState; onClose: () => void; onSave: (s: Supplier) => void
}) {
  const [name, setName] = useState(supplier?.name || '')
  const [churchId, setChurchId] = useState(supplier?.churchId || '')
  const [categoryId, setCategoryId] = useState(supplier?.categoryId || '')
  // "Voce only if the text contains…" is no longer shown; the value a rule already has (rents: "affitto, canone") is kept.
  const keywords = supplier?.keywords ?? ''
  const [match, setMatch] = useState(supplier?.match ?? '')
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal small-modal">
      <div className="modal-header"><div><span>{supplier ? 'MODIFICA' : 'NUOVO FORNITORE'}</span><h2>{supplier ? 'Modifica fornitore' : 'Aggiungi fornitore'}</h2></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body">
        <label className="field"><span>Nome del beneficiario</span><input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Es. RHANNOUDI KHALID"/>
          <small className="field-hint">Come compare dopo “Beneficiario” nell'estratto. Bastano le parole che lo distinguono.</small></label>
        <label className="field"><span>Chiesa</span><select value={churchId} onChange={e => setChurchId(e.target.value)}>
          <option value="">Seleziona chiesa</option>{data.churches.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <label className="field"><span>Voce</span><select value={categoryId} onChange={e => setCategoryId(e.target.value)}>
          <option value="">Nessuna (solo la chiesa)</option>{categoryOptions(data)}</select></label>
        <label className="field"><span>Applica solo se la causale contiene</span><input value={match} onChange={e => setMatch(e.target.value)} placeholder="Es. numero di contratto: 2931286 (vuoto = tutti i pagamenti)"/>
          <small className="field-hint">Per fornitori con più contratti (es. Verisure): crea una regola per contratto, ognuna con il suo numero e la sua chiesa. I pagamenti senza questo testo non vengono toccati.</small></label>
      </div>
      <div className="modal-footer"><button className="secondary" onClick={onClose}>Annulla</button>
        <button className="primary" disabled={!normalizeWords(name) || !churchId} onClick={() => onSave({ id: supplier?.id || uid(), name: name.trim(), churchId, categoryId, keywords: keywords.trim(), match: match.trim() })}>Salva</button></div>
    </div>
  </div>
}

function GroupModal({ group, onClose, onSave }: { group?: Group; onClose: () => void; onSave: (name: string, kind: GroupKind) => void }) {
  const [name, setName] = useState(group?.name || '')
  const [kind, setKind] = useState<GroupKind>(group?.kind || 'out')
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal small-modal">
      <div className="modal-header"><div><span>{group ? 'MODIFICA' : 'NUOVO GRUPPO'}</span><h2>{group ? 'Modifica gruppo' : 'Aggiungi gruppo'}</h2></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body">
        <label className="field"><span>Nome</span><input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="Es. GIROCONTI"/></label>
        <label className="field"><span>Tipo</span><select value={kind} onChange={e => setKind(e.target.value as GroupKind)}>
          {groupKinds.map(k => <option key={k} value={k}>{groupKindLabel[k]}</option>)}
        </select></label>
      </div>
      <div className="modal-footer"><button className="secondary" onClick={onClose}>Annulla</button><button className="primary" disabled={!name.trim()} onClick={() => onSave(name, kind)}>Salva</button></div>
    </div>
  </div>
}

function EntityModal({ type, entity, initialGroupId, sectors, groups, onClose, onSave }: {
  type: 'churches' | 'categories' | 'sectors'; entity?: Entity; initialGroupId?: string; sectors: Entity[]; groups: Group[]
  onClose: () => void; onSave: (name: string, linkId?: string, cards?: string[]) => void
}) {
  const [cardsText, setCardsText] = useState((entity?.cards || []).join('\n'))
  const cards = [...new Set(cardsText.split(/[\n,;]+/).map(normalizeCard).filter(Boolean))]
  const invalid = cardsText.split(/[\n,;]+/).filter(s => s.trim() && !normalizeCard(s))
  const [name, setName] = useState(entity?.name || '')
  const [sectorId, setSectorId] = useState(entity?.sectorId || '')
  const [groupId, setGroupId] = useState(entity?.groupId || initialGroupId || '')
  const label = type === 'churches' ? 'chiesa' : type === 'categories' ? 'voce contabile' : 'settore'
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal small-modal">
      <div className="modal-header"><div><span>{entity ? 'MODIFICA' : 'NUOVO ELEMENTO'}</span><h2>{entity ? `Modifica ${label}` : `Aggiungi ${label}`}</h2></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body">
        <label className="field"><span>Nome</span><input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder={`Nome ${label}`}/></label>
        {type === 'churches' && <label className="field"><span>Settore</span><select value={sectorId} onChange={e => setSectorId(e.target.value)}><option value="">Nessun settore</option>{sectors.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}</select></label>}
        {type === 'churches' && <label className="field"><span>Carte associate</span>
          <textarea rows={3} value={cardsText} onChange={e => setCardsText(e.target.value)} placeholder="Es. 6375530004937876 (una per riga)"/>
          <small className={cn('field-hint', invalid.length > 0 && 'error')}>{invalid.length
            ? `Numero non valido: ${invalid[0].trim()}`
            : 'I movimenti con “carta n. …” senza chiesa riceveranno questa chiesa.'}</small>
        </label>}
        {type === 'categories' && <label className="field"><span>Gruppo</span><select value={groupId} onChange={e => setGroupId(e.target.value)}><option value="">Senza gruppo</option>{groups.map(g => <option key={g.id} value={g.id}>{g.name} ({groupKindLabel[g.kind]})</option>)}</select></label>}
      </div>
      <div className="modal-footer"><button className="secondary" onClick={onClose}>Annulla</button><button className="primary" disabled={!name.trim() || invalid.length > 0} onClick={() => onSave(name, type === 'categories' ? groupId : sectorId, cards)}>Salva</button></div>
    </div>
  </div>
}

/**
 * Chooses which POS transactions make up a SumUp credit, plus manual adjustment lines.
 * The bank amount is shown read-only: only the POS side can change.
 */
function PosAdjustModal({ movement, data, lookup, onClose, onSave }: {
  movement: Movement; data: DataState; lookup: Lookup
  onClose: () => void; onSave: (txIds: string[], adjustments: PosAdjustment[]) => void
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set(movement.posTxIds || []))
  const [adjustments, setAdjustments] = useState<Array<PosAdjustment & { text: string }>>(() =>
    (movement.posAdjustments || []).map(a => ({ ...a, text: String(a.amount).replace('.', ',') })))
  // ESA payments list bills (by due date) of their type; SumUp credits list POS transactions (by payout day).
  const bill = billInfo(movement)
  const sameSource = (tx: PosTransaction) => bill ? tx.source === 'bill' && tx.kind === bill.kind : tx.source !== 'bill'
  const firstLinked = (movement.posTxIds || []).map(id => lookup.txById.get(id)?.payDate).find(Boolean)
  const center = bill?.dueDates[0] || payoutDate(movement) || firstLinked || bankDateISO(movement.date)
  const [range, setRange] = useState(3)
  const centerRef = useRef<HTMLElement>(null)
  // Open on this credit's payout day rather than on the oldest day shown.
  useEffect(() => { centerRef.current?.scrollIntoView({ block: 'start' }) }, [])
  const days = center ? [...Array.from({ length: range * 2 + 1 }, (_, i) => addDays(center, i - range)), ...(bill?.dueDates || [])] : []
  const visible = data.posTransactions.filter(tx => (sameSource(tx) && days.includes(tx.payDate)) || selected.has(tx.id))
  const isDue = (day: string) => bill ? bill.dueDates.includes(day) : day === center
  const unit = bill ? ['fattura', 'fatture'] : ['transazione', 'transazioni']
  const byDay = new Map<string, PosTransaction[]>()
  for (const tx of visible) byDay.set(tx.payDate, [...(byDay.get(tx.payDate) || []), tx])
  const dayList = [...byDay.keys()].sort()
  const owners = new Map(data.movements.map(m => [m.id, m]))
  const takenBy = (tx: PosTransaction) => tx.movementId && tx.movementId !== movement.id ? owners.get(tx.movementId) : undefined

  const selectedTotal = round2(data.posTransactions.filter(tx => selected.has(tx.id)).reduce((s, tx) => s + tx.net, 0))
  const adjustmentTotal = round2(adjustments.reduce((s, a) => s + parseSignedAmount(a.text), 0))
  const difference = round2(movement.amount - selectedTotal - adjustmentTotal)
  const toggle = (ids: string[], on: boolean) => setSelected(prev => {
    const next = new Set(prev)
    for (const id of ids) if (on) next.add(id); else next.delete(id)
    return next
  })
  const updateAdjustment = (id: string, patch: Partial<PosAdjustment & { text: string }>) =>
    setAdjustments(list => list.map(a => a.id === id ? { ...a, ...patch } : a))
  const save = () => onSave(
    [...selected],
    adjustments.map(({ text, ...a }) => ({ ...a, amount: parseSignedAmount(text) })).filter(a => a.amount !== 0),
  )

  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal pos-modal">
      <div className="modal-header"><div><span>{bill ? 'RIPARTIZIONE FATTURE' : 'RIPARTIZIONE POS'}</span><h2>{bill ? `Aggiusta fatture ${bill.kind}` : 'Aggiusta POS'}</h2>
        <p>{movement.date} · {movement.description}{bill ? ` · scadenze ${bill.dueDates.map(formatISO).join(', ')}` : payoutDate(movement) && ` · pagamento del ${formatISO(payoutDate(movement))}`}</p></div>
        <button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body pos-modal-body">
        <p className="pos-note">L'importo dell'estratto non si modifica: scegli quali {bill ? 'fatture ESA' : 'transazioni del file POS'} compongono questo {bill ? 'pagamento' : 'accredito'} e, se serve, aggiungi una rettifica.</p>
        {!data.posTransactions.some(sameSource) && <div className="error-box">{bill ? 'Nessuna fattura ESA importata. Importa il file CSV delle fatture.' : 'Nessun file POS importato. Importa il file con il foglio “Transazioni”.'}</div>}
        {dayList.map(day => {
          const txs = byDay.get(day) || []
          const available = txs.filter(tx => !takenBy(tx))
          const allOn = available.length > 0 && available.every(tx => selected.has(tx.id))
          const daySum = round2(txs.reduce((s, tx) => s + tx.net, 0))
          return <section className="pos-day" key={day} ref={day === center ? centerRef : undefined}>
            <label className="pos-day-head">
              <input type="checkbox" checked={allOn} disabled={!available.length} onChange={e => toggle(available.map(tx => tx.id), e.target.checked)}/>
              <strong>{bill ? 'Scadenza' : 'Pagamento'} del {formatISO(day)}{isDue(day) && (bill ? ' · indicata nel pagamento' : ' · pagamento di questo accredito')}</strong>
              <span>{txs.length} {txs.length === 1 ? unit[0] : unit[1]} · {euro.format(daySum)}</span>
            </label>
            {txs.map(tx => {
              const other = takenBy(tx)
              return <label key={tx.id} className={cn('pos-tx', !!other && 'taken')}>
                <input type="checkbox" checked={selected.has(tx.id)} disabled={!!other} onChange={e => toggle([tx.id], e.target.checked)}/>
                <span className="pos-tx-name">{tx.comune || 'Senza comune'}<small>{tx.source === 'bill'
                  ? `${tx.code}${data.utilities.find(u => normalizeWords(u.code) === normalizeWords(tx.code || ''))?.name ? ` · ${data.utilities.find(u => normalizeWords(u.code) === normalizeWords(tx.code || ''))?.name}` : ''} · ${tx.description}`
                  : `${formatISO(tx.date)} · ${tx.id}${tx.description ? ` · ${tx.description}` : ''}`}{other && ` · già nel movimento del ${other.date} (${euro.format(other.amount)})`}</small></span>
                <span className="pos-amount">{euro.format(tx.net)}</span>
              </label>
            })}
          </section>
        })}
        {center && <button type="button" className="link-button" onClick={() => setRange(r => r + 3)}>Mostra altri giorni (±{range + 3})</button>}

        <section className="pos-day">
          <div className="pos-day-head"><strong>Rettifiche</strong><span>Per differenze che non vengono da transazioni (es. storno). Importo negativo per togliere.</span></div>
          {adjustments.map(a => <div className="pos-adjustment" key={a.id}>
            <select className={cn('row-select', !a.churchId && 'empty')} value={a.churchId} onChange={e => updateAdjustment(a.id, { churchId: e.target.value })}>
              <option value="">Seleziona chiesa</option>{data.churches.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <input className="pos-input amount-input" value={a.text} onChange={e => updateAdjustment(a.id, { text: e.target.value })} placeholder="0,00" inputMode="decimal"/>
            <input className="pos-input" value={a.note} onChange={e => updateAdjustment(a.id, { note: e.target.value })} placeholder="Nota"/>
            <button type="button" title="Togli rettifica" className="icon-button danger" onClick={() => setAdjustments(list => list.filter(x => x.id !== a.id))}><Icon name="trash" size={16}/></button>
          </div>)}
          <button type="button" className="link-button" onClick={() => setAdjustments(list => [...list, {
            id: uid(), churchId: '', amount: 0, note: '', text: difference ? String(difference).replace('.', ',') : '',
          }])}><Icon name="plus" size={14}/> Aggiungi rettifica{difference !== 0 && ` (${euro.format(difference)})`}</button>
        </section>
      </div>
      <div className="pos-summary">
        <span>{bill ? 'Pagamento estratto' : 'Accredito estratto'} <b>{euro.format(movement.amount)}</b></span>
        <span>{bill ? 'Fatture' : 'Transazioni'} <b>{euro.format(selectedTotal)}</b></span>
        <span>Rettifiche <b>{euro.format(adjustmentTotal)}</b></span>
        <span className={difference === 0 ? 'ok' : 'warn'}>Differenza <b>{euro.format(difference)}</b></span>
      </div>
      <div className="modal-footer">
        {(movement.posTxIds?.length || movement.posAdjustments?.length) ? <button className="secondary danger-text" onClick={() => onSave([], [])}>Annulla abbinamento</button> : null}
        <span className="spacer"/>
        <button className="secondary" onClick={onClose}>Annulla</button>
        <button className="primary" onClick={save}>Salva</button>
      </div>
    </div>
  </div>
}

/** Like parseAmount but keeps a leading minus (adjustments can remove money). */
function parseSignedAmount(text: string) {
  const negative = /^\s*[-−]/.test(text)
  const value = round2(Math.abs(parseAmount(text.replace(/[-−]/g, ''))))
  return negative ? -value : value
}

/** Date cell → "YYYY-MM-DD": Excel serial numbers, "2026-10-20", or Italian "20/10/2026". */
function cellDateISO(raw: unknown, text: unknown) {
  if (typeof raw === 'number') {
    const d = XLSX.SSF.parse_date_code(raw)
    if (d) return `${d.y}-${String(d.m).padStart(2, '0')}-${String(d.d).padStart(2, '0')}`
  }
  const s = String(text ?? raw ?? '').trim()
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (iso) return `${iso[1]}-${iso[2].padStart(2, '0')}-${iso[3].padStart(2, '0')}`
  const it = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/)
  return it ? `${it[3]}-${it[2].padStart(2, '0')}-${it[1].padStart(2, '0')}` : ''
}

/** Reads the "Transazioni" sheet of the POS workbook, or returns null when the file is not a POS export. */
function readPosWorkbook(workbook: XLSX.WorkBook): PosTransaction[] | null {
  const name = workbook.SheetNames.find(n => n.trim().toUpperCase() === 'TRANSAZIONI')
  if (!name) return null
  const sheet = workbook.Sheets[name]
  const raw = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '', raw: true })
  const text = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '', raw: false })
  const headerIndex = text.findIndex(row => row.some(c => String(c).trim().toUpperCase() === 'ID TRANSAZIONE'))
  if (headerIndex < 0) return null
  const headers = text[headerIndex].map(c => String(c).trim().toUpperCase())
  const col = (...names: string[]) => headers.findIndex(h => names.includes(h))
  const c = {
    id: col('ID TRANSAZIONE'), date: col('DATA'), payDate: col('DATA DI PAGAMENTO'), comune: col('COMUNE'),
    description: col('DESCRIZIONE'), gross: col('IMPORTO TOTALE'), fee: col('COMISSIONI', 'COMMISSIONI', 'COMMISSIONE'), net: col('VERSAMENTO'),
  }
  if (c.payDate < 0 || c.net < 0 || c.comune < 0) throw new Error('Nel foglio “Transazioni” mancano le colonne DATA DI PAGAMENTO, VERSAMENTO o COMUNE.')
  const amount = (i: number, row: number) => i < 0 ? 0 : round2(parseAmount(typeof raw[row]?.[i] === 'number' ? raw[row][i] : text[row][i]))
  const out: PosTransaction[] = []
  for (let r = headerIndex + 1; r < text.length; r++) {
    const id = String(text[r][c.id] ?? '').trim()
    const payDate = cellDateISO(raw[r]?.[c.payDate], text[r][c.payDate])
    if (!id || !payDate) continue
    out.push({
      id, payDate, date: c.date >= 0 ? cellDateISO(raw[r]?.[c.date], text[r][c.date]) : '',
      comune: String(text[r][c.comune] ?? '').trim(), description: c.description >= 0 ? String(text[r][c.description] ?? '').trim() : '',
      gross: amount(c.gross, r), fee: amount(c.fee, r), net: amount(c.net, r),
    })
  }
  if (!out.length) throw new Error('Nessuna transazione valida nel foglio “Transazioni”.')
  return out
}

function ImportModal({ onClose, onImport, onImportPos, onImportBills, onImportUtilities, onArchive, archiving }: {
  onClose: () => void; onImport: (m: Movement[], r: ImportRecord) => void; onImportPos: (tx: PosTransaction[]) => void
  onImportBills: (bills: PosTransaction[], fileName: string) => void; onImportUtilities: (rows: UtilityRow[]) => void
  /** Called once the file was read correctly, to keep a copy of it on Drive. */
  onArchive: (file: File, importId: string, date?: string) => void
  archiving: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  const [file, setFile] = useState<File | null>(null)
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const [loading, setLoading] = useState(false)
  const choose = (files: FileList | null) => {
    const next = files?.[0]
    if (!next) return
    if (!next.name.match(/\.(xlsx|xls|csv)$/i)) { setError('Seleziona un file Excel o CSV.'); return }
    setError(''); setFile(next)
  }
  const parse = async () => {
    if (!file) return
    setLoading(true)
    try {
      // ESA CSV files: monthly bills ("Numero Fattura;Codice Utenza;…") or the meter-code table ("Codice Utenza,…,Chiesa…").
      if (/\.csv$/i.test(file.name)) {
        const text = await file.text()
        if (isBillsCsv(text)) {
          const bills = parseBillsCsv(text, file.name)
          if (!bills.length) throw new Error('Nessuna fattura valida nel file.')
          onArchive(file, uid(), bills[0]?.payDate)
          onImportBills(bills, file.name)
          return
        }
        if (isUtilitiesCsv(text)) {
          const rows = parseUtilitiesCsv(text)
          if (!rows.length) throw new Error('Nessun codice utenza nel file.')
          onArchive(file, uid())
          onImportUtilities(rows)
          return
        }
      }
      const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array', cellDates: false })
      const pos = readPosWorkbook(workbook)
      if (pos) { onArchive(file, uid(), pos[0]?.date); onImportPos(pos); return }
      const sheet = workbook.Sheets[workbook.SheetNames[0]]
      const rows = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: '', raw: false })
      const headerIndex = rows.findIndex(row => row.some(cell => String(cell).trim() === 'Data Contabile'))
      if (headerIndex < 0) throw new Error('Intestazione “Data Contabile” non trovata.')
      const headers = rows[headerIndex].map(String)
      const col = (name: string) => headers.indexOf(name)
      const detailCols = ['Descrizioni Aggiuntive', 'Descrizioni Aggiuntive - Seconda parte', 'Motivo Pagamento'].map(col)
      const importId = uid()
      const movements = rows.slice(headerIndex + 1).flatMap((row, index) => {
        const debit = parseAmount(row[col('Dare')])
        const credit = parseAmount(row[col('Avere')])
        const amount = debit || credit
        const date = String(row[col('Data Contabile')] || '').trim()
        if (!date || !amount) return []
        const description = String(row[col('Descrizione Causale ABI/SWIFT')] || row[col('Descrizione Movimento')] || 'Movimento bancario').trim()
        const detail = detailCols.map(i => i >= 0 ? String(row[i] || '') : '').join(' ').replace(/\s+/g, ' ').trim()
        return [{
          id: `${importId}-${index}`, date, valueDate: String(row[col('Data Valuta')] || date), amount,
          direction: debit ? 'out' as const : 'in' as const, description, detail,
          churchId: '', categoryId: '', importId,
        }]
      })
      if (!movements.length) throw new Error('Nessun movimento valido trovato nel file.')
      const month = getMonthLabel(movements[0].date)
      const header = readStatementHeader(rows, headerIndex)
      onArchive(file, importId, movements[0].date)
      onImport(movements, { id: importId, name: file.name, month, count: movements.length, createdAt: 'Adesso', ...header })
    } catch (e) { setError(e instanceof Error ? e.message : 'Impossibile leggere il file.'); setLoading(false) }
  }
  const drop = (e: DragEvent) => { e.preventDefault(); setDragging(false); choose(e.dataTransfer.files) }
  return <div className="modal-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
    <div className="modal">
      <div className="modal-header"><div><span>NUOVO PERIODO</span><h2>Importa estratto conto o POS</h2><p>Carica il file mensile della banca oppure il file delle transazioni POS.</p></div><button onClick={onClose}><Icon name="close"/></button></div>
      <div className="modal-body">
        <div className={cn('dropzone', dragging && 'dragging', !!file && 'has-file')} onDragOver={e => { e.preventDefault(); setDragging(true) }} onDragLeave={() => setDragging(false)} onDrop={drop} onClick={() => input.current?.click()}>
          <input ref={input} type="file" accept=".xlsx,.xls,.csv" hidden onChange={(e: ChangeEvent<HTMLInputElement>) => choose(e.target.files)}/>
          {file ? <><div className="upload-icon success"><Icon name="file" size={25}/></div><strong>{file.name}</strong><span>{(file.size / 1024).toFixed(0)} KB · Pronto per l’importazione</span><small>Clicca per sostituire il file</small></>
            : <><div className="upload-icon"><Icon name="upload" size={25}/></div><strong>Trascina qui il tuo estratto</strong><span>oppure clicca per selezionare un file</span><small>Formati supportati: XLSX, XLS e CSV</small></>}
        </div>
        <div className="info-box"><Icon name="check" size={17}/><div><strong>Formato riconosciuto automaticamente</strong><span>Estratto conto: colonne Data Contabile, Dare, Avere e descrizioni. File POS: foglio “Transazioni”, usato per ripartire gli accrediti SumUp per chiesa. Fatture ESA luce/gas (CSV “Numero Fattura;Codice Utenza;…”) e tabella “Codici utenze”.</span></div></div>
        <div className="info-box"><Icon name="cloud" size={17}/><div><strong>{archiving ? 'Copia su Google Drive' : 'Google Drive non collegato'}</strong><span>{archiving ? 'Il file originale viene salvato anche su Drive, nella cartella Importati del mese.' : 'Collega Drive (icona della nuvola) per conservare anche i file importati.'}</span></div></div>
        {error && <div className="error-box">{error}</div>}
      </div>
      <div className="modal-footer"><button className="secondary" onClick={onClose}>Annulla</button><button className="primary" disabled={!file || loading} onClick={parse}>{loading ? 'Lettura in corso…' : 'Importa movimenti'}<Icon name="chevron" size={16}/></button></div>
    </div>
  </div>
}

/**
 * Reads amounts written either way: "1.768,77" (Italian), "1,768.77" (the bank's export), "49.02", "49,02".
 * With both separators the last one is the decimal point; a lone "." is a thousands separator only as in "1.234.567".
 */
function parseAmount(value: unknown) {
  if (typeof value === 'number') return value
  const clean = String(value || '').replace(/[€\s*]/g, '')
  if (!clean || !/\d/.test(clean)) return 0
  const lastDot = clean.lastIndexOf('.')
  const lastComma = clean.lastIndexOf(',')
  let normalized: string
  if (lastDot >= 0 && lastComma >= 0) {
    normalized = lastDot > lastComma ? clean.replace(/,/g, '') : clean.replace(/\./g, '').replace(',', '.')
  } else if (lastComma >= 0) {
    normalized = clean.replace(',', '.')
  } else {
    normalized = /^-?\d{1,3}(\.\d{3}){2,}$/.test(clean) ? clean.replace(/\./g, '') : clean
  }
  const result = Number(normalized)
  return Number.isFinite(result) ? result : 0
}

/** A category fits a movement when its group's kind matches the direction (or is "both"). Ungrouped categories always fit. */
function isCategoryEligible(category: Entity, groups: Group[], direction: Movement['direction']) {
  const group = groups.find(g => g.id === category.groupId)
  return !group || group.kind === 'both' || group.kind === direction
}

/** Complete = a fitting voce and a church; a POS split needs every part with a church and no difference left. */
function isMovementComplete(movement: Movement, data: Lookup, restrictCategories: boolean) {
  if (!movement.categoryId) return false
  if (isSplit(movement)) {
    const { parts, difference } = posSplit(movement, data.txById, data.churches)
    if (difference !== 0 || parts.some(p => !p.churchId)) return false
  } else if (!movement.churchId) return false
  const category = data.categories.find(item => item.id === movement.categoryId)
  if (!category) return false
  return !restrictCategories || isCategoryEligible(category, data.groups, movement.direction)
}

/** Every church a movement counts for: its own church, or the churches of its POS split. */
function movementChurchIds(movement: Movement, data: Lookup) {
  if (!isSplit(movement)) return movement.churchId ? [movement.churchId] : []
  return [...new Set(posSplit(movement, data.txById, data.churches).parts.map(p => p.churchId).filter(Boolean))]
}

function getMonthLabel(date: string) {
  const parts = date.split(/[./-]/).map(Number)
  if (parts.length < 3) return 'Nuovo periodo'
  const d = parts[0] > 31 ? new Date(parts[0], parts[1] - 1, parts[2]) : new Date(parts[2], parts[1] - 1, parts[0])
  return new Intl.DateTimeFormat('it-IT', { month: 'long', year: 'numeric' }).format(d).replace(/^./, x => x.toUpperCase())
}

export default App
