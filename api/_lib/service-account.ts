// Google service account used only to put uploaded files in their subfolders and to set removed ones aside.
// The files are uploaded by each person with their own Google account (so Drive shows who created them); this
// account can see the whole "Amministra" folder because it is shared with it as Editor.
// Optional: without GOOGLE_SERVICE_ACCOUNT_JSON the files simply stay at the top of the folder.
import { createSign } from 'node:crypto'

const DRIVE = 'https://www.googleapis.com/drive/v3'
const FOLDER_MIME = 'application/vnd.google-apps.folder'

type Credentials = { client_email: string; private_key: string }

function credentials(): Credentials | null {
  const raw = process.env.GOOGLE_SERVICE_ACCOUNT_JSON?.trim()
  if (!raw) return null
  try {
    const c = JSON.parse(raw)
    return c.client_email && c.private_key ? { client_email: c.client_email, private_key: c.private_key } : null
  } catch {
    return null
  }
}

export const serviceAccountConfigured = () => credentials() !== null

let cached: { token: string; expiresAt: number } | null = null

async function accessToken() {
  if (cached && cached.expiresAt > Date.now() + 60_000) return cached.token
  const creds = credentials()
  if (!creds) throw new Error('GOOGLE_SERVICE_ACCOUNT_JSON mancante o non valido')
  const now = Math.floor(Date.now() / 1000)
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const unsigned = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: creds.client_email, scope: 'https://www.googleapis.com/auth/drive',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600,
  })}`
  const signature = createSign('RSA-SHA256').update(unsigned).sign(creds.private_key).toString('base64url')
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${unsigned}.${signature}` }),
  })
  const body = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number }
  if (!res.ok || !body.access_token) throw new Error('Accesso della service account non riuscito')
  cached = { token: body.access_token, expiresAt: Date.now() + (body.expires_in || 3600) * 1000 }
  return cached.token
}

/** Calls Drive with the given token (the service account's when omitted). */
export async function drive(path: string, init: RequestInit = {}, token?: string) {
  const res = await fetch(`${DRIVE}${path}`, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${token || await accessToken()}` },
  })
  if (!res.ok) {
    const message = await res.json().then((j: { error?: { message?: string } }) => j.error?.message || '').catch(() => '')
    throw Object.assign(new Error(message || `Errore Google Drive (${res.status})`), { status: res.status })
  }
  return res.json() as Promise<Record<string, unknown>>
}

const escapeQuery = (name: string) => name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")

const folderCache = new Map<string, string>()

/** Finds or creates each folder of `path` under `rootId`; returns the last one's id. */
export async function ensureFolderPath(rootId: string, path: string[]) {
  let parent = rootId
  for (const name of path) {
    const key = `${parent}/${name}`
    const known = folderCache.get(key)
    if (known) { parent = known; continue }
    const q = `name='${escapeQuery(name)}' and '${parent}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`
    const list = await drive(`/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`)
    let id = (list.files as Array<{ id: string }> | undefined)?.[0]?.id
    if (!id) {
      const created = await drive('/files?fields=id&supportsAllDrives=true', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parent] }),
      })
      id = String(created.id)
    }
    folderCache.set(key, id)
    parent = id
  }
  return parent
}

export async function parentsOf(fileId: string, token?: string) {
  const j = await drive(`/files/${encodeURIComponent(fileId)}?fields=parents&supportsAllDrives=true`, {}, token)
  return (j.parents as string[] | undefined) || []
}

/** True when `fileId` is somewhere inside `rootId` (checked with the service account, a few levels deep). */
export async function isInside(fileId: string, rootId: string, maxDepth = 6) {
  let level = [fileId]
  for (let depth = 0; depth < maxDepth && level.length; depth++) {
    const next: string[] = []
    for (const id of level) {
      const parents = await parentsOf(id)
      if (parents.includes(rootId)) return true
      next.push(...parents)
    }
    level = next
  }
  return false
}

/** Moves a file from all its current parents to `folderId`. The owner (who uploaded it) does not change. */
export async function moveFile(fileId: string, folderId: string) {
  const parents = await parentsOf(fileId)
  if (parents.length === 1 && parents[0] === folderId) return
  const params = new URLSearchParams({ addParents: folderId, removeParents: parents.join(','), supportsAllDrives: 'true', fields: 'id' })
  await drive(`/files/${encodeURIComponent(fileId)}?${params}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{}' })
}
