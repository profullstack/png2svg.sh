import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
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
      if (option.method === 'POST') return Response.json({ id }, { status: 202 })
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
