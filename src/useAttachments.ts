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

const uid = () => `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

export type UploadRequest = {
  file: File
  target: AttachmentTarget
  targetId: string
  /** Short text for the file name, e.g. the supplier or the movement description. */
  label: string
  /** Decides the subfolder: a date for movements and imports, a name for suppliers and meters. */
  folderKey: string
}

export function useAttachments(params: {
  dataFileId: string; connected: boolean; mode: 'server' | 'browser' | 'fake' | null; user: string
  /** Amministra folder id saved in the shared data (Drive may not tell others the data file's folder). */
  folderId: string; onFolderId: (id: string) => void
}) {
  const { dataFileId, connected, mode, user, folderId, onFolderId } = params

  /** The folder that holds the data file: from the shared data, or asked to Drive and then saved there. */
  const rootFolder = useCallback(async (api: FilesApi) => {
    if (folderId) return folderId
    const id = await api.dataFolder(dataFileId)
    onFolderId(id)
    return id
  }, [dataFileId, folderId, onFolderId])
  const [busy, setBusy] = useState(false)
  const [needFolder, setNeedFolder] = useState(false)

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
      let uploaded
      try {
        uploaded = await api.upload(root, name, req.file, { amministraTarget: req.target, amministraTargetId: req.targetId })
      } catch (e) {
        if (drive && e instanceof drive.FolderAccessError) setNeedFolder(true)
        throw e
      }
      setNeedFolder(false)
      const wanted = attachmentFolder(req.target, req.folderKey)
      let folder: string[] = []
      if (mode === 'server') {
        const result = await postJson('/api/files/organize', { dataFileId, fileId: uploaded.fileId, folder: wanted }).catch(() => null)
        if (result?.organized) folder = wanted
      } else if (mode === 'fake') folder = wanted
      return {
        id: uid(), fileId: uploaded.fileId, name: uploaded.name, originalName: req.file.name, mimeType: uploaded.mimeType,
        size: uploaded.size, target: req.target, targetId: req.targetId, folder, createdBy: user || 'Utente', createdAt: new Date().toISOString(),
      }
    } finally {
      setBusy(false)
    }
  }, [connected, dataFileId, mode, user, rootFolder])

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

  return { available: connected && Boolean(dataFileId), busy, needFolder, upload, discard, authorizeFolder }
}

export type AttachmentsApi = ReturnType<typeof useAttachments>
