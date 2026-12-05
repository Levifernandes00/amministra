// Checks shared by /api/files/*: the caller must be signed in, and must be able to open the shared data file
// with their own Google account (that is what makes them one of the people using this Amministra).
import { json, userAccessToken } from './auth.js'
import { parentsOf } from './service-account.js'

export async function readBody(request: Request) {
  try { return await request.json() as Record<string, unknown> } catch { return {} }
}

const isId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{10,200}$/.test(v)

/** Returns the Amministra folder id and the caller's token, or a Response to send back. */
export async function callerFolder(request: Request, dataFileId: unknown) {
  if (!isId(dataFileId)) return { error: json({ error: 'bad_request' }, 400) }
  const token = await userAccessToken(request).catch(() => '')
  if (!token) return { error: json({ error: 'not_signed_in' }, 401) }
  let rootId = ''
  try { rootId = (await parentsOf(dataFileId, token))[0] || '' } catch { /* not shared with this person */ }
  if (!rootId) return { error: json({ error: 'forbidden' }, 403) }
  // Optional pin: this server only ever touches one folder.
  const pinned = process.env.AMMINISTRA_DRIVE_FOLDER_ID?.trim()
  if (pinned && pinned !== rootId) return { error: json({ error: 'forbidden' }, 403) }
  return { rootId, token }
}

export { isId }

/** Folder names the app may create: Allegati/…, Importati/…, Rimossi. Same rules as attachments.ts. */
export function validFolder(folder: unknown): folder is string[] {
  return Array.isArray(folder) && folder.length >= 1 && folder.length <= 3
    && ['Allegati', 'Importati'].includes(String(folder[0]))
    && folder.every(part => typeof part === 'string' && /^[A-Za-z0-9 _.-]{1,80}$/.test(part) && !/^\.+$/.test(part))
}
