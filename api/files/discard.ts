// Sets aside a file removed from the app that the person cannot trash themselves (uploaded by someone else):
// it is moved to the "Rimossi" folder inside the Amministra folder, so nothing is lost by mistake.
import { json } from '../_lib/auth.js'
import { callerFolder, isId, readBody } from '../_lib/files.js'
import { ensureFolderPath, isInside, moveFile, serviceAccountConfigured } from '../_lib/service-account.js'

export async function POST(request: Request) {
  if (!serviceAccountConfigured()) return json({ discarded: false, reason: 'not_configured' })
  const body = await readBody(request)
  if (!isId(body.fileId)) return json({ error: 'bad_request' }, 400)
  const caller = await callerFolder(request, body.dataFileId)
  if ('error' in caller) return caller.error
  try {
    if (!(await isInside(body.fileId, caller.rootId))) return json({ error: 'forbidden' }, 403)
    await moveFile(body.fileId, await ensureFolderPath(caller.rootId, ['Rimossi']))
    return json({ discarded: true })
  } catch (e) {
    const status = (e as { status?: number }).status
    return json({ discarded: false, reason: status === 404 ? 'not_shared' : 'error', message: e instanceof Error ? e.message : '' }, 200)
  }
}
