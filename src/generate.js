import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { C0mputeProvider, extractJson } from '@profullstack/ai-providers'
import sharp from 'sharp'
import { z } from 'zod'
import { maxPngBytes, optionsSchema, RequestError, tracePng } from './trace.js'

const key = z.string().trim().min(8).max(512)
export const credentialsSchema = z.strictObject({
  c0mpute: key.optional(),
  claude: key.optional(),
  codex: key.optional(),
})
export const generationSchema = optionsSchema.extend({
  brief: z.string().trim().min(8).max(1200),
  keys: credentialsSchema.optional(),
})
const designSchema = z.strictObject({
  paths: z.array(z.strictObject({
    fill: z.string().regex(/^#[0-9a-f]{6}$/i),
    d: z.string().min(6).max(1800).regex(/^\s*[Mm][MmLlHhVvCcSsQqTtAaZz\d\s.,+eE-]+$/),
  })).min(1).max(12),
})
const system = 'Design one distinctive, polished logo symbol on a transparent 512×512 canvas. Use high-contrast flat shapes, intentional negative space, and no lettering. Keep visual weight centered and leave at least 40px padding. Return only JSON with {"paths":[{"fill":"#112233","d":"M ... Z"}]}. Each path is a closed SVG path. Use no markup, code, text, effects, or gradients.'
const c0mputeOrigin = 'https://c0mpute.com'

export async function readBytes(response, maximum) {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Empty response')
  let size = 0
  const chunks = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > maximum) {
      await reader.cancel()
      throw new RequestError(413, 'The file is too large.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, size)
}

async function request(fetcher, url, headers, payload, timeout = 28000) {
  return fetcher(url, {
    headers,
    method: payload ? 'POST' : 'GET',
    body: payload ? JSON.stringify(payload) : undefined,
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  })
}

async function c0mputeImage(fetcher, token, brief, pause) {
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }
  const prompt = 'Create a premium original brand mark for this brief: ' + brief +
    '\nShow just the single centered logo, no text, no mockup. Use a plain white backdrop, crisp flat shapes, a limited palette, generous whitespace, and strong negative space.'
  const started = await request(fetcher, c0mputeOrigin + '/api/v1/images', headers, { prompt, size: 'square' }, 20000)
  if (started.status === 403) {
    const { error } = await started.json()
    if (error?.type === 'content_policy') throw new RequestError(422, 'c0mpute declined this logo brief.')
  }
  if (started.status !== 202) throw new Error('c0mpute image request failed')
  const { id } = await started.json()
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw new Error('Unexpected c0mpute job')
  const deadline = Date.now() + 6 * 60000
  while (Date.now() < deadline) {
    await pause(2000)
    const result = await request(fetcher, c0mputeOrigin + '/api/v1/images/' + id, headers, null, 18000)
    if (result.status === 200 && /^image\/(?:png|jpeg|webp)(?:;|$)/i.test(result.headers.get('content-type') || '')) {
      const image = await readBytes(result, maxPngBytes)
      return sharp(image, { limitInputPixels: 4_000_000 }).png().toBuffer()
    }
    await result.body?.cancel()
    if (![202, 502, 503, 504].includes(result.status)) throw new Error('c0mpute image job failed')
  }
  throw new Error('c0mpute image job timed out')
}

async function renderConcept(text) {
  if (typeof text !== 'string' || text.length > 24000) throw new Error('Invalid logo design')
  const design = designSchema.parse(extractJson(text))
  const paths = design.paths.map(({ fill, d }) => '<path fill="' + fill + '" d="' + d + '"/>').join('')
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">' + paths + '</svg>'
  return sharp(Buffer.from(svg)).png().toBuffer()
}

async function c0mputeConcept(fetcher, token, brief, env) {
  const models = env.C0MPUTE_MODELS?.split(',').map(model => model.trim()).filter(Boolean)
  const provider = new C0mputeProvider({
    apiKey: token, models, fetch: fetcher, timeoutMs: 100000, stallMs: 35000,
    anyModel: true,
  })
  const result = await provider.generate({ system, user: brief, maxTokens: 1900, temperature: 0.3 })
  return renderConcept(result.text)
}

async function claudeImage(fetcher, token, brief, model) {
  const result = await request(fetcher, 'https://api.anthropic.com/v1/messages',
    { 'x-api-key': token, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' },
    { model, system, max_tokens: 2200, messages: [{ role: 'user', content: brief }] })
  if (!result.ok) throw new Error('Claude request failed')
  const { content } = await result.json()
  return renderConcept(content?.filter(block => block.type === 'text').map(block => block.text).join(''))
}

async function codexImage(fetcher, token, brief, model) {
  const result = await request(fetcher, 'https://api.openai.com/v1/responses',
    { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    { model, instructions: system, input: brief, max_output_tokens: 3000, store: false })
  if (!result.ok) throw new Error('Codex request failed')
  const { output } = await result.json()
  return renderConcept(output?.flatMap(item => item.content ?? [])
    .filter(part => part.type === 'output_text').map(part => part.text).join(''))
}

export function createGeneration({ env = process.env, fetcher = fetch, pause = delay } = {}) {
  const active = new Map()
  const keepMs = 10 * 60000
  const c0mputeKey = env.PNG2SVG_C0MPUTE_KEY || env.C0MPUTE_API_KEY
  const sharedConfigured = Boolean(c0mputeKey || env.PNG2SVG_CLAUDE_KEY || env.PNG2SVG_CODEX_KEY)

  function start(input, actor) {
    const { brief, keys = {}, ...settings } = generationSchema.parse(input)
    const shared = actor?.shared === true
    const routes = [
      ['c0mpute', keys.c0mpute || (shared && c0mputeKey), token => token.startsWith('ik_live_')
        ? c0mputeConcept(fetcher, token, brief, env) : c0mputeImage(fetcher, token, brief, pause)],
      ['Claude', keys.claude || (shared && env.PNG2SVG_CLAUDE_KEY), token => claudeImage(fetcher, token, brief, env.PNG2SVG_CLAUDE_MODEL || 'claude-sonnet-4-6')],
      ['Codex', keys.codex || (shared && env.PNG2SVG_CODEX_KEY), token => codexImage(fetcher, token, brief, env.PNG2SVG_CODEX_MODEL || 'gpt-5.3-codex')],
    ].filter(([, token]) => token)
    if (!routes.length && sharedConfigured && !actor) throw new RequestError(401, 'Sign in with CoinPay to use Profullstack AI.')
    if (!routes.length && sharedConfigured && !shared) throw new RequestError(403, 'This CoinPay account has no access to Profullstack AI. Add a provider key to continue.')
    if (!routes.length) throw new RequestError(503, 'Add a c0mpute, Claude, or Codex API key to generate a logo.')
    const now = Date.now()
    for (const [id, job] of active) if (job.expiresAt <= now) active.delete(id)
    if (active.size >= 64 || [...active.values()].filter(job => job.status === 'pending').length >= 4) {
      throw new RequestError(429, 'The studio is busy. Try again in a minute.')
    }
    const id = randomUUID()
    const job = { id, status: 'pending', provider: routes[0][0], expiresAt: now + keepMs, owner: actor?.subject }
    active.set(id, job)

    async function run() {
      for (const [provider, token, create] of routes) {
        job.provider = provider
        try {
          const png = await create(token)
          const trace = await tracePng(png, settings)
          Object.assign(job, trace, { status: 'done', png: png.toString('base64') })
          return
        } catch (error) {
          if (error instanceof RequestError && error.status === 422 && error.message.startsWith('c0mpute declined')) {
            job.error = error.message
            break
          }
        }
      }
      job.status = 'failed'
      job.error ||= 'The configured providers could not produce a traceable logo.'
    }
    void run()
    return { id, status: job.status, provider: job.provider }
  }

  function get(id, actor) {
    const job = active.get(id)
    if (!job || job.expiresAt <= Date.now() || (job.owner && job.owner !== actor?.subject)) {
      throw new RequestError(404, 'This generation job has expired or does not exist.')
    }
    const { expiresAt, owner, ...visible } = job
    return visible
  }

  return { start, get, sharedConfigured }
}
