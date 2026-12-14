import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { crc32 } from 'node:zlib'
import { createHash, createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { createApp } from '../src/app.js'
import { createGeneration } from '../src/generate.js'
import { createPaidUploads } from '../src/paid-uploads.js'
import { createShares } from '../src/shares.js'

const png = await sharp(Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="72"><path fill="#d8424b" d="M10 10h52v52H10z"/></svg>',
)).png().toBuffer()
const base64 = png.toString('base64')
const send = (app, path, body, headers) => app.request(path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
})

function paddedPng(bytes) {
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
  return Buffer.concat(parts)
}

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

test('uploaded logos keep clean outlines, adjoining colors and transparent cutouts', async () => {
  const width = 768
  const height = 256
  const logo = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <path fill="#0879f4" d="M30.3 195.7 107.3 99.4 58.6 39.5h71.2l46.5 56.2-77.5 100Z"/>
    <path fill="#0127d2" d="M99.1 195.7 176.3 95.7 221.5 39.5h-71l-44.8 56.2L178 195.7Z"/>
    <path fill="#07d3aa" d="M176.3 95.7 249.2 195.7h-71.3l-37.1-51.7Z"/>
    <path fill="#07113c" fill-rule="evenodd" d="M265.3 174.6 305 65.2h36l40.3 109.4h-30.7l-8.7-25.3h-37.7l-8.7 25.3Zm58-84-12.1 36H335ZM432.3 88.4a43.4 43.4 0 1 1 0 86.8 43.4 43.4 0 0 1 0-86.8Zm0 24a19.4 19.4 0 1 0 0 38.8 19.4 19.4 0 0 0 0-38.8Z"/>
    <path fill="#203d74" d="M279.5 200.5h5v14h-5zm5 0H294v4h-9.5zm0 6.2h7.4v3.7h-7.4zM301 200.5h4.3v14H301zm4 10.3h9v3.7h-9z"/>
  </svg>`
  const { data, info } = await sharp(Buffer.from(logo)).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const noisy = Buffer.from(data)
  // Model edge jitter and small color variations in a rasterized logo.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4
      const dx = Math.round(1.2 * Math.cos(y * 0.56 + x * 0.35) + 0.8 * Math.sin(y * 0.99 - x * 0.36))
      const dy = Math.round(1.2 * Math.cos(x * 0.51 + y * 0.29) + 0.8 * Math.sin(x * 0.89 - y * 0.24))
      const sx = Math.max(0, Math.min(width - 1, x + dx))
      const sy = Math.max(0, Math.min(height - 1, y + dy))
      const source = (sy * width + sx) * 4
      const shade = Math.round(8 * Math.sin(index * 0.532) + 6 * Math.cos((x + 3 * y) / 23) + 9 * Math.sin(x * 0.2 + y * 0.31))
      for (let channel = 0; channel < 3; channel++) {
        noisy[index + channel] = Math.max(0, Math.min(255, data[source + channel] + shade))
      }
      noisy[index + 3] = data[source + 3]
    }
  }
  const file = await sharp(noisy, { raw: info }).png().toBuffer()
  const app = createApp()
  const upload = await send(app, '/api/uploads', { bytes: file.length })
  assert.equal(upload.status, 201)
  const { id: uploadId, chunkBytes } = await upload.json()
  for (let offset = 0; offset < file.length; offset += chunkBytes) {
    const chunk = await app.request(`/api/uploads/${uploadId}?offset=${offset}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: file.subarray(offset, offset + chunkBytes),
    })
    assert.equal(chunk.status, 200)
  }

  for (const smooth of [true, false]) {
    const response = await send(app, '/api/trace', { uploadId, smooth })
    assert.equal(response.status, 200)
    const output = await response.json()
    assert.equal(output.width, width)
    assert.equal(output.height, height)
    assert.ok((output.svg.match(/<path\b/g) ?? []).length < 40, 'edge shades should not become separate paths')
    assert.doesNotMatch(output.svg, /<image\b/)

    const rendered = await sharp(Buffer.from(output.svg)).ensureAlpha().raw().toBuffer()
    const alphaAt = (x, y) => rendered[(y * width + x) * 4 + 3]
    assert.equal(alphaAt(432, 131), 0, 'the hole in the ring remains transparent')
    assert.equal(alphaAt(432, 99), 255, 'the outer ring is retained')
    assert.equal(alphaAt(281, 209), 255, 'small lettering is retained')
    assert.equal(alphaAt(150, 143), 255, 'adjoining color areas remain opaque')
  }
})

test('PNG tracing keeps native logo dimensions and fits editable gradients through alpha noise', async () => {
  const width = 2172
  const height = 724
  const input = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <defs><linearGradient id="blue"><stop stop-color="#0027ef"/><stop offset="1" stop-color="#00acf8"/></linearGradient></defs>
    <path fill="#020827" opacity=".05" d="M0 0h${width}v${height}H0z"/>
    <path fill="url(#blue)" d="M90 550 450 145h650L720 550Z"/>
    <circle fill="#07113c" cx="1450" cy="355" r="135"/>
  </svg>`)).png().toBuffer()
  const response = await send(createApp(), '/api/trace', { png: input.toString('base64') })
  assert.equal(response.status, 200)
  const output = await response.json()
  assert.equal(output.width, width)
  assert.equal(output.height, height)
  assert.match(output.svg, /<linearGradient\b/)
  assert.doesNotMatch(output.svg, /<image\b/)

  const rendered = await sharp(Buffer.from(output.svg)).ensureAlpha().raw().toBuffer()
  const original = await sharp(input).ensureAlpha().raw().toBuffer()
  const at = (pixels, x, y) => pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)
  assert.equal(at(rendered, 50, 50)[3], 0)
  for (const x of [430, 600, 760]) {
    const result = at(rendered, x, 340)
    const expected = at(original, x, 340)
    assert.equal(result[3], 255)
    assert.ok(Math.abs(result[1] - expected[1]) < 18, 'the SVG should preserve the local gradient color')
  }
})

test('PNG tracing preserves sharp contours and intentionally translucent details', async () => {
  const input = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="220">
    <path fill="#0012dd" d="M25 30h98l62 75-38 48Z"/>
    <path fill="#00cda8" d="M123 30h62l72 73-72 2Z"/>
    <path fill="#4488ee" opacity=".38" d="M201 147 221 123h24l-19 24Z"/>
    <path fill="#111741" fill-rule="evenodd" d="M284 40h85v110h-85zM304 60v70h45V60z"/>
    <circle cx="320" cy="185" r="17" fill="#111741"/>
  </svg>`)).png().toBuffer()
  const app = createApp()
  for (const smooth of [true, false]) {
    const response = await send(app, '/api/trace', { png: input.toString('base64'), smooth })
    assert.equal(response.status, 200)
    const { svg } = await response.json()
    assert.match(svg, /<clipPath id="trace-outline">/)
    assert.match(svg, /fill-opacity="0\.[0-9]+"/)
    assert.doesNotMatch(svg, /<image\b/)
    if (smooth) assert.match(svg, /A(?:16\.\d+|17(?:\.\d+)?),(?:16\.\d+|17(?:\.\d+)?) 0 1 0 /)

    const rendered = await sharp(Buffer.from(svg)).ensureAlpha().raw().toBuffer()
    const alphaAt = (x, y) => rendered[(y * 400 + x) * 4 + 3]
    assert.equal(alphaAt(55, 29), 0)
    assert.equal(alphaAt(55, 31), 255)
    assert.equal(alphaAt(175, 96), 255, 'the accent leaves the opaque areas opaque')
    assert.ok(alphaAt(222, 136) > 60 && alphaAt(222, 136) < 135, 'the highlight retains its opacity')
    assert.equal(alphaAt(315, 90), 0, 'the counter inside the dark shape stays open')
    assert.equal(alphaAt(320, 169), 255)
    assert.equal(alphaAt(320, 167), 0)
  }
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
  const shared = await send(app, '/api/shares', { generationId: job.id })
  assert.equal(shared.status, 201)
  const { path } = await shared.json()
  assert.equal(await (await app.request('/' + path + 'logo.svg')).text(), job.svg)
  assert.deepEqual(Buffer.from(await (await app.request('/' + path + 'logo.png')).arrayBuffer()), Buffer.from(job.png, 'base64'))
})

test('a queued c0mpute logo remains available past the original render deadline', async t => {
  let now = Date.now()
  let polls = 0
  t.mock.method(Date, 'now', () => now)
  const waiting = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const generation = createGeneration({
    env: {},
    pause: async () => {
      if (polls === 1) {
        waiting.resolve()
        await resume.promise
        now += 16 * 60000
      }
    },
    fetcher: async (_url, { method }) => {
      if (method === 'POST') return Response.json({ id: '12345678-1234-4321-8765-123456789abc' }, { status: 202 })
      polls++
      if (polls === 1) return Response.json({ stage: 'queued' }, { status: 202 })
      return new Response(png, { headers: { 'Content-Type': 'image/png' } })
    },
  })
  const app = createApp({ generation })
  const started = await send(app, '/api/logos', { brief: 'A geometric symbol', keys: { c0mpute: 'mock-c0mpute' } })
  const { id } = await started.json()
  await waiting.promise
  const pending = await (await app.request('/api/logos/' + id)).json()
  assert.equal(pending.stage, 'queued')
  resume.resolve()
  const result = await waitForLogo(app, id)
  assert.equal(result.status, 'done')
  assert.equal(result.stage, undefined)
  assert.match(result.svg, /<path/)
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
  assert.equal((await send(app, '/api/uploads', { bytes: bytes + 1 })).status, 402)
  const response = await send(app, '/api/uploads', { bytes })
  assert.equal(response.status, 201)
  const { id, chunkBytes } = await response.json()
  // Pad a valid small PNG with ancillary chunks before IEND.
  const padded = paddedPng(bytes)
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

test('a public upload link survives restart and gives guests the original PNG and SVG', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'png2svg-shares-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const env = { STUDIO_DB: join(dir, 'studio.db') }
  const shares = createShares({ env })
  t.after(() => shares.close())
  const app = createApp({ shares })
  const { id: uploadId } = await (await send(app, '/api/uploads', { bytes: png.length })).json()
  assert.equal((await send(app, '/api/shares', { uploadId })).status, 409)
  const append = await app.request('/api/uploads/' + uploadId + '?offset=0', {
    method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: png,
  })
  assert.equal(append.status, 200)
  const settings = { colors: 4, smooth: false }
  const traced = await (await send(app, '/api/trace', { uploadId, ...settings })).json()
  const shared = await send(app, '/api/shares', { uploadId, ...settings })
  assert.equal(shared.status, 201)
  const { path } = await shared.json()
  assert.match(path, /^share\/[0-9a-f-]+\/$/)
  assert.deepEqual(await (await send(app, '/api/shares', { uploadId, ...settings })).json(), { path })

  const reopened = createShares({ env })
  t.after(() => reopened.close())
  const guest = createApp({ shares: reopened })
  const page = await guest.request('/' + path)
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('X-Robots-Tag'), 'noindex')
  assert.match(await page.text(), /Shared artwork/)
  const vector = await guest.request('/' + path + 'logo.svg')
  assert.equal(vector.headers.get('Content-Type'), 'image/svg+xml')
  assert.equal(await vector.text(), traced.svg)
  const raster = await guest.request('/' + path + 'logo.png')
  assert.equal(raster.headers.get('Content-Type'), 'image/png')
  assert.deepEqual(Buffer.from(await raster.arrayBuffer()), png)
})

test('a paid 50 MB PNG verifies the receipt and syncs its private SVG history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'png2svg-paid-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const merchant = 'png2svg-merchant'
  const secret = 'test-webhook-signing-key'
  const env = { STUDIO_DB: join(dir, 'studio.db'), COINPAY_API_KEY: 'merchant-test-key',
    COINPAY_BUSINESS_ID: merchant, COINPAY_WEBHOOK_SECRET: secret }
  const buyer = { Authorization: 'Bearer alice' }
  const other = { Authorization: 'Bearer bob' }
  const auth = { enabled: true, mount() {}, actor: c => {
    const subject = c.req.header('authorization')?.split(' ')[1]
    return subject ? { subject } : null
  } }
  let invoice
  let invoices = 0
  const makePaid = () => createPaidUploads({ env, fetcher: async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer merchant-test-key')
    if (options.method === 'POST') {
      invoices++
      const order = JSON.parse(options.body)
      assert.equal(order.amount_usd, 1)
      assert.equal(order.currency, 'usdc_sol')
      assert.equal(order.business_id, merchant)
      assert.equal(options.headers['Idempotency-Key'], order.metadata.png2svg_order_id)
      invoice = { ...order, id: 'invoice-50', status: 'pending', currency: 'USDC_SOL' }
      return Response.json({ success: true, payment: invoice }, { status: 201 })
    }
    assert.equal(new URL(url).pathname, '/api/payments/' + invoice.id)
    const payment = { id: invoice.id, status: invoice.status, amount: invoice.amount_usd,
      currency: 'USD', blockchain: invoice.currency }
    return Response.json({ success: true, payment })
  } })
  const paid = makePaid()
  const app = createApp({ paid, auth })
  const file = paddedPng(50 * 1024 * 1024)
  const order = { name: 'mark.png', bytes: file.length, sha256: createHash('sha256').update(file).digest('hex') }
  assert.equal((await send(app, '/api/orders', order)).status, 401)
  assert.equal((await send(app, '/api/uploads', { bytes: order.bytes + 1 })).status, 413)
  const opened = await (await send(app, '/api/orders', order, buyer)).json()
  assert.equal(opened.checkoutUrl, 'https://coinpayportal.com/pay/invoice-50')
  assert.equal((await (await send(app, '/api/orders', order, buyer)).json()).id, opened.id)
  assert.equal(invoices, 1)
  const upload = { bytes: order.bytes, orderId: opened.id }
  assert.equal((await send(app, '/api/uploads', upload, buyer)).status, 402)
  assert.equal((await send(app, '/api/uploads', upload, other)).status, 404)
  invoice.status = 'confirmed'
  invoice.amount_usd = 0.01
  assert.equal((await send(app, '/api/uploads', upload, buyer)).status, 502)
  invoice.amount_usd = 1
  const notification = JSON.stringify({ business_id: merchant, type: 'payment.confirmed', data: { payment_id: invoice.id } })
  const timestamp = Math.floor(Date.now() / 1000)
  const hmac = createHmac('sha256', secret).update(timestamp + '.' + notification).digest('hex')
  const callback = await app.request('/api/coinpay/webhook', {
    method: 'POST', body: notification, headers: { 'X-CoinPay-Signature': 't=' + timestamp + ',v1=' + hmac },
  })
  assert.equal(callback.status, 200)
  const permitted = await send(app, '/api/uploads', upload, buyer)
  assert.equal(permitted.status, 201)
  const { id, chunkBytes } = await permitted.json()
  for (let offset = 0; offset < file.length; offset += chunkBytes) {
    const chunk = await app.request('/api/uploads/' + id + '?offset=' + offset, {
      method: 'PUT', headers: { ...buyer, 'Content-Type': 'application/octet-stream' },
      body: file.subarray(offset, offset + chunkBytes),
    })
    assert.equal(chunk.status, 200)
  }
  assert.equal((await send(app, '/api/trace', { uploadId: id }, other)).status, 404)
  const trace = await send(app, '/api/trace', { uploadId: id }, buyer)
  assert.equal(trace.status, 200)
  assert.match((await trace.json()).svg, /<path/)
  paid.close()

  const reopened = makePaid()
  t.after(() => reopened.close())
  const fresh = createApp({ paid: reopened, auth })
  const history = await (await fresh.request('/api/orders', { headers: buyer })).json()
  assert.equal(history.orders[0].state, 'done')
  assert.equal(history.orders[0].name, 'mark.png')
  assert.equal((await (await fresh.request('/api/orders', { headers: other })).json()).orders.length, 0)
  const asset = '/api/orders/' + opened.id + '/svg'
  assert.equal((await fresh.request(asset, { headers: other })).status, 404)
  const svg = await (await fresh.request(asset, { headers: buyer })).text()
  assert.match(svg, /<path/)

  assert.equal((await send(fresh, '/api/uploads', upload, buyer)).status, 409)
  const forShare = { ...upload, forShare: true }
  assert.equal((await send(fresh, '/api/uploads', forShare, other)).status, 404)
  const sharing = await send(fresh, '/api/uploads', forShare, buyer)
  assert.equal(sharing.status, 201)
  const { id: shareUpload } = await sharing.json()
  for (let offset = 0; offset < file.length; offset += chunkBytes) {
    const chunk = await fresh.request('/api/uploads/' + shareUpload + '?offset=' + offset, {
      method: 'PUT', headers: { ...buyer, 'Content-Type': 'application/octet-stream' },
      body: file.subarray(offset, offset + chunkBytes),
    })
    assert.equal(chunk.status, 200)
  }
  assert.equal((await send(fresh, '/api/shares', { uploadId: shareUpload }, other)).status, 404)
  const shared = await send(fresh, '/api/shares', { uploadId: shareUpload }, buyer)
  assert.equal(shared.status, 201)
  const { path } = await shared.json()
  assert.equal(await (await fresh.request('/' + path + 'logo.svg')).text(), svg)
  const page = await (await fresh.request('/' + path)).text()
  const parts = Number(/data-png-parts="(\d+)"/.exec(page)[1])
  const digest = createHash('sha256')
  assert.ok(parts > 1)
  for (let part = 0; part < parts; part++) {
    const response = await fresh.request('/' + path + 'logo.png?part=' + part)
    assert.equal(response.status, 200)
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.ok(bytes.length <= 4 * 1024 * 1024)
    digest.update(bytes)
  }
  assert.equal(digest.digest('hex'), order.sha256)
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
