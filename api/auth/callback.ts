// Google comes back here after sign-in: exchange the code for tokens and keep the refresh token in an encrypted cookie.
import {
  DRIVE_SCOPE, STATE_COOKIE, TOKEN_COOKIE, TOKEN_COOKIE_DAYS, clearCookie, clientId, cookie, encrypt, env, readCookie, redirectUri, siteOrigin,
} from '../_lib/auth.js'

function backToApp(request: Request, result: 'connected' | 'error' | 'noscope', cookies: string[]) {
  const headers = new Headers({ Location: `${siteOrigin(request)}/?drive=${result}`, 'Cache-Control': 'no-store' })
  for (const c of cookies) headers.append('Set-Cookie', c)
  return new Response(null, { status: 302, headers })
}

export async function GET(request: Request) {
  const params = new URL(request.url).searchParams
  const state = params.get('state') || ''
  const code = params.get('code') || ''
  const expected = readCookie(request, STATE_COOKIE)
  if (!code || !state || !expected || state !== expected) return backToApp(request, 'error', [clearCookie(STATE_COOKIE)])

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: clientId(), client_secret: env('GOOGLE_CLIENT_SECRET'),
      redirect_uri: redirectUri(request), grant_type: 'authorization_code',
    }),
  })
  const tokens = await res.json().catch(() => ({})) as { refresh_token?: string; scope?: string }
  if (!res.ok || !tokens.refresh_token) return backToApp(request, 'error', [clearCookie(STATE_COOKIE)])
  // Google shows the permissions as checkboxes: without the Drive one the app cannot work, so nothing is saved.
  if (tokens.scope && !tokens.scope.split(/\s+/).includes(DRIVE_SCOPE)) return backToApp(request, 'noscope', [clearCookie(STATE_COOKIE)])

  const sealed = await encrypt(JSON.stringify({ rt: tokens.refresh_token }))
  return backToApp(request, 'connected', [clearCookie(STATE_COOKIE), cookie(TOKEN_COOKIE, sealed, TOKEN_COOKIE_DAYS * 86400)])
}
