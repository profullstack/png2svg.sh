import { readFile } from 'node:fs/promises'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import { z, ZodError } from 'zod'
import { createGeneration } from './generate.js'
import { createMcp } from './mcp.js'
import { penpotOptions, sendToPenpot } from './penpot.js'
import { RequestError, tracePng, traceSchema } from './trace.js'

const assets = {
  '/': ['../public/index.html', 'text/html; charset=utf-8'],
  '/style.css': ['../public/style.css', 'text/css; charset=utf-8'],
  '/app.js': ['../public/app.js', 'text/javascript; charset=utf-8'],
  '/modern.css': ['../node_modules/@profullstack/modern-css/modern.css', 'text/css; charset=utf-8'],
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

export function createApp({ generation = createGeneration(), penpot = sendToPenpot } = {}) {
  const app = new Hono()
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
    c.header('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    await next()
  })
  const limit = bodyLimit({ maxSize: 690 * 1024, onError: c => c.json({ error: 'The request is too large.' }, 413) })
  app.use('/api/*', limit)
  app.use('/mcp', limit)
  app.get('/health', c => c.json({ status: 'ok' }))
  app.post('/api/trace', async c => {
    const { png, ...settings } = traceSchema.parse(await json(c))
    return c.json(await tracePng(Buffer.from(png, 'base64'), settings))
  })
  app.post('/api/logos', async c => c.json(generation.start(await json(c)), 202))
  app.get('/api/logos/:id', c => c.json(generation.get(z.uuid().parse(c.req.param('id')))))
  app.post('/api/penpot', async c => {
    const input = await json(c)
    if (input?.id) {
      const { id, ...connection } = penpotOptions.extend({ id: z.uuid() }).parse(input)
      const result = generation.get(id)
      if (result.status !== 'done') throw new RequestError(409, 'The logo is still being generated.')
      return c.json(await penpot(result.svg, connection))
    }
    const { png, colors, smooth, ...connection } = traceSchema.extend(penpotOptions.shape).parse(input)
    const { svg } = await tracePng(Buffer.from(png, 'base64'), { colors, smooth })
    return c.json(await penpot(svg, connection))
  })
  app.post('/mcp', async c => {
    const body = await json(c)
    const mcp = createMcp(generation)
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
