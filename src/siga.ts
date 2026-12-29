// "Registrazione SIGA": whether each bank movement has been entered in SIGA. One status per bank row,
// even when the row is split over several churches.

export type SigaStatus = 'todo' | 'pending' | 'done'
export const SIGA_STATUSES: SigaStatus[] = ['todo', 'pending', 'done']
export const sigaLabel: Record<SigaStatus, string> = { todo: 'Non fatto', pending: 'In sospeso', done: 'Fatto' }

/** Movements never marked are "Non fatto" (nothing is stored for them). */
export const sigaStatusOf = (m: { sigaStatus?: SigaStatus }): SigaStatus => m.sigaStatus || 'todo'

export type SigaTotal = { count: number; in: number; out: number }

/** Count, income and expenses of each status. Summed in cents, so long lists do not drift. */
export function sigaTotals(movements: Array<{ sigaStatus?: SigaStatus; amount: number; direction: 'in' | 'out' }>) {
  const totals: Record<SigaStatus, SigaTotal> = {
    todo: { count: 0, in: 0, out: 0 }, pending: { count: 0, in: 0, out: 0 }, done: { count: 0, in: 0, out: 0 },
  }
  for (const m of movements) {
    const t = totals[sigaStatusOf(m)]
    t.count++
    t[m.direction] += Math.round(m.amount * 100)
  }
  for (const t of Object.values(totals)) { t.in /= 100; t.out /= 100 }
  return totals
}
