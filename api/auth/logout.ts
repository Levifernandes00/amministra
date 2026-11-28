// Disconnects: revokes the Google access and deletes the cookie.
import { TOKEN_COOKIE, clearCookie, decrypt, json, readCookie } from '../_lib/auth.js'

export async function POST(request: Request) {
  const sealed = readCookie(request, TOKEN_COOKIE)
  if (sealed) {
    try {
      const { rt } = JSON.parse(await decrypt(sealed))
      if (rt) await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(rt)}`, { method: 'POST' })
    } catch { /* already invalid: just delete the cookie */ }
  }
  return json({ ok: true }, 200, { 'Set-Cookie': clearCookie(TOKEN_COOKIE) })
}
