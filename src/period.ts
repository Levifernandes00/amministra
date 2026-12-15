// Period selection shared by Movimenti, Saldi and Report: a month, a Monday–Sunday week, the last 7 days, a custom
// range picked on the calendar, or (Movimenti only) every movement. Dates are ISO strings (YYYY-MM-DD).

import { addDays, formatISO } from './pos'
import { monthRange } from './balances'

export type PeriodKind = 'month' | 'week' | 'last7' | 'custom' | 'all'
export type PeriodValue = { kind: PeriodKind; from: string; to: string }

export const todayISO = () => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 0 = Monday … 6 = Sunday. */
export const weekday = (iso: string) => (new Date(`${iso}T12:00:00Z`).getUTCDay() + 6) % 7

export const daysBetween = (from: string, to: string) =>
  Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000)

export function monthOf(iso: string): PeriodValue {
  return { kind: 'month', ...monthRange(Number(iso.slice(0, 4)), Number(iso.slice(5, 7))) }
}

export function weekOf(iso: string): PeriodValue {
  const from = addDays(iso, -weekday(iso))
  return { kind: 'week', from, to: addDays(from, 6) }
}

export const lastDays = (end: string, days = 7): PeriodValue => ({ kind: 'last7', from: addDays(end, -(days - 1)), to: end })

/** A picked range; a range that is exactly a whole month becomes a month (so the arrows move by month). */
export function rangeOf(from: string, to: string): PeriodValue {
  const [a, b] = from <= to ? [from, to] : [to, from]
  const month = monthOf(a)
  if (month.from === a && month.to === b) return month
  return { kind: 'custom', from: a, to: b }
}

/** Arrows: a month moves by month, everything else by its own length (a week by 7 days). */
export function shiftPeriod(p: PeriodValue, delta: 1 | -1): PeriodValue {
  if (p.kind === 'all') return p
  if (p.kind === 'month') {
    const n = Number(p.from.slice(0, 4)) * 12 + Number(p.from.slice(5, 7)) - 1 + delta
    return { kind: 'month', ...monthRange(Math.floor(n / 12), (n % 12) + 1) }
  }
  const len = daysBetween(p.from, p.to) + 1
  return { kind: p.kind === 'week' ? 'week' : 'custom', from: addDays(p.from, delta * len), to: addDays(p.to, delta * len) }
}

const shortDate = (iso: string, withYear: boolean) =>
  new Intl.DateTimeFormat('it-IT', { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' })
    .format(new Date(`${iso}T12:00:00Z`))

export const monthTitle = (iso: string) =>
  new Intl.DateTimeFormat('it-IT', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso.slice(0, 7)}-01T12:00:00Z`))
    .replace(/^./, x => x.toUpperCase())

/** "1 – 6 dic 2026", "28 nov – 4 dic 2026", "30 dic 2026 – 2 gen 2027". */
export function rangeLabel(from: string, to: string) {
  if (from === to) return shortDate(from, true)
  const sameYear = from.slice(0, 4) === to.slice(0, 4)
  const sameMonth = sameYear && from.slice(5, 7) === to.slice(5, 7)
  return `${sameMonth ? String(Number(from.slice(8))) : shortDate(from, !sameYear)} – ${shortDate(to, true)}`
}

export function periodLabel(p: PeriodValue) {
  switch (p.kind) {
    case 'all': return 'Tutti i movimenti'
    case 'month': return monthTitle(p.from)
    case 'week': return `Settimana ${rangeLabel(p.from, p.to)}`
    case 'last7': return 'Ultimi 7 giorni'
    default: return rangeLabel(p.from, p.to)
  }
}

export const periodDays = (p: PeriodValue) => daysBetween(p.from, p.to) + 1
export const formatRange = (p: PeriodValue) => `${formatISO(p.from)} – ${formatISO(p.to)}`

/** The 6×7 grid of days shown for a month, starting on Monday. */
export function calendarDays(monthISO: string) {
  const first = `${monthISO.slice(0, 7)}-01`
  const start = addDays(first, -weekday(first))
  return Array.from({ length: 42 }, (_, i) => addDays(start, i))
}
