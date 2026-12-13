import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { crc32 } from 'node:zlib'
import sharp from 'sharp'
import { createApp } from '../src/app.js'
import { createGeneration } from '../src/generate.js'

const png = await sharp(Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><path fill="#d8424b" d="M10 10h52v52H10z"/></svg>',
)).png().toBuffer()
const base64 = png.toString('base64')
const send = (app, path, body, headers) => app.request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
})

async function waitForLogo(app, id) {
  let job
  for (let i = 0; i < 100; i++) {
    job = await (await app.request('/api/logos/' + id)).json()
    if (job.status !== 'pending') return job
    await delay(10)
  }
  assert.fail('Generation did not finish')
}

test('PNG trace is editable and shares the same path with the Penpot handoff', async () => {
  const app = createApp({ penpot: async (svg, connection) => {
    assert.match(svg, /<path/)
    assert.equal(connection.sessionId, 'logo-session')
    return { sent: true }
  } })
  const source = { png: base64, colors: 4, smooth: false }
  const trace = await send(app, '/api/trace', source)
  assert.equal(trace.status, 200)
  const output = await trace.json()
  assert.equal(output.width, 72)
  assert.equal(output.height, 72)
  assert.match(output.svg, /<path/)
  assert.doesNotMatch(output.svg, /<image|data:image/)
  assert.equal((await send(app, '/api/trace', { png: 'bm90IGFuIGltYWdl' })).status, 400)
  const handoff = await send(app, '/api/penpot', { ...source, sessionId: 'logo-session' })
  assert.deepEqual(await handoff.json(), { sent: true })
})

test('c0mpute PNG generation polls, traces, and exposes both formats', async () => {
  const id = '12345678-1234-4321-8765-123456789abc'
  const paths = []
  const generation = createGeneration({
    env: {}, pause: async () => {},
    fetcher: async (url, option) => {
      paths.push(url)
      assert.equal(option.headers.Authorization, 'Bearer mock-c0mpute-key')
      if (option.method === 'POST') {
        assert.equal(JSON.parse(option.body).model, 'z-image-turbo')
        return Response.json({ id }, { status: 202 })
      }
      if (paths.length === 2) return Response.json({ status: 'pending' }, { status: 202 })
      return new Response(png, { headers: { 'Content-Type': 'image/png' } })
    },
  })
  const app = createApp({ generation })
  const started = await send(app, '/api/logos', { brief: 'A compact, geometric logo', keys: { c0mpute: 'mock-c0mpute-key' } })
  assert.equal(started.status, 202)
  const job = await waitForLogo(app, (await started.json()).id)
  assert.equal(job.status, 'done')
  assert.equal(job.provider, 'c0mpute')
  assert.match(job.svg, /<path/)
  assert.ok(Buffer.from(job.png, 'base64').subarray(0, 8).equals(png.subarray(0, 8)))
  assert.deepEqual(paths, ['https://c0mpute.com/api/v1/images', ...Array(2).fill('https://c0mpute.com/api/v1/images/' + id)])
})

test('the shared Infernet key requests diffusion and rejects a solid black logo', async () => {
  const id = '12345678-1234-4321-8765-123456789abc'
  const black = await sharp({ create: { width: 512, height: 512, channels: 3, background: '#000' } }).png().toBuffer()
  const paths = []
  const generation = createGeneration({
    env: { C0MPUTE_API_KEY: 'ik_live_test' }, pause: async () => {},
    fetcher: async (url, options) => {
      paths.push(url)
      assert.equal(options.headers.Authorization, 'Bearer ik_live_test')
      if (options.method === 'POST') return Response.json({ id }, { status: 202 })
      return new Response(black, { headers: { 'Content-Type': 'image/png' } })
    },
  })
  const started = generation.start({ brief: 'A compact geometric symbol' }, { shared: true, subject: 'owner' })
  let job
  for (let i = 0; i < 100; i++) {
    job = generation.get(started.id, { subject: 'owner' })
    if (job.status !== 'pending') break
    await delay(10)
  }
  assert.equal(job.status, 'failed')
  assert.match(job.error, /solid logo/)
  assert.deepEqual(paths, ['https://infernetprotocol.com/api/chat/image', 'https://infernetprotocol.com/api/chat/image/' + id])
})

test('a 10 MB PNG works through gateway-sized chunks, including Penpot', async () => {
  const app = createApp({ penpot: async svg => ({ sent: svg.includes('<path') }) })
  const bytes = 10 * 1024 * 1024
  assert.equal((await send(app, '/api/uploads', { bytes: bytes + 1 })).status, 413)
  const response = await send(app, '/api/uploads', { bytes })
  assert.equal(response.status, 201)
  const { id, chunkBytes } = await response.json()
  // Pad a valid small PNG with ancillary chunks before IEND.
  const parts = [png.subarray(0, -12)]
  for (let left = bytes - png.length; left > 0;) {
    const length = Math.min(left, 512 * 1024)
    const chunk = Buffer.alloc(length)
    chunk.writeUInt32BE(length - 12, 0)
    chunk.write('vpAg', 4, 'ascii')
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), length - 4)
    parts.push(chunk)
    left -= length
  }
  parts.push(png.subarray(-12))
  const padded = Buffer.concat(parts)
  assert.equal(padded.length, bytes)
  const append = offset => app.request('/api/uploads/' + id + '?offset=' + offset, {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' },
    body: padded.subarray(offset, offset + chunkBytes),
  })
  assert.equal((await send(app, '/api/trace', { uploadId: id })).status, 409)
  assert.equal((await append(chunkBytes)).status, 409)
  for (let offset = 0; offset < bytes; offset += chunkBytes) {
    const part = await append(offset)
    assert.equal(part.status, 200)
    assert.equal((await part.json()).received, Math.min(bytes, offset + chunkBytes))
  }
  assert.equal((await append(0)).status, 200)
  const traced = await send(app, '/api/trace', { uploadId: id })
  assert.equal(traced.status, 200)
  assert.match((await traced.json()).svg, /<path/)
  const penpot = await send(app, '/api/penpot', { uploadId: id, sessionId: 'logo-session' })
  assert.deepEqual(await penpot.json(), { sent: true })
})

test('configured fallback order is c0mpute then Claude then Codex', async () => {
  const calls = []
  const generation = createGeneration({
    env: {},
    fetcher: async url => {
      calls.push(new URL(url).hostname)
      if (calls.length < 3) return Response.json({}, { status: 503 })
      const text = JSON.stringify({ paths: [{ fill: '#d8424b', d: 'M80 80H430V430H80Z' }] })
      return Response.json({ output: [{ content: [{ type: 'output_text', text }] }] })
    },
  })
  const app = createApp({ generation })
  assert.equal((await send(app, '/api/logos', { brief: 'A geometric symbol' })).status, 503)
  const started = await send(app, '/api/logos', {
    brief: 'A geometric symbol', keys: { c0mpute: 'mock-c0mpute', claude: 'mock-claude', codex: 'mock-codex' },
  })
  const job = await waitForLogo(app, (await started.json()).id)
  assert.deepEqual(calls, ['c0mpute.com', 'api.anthropic.com', 'api.openai.com'])
  assert.equal(job.status, 'done')
  assert.equal(job.provider, 'Codex')
  assert.match(job.svg, /<path/)
})

test('HTTP MCP initializes, lists tools, and turns a PNG into paths', async () => {
  const app = createApp()
  const headers = { Accept: 'application/json, text/event-stream' }
  const invoke = async (method, params) => {
    const response = await send(app, '/mcp', { jsonrpc: '2.0', id: 1, method, params }, headers)
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.ok(payload.result)
    return payload.result
  }
  const init = await invoke('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } })
  assert.equal(init.serverInfo.name, 'png2svg.sh')
  const { tools } = await invoke('tools/list', {})
  assert.equal(tools.length, 4)
  const traced = await invoke('tools/call', { name: 'convert_png_to_svg', arguments: { png: base64 } })
  assert.match(traced.structuredContent.svg, /<path/)
})
