// Google settings for Drive sync. These values are public (they end up in the browser bundle);
// protection comes from the website restrictions set in Google Cloud and from each person's Google sign-in.
// Set them in `.env` locally and in Vercel → Project Settings → Environment Variables.

export const driveConfig = {
  clientId: (import.meta.env.VITE_GOOGLE_CLIENT_ID as string | undefined)?.trim() || '',
  apiKey: (import.meta.env.VITE_GOOGLE_API_KEY as string | undefined)?.trim() || '',
  appId: (import.meta.env.VITE_GOOGLE_APP_ID as string | undefined)?.trim() || '',
  /** Test-only: a fake Drive kept in this browser, enabled by building with VITE_FAKE_DRIVE=1. */
  fake: import.meta.env.VITE_FAKE_DRIVE === '1',
}

export const driveConfigured = driveConfig.fake || Boolean(driveConfig.clientId && driveConfig.apiKey && driveConfig.appId)
