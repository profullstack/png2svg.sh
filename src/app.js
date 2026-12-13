import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z, ZodError } from 'zod'
import { createAuth } from './auth.js'
import { createGeneration } from './generate.js'
import { createMcp } from './mcp.js'
import { penpotOptions, sendToPenpot } from './penpot.js'
import { maxUploadBytes, optionsSchema, RequestError, tracePng, traceSchema } from './trace.js'
import { createUploads } from './uploads.js'
import { createPaidUploads, maxPaidUploadBytes, orderSchema } from './paid-uploads.js'

const uploadTraceSchema = optionsSchema.extend({ uploadId: z.uuid() })

const assets = {
  '/': ['../public/index.html', 'text/html; charset=utf-8'],
  '/style.css': ['../public/style.css', 'text/css; charset=utf-8'],
  '/app.js': ['../public/app.js', 'text/javascript; charset=utf-8'],
  '/modern.css': ['../node_modules/@profullstack/modern-css/modern.css', 'text/css; charset=utf-8'],
  '/functions.css': ['../node_modules/@profullstack/modern-css/functions.css', 'text/css; charset=utf-8'],
  '/mark.svg': ['../public/mark.svg', 'image/svg+xml'],
}

async function json(c) {
  if (!/^application\/json(?:;|$)/i.test(c.req.header('content-type') || '')) {
    throw new RequestError(415, 'Use application/json.')
  }
  try {
    return await c.req.json()
  } catch {
    throw new RequestError(400, 'The request contains invalid JSON.')
  }
}

export function createApp({ generation = createGeneration(), penpot = sendToPenpot, auth = createAuth(), paid = createPaidUploads() } = {}) {
  const app = new Hono()
  const uploads = createUploads()
  app.onError((error, c) => {
    if (error instanceof RequestError) return c.json({ error: error.message }, error.status)
    if (error instanceof ZodError) return c.json({ error: 'Check the supplied fields and try again.' }, 400)
    console.error('Request failed', error.name)
    return c.json({ error: 'The operation failed.' }, 500)
  })
  app.use('*', async (c, next) => {
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    c.header('Referrer-Policy', 'no-referrer')
    c.header('Cross-Origin-Opener-Policy', 'noopener-allow-popups')
    c.header('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    await next()
  })
  const limit = bodyLimit({ maxSize: 690 * 1024, onError: c => c.json({ error: 'The request is too large.' }, 413) })
  app.use('/api/*', limit)
  app.use('/mcp', limit)
  app.use('/auth/*', bodyLimit({ maxSize: 8192, onError: c => c.json({ error: 'The request is too large.' }, 413) }))
  app.get('/health', c => c.json({ status: 'ok' }))
  auth.mount(app, json)
  app.get('/api/session', c => {
    const actor = auth.actor(c)
    return c.json({
      coinpay: auth.enabled,
      signedIn: Boolean(actor),
      sharedAi: Boolean(actor?.shared && generation.sharedConfigured),
      sharedConfigured: generation.sharedConfigured,
      paidUploads: paid.configured,
    })
  })
  app.post('/api/orders', async c => {
    return c.json(await paid.start(auth.actor(c)?.subject, orderSchema.parse(await json(c))), 201)
  })
  app.get('/api/orders', async c => {
    const offset = z.coerce.number().int().min(0).max(1_000_000).default(0).parse(c.req.query('offset'))
    return c.json(await paid.history(auth.actor(c)?.subject, offset))
  })
  app.get('/api/orders/:id', async c => {
    return c.json(await paid.status(auth.actor(c)?.subject, z.uuid().parse(c.req.param('id'))))
  })
  app.get('/api/orders/:id/svg', c => {
    const { svg } = paid.artwork(auth.actor(c)?.subject, z.uuid().parse(c.req.param('id')))
    return c.body(svg, 200, { 'Content-Type': 'image/svg+xml', 'Content-Disposition': 'attachment; filename="png2svg.svg"' })
  })
  app.post('/api/coinpay/webhook', async c => {
    await paid.webhook(Buffer.from(await c.req.arrayBuffer()), c.req.header('X-CoinPay-Signature'))
    return c.json({ received: true })
  })
  app.post('/api/uploads', async c => {
    const { bytes, orderId } = z.strictObject({
      bytes: z.number().int().positive(), orderId: z.uuid().optional(),
    }).parse(await json(c))
    if (bytes > maxPaidUploadBytes) throw new RequestError(413, 'Choose a PNG up to 50 MB.')
    if (bytes > maxUploadBytes && !orderId) throw new RequestError(402, 'PNGs over 10 MB require a $1 payment.')
    const order = orderId && await paid.authorizeUpload(auth.actor(c)?.subject, orderId, bytes)
    return c.json(uploads.start(bytes, order), 201)
  })
  app.put('/api/uploads/:id', async c => {
    const id = z.uuid().parse(c.req.param('id'))
    const offset = z.string().regex(/^\d{1,8}$/).transform(Number).parse(c.req.query('offset'))
    if (c.req.header('content-type') !== 'application/octet-stream') {
      throw new RequestError(415, 'Use application/octet-stream for a PNG chunk.')
    }
    return c.json(uploads.append(id, offset, Buffer.from(await c.req.arrayBuffer()), auth.actor(c)?.subject))
  })
  async function traceUpload(c, uploadId, settings) {
    const { png, order } = uploads.completed(uploadId, auth.actor(c)?.subject)
    if (!order) return tracePng(png, settings)
    try {
      const saved = paid.verifyFile(order.subject, order.id, png)
      return saved ?? paid.save(order.subject, order.id, await tracePng(png, settings, maxPaidUploadBytes))
    } finally {
      uploads.discard(uploadId, order.subject)
    }
  }
  app.post('/api/trace', async c => {
    const input = await json(c)
    if (input?.uploadId) {
      const { uploadId, ...settings } = uploadTraceSchema.parse(input)
      return c.json(await traceUpload(c, uploadId, settings))
    }
    const { png, ...settings } = traceSchema.parse(input)
    return c.json(await tracePng(Buffer.from(png, 'base64'), settings))
  })
  app.post('/api/logos', async c => c.json(generation.start(await json(c), auth.actor(c)), 202))
  app.get('/api/logos/:id', c => c.json(generation.get(z.uuid().parse(c.req.param('id')), auth.actor(c))))
  app.post('/api/penpot', async c => {
    const input = await json(c)
    if (input?.orderId) {
      const { orderId, ...connection } = penpotOptions.extend({ orderId: z.uuid() }).parse(input)
      const { svg } = paid.artwork(auth.actor(c)?.subject, orderId)
      return c.json(await penpot(svg, connection))
    }
    if (input?.id) {
      const { id, ...connection } = penpotOptions.extend({ id: z.uuid() }).parse(input)
      const result = generation.get(id, auth.actor(c))
      if (result.status !== 'done') throw new RequestError(409, 'The logo is still being generated.')
      return c.json(await penpot(result.svg, connection))
    }
    if (input?.uploadId) {
      const { uploadId, colors, smooth, ...connection } = uploadTraceSchema.extend(penpotOptions.shape).parse(input)
      const { svg } = await traceUpload(c, uploadId, { colors, smooth })
      return c.json(await penpot(svg, connection))
    }
    const { png, colors, smooth, ...connection } = traceSchema.extend(penpotOptions.shape).parse(input)
    const { svg } = await tracePng(Buffer.from(png, 'base64'), { colors, smooth })
    return c.json(await penpot(svg, connection))
  })
  app.post('/mcp', async c => {
    const body = await json(c)
    const mcp = createMcp(generation, auth.actor(c))
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await mcp.connect(transport)
    try {
      return await transport.handleRequest(c.req.raw, { parsedBody: body })
    } finally {
      await mcp.close()
    }
  })
  app.on(['GET', 'DELETE'], '/mcp', c => c.body(null, 405, { Allow: 'POST' }))
  for (const [route, [file, type]] of Object.entries(assets)) {
    app.get(route, async c => c.body(await readFile(new URL(file, import.meta.url)), 200, { 'Content-Type': type }))
  }
  return app
}
