import { randomUUID } from 'node:crypto'
import { maxUploadBytes, RequestError } from './trace.js'

export const uploadChunkBytes = 512 * 1024
const keepMs = 10 * 60_000
const maxReservedBytes = 64 * 1024 * 1024

export function createUploads() {
  const uploads = new Map()
  let reserved = 0

  function prune(now) {
    for (const [id, upload] of uploads) {
      if (upload.expiresAt > now) continue
      uploads.delete(id)
      reserved -= upload.bytes
    }
  }

  function find(id, now) {
    prune(now)
    const upload = uploads.get(id)
    if (!upload) throw new RequestError(404, 'The PNG upload expired. Choose it again.')
    return upload
  }

  return {
    start(bytes) {
      if (bytes > maxUploadBytes) throw new RequestError(413, 'Choose a PNG up to 10 MB.')
      const now = Date.now()
      prune(now)
      if (uploads.size >= 24 || reserved + bytes > maxReservedBytes) {
        throw new RequestError(429, 'The studio upload limit is busy. Try again in a minute.')
      }
      const id = randomUUID()
      uploads.set(id, { bytes, received: 0, parts: new Map(), expiresAt: now + keepMs })
      reserved += bytes
      return { id, chunkBytes: uploadChunkBytes }
    },

    append(id, offset, part) {
      const now = Date.now()
      const upload = find(id, now)
      const expected = Math.min(uploadChunkBytes, upload.bytes - offset)
      if (expected < 1 || part.length !== expected) throw new RequestError(400, 'Invalid PNG upload chunk size.')
      if (offset < upload.received && upload.parts.get(offset)?.equals(part)) {
        return { received: upload.received }
      }
      if (offset !== upload.received) throw new RequestError(409, 'Upload chunks must arrive in order.')
      upload.parts.set(offset, part)
      upload.received += part.length
      upload.expiresAt = now + keepMs
      return { received: upload.received }
    },

    completed(id) {
      const upload = find(id, Date.now())
      if (upload.received !== upload.bytes) throw new RequestError(409, 'Finish uploading the PNG first.')
      return Buffer.concat([...upload.parts.values()], upload.bytes)
    },
  }
}
