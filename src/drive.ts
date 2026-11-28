// Google Drive from the browser: each person signs in with their own Google account (OAuth, scope drive.file:
// the app only sees files it created or that the person picked). No service account and no secret key here.

import { driveConfig } from './drive-config'
import { AuthError, DriveApi, DriveMeta } from './sync'

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window { google?: any; gapi?: any }
}

const SCOPE = 'https://www.googleapis.com/auth/drive.file'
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

let token: { value: string; expiresAt: number } | null = null
let tokenClient: any = null
let pending: { resolve: (t: string) => void; reject: (e: Error) => void } | null = null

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
    client.requestAccessToken({ prompt: selectAccount ? 'select_account' : '' })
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

async function call(url: string, init: RequestInit = {}) {
  if (!hasToken()) throw new AuthError()
  const res = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: `Bearer ${token!.value}` } })
  if (res.status === 401) { token = null; throw new AuthError() }
  if (!res.ok) {
    let message = `Errore Google Drive (${res.status})`
    try { message = (await res.json()).error?.message || message } catch { /* not JSON */ }
    if (res.status === 404) message = 'File non trovato su Drive, oppure non condiviso con questo account.'
    throw new Error(message)
  }
  return res
}

const toMeta = (j: any): DriveMeta => ({
  version: String(j.version), modifiedTime: j.modifiedTime,
  lastModifyingUser: j.lastModifyingUser?.displayName || j.lastModifyingUser?.emailAddress,
})

export const googleDrive: DriveApi = {
  async user() {
    const j = await (await call(`${API}/about?fields=user(displayName,emailAddress)`)).json()
    return j.user?.displayName || j.user?.emailAddress || 'Utente Google'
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
