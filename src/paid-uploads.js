import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { maxUploadBytes, RequestError } from './trace.js'

export const maxPaidUploadBytes = 50 * 1024 * 1024
const priceUsd = 1
const currency = 'USDC_SOL'
const coinPayOrigin = 'https://coinpayportal.com'
const paymentId = /^[A-Za-z0-9_-]{1,160}$/
const digest = /^[0-9a-f]{64}$/

export const orderSchema = z.strictObject({
  name: z.string().trim().min(1).max(180).regex(/^[^/\\\u0000-\u001f]+$/),
  bytes: z.number().int().min(maxUploadBytes + 1).max(maxPaidUploadBytes),
  sha256: z.string().regex(digest),
})

function publicOrder(row) {
  return {
    id: row.id,
    name: row.name,
    bytes: row.bytes,
    state: row.state,
    createdAt: new Date(row.created_at).toISOString(),
    ...(row.state === 'pending' && row.payment_id
      ? { checkoutUrl: coinPayOrigin + '/pay/' + encodeURIComponent(row.payment_id) } : {}),
  }
}

export function createPaidUploads({ env = process.env, fetcher = fetch } = {}) {
  const apiKey = env.COINPAY_API_KEY
  const business = env.COINPAY_BUSINESS_ID
  const webhookSecret = env.COINPAY_WEBHOOK_SECRET
  const configured = Boolean(apiKey && business)
  const home = new URL(env.STUDIO_PUBLIC_URL || 'http://localhost:8080/')
  const db = new DatabaseSync(env.STUDIO_DB || ':memory:')
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS paid_png_orders (
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, sha256 TEXT NOT NULL, name TEXT NOT NULL,
      bytes INTEGER NOT NULL, state TEXT NOT NULL, payment_id TEXT UNIQUE,
      created_at INTEGER NOT NULL, svg TEXT, width INTEGER, height INTEGER
    );
    CREATE INDEX IF NOT EXISTS paid_png_account ON paid_png_orders(subject, created_at DESC, id);
    CREATE INDEX IF NOT EXISTS paid_png_file ON paid_png_orders(subject, sha256, state);
  `)
  const creating = new Map()

  function forAccount(subject) {
    if (!subject) throw new RequestError(401, 'Sign in with CoinPay for paid uploads and history.')
    return subject
  }

  function owned(subject, id) {
    const row = db.prepare('SELECT * FROM paid_png_orders WHERE id = ? AND subject = ?').get(id, forAccount(subject))
    if (!row) throw new RequestError(404, 'This upload order does not exist.')
    return row
  }

  async function coinPay(path, body, idempotencyKey) {
    if (!configured) throw new RequestError(503, 'Paid uploads are temporarily unavailable.')
    const headers = { Accept: 'application/json', Authorization: 'Bearer ' + apiKey }
    if (body) headers['Content-Type'] = 'application/json'
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
    try {
      const result = await fetcher(coinPayOrigin + '/api/payments/' + path, {
        method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
        redirect: 'error', signal: AbortSignal.timeout(15_000),
      })
      const payload = await result.json()
      if (!result.ok || payload.success === false || !payload.payment) throw new Error('Invalid CoinPay response')
      return payload.payment
    } catch {
      throw new RequestError(502, 'CoinPay is temporarily unavailable. Try again.')
    }
  }

  async function refresh(row) {
    if (row.state !== 'pending' || !row.payment_id) return row
    const payment = await coinPay(encodeURIComponent(row.payment_id))
    // CoinPay's public status response omits the private merchant and order metadata.
    // The invoice ID was bound to this order by the authenticated create response.
    if (payment.id !== row.payment_id || Number(payment.amount) !== priceUsd ||
        payment.currency !== 'USD' || String(payment.blockchain).toUpperCase() !== currency) {
      throw new RequestError(502, 'CoinPay did not verify this payment.')
    }
    const status = String(payment.status).toLowerCase()
    const next = ['confirmed', 'forwarded'].includes(status) ? 'paid'
      : ['expired', 'cancelled', 'failed'].includes(status) ? 'expired' : 'pending'
    if (next !== 'pending') {
      db.prepare("UPDATE paid_png_orders SET state = ? WHERE id = ? AND state = 'pending'").run(next, row.id)
    }
    return owned(row.subject, row.id)
  }

  async function start(subject, input) {
    forAccount(subject)
    if (!configured) throw new RequestError(503, 'Paid uploads are temporarily unavailable.')
    let row = db.prepare(`
      SELECT * FROM paid_png_orders WHERE subject = ? AND sha256 = ? AND bytes = ?
        AND state <> 'expired' ORDER BY CASE WHEN state IN ('paid', 'done') THEN 0 ELSE 1 END, created_at DESC LIMIT 1
    `).get(subject, input.sha256, input.bytes)
    if (row) row = await refresh(row)
    if (!row || row.state === 'expired') {
      // The INSERT condition also covers two requests that refreshed an expired invoice together.
      const id = randomUUID()
      db.prepare(`
        INSERT INTO paid_png_orders (id, subject, sha256, name, bytes, state, created_at)
        SELECT ?, ?, ?, ?, ?, 'pending', ? WHERE NOT EXISTS (
          SELECT 1 FROM paid_png_orders WHERE subject = ? AND sha256 = ? AND bytes = ? AND state <> 'expired')
      `).run(id, subject, input.sha256, input.name, input.bytes, Date.now(), subject, input.sha256, input.bytes)
      row = db.prepare(`
        SELECT * FROM paid_png_orders WHERE subject = ? AND sha256 = ? AND bytes = ? AND state <> 'expired'
        ORDER BY created_at DESC LIMIT 1
      `).get(subject, input.sha256, input.bytes)
    }
    if (!row.payment_id) {
      const id = row.id
      if (!creating.has(id)) {
        const create = async () => {
          const redirect = new URL(home)
          redirect.searchParams.set('order', id)
          const payment = await coinPay('create', {
            business_id: business,
            amount_usd: priceUsd,
            currency: currency.toLowerCase(),
            description: 'PNG2SVG: one PNG up to 50 MB',
            metadata: { png2svg_order_id: id, property: 'png2svg.sh' },
            redirect_url: redirect.href,
            expires_in_minutes: 60,
          }, id)
          if (typeof payment.id !== 'string' || !paymentId.test(payment.id) ||
              payment.business_id !== business || Number(payment.amount_usd) !== priceUsd ||
              String(payment.currency).toUpperCase() !== currency ||
              payment.metadata?.png2svg_order_id !== id) {
            throw new RequestError(502, 'CoinPay did not verify this checkout.')
          }
          db.prepare('UPDATE paid_png_orders SET payment_id = ? WHERE id = ? AND payment_id IS NULL')
            .run(payment.id, id)
        }
        creating.set(id, create().finally(() => creating.delete(id)))
      }
      await creating.get(id)
      row = owned(subject, id)
    }
    return publicOrder(row)
  }

  async function status(subject, id) {
    return publicOrder(await refresh(owned(subject, id)))
  }

  async function authorizeUpload(subject, id, bytes, forShare = false) {
    const order = await refresh(owned(subject, id))
    if (order.state === 'done' && !forShare) throw new RequestError(409, 'This PNG is already available in your history.')
    if (order.state !== 'paid' && order.state !== 'done') throw new RequestError(402, 'Complete the $1 CoinPay payment before uploading.')
    if (bytes !== order.bytes) throw new RequestError(400, 'Select the same PNG used for this order.')
    return { id: order.id, subject: order.subject }
  }

  function verifyFile(subject, id, png) {
    const row = owned(subject, id)
    if (row.state !== 'paid' && row.state !== 'done') throw new RequestError(402, 'Complete the $1 CoinPay payment first.')
    if (png.length !== row.bytes || createHash('sha256').update(png).digest('hex') !== row.sha256) {
      throw new RequestError(400, 'Select the same PNG used for this order.')
    }
    if (row.state === 'done') return { svg: row.svg, width: row.width, height: row.height }
  }

  function save(subject, id, result) {
    db.prepare(`
      UPDATE paid_png_orders SET state = 'done', svg = ?, width = ?, height = ?
      WHERE id = ? AND subject = ? AND state = 'paid'
    `).run(result.svg, result.width, result.height, id, subject)
    return artwork(subject, id)
  }

  async function history(subject, offset) {
    const rows = db.prepare(`
      SELECT id, name, bytes, state, created_at, payment_id FROM paid_png_orders
      WHERE subject = ? ORDER BY created_at DESC, id DESC LIMIT 31 OFFSET ?
    `).all(forAccount(subject), offset)
    const page = rows.slice(0, 30)
    const pending = page.filter(row => row.state === 'pending' && row.payment_id).slice(0, 5)
    const refreshed = new Map(await Promise.all(pending.map(async row => [
      row.id, await refresh(row).catch(() => row),
    ])))
    return {
      orders: page.map(row => publicOrder(refreshed.get(row.id) ?? row)),
      nextOffset: rows.length > 30 ? offset + 30 : null,
    }
  }

  function artwork(subject, id) {
    const row = owned(subject, id)
    if (row.state !== 'done') throw new RequestError(404, 'The SVG is not ready.')
    return { svg: row.svg, width: row.width, height: row.height }
  }

  async function webhook(raw, header) {
    if (!webhookSecret || !configured) throw new RequestError(503, 'CoinPay webhook is unavailable.')
    const signature = /^t=(\d{1,12}),v1=([0-9a-f]{64})$/.exec(header || '')
    if (!signature || Math.abs(Date.now() / 1000 - Number(signature[1])) > 300) {
      throw new RequestError(401, 'Invalid CoinPay signature.')
    }
    const expected = createHmac('sha256', webhookSecret).update(signature[1] + '.').update(raw).digest()
    if (!timingSafeEqual(expected, Buffer.from(signature[2], 'hex'))) {
      throw new RequestError(401, 'Invalid CoinPay signature.')
    }
    let event
    try { event = JSON.parse(raw.toString('utf8')) }
    catch { throw new RequestError(400, 'Invalid CoinPay webhook.') }
    if (event?.business_id !== business || !['payment.confirmed', 'payment.forwarded'].includes(event.type)) return
    if (typeof event.data?.payment_id !== 'string') return
    const order = db.prepare('SELECT * FROM paid_png_orders WHERE payment_id = ?').get(event.data.payment_id)
    if (order?.state === 'pending') await refresh(order)
  }

  return { configured, start, status, authorizeUpload, verifyFile, save, history, artwork, webhook, close: () => db.close() }
}
