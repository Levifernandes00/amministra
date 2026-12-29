// Who sees which screens. This only hides screens in the app: everyone who can open the shared file on Drive
// can still read all of its data. A person's id is their Google e-mail in lower case.

export type Person = { id: string; name: string; admin: boolean; pages: string[] }

export const personId = (email: string) => email.trim().toLowerCase()

/** Nothing is hidden until someone turns access control on, which makes them the first administrator. */
export const accessEnabled = (people: Person[] = []) => people.some(p => p.admin)

export function accessFor(people: Person[] = [], email: string) {
  if (!accessEnabled(people)) return { enabled: false, admin: true, can: (_page: string) => true }
  const me = email ? people.find(p => p.id === personId(email)) : undefined
  // The access screen belongs to administrators only, whatever is in the list.
  return { enabled: true, admin: Boolean(me?.admin), can: (page: string) => Boolean(me && (me.admin || (page !== 'access' && me.pages.includes(page)))) }
}
