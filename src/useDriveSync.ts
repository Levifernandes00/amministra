// React side of the Drive sync: when to sync (3 s after a change, every 20 s, when the window comes back),
// access renewal, and what the sidebar shows. The merge/sync logic itself is in sync.ts and merge.ts.

import { useCallback, useEffect, useRef, useState } from 'react'
import { driveConfig, driveConfigured } from './drive-config'
import { HistoryDoc, HistoryEntry, mergeData } from './merge'
import { AuthError, DriveApi, SyncState, createShared, openShared, syncOnce } from './sync'

const STATE_KEY = 'amministra-drive'
const USER_KEY = 'amministra-drive-user'
const SAVE_DELAY = 3000
const POLL_EVERY = 20000

export type DriveStatus = 'off' | 'connecting' | 'saving' | 'saved' | 'reconnect' | 'error'

function loadState<D>(): SyncState<D> | null {
  try { return JSON.parse(localStorage.getItem(STATE_KEY) || '') } catch { return null }
}
function saveState<D>(state: SyncState<D> | null) {
  try {
    if (state) localStorage.setItem(STATE_KEY, JSON.stringify(state)); else localStorage.removeItem(STATE_KEY)
  } catch { /* storage full: the next sync still works from memory */ }
}

async function getApi(): Promise<DriveApi> {
  if (driveConfig.fake) {
    const { fakeDrive } = await import('./drive-fake')
    return fakeDrive(localStorage.getItem('amministra-fake-user') || 'Utente di prova')
  }
  const { googleDrive } = await import('./drive')
  return googleDrive
}

export function useDriveSync<D extends HistoryDoc>(params: {
  data: D
  applyRemote: (d: D) => void
  dirtyRef: React.MutableRefObject<boolean>
  normalize: (d: D) => D
  notify: (message: string) => void
}) {
  const { data, applyRemote, dirtyRef, normalize, notify } = params
  const [state, setState] = useState<SyncState<D> | null>(() => loadState<D>())
  const [status, setStatus] = useState<DriveStatus>(() => loadState() ? (driveConfig.fake ? 'saved' : 'reconnect') : 'off')
  const [error, setError] = useState('')
  const [lastSync, setLastSync] = useState<Date | null>(null)
  const [user, setUser] = useState(() => localStorage.getItem(USER_KEY) || '')
  const dataRef = useRef(data)
  const stateRef = useRef(state)
  const running = useRef(false)
  const userRef = useRef(user)
  dataRef.current = data
  stateRef.current = state
  userRef.current = user

  const remember = useCallback((next: SyncState<D> | null) => {
    stateRef.current = next
    setState(next)
    saveState(next)
  }, [])

  // On start: anything in this browser that differs from the last synced version still has to be sent.
  useEffect(() => {
    if (state) dirtyRef.current = JSON.stringify(data) !== JSON.stringify(state.base.data)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const ensureAccess = useCallback(async (interactive: boolean) => {
    if (driveConfig.fake) return true
    const drive = await import('./drive')
    if (drive.hasToken()) return true
    if (!interactive) return false
    await drive.signIn()
    return true
  }, [])

  const runSync = useCallback(async () => {
    const current = stateRef.current
    if (!current || running.current) return
    if (!(await ensureAccess(false))) { setStatus('reconnect'); return }
    running.current = true
    const snapshot = dataRef.current
    const wasDirty = dirtyRef.current
    if (wasDirty) setStatus('saving')
    try {
      const api = await getApi()
      const result = await syncOnce({ api, state: current, local: snapshot, dirty: wasDirty, user: userRef.current || 'Utente', normalize })
      remember(result.state)
      if (result.data) {
        if (dataRef.current === snapshot) {
          applyRemote(result.data)
          dirtyRef.current = false
        } else {
          // Edited again while syncing: keep those edits on top of what came back.
          applyRemote(normalize(mergeData(snapshot, dataRef.current, result.data).data))
          dirtyRef.current = true
        }
      } else if (dataRef.current === snapshot) dirtyRef.current = false
      if (result.pulled && result.remoteUser && result.remoteUser !== userRef.current) notify(`Dati aggiornati da ${result.remoteUser}`)
      setLastSync(new Date())
      setError('')
      setStatus('saved')
    } catch (e) {
      if (e instanceof AuthError) setStatus('reconnect')
      else { setStatus('error'); setError(e instanceof Error ? e.message : 'Errore di sincronizzazione') }
    } finally {
      running.current = false
    }
  }, [applyRemote, dirtyRef, ensureAccess, normalize, notify, remember])

  // Save 3 s after a change.
  useEffect(() => {
    if (!state || !dirtyRef.current) return
    const t = window.setTimeout(runSync, SAVE_DELAY)
    return () => window.clearTimeout(t)
  }, [data, state, runSync, dirtyRef])

  // Pick up others' changes regularly and when coming back to the window.
  useEffect(() => {
    if (!state) return
    const t = window.setInterval(runSync, POLL_EVERY)
    const onFocus = () => { if (document.visibilityState === 'visible') runSync() }
    document.addEventListener('visibilitychange', onFocus)
    window.addEventListener('focus', onFocus)
    return () => { window.clearInterval(t); document.removeEventListener('visibilitychange', onFocus); window.removeEventListener('focus', onFocus) }
  }, [state, runSync])

  // Access lasts ~1 hour (Google's rule). Renew it a few minutes early; if the browser blocks that,
  // the next click anywhere in the app renews it (a click lets Google open its small window).
  useEffect(() => {
    if (!state || driveConfig.fake) return
    let cancelled = false
    const t = window.setInterval(async () => {
      const drive = await import('./drive')
      if (drive.hasToken() && drive.tokenValidFor() < 5 * 60_000) {
        try { await drive.signIn() } catch { if (!cancelled) setStatus('reconnect') }
      }
    }, 60_000)
    return () => { cancelled = true; window.clearInterval(t) }
  }, [state])

  const reconnect = useCallback(async () => {
    try {
      setStatus('connecting')
      await ensureAccess(true)
      await runSync()
    } catch (e) {
      setStatus('reconnect')
      setError(e instanceof Error ? e.message : '')
    }
  }, [ensureAccess, runSync])

  useEffect(() => {
    if (status !== 'reconnect' || !state || driveConfig.fake) return
    const onClick = () => { reconnect() }
    document.addEventListener('click', onClick, { once: true, capture: true })
    return () => document.removeEventListener('click', onClick, { capture: true })
  }, [status, state, reconnect])

  /** Signs in and learns the person's name (used in the history). */
  const signIn = useCallback(async () => {
    setStatus('connecting')
    setError('')
    try {
      if (!driveConfig.fake) await (await import('./drive')).signIn(true)
      const name = await (await getApi()).user()
      setUser(name)
      userRef.current = name
      localStorage.setItem(USER_KEY, name)
      setStatus(stateRef.current ? 'saved' : 'off')
      return name
    } catch (e) {
      setStatus(stateRef.current ? 'reconnect' : 'off')
      setError(e instanceof Error ? e.message : 'Accesso non riuscito')
      return null
    }
  }, [])

  const createFile = useCallback(async () => {
    setStatus('connecting')
    try {
      const next = await createShared(await getApi(), dataRef.current, userRef.current || 'Utente')
      remember(next)
      dirtyRef.current = false
      setLastSync(new Date())
      setStatus('saved')
      notify('Dati salvati su Google Drive')
      return true
    } catch (e) {
      setStatus('error'); setError(e instanceof Error ? e.message : 'Creazione del file non riuscita')
      return false
    }
  }, [dirtyRef, notify, remember])

  const openFile = useCallback(async (fileId: string) => {
    setStatus('connecting')
    try {
      const next = await openShared<D>(await getApi(), fileId, normalize)
      remember(next)
      applyRemote(next.base.data)
      dirtyRef.current = false
      setLastSync(new Date())
      setStatus('saved')
      notify('File condiviso aperto: dati caricati da Google Drive')
      return true
    } catch (e) {
      setStatus('error'); setError(e instanceof Error ? e.message : 'Apertura del file non riuscita')
      return false
    }
  }, [applyRemote, dirtyRef, normalize, notify, remember])

  const pickFile = useCallback(async () => {
    if (driveConfig.fake) {
      const { fakeFileIds } = await import('./drive-fake')
      return fakeFileIds()[0] || null
    }
    return (await import('./drive')).pickSharedFile()
  }, [])

  const disconnect = useCallback(async () => {
    remember(null)
    setStatus('off')
    setLastSync(null)
    if (!driveConfig.fake) (await import('./drive')).signOut()
  }, [remember])

  const history: HistoryEntry[] = state?.base.history || []
  return {
    configured: driveConfigured, connected: Boolean(state), fileId: state?.fileId || '',
    status, error, lastSync, user, history,
    signIn, createFile, openFile, pickFile, disconnect, reconnect, syncNow: runSync,
  }
}
