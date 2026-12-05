// Puts a file just uploaded by the person (at the top of the Amministra folder) into its subfolder,
// e.g. Allegati/Movimenti/2026-12. The file keeps its owner, so Drive still shows who uploaded it.
import { json } from '../_lib/auth.js'
import { callerFolder, isId, readBody, validFolder } from '../_lib/files.js'
import { ensureFolderPath, moveFile, parentsOf, serviceAccountConfigured } from '../_lib/service-account.js'

export async function POST(request: Request) {
  if (!serviceAccountConfigured()) return json({ organized: false, reason: 'not_configured' })
  const body = await readBody(request)
  if (!isId(body.fileId) || !validFolder(body.folder)) return json({ error: 'bad_request' }, 400)
  const caller = await callerFolder(request, body.dataFileId)
  if ('error' in caller) return caller.error
  try {
    // Only files this person can open with the app (their own uploads) that sit directly in the folder.
    const parents = await parentsOf(body.fileId, caller.token)
    if (!parents.includes(caller.rootId)) return json({ error: 'forbidden' }, 403)
    const folderId = await ensureFolderPath(caller.rootId, body.folder)
    await moveFile(body.fileId, folderId)
    return json({ organized: true })
  } catch (e) {
    const status = (e as { status?: number }).status
    // 404 for the service account = the Amministra folder is not shared with it yet.
    return json({ organized: false, reason: status === 404 ? 'not_shared' : 'error', message: e instanceof Error ? e.message : '' }, 200)
  }
}
