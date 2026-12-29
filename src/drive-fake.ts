// Test-only Drive kept in this browser's localStorage (enabled by building with VITE_FAKE_DRIVE=1).
// It lets the sync be tried without Google credentials; `simulateOtherUser` edits the file as another person would.

import { DriveApi, DriveMeta } from './sync'

const KEY = 'amministra-fake-drive'
type Stored = { files: Record<string, { content: string; version: number; user: string }> }

const read = (): Stored => { try { return JSON.parse(localStorage.getItem(KEY) || '') } catch { return { files: {} } } }
const write = (s: Stored) => localStorage.setItem(KEY, JSON.stringify(s))
const meta = (f: { version: number; user: string }): DriveMeta => ({ version: String(f.version), lastModifyingUser: f.user })

export function fakeDrive(userName = 'Utente di prova'): DriveApi {
  return {
    async user() { return userName },
    async email() { return localStorage.getItem('amministra-fake-email') || 'prova@example.com' },
    async createFile(content) {
      const s = read()
      const fileId = `fake-${Date.now()}`
      s.files[fileId] = { content, version: 1, user: userName }
      write(s)
      return { fileId, meta: meta(s.files[fileId]) }
    },
    async getMeta(fileId) {
      const f = read().files[fileId]
      if (!f) throw new Error('File non trovato su Drive, oppure non condiviso con questo account.')
      return meta(f)
    },
    async download(fileId) { return read().files[fileId].content },
    async upload(fileId, content) {
      const s = read()
      const f = s.files[fileId]
      s.files[fileId] = { content, version: f.version + 1, user: userName }
      write(s)
      return meta(s.files[fileId])
    },
  }
}

export const fakeFileIds = () => Object.keys(read().files)

/** Changes the shared file as if another person had saved it. */
export function simulateOtherUser(fileId: string, user: string, change: (file: { data: Record<string, unknown>; history: unknown[] }) => void) {
  const s = read()
  const f = s.files[fileId]
  const file = JSON.parse(f.content)
  change(file)
  s.files[fileId] = { content: JSON.stringify(file), version: f.version + 1, user }
  write(s)
}

/** Test-only file store for attachments: names and sizes are kept, the content is not. */
export function fakeFiles(): import('./drive').FilesApi {
  return {
    async dataFolder() { return 'fake-folder' },
    async upload(_parentId, name, file) {
      return { fileId: `fake-file-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, name, mimeType: file.type || 'application/octet-stream', size: file.size }
    },
    async findFolder() { return null },
    async folderState() { return 'ok' as const },
    async createFolder(_parentId, name) { return `fake-folder-${name}-${Math.random().toString(36).slice(2, 7)}` },
    async trash() { /* nothing to delete */ },
  }
}
