// Installing Amministra as an app (PWA): when to offer it, and how.
import { useCallback, useEffect, useState } from 'react'

type InstallEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }> }

const LATER_KEY = 'amministra-install-later'
const ASK_AGAIN_AFTER = 14 * 86_400_000

let offer: InstallEvent | null = null
const listeners = new Set<() => void>()
const changed = () => listeners.forEach(listener => listener())

const installed = () => window.matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true
// iPhone and iPad never offer the installation themselves: it is done from the Share menu.
const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const postponed = () => Date.now() - Number(localStorage.getItem(LATER_KEY) || 0) < ASK_AGAIN_AFTER

/** Called before the app starts: the browser may offer the installation very early, and only once. */
export function setupInstall() {
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault() // our own popup is shown instead
    offer = event as InstallEvent
    changed()
  })
  window.addEventListener('appinstalled', () => { offer = null; changed() })
  if (import.meta.env.PROD && 'serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => { /* the app works without it */ })
}

const current = () => installed() || postponed() ? null : offer ? 'button' as const : isApple() ? 'share' as const : null

/** 'button' = can be installed with a click, 'share' = explain the iPhone/iPad steps, null = nothing to show. */
export function useInstall() {
  const [mode, setMode] = useState(current)
  useEffect(() => {
    const update = () => setMode(current())
    listeners.add(update)
    update()
    return () => { listeners.delete(update) }
  }, [])
  const later = useCallback(() => {
    try { localStorage.setItem(LATER_KEY, String(Date.now())) } catch { /* asked again next time */ }
    setMode(null)
  }, [])
  const install = useCallback(async () => {
    const event = offer
    if (!event) return
    offer = null // the browser allows using it once
    setMode(null)
    await event.prompt()
    if ((await event.userChoice).outcome === 'dismissed') later()
  }, [later])
  return { mode, install, later }
}
