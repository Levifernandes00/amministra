// Sync engine between this browser and one shared JSON file on Google Drive.
// It never overwrites blindly: when the file changed since our last sync, our changes are merged into it (see merge.ts).

import { HISTORY_LIMIT, HistoryDoc, HistoryEntry, describeChanges, describeConflicts, mergeData } from './merge'

export type DriveMeta = { version: string; modifiedTime?: string; lastModifyingUser?: string }

/** What the engine needs from Drive. The real one is in drive.ts; tests use an in-memory one. */
export interface DriveApi {
  user(): Promise<string>
  email(): Promise<string>
  createFile(content: string): Promise<{ fileId: string; meta: DriveMeta }>
  getMeta(fileId: string): Promise<DriveMeta>
  download(fileId: string): Promise<string>
  upload(fileId: string, content: string): Promise<DriveMeta>
}

export type DriveFile<D> = { format: 1; data: D; history: HistoryEntry[] }

/** Kept in localStorage: which file, which version we last saw, and that version's content (the merge base). */
export type SyncState<D> = { fileId: string; version: string; base: DriveFile<D> }

export class AuthError extends Error {
  constructor(message = 'Accesso a Google scaduto') { super(message) }
}
export class BusyError extends Error {
  constructor() { super('Il file è stato modificato più volte durante il salvataggio, riprovo tra poco') }
}

export function parseFile<D>(text: string): DriveFile<D> {
  const parsed = JSON.parse(text) as Partial<DriveFile<D>>
  if (!parsed || typeof parsed !== 'object' || !parsed.data) throw new Error('Il file su Drive non contiene dati di Amministra.')
  return { format: 1, data: parsed.data, history: Array.isArray(parsed.history) ? parsed.history : [] }
}

export const serialize = <D>(file: DriveFile<D>) => JSON.stringify(file)

export type SyncResult<D> = {
  state: SyncState<D>
  /** New data for the app when it differs from what was sent (others' changes merged in, or normalized). */
  data: D | null
  wrote: boolean
  pulled: boolean
  remoteUser?: string
}

/**
 * One sync round. `dirty` = this browser has changes not yet on Drive.
 * - Drive unchanged and nothing to send → nothing happens.
 * - Drive changed, nothing to send → take Drive's version.
 * - Something to send → merge with Drive's latest (if it changed), add history lines, check the version again
 *   right before writing (retrying up to 3 times if someone saved meanwhile), then write.
 * `normalize` is the app's own data migration (dedupe, link repair…), applied to every merged result.
 */
export async function syncOnce<D extends HistoryDoc>(params: {
  api: DriveApi
  state: SyncState<D>
  local: D
  dirty: boolean
  user: string
  normalize: (d: D) => D
  now?: () => string
}): Promise<SyncResult<D>> {
  const { api, state, local, dirty, user, normalize } = params
  const now = params.now || (() => new Date().toISOString())
  for (let attempt = 0; attempt < 3; attempt++) {
    const meta = await api.getMeta(state.fileId)
    const remoteChanged = meta.version !== state.version
    const theirs = remoteChanged ? parseFile<D>(await api.download(state.fileId)) : state.base
    if (!dirty) {
      if (!remoteChanged) return { state, data: null, wrote: false, pulled: false }
      const data = normalize(theirs.data)
      return { state: { fileId: state.fileId, version: meta.version, base: { ...theirs, data } }, data, wrote: false, pulled: true, remoteUser: meta.lastModifyingUser }
    }
    const merged = remoteChanged ? mergeData(state.base.data, local, theirs.data) : { data: local, conflicts: [] }
    const data = normalize(merged.data)
    const at = now()
    const entries = [...describeChanges(state.base.data, local, user, at), ...describeConflicts(merged.conflicts, user, at)]
    const file: DriveFile<D> = { format: 1, data, history: [...theirs.history, ...entries].slice(-HISTORY_LIMIT) }
    // Someone may have saved while we were merging: check again just before writing.
    const check = await api.getMeta(state.fileId)
    if (check.version !== meta.version) continue
    const written = await api.upload(state.fileId, serialize(file))
    return {
      state: { fileId: state.fileId, version: written.version, base: file },
      data: remoteChanged || data !== local ? data : null,
      wrote: true, pulled: remoteChanged, remoteUser: remoteChanged ? meta.lastModifyingUser : undefined,
    }
  }
  throw new BusyError()
}

/** First person: puts this browser's data in a new file on Drive. */
export async function createShared<D>(api: DriveApi, local: D, user: string): Promise<SyncState<D>> {
  const file: DriveFile<D> = {
    format: 1, data: local,
    history: [{ id: `${Date.now()}-create`, at: new Date().toISOString(), user, text: 'File dei dati creato su Google Drive' }],
  }
  const { fileId, meta } = await api.createFile(serialize(file))
  return { fileId, version: meta.version, base: file }
}

/** Other people: open the shared file; its data replaces this browser's. */
export async function openShared<D>(api: DriveApi, fileId: string, normalize: (d: D) => D): Promise<SyncState<D>> {
  const meta = await api.getMeta(fileId)
  const file = parseFile<D>(await api.download(fileId))
  return { fileId, version: meta.version, base: { ...file, data: normalize(file.data) } }
}
