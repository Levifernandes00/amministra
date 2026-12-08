// Files kept on Google Drive next to the shared data file: attachments of movements, suppliers and ESA meters,
// and the original files of every import. Only the list (ids, names, who uploaded) lives in the app data;
// the files themselves are in the "Amministra" folder on Drive.
//
// Layout inside the folder that holds amministra-dati.json (same idea as Fondo Biblico's comprovanti/ folders):
//   Allegati/Movimenti/AAAA-MM/   Allegati/Fornitori/<fornitore>/   Allegati/Utenze/<codice>/   Importati/AAAA-MM/
// Each person uploads with their own Google account, so Drive shows who created every file.

export type AttachmentTarget = 'movement' | 'supplier' | 'utility' | 'import'

export type Attachment = {
  id: string
  fileId: string // Google Drive file id
  name: string // file name on Drive
  originalName: string // name of the file the person chose
  mimeType: string
  size: number
  target: AttachmentTarget
  targetId: string // movement / supplier / utility / import id
  folder: string[] // subfolders under the Amministra folder (the file may still be at the top if moving failed)
  createdBy: string
  createdAt: string // ISO date-time
}

export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024

export const targetNoun: Record<AttachmentTarget, string> = {
  movement: 'movimento', supplier: 'fornitore', utility: 'utenza', import: 'importazione',
}

/** Safe piece of a Drive file or folder name (Fondo Biblico style: accents dropped, spaces → "-"). */
export function sanitizePart(text: string, max = 40) {
  const clean = String(text || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 _.-]+/g, ' ')
    .trim().replace(/\s+/g, '-').replace(/-+/g, '-')
    .slice(0, max).replace(/^[-.]+|[-.]+$/g, '')
  return clean || 'file'
}

function splitExt(name: string) {
  const at = name.lastIndexOf('.')
  if (at <= 0 || at === name.length - 1) return { base: name, ext: '' }
  return { base: name.slice(0, at), ext: name.slice(at + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) }
}

/**
 * "2026-12-05_<chiesa>_<voce>_<original>.pdf" — sortable by date and readable in Drive.
 * `label` is one text or several (church, voce…); empty parts are left out.
 */
export function attachmentFileName(originalName: string, label: string | string[], date = new Date()) {
  const { base, ext } = splitExt(originalName)
  const day = date.toISOString().slice(0, 10)
  const parts = (Array.isArray(label) ? label : [label]).map(p => String(p || '').trim()).filter(Boolean)
  const middle = (parts.length ? parts : ['file']).map(p => sanitizePart(p, parts.length > 1 ? 35 : 40))
  return [day, ...middle, sanitizePart(base, 60)].join('_') + (ext ? `.${ext}` : '')
}

/** "YYYY-MM" from the app's dates ("05/12/2026", "2026-12-05"); falls back to today. */
export function monthFolder(date?: string, today = new Date()) {
  const text = String(date || '').trim()
  const iso = text.match(/^(\d{4})-(\d{2})/)
  if (iso) return `${iso[1]}-${iso[2]}`
  const it = text.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/)
  if (it) {
    const year = it[3].length === 2 ? `20${it[3]}` : it[3]
    return `${year}-${it[2].padStart(2, '0')}`
  }
  return today.toISOString().slice(0, 7)
}

/** Where a file goes, as folder names under the Amministra folder. */
export function attachmentFolder(target: AttachmentTarget, folderKey: string): string[] {
  switch (target) {
    case 'movement': return ['Allegati', 'Movimenti', monthFolder(folderKey)]
    case 'supplier': return ['Allegati', 'Fornitori', sanitizePart(folderKey, 60)]
    case 'utility': return ['Allegati', 'Utenze', sanitizePart(folderKey, 60)]
    case 'import': return ['Importati', monthFolder(folderKey)]
  }
}

/** Only these first-level folders may be created by the server (see api/files/organize.ts). */
export const TOP_FOLDERS = ['Allegati', 'Importati', 'Rimossi'] as const

export const driveFolderUrl = (folderId: string) => `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`

export const driveFileUrl = (fileId: string) => `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`

export const attachmentsOf = (list: Attachment[] | undefined, target: AttachmentTarget, targetId: string) =>
  (list || []).filter(a => a.target === target && a.targetId === targetId)

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1).replace('.', ',')} MB`
}
