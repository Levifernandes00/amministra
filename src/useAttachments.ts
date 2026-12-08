// Upload, replace and removal of files on Drive (attachments and imported files). See attachments.ts for the layout.
// Each person uploads with their own Google account, so Drive shows who created each file. On the website
// (server mode) the file is then moved into its subfolder by /api/files/organize; elsewhere it stays at the top
// of the Amministra folder, with a name that still says what it is.

import { useCallback, useState } from 'react'
import { Attachment, AttachmentTarget, MAX_ATTACHMENT_BYTES, attachmentFileName, attachmentFolder } from './attachments'
import { driveConfig } from './drive-config'
import type { FilesApi } from './drive'

async function filesApi(): Promise<FilesApi> {
  if (driveConfig.fake) return (await import('./drive-fake')).fakeFiles()
  return (await import('./drive')).googleFiles
}

async function ensureAccess() {
  if (driveConfig.fake) return
  const drive = await import('./drive')
  if (drive.hasToken()) return
  if (await drive.silentRenew()) return
  await drive.signIn() // browser mode: Google's window (we are inside a click or a file choice)
}

async function postJson(url: string, body: unknown) {
  const res = await fetch(url, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!(res.headers.get('content-type') || '').includes('application/json')) return null // no server (dev)
  return res.json().catch(() => null) as Promise<Record<string, unknown> | null>
}

const NOTICE_LOCAL = 'File salvato nella cartella principale: le sottocartelle si creano solo sul sito (Vercel), non in locale.'

/** Explains why /api/files/organize did not move the file. */
function organizeNotice(result: Record<string, unknown> | null) {
  const base = 'File salvato nella cartella principale “Amministra”, non nella sottocartella: '
  if (!result) return base + 'il server non ha risposto.'
  if (result.reason === 'not_configured') return base + 'su Vercel manca GOOGLE_SERVICE_ACCOUNT_JSON (la service account che crea le cartelle).'
  if (result.reason === 'not_shared') return base + 'la cartella non è condivisa come Editor con l\'e-mail della service account.'
  if (result.error === 'forbidden') return base + 'il server non riconosce la cartella (controlla AMMINISTRA_DRIVE_FOLDER_ID).'
  return base + String(result.message || result.error || 'errore sconosciuto') + '.'
}

const uid = () => `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

export type UploadRequest = {
  file: File
  target: AttachmentTarget
  targetId: string
  /** Text for the file name: the church and voce, or the supplier, or the movement description. */
  label: string | string[]
  /** Decides the subfolder: a date for movements and imports, a name for suppliers and meters. */
  folderKey: string
}

export function useAttachments(params: {
  dataFileId: string; connected: boolean; mode: 'server' | 'browser' | 'fake' | null; user: string
  /** Amministra folder id saved in the shared data (Drive may not tell others the data file's folder). */
  folderId: string; onFolderId: (id: string) => void
  /**
   * Subfolder ids by "<Amministra folder id>:<path>" ("…:Allegati/Movimenti/2026-12"), kept in the shared data so
   * nobody creates duplicates. The folder id in the key makes old entries useless once the data file moves.
   */
  folders: Record<string, string>; onFolder: (path: string, id: string) => void
}) {
  const { dataFileId, connected, mode, user, folderId, onFolderId, folders, onFolder } = params

  /**
   * Finds or creates the subfolders with this person's own account. Works for the folders the app can use
   * (always for whoever created the Amministra folder); returns null when one of them is someone else's
   * folder the app cannot write to — the file then goes to the top and the server moves it, if configured.
   */
  const subfolder = useCallback(async (api: FilesApi, root: string, path: string[]) => {
    let parent = root
    let built = ''
    try {
      for (const name of path) {
        built = built ? `${built}/${name}` : name
        const key = `${root}:${built}`
        let id: string | undefined = folders[key]
        // A remembered folder that was deleted on Drive (in the trash) is replaced by a new one.
        if (id && await api.folderState(id) === 'trashed') id = undefined
        if (!id) {
          id = await api.findFolder(parent, name) || await api.createFolder(parent, name)
          onFolder(key, id)
        }
        parent = id
      }
      return parent
    } catch {
      return null
    }
  }, [folders, onFolder])

  /**
   * The folder that holds the data file now. Asked to Drive first (the file may have been moved, or created again
   * in a new folder); the id saved in the shared data is only for people to whom Drive does not tell it.
   */
  const rootFolder = useCallback(async (api: FilesApi) => {
    let id = ''
    try { id = await api.dataFolder(dataFileId) } catch (e) { if (!folderId) throw e }
    if (!id) return folderId
    if (id !== folderId) onFolderId(id)
    return id
  }, [dataFileId, folderId, onFolderId])
  const [busy, setBusy] = useState(false)
  const [needFolder, setNeedFolder] = useState(false)
  /** Why the last file stayed at the top of the folder instead of its subfolder ('' when it was moved). */
  const [folderNotice, setFolderNotice] = useState('')

  const upload = useCallback(async (req: UploadRequest): Promise<Attachment> => {
    if (!connected || !dataFileId) throw new Error('Collega Google Drive (icona della nuvola) per salvare i file.')
    if (req.file.size > MAX_ATTACHMENT_BYTES) throw new Error('File troppo grande: massimo 25 MB.')
    setBusy(true)
    try {
      await ensureAccess()
      const api = await filesApi()
      const drive = driveConfig.fake ? null : await import('./drive')
      const root = await rootFolder(api)
      const name = attachmentFileName(req.file.name, req.label)
      const properties = { amministraTarget: req.target, amministraTargetId: req.targetId }
      const wanted = attachmentFolder(req.target, req.folderKey)
      // 1. Straight into the subfolder, with this person's account.
      const target = await subfolder(api, root, wanted)
      if (target) {
        try {
          const uploaded = await api.upload(target, name, req.file, properties)
          setNeedFolder(false)
          setFolderNotice('')
          return {
            id: uid(), fileId: uploaded.fileId, name: uploaded.name, originalName: req.file.name, mimeType: uploaded.mimeType,
            size: uploaded.size, target: req.target, targetId: req.targetId, folder: wanted, createdBy: user || 'Utente', createdAt: new Date().toISOString(),
          }
        } catch { /* someone else's subfolder: go on with the top folder */ }
      }
      // 2. Into the Amministra folder itself; on the website the service account then moves it.
      let uploaded
      try {
        uploaded = await api.upload(root, name, req.file, properties)
      } catch (e) {
        if (drive && e instanceof drive.FolderAccessError) setNeedFolder(true)
        throw e
      }
      setNeedFolder(false)
      let folder: string[] = []
      if (mode === 'server') {
        const result = await postJson('/api/files/organize', { dataFileId, fileId: uploaded.fileId, folder: wanted }).catch(() => null)
        if (result?.organized) folder = wanted
        setFolderNotice(result?.organized ? '' : organizeNotice(result))
      } else if (mode === 'fake') folder = wanted
      else setFolderNotice(NOTICE_LOCAL)
      return {
        id: uid(), fileId: uploaded.fileId, name: uploaded.name, originalName: req.file.name, mimeType: uploaded.mimeType,
        size: uploaded.size, target: req.target, targetId: req.targetId, folder, createdBy: user || 'Utente', createdAt: new Date().toISOString(),
      }
    } finally {
      setBusy(false)
    }
  }, [connected, dataFileId, mode, user, rootFolder, subfolder])

  /**
   * Takes the file off Drive: to the trash when this person uploaded it, otherwise (on the website) into "Rimossi".
   * Returns false when the file had to stay where it is; the app removes it from its list either way.
   */
  const discard = useCallback(async (attachment: Attachment): Promise<boolean> => {
    if (!connected) return false
    setBusy(true)
    try {
      await ensureAccess()
      try {
        await (await filesApi()).trash(attachment.fileId)
        return true
      } catch {
        if (mode !== 'server') return false
        const result = await postJson('/api/files/discard', { dataFileId, fileId: attachment.fileId }).catch(() => null)
        return Boolean(result?.discarded)
      }
    } finally {
      setBusy(false)
    }
  }, [connected, dataFileId, mode])

  /** Google's picker on the Amministra folder: needed once by everyone except the person who created the file. */
  const authorizeFolder = useCallback(async () => {
    if (driveConfig.fake) { setNeedFolder(false); return true }
    await ensureAccess()
    const drive = await import('./drive')
    const ok = await drive.pickDataFolder(await rootFolder(drive.googleFiles))
    if (ok) setNeedFolder(false)
    return ok
  }, [rootFolder])

  return { available: connected && Boolean(dataFileId), busy, needFolder, folderNotice, upload, discard, authorizeFolder }
}

export type AttachmentsApi = ReturnType<typeof useAttachments>
