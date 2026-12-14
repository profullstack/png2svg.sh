import { createHash, randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { RequestError } from './trace.js'

// Keep each response below the c0mpute gateway's 5 MiB limit.
const chunkBytes = 4 * 1024 * 1024
const storageBytes = 384 * 1024 * 1024

export function createShares({ env = process.env } = {}) {
  const db = new DatabaseSync(env.STUDIO_DB || ':memory:')
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS public_logo_shares (
      id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, svg TEXT NOT NULL,
      png_bytes INTEGER NOT NULL, total_bytes INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS public_logo_png_chunks (
      share_id TEXT NOT NULL REFERENCES public_logo_shares(id),
      part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (share_id, part)
    );
  `)
  const byDigest = db.prepare('SELECT id FROM public_logo_shares WHERE digest = ?')
  const used = db.prepare('SELECT coalesce(sum(total_bytes), 0) AS total FROM public_logo_shares')
  const insert = db.prepare('INSERT INTO public_logo_shares VALUES (?, ?, ?, ?, ?)')
  const insertChunk = db.prepare('INSERT INTO public_logo_png_chunks VALUES (?, ?, ?)')
  const find = db.prepare('SELECT png_bytes FROM public_logo_shares WHERE id = ?')
  const findSvg = db.prepare('SELECT svg FROM public_logo_shares WHERE id = ?')
  const findChunk = db.prepare('SELECT bytes FROM public_logo_png_chunks WHERE share_id = ? AND part = ?')
  const unavailable = () => new RequestError(404, 'This share link does not exist.')

  return {
    publish(png, svg) {
      const digest = createHash('sha256').update(String(png.length) + ':').update(png).update(svg).digest('hex')
      const total = png.length + Buffer.byteLength(svg)
      db.exec('BEGIN IMMEDIATE')
      try {
        let id = byDigest.get(digest)?.id
        if (!id) {
          if (used.get().total + total > storageBytes) throw new RequestError(507, 'Public sharing storage is full.')
          id = randomUUID()
          insert.run(id, digest, svg, png.length, total)
          for (let offset = 0; offset < png.length; offset += chunkBytes) {
            insertChunk.run(id, offset / chunkBytes, png.subarray(offset, offset + chunkBytes))
          }
        }
        db.exec('COMMIT')
        return id
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    get(id) {
      const row = find.get(id)
      if (!row) throw unavailable()
      return { parts: Math.ceil(row.png_bytes / chunkBytes) }
    },
    png(id, part) {
      const row = findChunk.get(id, part)
      if (!row) throw unavailable()
      return row.bytes
    },
    svg(id) {
      const row = findSvg.get(id)
      if (!row) throw unavailable()
      return row.svg
    },
    close: () => db.close(),
  }
}
