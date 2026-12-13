import { randomUUID } from 'node:crypto'
import { maxUploadBytes, RequestError } from './trace.js'

export const uploadChunkBytes = 512 * 1024
const keepMs = 10 * 60_000
const maxReservedBytes = 96 * 1024 * 1024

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

  function find(id, now, subject) {
    prune(now)
    const upload = uploads.get(id)
    if (!upload || (upload.order && upload.order.subject !== subject)) {
      throw new RequestError(404, 'The PNG upload expired or is unavailable.')
    }
    return upload
  }

  return {
    start(bytes, order) {
      if (bytes > maxUploadBytes && !order) throw new RequestError(402, 'PNGs over 10 MB require a paid upload.')
      const now = Date.now()
      prune(now)
      if (uploads.size >= 24 || reserved + bytes > maxReservedBytes) {
        throw new RequestError(429, 'The studio upload limit is busy. Try again in a minute.')
      }
      const id = randomUUID()
      uploads.set(id, { bytes, received: 0, order, parts: new Map(), expiresAt: now + keepMs })
      reserved += bytes
      return { id, chunkBytes: uploadChunkBytes }
    },

    append(id, offset, part, subject) {
      const now = Date.now()
      const upload = find(id, now, subject)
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

    completed(id, subject) {
      const upload = find(id, Date.now(), subject)
      if (upload.received !== upload.bytes) throw new RequestError(409, 'Finish uploading the PNG first.')
      return { png: Buffer.concat([...upload.parts.values()], upload.bytes), order: upload.order }
    },

    discard(id, subject) {
      const upload = uploads.get(id)
      if (upload?.order?.subject !== subject || !upload?.order) return
      uploads.delete(id)
      reserved -= upload.bytes
    },
  }
}
