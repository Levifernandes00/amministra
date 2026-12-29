// Google Drive from the browser: each person signs in with their own Google account (OAuth, scope drive.file:
// the app only sees files it created or that the person picked). No service account and no secret key here.

import { driveConfig } from './drive-config'
import { AuthError, DriveApi, DriveMeta } from './sync'

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window { google?: any; gapi?: any }
}

const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
// openid/email/profile give the person's name without needing the Drive permission.
const SCOPE = `${DRIVE_SCOPE} openid email profile`
const API = 'https://www.googleapis.com/drive/v3'
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3'
const META_FIELDS = 'id,version,modifiedTime,lastModifyingUser(displayName,emailAddress)'
export const FOLDER_NAME = 'Amministra'
export const FILE_NAME = 'amministra-dati.json'

function loadScript(src: string) {
  return new Promise<void>((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) { resolve(); return }
    const s = document.createElement('script')
    s.src = src
    s.async = true
    s.onload = () => resolve()
    s.onerror = () => reject(new Error('Impossibile caricare i servizi Google. Controlla la connessione.'))
    document.head.appendChild(s)
  })
}

/**
 * Google shows the permissions as checkboxes: if the Drive one is left unticked, sign-in still succeeds but the
 * app cannot use the data file ("Request had insufficient authentication scopes").
 */
export const MISSING_DRIVE_PERMISSION = 'Hai effettuato l\'accesso, ma senza il permesso per Google Drive. '
  + 'Riprova “Accedi con Google” e, nella schermata di Google, spunta la casella “Visualizzare, modificare, creare '
  + 'ed eliminare solo i file di Google Drive specifici che utilizzi con questa app” (oppure “Seleziona tutto”) prima di Continua.'
export class DrivePermissionError extends AuthError {
  constructor() { super(MISSING_DRIVE_PERMISSION) }
}
const hasDriveScope = (scope: unknown) => String(scope || '').split(/\s+/).includes(DRIVE_SCOPE)

let token: { value: string; expiresAt: number } | null = null
let tokenClient: any = null
let pending: { resolve: (t: string) => void; reject: (e: Error) => void } | null = null
let askConsentAgain = false // after a missing Drive permission, show Google's checkboxes again

async function getTokenClient() {
  if (tokenClient) return tokenClient
  await loadScript('https://accounts.google.com/gsi/client')
  tokenClient = window.google.accounts.oauth2.initTokenClient({
    client_id: driveConfig.clientId,
    scope: SCOPE,
    callback: (response: any) => {
      const p = pending
      pending = null
      if (response.error) { p?.reject(new AuthError(response.error_description || response.error)); return }
      if (!hasDriveScope(response.scope) && !window.google.accounts.oauth2.hasGrantedAllScopes(response, DRIVE_SCOPE)) {
        token = null
        askConsentAgain = true
        p?.reject(new DrivePermissionError())
        return
      }
      askConsentAgain = false
      token = { value: response.access_token, expiresAt: Date.now() + (Number(response.expires_in) || 3600) * 1000 }
      p?.resolve(token.value)
    },
    error_callback: (error: any) => {
      const p = pending
      pending = null
      p?.reject(new AuthError(error?.type === 'popup_closed' ? 'Accesso annullato' : 'Accesso a Google non riuscito'))
    },
  })
  return tokenClient
}

// Two ways to get access:
// - "server" (site on Vercel, functions in /api/auth): one sign-in by page redirect, then the server renews
//   access silently with a long-lived token kept in an encrypted cookie — no clicks, no popups.
// - "browser" (no server, e.g. the local dev server): Google's popup; access lasts 1 hour.
export type AuthMode = 'server' | 'browser'
let modePromise: Promise<AuthMode> | null = null
let serverProfile: { name: string; email: string } | null = null

/** Asks the server for a fresh access token. Returns false when not signed in there. */
async function fetchServerToken(): Promise<boolean> {
  const res = await fetch('/api/auth/token', { credentials: 'same-origin', cache: 'no-store' })
  if (!(res.headers.get('content-type') || '').includes('application/json')) throw new Error('no-server')
  if (res.status === 401) { token = null; return false }
  const j = await res.json()
  if (!res.ok || !j.access_token) throw new Error('Rinnovo dell\'accesso non riuscito. Riprovo tra poco.')
  // An access saved without the Drive permission is of no use: treat it as not signed in (sign in again).
  if (j.scope && !hasDriveScope(j.scope)) { token = null; return false }
  token = { value: j.access_token, expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000 }
  serverProfile = { name: j.name || j.email || '', email: j.email || '' }
  return true
}

/** Detects once whether the /api/auth functions exist (on the dev server they don't: it answers with the page). */
export function authMode(): Promise<AuthMode> {
  if (!modePromise) {
    modePromise = fetchServerToken().then(() => 'server' as const, e => e instanceof Error && e.message === 'no-server' ? 'browser' as const : 'server' as const)
  }
  return modePromise
}

/** Renews access without any click (server mode only). */
export async function silentRenew(): Promise<boolean> {
  if ((await authMode()) !== 'server') return false
  try { return await fetchServerToken() } catch { return false }
}

export const signedInProfile = () => serverProfile

/**
 * Signs in. Server mode: goes to Google's page and comes back (only needed once).
 * Browser mode: Google's small window; must be called from a click.
 */
export async function signIn(selectAccount = false) {
  if ((await authMode()) === 'server') {
    if (await silentRenew()) return token!.value
    window.location.href = '/api/auth/login'
    return new Promise<string>(() => {}) // the page is leaving
  }
  const client = await getTokenClient()
  return new Promise<string>((resolve, reject) => {
    pending = { resolve, reject }
    client.requestAccessToken({ prompt: askConsentAgain ? 'consent' : selectAccount ? 'select_account' : '' })
  })
}

/** Access lasts about 1 hour (set by Google); considered expired 2 minutes early. */
export const tokenValidFor = () => token ? token.expiresAt - Date.now() - 120_000 : -1
export const hasToken = () => tokenValidFor() > 0
export async function signOut() {
  if ((await authMode()) === 'server') {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {})
  } else if (token && window.google?.accounts?.oauth2) window.google.accounts.oauth2.revoke(token.value, () => {})
  token = null
  serverProfile = null
}

/** A Drive answer that was not OK; `status` is the HTTP code (404 = not found or not shared with the app). */
export class DriveHttpError extends Error {
  constructor(message: string, public status: number) { super(message) }
}

async function call(url: string, init: RequestInit = {}) {
  if (!hasToken()) throw new AuthError()
  const res = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token!.value}` } })
  if (res.status === 401) { token = null; throw new AuthError() }
  if (!res.ok) {
    let message = `Errore Google Drive (${res.status})`
    try { message = (await res.json()).error?.message || message } catch { /* not JSON */ }
    if (res.status === 404) message = 'File non trovato su Drive, oppure non condiviso con questo account.'
    if (res.status === 403 && /insufficient.*scope/i.test(message)) { token = null; askConsentAgain = true; throw new DrivePermissionError() }
    throw new DriveHttpError(message, res.status)
  }
  return res
}

const toMeta = (j: any): DriveMeta => ({
  version: String(j.version), modifiedTime: j.modifiedTime,
  lastModifyingUser: j.lastModifyingUser?.displayName || j.lastModifyingUser?.emailAddress,
})

export const googleDrive: DriveApi = {
  async user() {
    if (serverProfile?.name) return serverProfile.name
    // The name comes from the Google profile (openid/profile), so it does not depend on the Drive permission.
    try {
      const j = await (await call('https://openidconnect.googleapis.com/v1/userinfo')).json()
      if (j.name || j.email) return j.name || j.email
    } catch (e) { if (e instanceof AuthError) throw e }
    const j = await (await call(`${API}/about?fields=user(displayName,emailAddress)`)).json()
    return j.user?.displayName || j.user?.emailAddress || 'Utente Google'
  },
  async email() {
    if (serverProfile?.email) return serverProfile.email
    const j = await (await call('https://openidconnect.googleapis.com/v1/userinfo')).json()
    return j.email || ''
  },
  async createFile(content) {
    const folder = await (await call(`${API}/files?fields=id`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    })).json()
    const boundary = `amministra${Date.now()}`
    const body = [
      `--${boundary}`, 'Content-Type: application/json; charset=UTF-8', '',
      JSON.stringify({ name: FILE_NAME, mimeType: 'application/json', parents: [folder.id] }),
      `--${boundary}`, 'Content-Type: application/json', '', content, `--${boundary}--`, '',
    ].join('\r\n')
    const j = await (await call(`${UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=${META_FIELDS}`, {
      method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
    })).json()
    return { fileId: j.id, meta: toMeta(j) }
  },
  async getMeta(fileId) {
    return toMeta(await (await call(`${API}/files/${fileId}?supportsAllDrives=true&fields=${META_FIELDS}`)).json())
  },
  async download(fileId) {
    return (await call(`${API}/files/${fileId}?alt=media&supportsAllDrives=true`)).text()
  },
  async upload(fileId, content) {
    return toMeta(await (await call(`${UPLOAD}/files/${fileId}?uploadType=media&supportsAllDrives=true&fields=${META_FIELDS}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: content,
    })).json())
  },
}

/** Google's file picker: the person chooses the shared data file (this also gives the app access to it). */
export async function pickSharedFile(): Promise<string | null> {
  if (!hasToken()) throw new AuthError()
  await loadScript('https://apis.google.com/js/api.js')
  await new Promise<void>(resolve => window.gapi.load('picker', () => resolve()))
  const picker = window.google.picker
  return new Promise(resolve => {
    const view = new picker.DocsView(picker.ViewId.DOCS).setMimeTypes('application/json').setIncludeFolders(true).setQuery(FILE_NAME)
    new picker.PickerBuilder()
      .addView(view)
      .enableFeature(picker.Feature.SUPPORT_DRIVES)
      .setOAuthToken(token!.value)
      .setDeveloperKey(driveConfig.apiKey)
      .setAppId(driveConfig.appId)
      .setTitle('Scegli il file “amministra-dati.json”')
      .setCallback((data: any) => {
        if (data.action === picker.Action.PICKED) resolve(data.docs?.[0]?.id || null)
        else if (data.action === picker.Action.CANCEL) resolve(null)
      })
      .build()
      .setVisible(true)
  })
}

// ---------- Attachments and imported files (see attachments.ts) ----------

/**
 * The app may only write in a folder it created or that this person picked (Google's drive.file permission).
 * The person who created the shared file has the folder already; the others pick it once with pickDataFolder().
 */
export class FolderAccessError extends Error {
  constructor() {
    super('Per salvare file su Drive, autorizza una volta la cartella “' + FOLDER_NAME + '” (quella con il file dei dati).')
  }
}

export type UploadedFile = { fileId: string; name: string; mimeType: string; size: number }

/** What the attachment features need from Drive. The real one is below; drive-fake.ts has a test one. */
export interface FilesApi {
  /** The folder that holds the shared data file. */
  dataFolder(dataFileId: string): Promise<string>
  upload(parentId: string, name: string, file: Blob, properties: Record<string, string>): Promise<UploadedFile>
  /** A folder with this name under `parentId` that this person can use with the app (null if none). */
  findFolder(parentId: string, name: string): Promise<string | null>
  createFolder(parentId: string, name: string): Promise<string>
  /** 'trashed' for a folder in the Drive trash, 'ok' when usable, 'unknown' when the app cannot see it. */
  folderState(folderId: string): Promise<'ok' | 'trashed' | 'unknown'>
  /** Moves one of this person's own files to the Drive trash. Throws for files uploaded by others. */
  trash(fileId: string): Promise<void>
}

const folderOf = new Map<string, string>()

export const googleFiles: FilesApi = {
  async dataFolder(dataFileId) {
    const known = folderOf.get(dataFileId)
    if (known) return known
    const j = await (await call(`${API}/files/${dataFileId}?supportsAllDrives=true&fields=parents`)).json()
    const parent = j.parents?.[0]
    if (!parent) throw new FolderAccessError()
    folderOf.set(dataFileId, parent)
    return parent
  },
  async upload(parentId, name, file, properties) {
    const mimeType = file.type || 'application/octet-stream'
    const boundary = `amministra${Date.now()}${Math.random().toString(36).slice(2)}`
    const meta = JSON.stringify({ name, mimeType, parents: [parentId], appProperties: properties })
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n`,
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`, file, `\r\n--${boundary}--\r\n`,
    ])
    try {
      const j = await (await call(`${UPLOAD}/files?uploadType=multipart&supportsAllDrives=true&fields=id,name,mimeType,size`, {
        method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
      })).json()
      return { fileId: j.id, name: j.name || name, mimeType: j.mimeType || mimeType, size: Number(j.size) || file.size }
    } catch (e) {
      // The folder exists but this person never gave the app access to it.
      if (e instanceof DriveHttpError && (e.status === 404 || (e.status === 403 && !/rate|quota|limit/i.test(e.message)))) throw new FolderAccessError()
      throw e
    }
  },
  async findFolder(parentId, name) {
    const q = `name='${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and '${parentId}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`
    const j = await (await call(`${API}/files?q=${encodeURIComponent(q)}&fields=files(id)&pageSize=1&supportsAllDrives=true&includeItemsFromAllDrives=true`)).json()
    return j.files?.[0]?.id || null
  },
  async createFolder(parentId, name) {
    const j = await (await call(`${API}/files?supportsAllDrives=true&fields=id`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] }),
    })).json()
    return j.id
  },
  async folderState(folderId) {
    try {
      const j = await (await call(`${API}/files/${folderId}?supportsAllDrives=true&fields=trashed`)).json()
      return j.trashed ? 'trashed' : 'ok'
    } catch (e) {
      if (e instanceof AuthError) throw e
      return 'unknown'
    }
  },
  async trash(fileId) {
    await call(`${API}/files/${fileId}?supportsAllDrives=true&fields=id`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true }),
    })
  },
}

/** Google's picker on folders: the person picks the "Amministra" folder, which lets the app save files in it. */
export async function pickDataFolder(expectedId: string): Promise<boolean> {
  if (!hasToken()) throw new AuthError()
  await loadScript('https://apis.google.com/js/api.js')
  await new Promise<void>(resolve => window.gapi.load('picker', () => resolve()))
  const picker = window.google.picker
  const picked = await new Promise<string | null>(resolve => {
    const view = new picker.DocsView(picker.ViewId.FOLDERS).setSelectFolderEnabled(true).setIncludeFolders(true).setQuery(FOLDER_NAME)
    new picker.PickerBuilder()
      .addView(view)
      .enableFeature(picker.Feature.SUPPORT_DRIVES)
      .setOAuthToken(token!.value)
      .setDeveloperKey(driveConfig.apiKey)
      .setAppId(driveConfig.appId)
      .setTitle(`Scegli la cartella “${FOLDER_NAME}” (quella con ${FILE_NAME})`)
      .setCallback((data: any) => {
        if (data.action === picker.Action.PICKED) resolve(data.docs?.[0]?.id || null)
        else if (data.action === picker.Action.CANCEL) resolve(null)
      })
      .build()
      .setVisible(true)
  })
  if (!picked) return false
  if (picked !== expectedId) throw new Error(`Questa non è la cartella giusta: scegli “${FOLDER_NAME}”, quella che contiene ${FILE_NAME}.`)
  return true
}
