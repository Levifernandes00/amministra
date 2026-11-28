// Starts Google sign-in as a normal page redirect (no popup). Google sends the person back to /api/auth/callback.
import { SCOPES, STATE_COOKIE, clientId, cookie, randomId, redirectUri } from '../_lib/auth.js'

export async function GET(request: Request) {
  const state = randomId()
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth')
  url.search = new URLSearchParams({
    client_id: clientId(),
    redirect_uri: redirectUri(request),
    response_type: 'code',
    scope: SCOPES,
    access_type: 'offline', // asks for the long-lived refresh token
    prompt: 'consent', // makes sure Google issues it again on a new sign-in
    include_granted_scopes: 'true',
    state,
  }).toString()
  return new Response(null, {
    status: 302,
    headers: { Location: url.toString(), 'Set-Cookie': cookie(STATE_COOKIE, state, 600), 'Cache-Control': 'no-store' },
  })
}
