// Three-way merge of the app data (base = last version synced with Drive, mine = this browser, theirs = Drive now),
// plus the change history ("who changed what") written into the shared file.
// Merging is per element (by id) and per field: changes made by different people to different fields all survive.

import { accessEnabled, Person } from './access'
import { SigaStatus, sigaLabel, sigaStatusOf } from './siga'

type Item = { id: string } & Record<string, unknown>
type Doc = Record<string, unknown>

/** Lists merged element by element. Everything else in the data is a single setting merged as a whole. */
export const COLLECTIONS = ['churches', 'sectors', 'categories', 'groups', 'movements', 'imports', 'posTransactions', 'suppliers', 'utilities', 'attachments', 'people'] as const

const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b)

/** Field-level merge of one element. When both sides changed the same field, mine wins (I am the later save). */
function mergeItem(base: Item | undefined, mine: Item, theirs: Item, conflicts: string[]): Item {
  const out: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs), ...Object.keys(base || {})])) {
    const b = base?.[key]
    const m = mine[key]
    const t = theirs[key]
    let value: unknown
    if (same(m, t)) value = m
    else if (same(m, b)) value = t
    else if (same(t, b)) value = m
    else { value = m; conflicts.push(key) }
    if (value !== undefined) out[key] = value
  }
  return out as Item
}

function mergeList(base: Item[], mine: Item[], theirs: Item[], prependNew: boolean, onConflict: (id: string, fields: string[]) => void) {
  const b = new Map(base.map(x => [x.id, x]))
  const t = new Map(theirs.map(x => [x.id, x]))
  const m = new Map(mine.map(x => [x.id, x]))
  const result: Item[] = []
  for (const item of mine) {
    const other = t.get(item.id)
    const old = b.get(item.id)
    if (other) {
      const conflicts: string[] = []
      result.push(mergeItem(old, item, other, conflicts))
      if (conflicts.length) onConflict(item.id, conflicts)
    } else if (!old) result.push(item) // added by me
    else if (!same(item, old)) result.push(item) // they deleted it, but I changed it: keep my version
    // else: they deleted it and I did not touch it → deleted
  }
  // Elements only on Drive: added by them → kept; already in base → I deleted them → stay deleted.
  const theirsOnly = theirs.filter(item => !m.has(item.id) && !b.has(item.id))
  return prependNew ? [...theirsOnly, ...result] : [...result, ...theirsOnly]
}

export type MergeResult<D> = { data: D; conflicts: Array<{ collection: string; id: string; fields: string[] }> }

/** Merges two versions that both started from `base`. Neither input is modified. */
export function mergeData<D extends Doc>(base: D, mine: D, theirs: D): MergeResult<D> {
  const conflicts: MergeResult<D>['conflicts'] = []
  const out: Doc = {}
  for (const key of new Set([...Object.keys(mine), ...Object.keys(theirs)])) {
    if ((COLLECTIONS as readonly string[]).includes(key)) {
      out[key] = mergeList(
        (base[key] as Item[]) || [], (mine[key] as Item[]) || [], (theirs[key] as Item[]) || [],
        key === 'movements' || key === 'imports',
        (id, fields) => conflicts.push({ collection: key, id, fields }),
      )
    } else {
      const b = base[key]
      const m = mine[key]
      const t = theirs[key]
      out[key] = same(m, b) ? t : same(t, b) ? m : m
      if (!same(m, b) && !same(t, b) && !same(m, t)) conflicts.push({ collection: key, id: '', fields: [] })
    }
  }
  return { data: out as D, conflicts }
}

// ---------- History ----------

export type HistoryEntry = {
  id: string
  at: string // ISO date-time
  user: string
  text: string
  movementIds?: string[] // movements this entry is about (shown in the movement's detail panel)
}

type Named = { id: string; name: string }
type HistoryMovement = Item & {
  date: string; amount: number; direction: string; description: string; detail: string
  churchId: string; categoryId: string; importId: string; sigaStatus?: SigaStatus
}
/** What history needs to turn ids into names. */
export type HistoryDoc = Doc & {
  churches: Named[]; sectors: Named[]; categories: Array<Named & { groupId?: string }>; groups: Named[]
  movements: HistoryMovement[]; imports: Array<Named & { count?: number }>; posTransactions: Item[]
  suppliers: Named[]
  utilities?: Array<Named & { code?: string }>
  attachments?: Array<Item & { originalName?: string; name: string; target: string; targetId: string }>
  people?: Person[]
}

/** Up to this many single-movement changes in one save are listed one by one; more become one summary line. */
const DETAIL_LIMIT = 15
const euroFmt = new Intl.NumberFormat('it-IT', { style: 'currency', currency: 'EUR' })

/** Describes what changed from `before` to `after` (my own unsaved changes), one line per meaningful change. */
export function describeChanges(before: HistoryDoc, after: HistoryDoc, user: string, at = new Date().toISOString()): HistoryEntry[] {
  const lines: Array<Omit<HistoryEntry, 'id' | 'at' | 'user'>> = []
  const churchName = (id: string) => after.churches.find(c => c.id === id)?.name || before.churches.find(c => c.id === id)?.name || ''
  const voce = (id: string) => {
    const c = after.categories.find(x => x.id === id) || before.categories.find(x => x.id === id)
    if (!c) return ''
    const g = after.groups.find(x => x.id === c.groupId)
    return g ? `${g.name} · ${c.name}` : c.name
  }
  const label = (m: HistoryMovement) => `${m.date} ${String(m.description).slice(0, 40)} ${m.direction === 'in' ? '+' : '−'}${euroFmt.format(m.amount)}`

  // Movements: imports (added in bulk), deletions, field changes.
  const beforeMov = new Map(before.movements.map(m => [m.id, m]))
  const afterMov = new Map(after.movements.map(m => [m.id, m]))
  const added = after.movements.filter(m => !beforeMov.has(m.id))
  const byImport = new Map<string, HistoryMovement[]>()
  for (const m of added) byImport.set(m.importId, [...(byImport.get(m.importId) || []), m])
  for (const [importId, list] of byImport) {
    const file = after.imports.find(i => i.id === importId)?.name
    lines.push({ text: `Importati ${list.length} movimenti${file ? ` da “${file}”` : ''}` })
  }
  const removed = before.movements.filter(m => !afterMov.has(m.id))
  if (removed.length) lines.push({ text: removed.length <= 3 ? `Eliminati movimenti: ${removed.map(label).join('; ')}` : `Eliminati ${removed.length} movimenti` })

  const changed: Array<{ m: HistoryMovement; parts: string[] }> = []
  for (const m of after.movements) {
    const old = beforeMov.get(m.id)
    if (!old || same(old, m)) continue
    const parts: string[] = []
    if (old.churchId !== m.churchId) parts.push(m.churchId ? `chiesa → ${churchName(m.churchId)}` : 'chiesa tolta')
    if (old.categoryId !== m.categoryId) parts.push(m.categoryId ? `voce → ${voce(m.categoryId)}` : 'voce tolta')
    const pos = (x: HistoryMovement) => JSON.stringify([x.posTxIds, x.posAdjustments, x.posChurchOverrides])
    if (pos(old) !== pos(m)) parts.push('ripartizione POS modificata')
    if (sigaStatusOf(old) !== sigaStatusOf(m)) parts.push(`SIGA → ${sigaLabel[sigaStatusOf(m)]}`)
    if (!parts.length) parts.push('modificato')
    changed.push({ m, parts })
  }
  if (changed.length > DETAIL_LIMIT) {
    const churchCount = changed.filter(c => c.parts.some(p => p.startsWith('chiesa'))).length
    const voceCount = changed.filter(c => c.parts.some(p => p.startsWith('voce'))).length
    const posCount = changed.filter(c => c.parts.some(p => p.startsWith('ripartizione'))).length
    const siga = new Map<string, number>()
    for (const { parts } of changed) for (const p of parts) if (p.startsWith('SIGA')) siga.set(p, (siga.get(p) || 0) + 1)
    const sigaText = [...siga].map(([p, n]) => `${p}: ${n}`).join(', ')
    const what = [churchCount && `${churchCount} chiese`, voceCount && `${voceCount} voci`, posCount && `${posCount} ripartizioni POS`, sigaText].filter(Boolean).join(', ')
    lines.push({ text: `Aggiornati ${changed.length} movimenti (${what || 'vari campi'})`, movementIds: changed.map(c => c.m.id) })
  } else {
    for (const { m, parts } of changed) lines.push({ text: `Movimento ${label(m)}: ${parts.join(', ')}`, movementIds: [m.id] })
  }

  // POS transactions and ESA bills are only ever added by importing their files.
  const posBefore = new Set(before.posTransactions.map(t => t.id))
  const newTx = after.posTransactions.filter(t => !posBefore.has(t.id))
  const posAdded = newTx.filter(t => t.source !== 'bill').length
  const billsAdded = newTx.length - posAdded
  if (posAdded) lines.push({ text: `Importate ${posAdded} transazioni POS` })
  if (billsAdded) lines.push({ text: `Importate ${billsAdded} fatture ESA (luce/gas)` })

  // Files on Drive (attachments and imported files).
  const fileNoun: Record<string, string> = { movement: 'al movimento', supplier: 'al fornitore', utility: "all'utenza", import: 'importato' }
  const owner = (doc: HistoryDoc, target: string, id: string) => {
    if (target === 'movement') { const m = doc.movements.find(x => x.id === id); return m ? ` ${label(m)}` : '' }
    if (target === 'supplier') { const n = doc.suppliers.find(x => x.id === id)?.name; return n ? ` “${n}”` : '' }
    if (target === 'utility') { const u = doc.utilities?.find(x => x.id === id); return u ? ` “${u.code || u.name}”` : '' }
    return ''
  }
  const attBefore = new Map((before.attachments || []).map(a => [a.id, a]))
  const attAfter = new Map((after.attachments || []).map(a => [a.id, a]))
  for (const a of after.attachments || []) {
    if (attBefore.has(a.id)) continue
    const what = a.target === 'import' ? `File importato salvato su Drive: “${a.originalName || a.name}”` : `Allegato “${a.originalName || a.name}” aggiunto ${fileNoun[a.target] || ''}${owner(after, a.target, a.targetId)}`
    lines.push({ text: what, ...(a.target === 'movement' ? { movementIds: [a.targetId] } : {}) })
  }
  for (const a of before.attachments || []) {
    if (attAfter.has(a.id)) continue
    lines.push({ text: `Allegato “${a.originalName || a.name}” rimosso${owner(before, a.target, a.targetId)}`, ...(a.target === 'movement' ? { movementIds: [a.targetId] } : {}) })
  }

  // Registries: added / removed / renamed.
  const registries: Array<[keyof HistoryDoc, string]> = [['churches', 'Chiesa'], ['sectors', 'Settore'], ['categories', 'Voce'], ['groups', 'Gruppo'], ['suppliers', 'Fornitore'], ['utilities', 'Utenza']]
  for (const [key, noun] of registries) {
    const b = (before[key] as Named[] | undefined) || []
    const a = (after[key] as Named[] | undefined) || []
    const bm = new Map(b.map(x => [x.id, x]))
    const am = new Map(a.map(x => [x.id, x]))
    for (const x of a) {
      const old = bm.get(x.id)
      if (!old) lines.push({ text: `${noun} “${x.name}” aggiunto` })
      else if (old.name !== x.name) lines.push({ text: `${noun} “${old.name}” rinominato in “${x.name}”` })
      else if (!same(old, x)) lines.push({ text: `${noun} “${x.name}” modificato` })
    }
    for (const x of b) if (!am.has(x.id)) lines.push({ text: `${noun} “${x.name}” eliminato` })
  }

  // Who can see which screens.
  const personName = (p: Person) => p.name ? `${p.name} (${p.id})` : p.id
  const wasOn = accessEnabled(before.people)
  const isOn = accessEnabled(after.people)
  if (wasOn !== isOn) lines.push({ text: isOn ? 'Controllo degli accessi attivato' : 'Controllo degli accessi disattivato' })
  const peopleBefore = new Map((before.people || []).map(p => [p.id, p]))
  const peopleAfter = new Set((after.people || []).map(p => p.id))
  for (const p of after.people || []) {
    const old = peopleBefore.get(p.id)
    if (!old) lines.push({ text: `Accessi: aggiunta la persona ${personName(p)}` })
    else if (!same(old, p)) lines.push({ text: `Accessi di ${personName(p)} modificati` })
  }
  for (const p of before.people || []) if (!peopleAfter.has(p.id)) lines.push({ text: `Accessi: tolta la persona ${personName(p)}` })

  // Settings.
  const settingNames: Record<string, string> = {
    openingDate: 'Data di apertura dei saldi', supplierFeeCategoryId: 'Voce per le commissioni', feeChurchId: 'Chiesa per le commissioni',
    pietaPercent: 'Percentuale Opera della pietà', pietaSectorId: 'Cassa Opera della pietà',
  }
  for (const [key, name] of Object.entries(settingNames)) {
    if (!same(before[key], after[key])) {
      const raw = String(after[key] || '')
      const sectorName = (id: string) => after.sectors.find(s => s.id === id)?.name || ''
      const value = key === 'supplierFeeCategoryId' ? voce(raw) : key === 'feeChurchId' ? churchName(raw)
        : key === 'pietaPercent' ? `${raw}%` : key === 'pietaSectorId' ? sectorName(raw) || 'automatico' : raw.split('-').reverse().join('/')
      lines.push({ text: `${name}: ${value || 'nessuna'}` })
    }
  }
  if (!same(before.pietaExcludedSectorIds, after.pietaExcludedSectorIds)) {
    const ids = (after.pietaExcludedSectorIds as string[] | null | undefined) || []
    lines.push({ text: `Settori che non versano all'Opera della pietà: ${ids.map(id => after.sectors.find(s => s.id === id)?.name).filter(Boolean).join(', ') || 'nessuno'}` })
  }
  if (!same(before.pietaCategoryIds, after.pietaCategoryIds)) {
    const ids = (after.pietaCategoryIds as string[] | undefined) || []
    lines.push({ text: `Voci incluse nell'Opera della pietà: ${ids.map(voce).filter(Boolean).join(', ') || 'nessuna'}` })
  }

  return lines.map((line, i) => ({ id: `${at}-${i}-${Math.random().toString(36).slice(2, 7)}`, at, user, ...line }))
}

/** Adds a note for fields changed by both people at the same time (mine was kept). */
export function describeConflicts(conflicts: MergeResult<Doc>['conflicts'], user: string, at = new Date().toISOString()): HistoryEntry[] {
  if (!conflicts.length) return []
  const movementIds = conflicts.filter(c => c.collection === 'movements').map(c => c.id)
  return [{
    id: `${at}-conflict-${Math.random().toString(36).slice(2, 7)}`, at, user,
    text: `Modifiche contemporanee sugli stessi campi (${conflicts.length}): mantenuta la versione di ${user}`,
    ...(movementIds.length ? { movementIds } : {}),
  }]
}

export const HISTORY_LIMIT = 5000
