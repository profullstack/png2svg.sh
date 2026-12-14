const byId = id => document.getElementById(id)
const form = byId('studio-form')
const status = byId('status')
const preview = byId('preview')
const run = byId('run')
const modeButtons = [...document.querySelectorAll('[data-mode]')]
const previewButtons = [...document.querySelectorAll('[data-preview]')]
const checkout = byId('checkout')
const shareButton = byId('share')
const shareStatus = byId('share-status')
const historyPanel = byId('history')
const historyList = byId('history-list')
const historyLine = byId('history-status')
const formatSize = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const freeBytes = 10 * 1024 * 1024
const paidBytes = 50 * 1024 * 1024
let mode = 'generate'
let result
let urls = {}
let resultSettings
let sessionToken
let nextHistoryOffset
let loadingHistory = false

function message(element, text, error = false) {
  element.textContent = text
  element.hidden = !text
  element.dataset.error = String(error)
}

function sessionHeaders() {
  const headers = new Headers()
  if (sessionToken) headers.set('Authorization', 'Bearer ' + sessionToken)
  return headers
}

async function request(path, data, method = data ? 'POST' : 'GET') {
  const headers = sessionHeaders()
  const binary = data instanceof Blob
  if (data) headers.set('Content-Type', binary ? 'application/octet-stream' : 'application/json')
  const response = await fetch(path, {
    method, headers, body: binary ? data : JSON.stringify(data),
    signal: binary ? AbortSignal.timeout(20_000) : undefined,
  })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = new Error(payload.error || 'The operation failed.')
    error.status = response.status
    throw error
  }
  return payload
}

async function showSession() {
  const session = await request('api/session')
  byId('coinpay-login').hidden = !session.coinpay || session.signedIn
  byId('coinpay-logout').hidden = !session.signedIn
  const description = session.sharedAi ? 'Profullstack c0mpute is ready.'
    : !session.signedIn && session.coinpay && session.sharedConfigured ? 'Sign in with CoinPay to use Profullstack AI.' : ''
  message(byId('ai-access'), description)
  byId('upload-limit').textContent = session.paidUploads
    ? 'Up to 10 MB free. Up to 50 MB for $1 per file.' : 'PNG uploads up to 10 MB.'
  historyPanel.hidden = !session.signedIn
  if (session.signedIn) void showHistory()
  else {
    historyList.replaceChildren()
    checkout.hidden = true
  }
}

async function signInFromCallback() {
  const locationUrl = new URL(location.href)
  const code = new URLSearchParams(locationUrl.hash.slice(1)).get('sign-in')
  const failed = locationUrl.searchParams.delete('sign-in')
  if (code) locationUrl.hash = ''
  if (failed || code) history.replaceState(null, '', locationUrl)
  try {
    if (code) ({ token: sessionToken } = await request('api/auth/exchange', { code }))
    await showSession()
    if (failed) message(status, 'CoinPay sign-in did not finish. Try signing in again.', true)
  } catch (error) {
    await showSession().catch(() => {})
    message(status, error.message, true)
  }
}

byId('coinpay-logout').addEventListener('click', async () => {
  try {
    await request('api/auth/logout', {})
    sessionToken = undefined
    await showSession()
  } catch (error) {
    message(status, error.message, true)
  }
})

const sessionReady = signInFromCallback()

function pickMode(next) {
  mode = next
  byId('generate-fields').hidden = mode !== 'generate'
  byId('upload-fields').hidden = mode !== 'upload'
  run.textContent = mode === 'generate' ? 'Generate logo' : 'Trace PNG'
  checkout.hidden = true
  for (const button of modeButtons) button.setAttribute('aria-pressed', String(button.dataset.mode === mode))
  message(status, '')
}

function pickPreview(format) {
  preview.src = urls[format]
  preview.hidden = false
  byId('empty').hidden = true
  for (const button of previewButtons) {
    button.disabled = false
    button.setAttribute('aria-pressed', String(button.dataset.preview === format))
  }
}

function display(art, settings) {
  result = art
  resultSettings = settings
  Object.values(urls).forEach(url => URL.revokeObjectURL(url))
  urls = {
    png: URL.createObjectURL(result.file ?? new Blob([Uint8Array.fromBase64(result.png)], { type: 'image/png' })),
    svg: URL.createObjectURL(new Blob([result.svg], { type: 'image/svg+xml' })),
  }
  for (const format of ['png', 'svg']) {
    const link = byId('download-' + format)
    link.href = urls[format]
    link.hidden = false
  }
  byId('copy').disabled = false
  shareButton.hidden = false
  shareButton.disabled = false
  shareButton.textContent = 'Share publicly'
  byId('share-link').hidden = true
  message(shareStatus, '')
  byId('penpot').hidden = false
  message(byId('penpot-status'), '')
  pickPreview('svg')
}

async function generate(settings) {
  const brief = byId('brief').value.trim()
  if (brief.length < 8) throw new Error('Describe the logo in at least eight characters.')
  const keys = {}
  for (const provider of ['c0mpute', 'claude', 'codex']) {
    const input = byId(provider)
    if (input.value.trim()) keys[provider] = input.value.trim()
  }
  let job = await request('api/logos', { brief, keys, ...settings })
  while (job.status === 'pending') {
    const queued = job.stage === 'queued'
    const drawing = job.provider === 'c0mpute' ? 'c0mpute is drawing the logo. This can take a few minutes.'
      : job.provider + ' is designing the logo.'
    message(status, queued ? 'Waiting for a c0mpute image worker. Keep this tab open.' : drawing)
    await new Promise(resolve => setTimeout(resolve, queued ? 5000 : 1600))
    job = await request('api/logos/' + job.id)
  }
  if (job.status !== 'done') throw new Error(job.error)
  return job
}

async function upload(file, line, orderId, forShare) {
  const { id, chunkBytes } = await request('api/uploads', { bytes: file.size, orderId, forShare })
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    const part = file.slice(offset, offset + chunkBytes)
    const { received } = await uploadChunk('api/uploads/' + id + '?offset=' + offset, part)
    message(line, 'Uploading PNG… ' + Math.round(received * 100 / file.size) + '%')
  }
  return id
}

async function uploadChunk(path, part) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request(path, part, 'PUT')
    } catch (error) {
      const temporary = error instanceof TypeError || error.name === 'TimeoutError' ||
        [408, 429, 502, 503, 504].includes(error.status)
      if (!temporary || attempt === 3) throw error
      await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt))
    }
  }
}

async function trace(settings) {
  const [file] = byId('file').files
  if (!file) throw new Error('Choose a PNG to trace.')
  if (file.size > paidBytes) throw new Error('Choose a PNG up to 50 MB.')
  checkout.hidden = true
  let orderId
  if (file.size > freeBytes) {
    if (!sessionToken) throw new Error('Sign in with CoinPay to upload a PNG over 10 MB.')
    const header = new DataView(await file.slice(0, 24).arrayBuffer())
    if (header.byteLength < 24 || header.getUint32(0) !== 0x89504e47 || header.getUint32(4) !== 0x0d0a1a0a ||
        header.getUint32(16) * header.getUint32(20) > 16_777_216) {
      throw new Error('Choose a valid PNG with at most 16.7 million pixels before paying.')
    }
    const sha256 = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer())),
      byte => byte.toString(16).padStart(2, '0')).join('')
    const order = await request('api/orders', { name: file.name, bytes: file.size, sha256 })
    if (order.state === 'done') {
      const saved = await historySvg(order.id)
      return { file, svg: await saved.text(), orderId: order.id }
    }
    if (order.state === 'pending') {
      checkout.href = order.checkoutUrl
      checkout.hidden = false
      message(status, 'Pay in CoinPay, then click Trace PNG again.')
      await showHistory()
      return
    }
    orderId = order.id
  }
  const uploadId = await upload(file, status, orderId)
  message(status, 'Tracing shapes…')
  const output = await request('api/trace', { uploadId, ...settings })
  if (orderId) await showHistory()
  return { ...output, file, uploadId, orderId }
}

async function historySvg(id) {
  const response = await fetch('api/orders/' + id + '/svg', { headers: sessionHeaders() })
  if (!response.ok) throw new Error('The saved SVG could not be downloaded.')
  return response
}

function historyButton(label, handler) {
  const button = document.createElement('button')
  button.className = 'secondary'
  button.type = 'button'
  button.textContent = label
  button.addEventListener('click', async () => {
    button.disabled = true
    try { await handler() }
    catch (error) { message(historyLine, error.message, true) }
    finally { button.disabled = false }
  })
  return button
}

function historyItem(order) {
  const row = document.createElement('li')
  const text = document.createElement('div')
  const name = document.createElement('strong')
  name.textContent = order.name
  const detail = document.createElement('p')
  const state = { pending: 'Awaiting payment', paid: 'Ready to trace', done: 'SVG ready', expired: 'Payment expired' }
  detail.textContent = [new Date(order.createdAt).toLocaleDateString(), formatSize.format(order.bytes / 1024 / 1024) + ' MB', state[order.state]].join(' · ')
  text.append(name, detail)
  row.append(text)
  const actions = document.createElement('div')
  actions.className = 'exports'
  if (order.checkoutUrl) {
    const pay = document.createElement('a')
    pay.className = 'secondary'
    pay.target = '_blank'
    pay.rel = 'noopener'
    pay.href = order.checkoutUrl
    pay.textContent = 'Pay $1'
    actions.append(pay, historyButton('Check payment', async () => {
      const current = await request('api/orders/' + order.id)
      row.replaceWith(historyItem(current))
      if (current.state === 'paid') message(historyLine, 'Payment confirmed. Select the same PNG and click Trace PNG.')
    }))
  }
  if (order.state === 'done') {
    actions.append(historyButton('Download SVG', async () => {
      const response = await historySvg(order.id)
      const fileUrl = URL.createObjectURL(await response.blob())
      const link = document.createElement('a')
      link.href = fileUrl
      link.download = order.name.replace(/\.png$/i, '') + '.svg'
      link.click()
      setTimeout(() => URL.revokeObjectURL(fileUrl), 1000)
    }))
  }
  if (actions.childElementCount) row.append(actions)
  return row
}

async function showHistory(offset = 0) {
  if (!sessionToken || loadingHistory) return
  loadingHistory = true
  try {
    const { orders, nextOffset } = await request('api/orders?offset=' + offset)
    if (!offset) historyList.replaceChildren()
    historyList.append(...orders.map(historyItem))
    nextHistoryOffset = nextOffset
    byId('history-more').hidden = nextOffset === null
    message(historyLine, historyList.childElementCount ? '' : 'Your paid PNG conversions will appear here.')
  } catch (error) {
    message(historyLine, error.message, true)
  } finally {
    loadingHistory = false
  }
}

byId('history-refresh').addEventListener('click', () => showHistory())
byId('history-more').addEventListener('click', () => showHistory(nextHistoryOffset))
document.addEventListener('visibilitychange', () => {
  if (sessionToken && document.visibilityState === 'visible') void showHistory()
})
byId('file').addEventListener('change', () => { checkout.hidden = true })
for (const button of modeButtons) button.addEventListener('click', () => pickMode(button.dataset.mode))
for (const button of previewButtons) button.addEventListener('click', () => pickPreview(button.dataset.preview))
form.addEventListener('submit', async event => {
  event.preventDefault()
  run.disabled = true
  for (const button of modeButtons) button.disabled = true
  const settings = { colors: Number(byId('colors').value), smooth: byId('curves').value === 'smooth' }
  message(status, 'Starting…')
  try {
    await sessionReady
    const art = await (mode === 'generate' ? generate(settings) : trace(settings))
    if (!art) return
    display(art, settings)
    message(status, art.provider ? 'Generated by ' + art.provider + (art.model ? ' with ' + art.model : '') + ' and traced to SVG.' : 'PNG traced to SVG.')
  } catch (error) {
    message(status, error.message, true)
  } finally {
    run.disabled = false
    for (const button of modeButtons) button.disabled = false
  }
})

byId('copy').addEventListener('click', async () => {
  const button = byId('copy')
  try {
    await navigator.clipboard.writeText(result.svg)
    button.textContent = 'Copied'
  } catch {
    button.textContent = 'Use Download SVG'
  }
  setTimeout(() => { button.textContent = 'Copy SVG' }, 2000)
})

shareButton.addEventListener('click', async () => {
  const art = result
  const settings = resultSettings
  if (!art) return
  shareButton.disabled = true
  try {
    if (!art.shareUrl) {
      message(shareStatus, 'Creating public link…')
      let shared
      if (art.id) {
        shared = await request('api/shares', { generationId: art.id })
      } else {
        const shareUpload = uploadId => request('api/shares', { uploadId, ...settings })
        if (art.uploadId) {
          try { shared = await shareUpload(art.uploadId) }
          catch (error) { if (error.status !== 404) throw error }
        }
        if (!shared) shared = await shareUpload(await upload(art.file, shareStatus, art.orderId, true))
      }
      art.shareUrl = new URL(shared.path, location.href).href
    }
    if (result !== art) return
    const input = byId('share-url')
    input.value = art.shareUrl
    byId('share-link').hidden = false
    shareButton.textContent = 'Copy public link'
    try {
      await navigator.clipboard.writeText(art.shareUrl)
      if (result === art) message(shareStatus, 'Link copied. Anyone with it can view and download both files.')
    } catch {
      if (result !== art) return
      input.focus()
      input.select()
      message(shareStatus, 'Copy this link to share both files publicly.')
    }
  } catch (error) {
    if (result === art) message(shareStatus, error.message, true)
  } finally {
    if (result === art) shareButton.disabled = false
  }
})

byId('penpot-form').addEventListener('submit', async event => {
  event.preventDefault()
  const button = event.submitter
  const line = byId('penpot-status')
  button.disabled = true
  message(line, 'Sending the vector to Penpot…')
  try {
    const sessionId = byId('penpot-session').value
    const penpotKey = byId('penpot-key').value.trim() || undefined
    const connection = { sessionId, penpotKey, name: 'PNG2SVG logo' }
    if (result.orderId) {
      await request('api/penpot', { orderId: result.orderId, ...connection })
      message(line, 'Editable logo added to your Penpot page.')
      return
    }
    const art = result.id ? { id: result.id } : { uploadId: result.uploadId, ...resultSettings }
    try {
      await request('api/penpot', { ...art, ...connection })
    } catch (error) {
      if (!result.file || error.status !== 404) throw error
      result.uploadId = await upload(result.file, line)
      await request('api/penpot', { ...resultSettings, uploadId: result.uploadId, ...connection })
    }
    message(line, 'Editable logo added to your Penpot page.')
  } catch (error) {
    message(line, error.message, true)
  } finally {
    button.disabled = false
  }
})
