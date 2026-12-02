// Gives the page a fresh 1-hour Google access token, silently, using the refresh token kept in the encrypted cookie.
import {
  TOKEN_COOKIE, TOKEN_COOKIE_DAYS, clearCookie, clientId, cookie, decrypt, env, json, profileFromIdToken, readCookie,
} from '../_lib/auth.js'

export async function GET(request: Request) {
  const sealed = readCookie(request, TOKEN_COOKIE)
  if (!sealed) return json({ error: 'not_signed_in' }, 401)
  let refreshToken = ''
  try { refreshToken = JSON.parse(await decrypt(sealed)).rt || '' } catch { /* invalid cookie */ }
  if (!refreshToken) return json({ error: 'not_signed_in' }, 401, { 'Set-Cookie': clearCookie(TOKEN_COOKIE) })

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clientId(), client_secret: env('GOOGLE_CLIENT_SECRET'), refresh_token: refreshToken, grant_type: 'refresh_token',
    }),
  })
  const body = await res.json().catch(() => ({})) as { access_token?: string; expires_in?: number; id_token?: string; error?: string; scope?: string }
  if (!res.ok || !body.access_token) {
    // invalid_grant = access revoked, password changed, or unused for months: a new sign-in is needed.
    const revoked = body.error === 'invalid_grant'
    return json({ error: revoked ? 'not_signed_in' : 'google_error' }, revoked ? 401 : 502, revoked ? { 'Set-Cookie': clearCookie(TOKEN_COOKIE) } : {})
  }
  const profile = profileFromIdToken(body.id_token)
  // Sliding expiry: each use keeps the cookie for another 180 days.
  return json(
    { access_token: body.access_token, expires_in: body.expires_in || 3600, scope: body.scope || '', ...profile },
    200,
    { 'Set-Cookie': cookie(TOKEN_COOKIE, sealed, TOKEN_COOKIE_DAYS * 86400) },
  )
}
