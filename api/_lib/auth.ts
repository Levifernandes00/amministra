// Shared helpers for the Google sign-in functions (Vercel). Files starting with "_" are not exposed as endpoints.
// The long-lived Google refresh token is kept only here, encrypted in an HttpOnly cookie: it never reaches the page.

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file'
export const SCOPES = `${DRIVE_SCOPE} openid email profile`
export const STATE_COOKIE = 'amm_state'
export const TOKEN_COOKIE = 'amm_rt'
export const COOKIE_PATH = '/api/auth'
export const TOKEN_COOKIE_DAYS = 180

export function env(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error(`Variabile ${name} mancante su Vercel`)
  return value
}
export const clientId = () => process.env.GOOGLE_CLIENT_ID?.trim() || env('VITE_GOOGLE_CLIENT_ID')

/** Public address of the site (Vercel passes the full URL; proxies may add forwarded headers). */
export function siteOrigin(request: Request) {
  const url = new URL(request.url)
  const host = request.headers.get('x-forwarded-host') || url.host
  const proto = request.headers.get('x-forwarded-proto') || url.protocol.replace(':', '')
  return `${proto}://${host}`
}
export const redirectUri = (request: Request) => `${siteOrigin(request)}/api/auth/callback`

export function readCookie(request: Request, name: string) {
  const header = request.headers.get('cookie') || ''
  for (const part of header.split(';')) {
    const [key, ...rest] = part.trim().split('=')
    if (key === name) return decodeURIComponent(rest.join('='))
  }
  return ''
}

export function cookie(name: string, value: string, maxAgeSeconds: number) {
  return `${name}=${encodeURIComponent(value)}; Path=${COOKIE_PATH}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`
}
export const clearCookie = (name: string) => cookie(name, '', 0)

export const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(24)), b => b.toString(16).padStart(2, '0')).join('')

const b64url = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url')
const fromB64url = (text: string) => new Uint8Array(Buffer.from(text, 'base64url'))

async function key() {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env('AUTH_SECRET')))
  return crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt'])
}

/** AES-GCM with a key derived from AUTH_SECRET; output = base64url(iv + ciphertext). */
export async function encrypt(text: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(), new TextEncoder().encode(text)))
  const out = new Uint8Array(iv.length + data.length)
  out.set(iv)
  out.set(data, iv.length)
  return b64url(out)
}

/** Returns '' when the value was not made with this AUTH_SECRET or was tampered with. */
export async function decrypt(token: string) {
  try {
    const bytes = fromB64url(token)
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, await key(), bytes.slice(12))
    return new TextDecoder().decode(plain)
  } catch {
    return ''
  }
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  })
}

/** Name and email from Google's id_token (received directly from Google over HTTPS, so not re-verified here). */
export function profileFromIdToken(idToken?: string) {
  try {
    const payload = JSON.parse(Buffer.from(String(idToken).split('.')[1], 'base64url').toString('utf8'))
    return { email: String(payload.email || ''), name: String(payload.name || payload.email || '') }
  } catch {
    return { email: '', name: '' }
  }
}

/**
 * The signed-in person's Google access token, from the refresh token in the encrypted cookie.
 * Returns '' when nobody is signed in on this browser.
 */
export async function userAccessToken(request: Request) {
  const sealed = readCookie(request, TOKEN_COOKIE)
  if (!sealed) return ''
  let refreshToken = ''
  try { refreshToken = JSON.parse(await decrypt(sealed)).rt || '' } catch { /* invalid cookie */ }
  if (!refreshToken) return ''
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId(), client_secret: env('GOOGLE_CLIENT_SECRET'), refresh_token: refreshToken, grant_type: 'refresh_token' }),
  })
  const body = await res.json().catch(() => ({})) as { access_token?: string }
  return res.ok && body.access_token ? body.access_token : ''
}
