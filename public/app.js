const byId = id => document.getElementById(id)
const form = byId('studio-form')
const status = byId('status')
const preview = byId('preview')
const run = byId('run')
const modeButtons = [...document.querySelectorAll('[data-mode]')]
const previewButtons = [...document.querySelectorAll('[data-preview]')]
let mode = 'generate'
let result
let urls = {}
let resultSettings
let sessionToken

function message(element, text, error = false) {
  element.textContent = text
  element.hidden = !text
  element.dataset.error = String(error)
}

async function request(path, data, method = data ? 'POST' : 'GET') {
  const headers = new Headers()
  if (sessionToken) headers.set('Authorization', 'Bearer ' + sessionToken)
  const binary = data instanceof Blob
  if (data) headers.set('Content-Type', binary ? 'application/octet-stream' : 'application/json')
  const response = await fetch(path, { method, headers, body: binary ? data : JSON.stringify(data) })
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
    message(status, job.provider === 'c0mpute' ? 'c0mpute is drawing the logo. This can take a few minutes.' : job.provider + ' is designing the logo.')
    await new Promise(resolve => setTimeout(resolve, 1600))
    job = await request('api/logos/' + job.id)
  }
  if (job.status !== 'done') throw new Error(job.error)
  return job
}

async function upload(file, line) {
  const { id, chunkBytes } = await request('api/uploads', { bytes: file.size })
  for (let offset = 0; offset < file.size; offset += chunkBytes) {
    const part = file.slice(offset, offset + chunkBytes)
    const { received } = await request('api/uploads/' + id + '?offset=' + offset, part, 'PUT')
    message(line, 'Uploading PNG… ' + Math.round(received * 100 / file.size) + '%')
  }
  return id
}

async function trace(settings) {
  const [file] = byId('file').files
  if (!file) throw new Error('Choose a PNG to trace.')
  const uploadId = await upload(file, status)
  message(status, 'Tracing shapes…')
  return { ...await request('api/trace', { uploadId, ...settings }), file, uploadId }
}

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
