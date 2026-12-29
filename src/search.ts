// Search box of Movimenti and Registrazione SIGA: finds text in the description, or an amount.

/**
 * An amount as people type it ("1250", "1.250", "1.250,50", "65.61", "- 65,61 €") → sign and digits written like "1250,5".
 * Null when the text is not an amount.
 */
function readAmount(query: string) {
  const match = query.replace(/[\s€]/g, '').match(/^([+\-−]?)(\d[\d.,]*)$/)
  if (!match) return null
  const typed = match[2]
  // With a comma, or in groups of three, dots separate thousands; otherwise a dot is the decimal separator.
  const thousands = typed.includes(',') || /^\d{1,3}(\.\d{3})+$/.test(typed)
  return { sign: match[1], digits: thousands ? typed.replace(/\./g, '') : typed.replace('.', ',') }
}

/** Amounts match from their first digit, so the list narrows while typing: "415" finds 415,00 and 4.158,40. */
export function matchesSearch(m: { description: string; detail: string; amount: number; direction: 'in' | 'out' }, query: string) {
  const q = query.trim().toLowerCase()
  if (!q || `${m.description} ${m.detail}`.toLowerCase().includes(q)) return true
  const amount = readAmount(q)
  if (!amount || (amount.sign && (amount.sign === '+') !== (m.direction === 'in'))) return false
  return m.amount.toFixed(2).replace('.', ',').startsWith(amount.digits)
}
