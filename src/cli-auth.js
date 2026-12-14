import { createHash, randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { generationWaitMs } from './generate.js'

const live = 'https://gateway.c0mpute.com/a/20b5ebce4210049be676/'

function client() {
  const base = new URL(process.env.PNG2SVG_URL || live)
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) {
    throw new Error('Use an HTTPS PNG2SVG_URL.')
  }
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  const directory = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'png2svg')
  const name = createHash('sha256').update(base.href).digest('hex').slice(0, 20)
  const file = join(directory, name + '.json')
  const call = async (path, data, token) => {
    const headers = { Accept: 'application/json' }
    if (data) headers['Content-Type'] = 'application/json'
    if (token) headers.Authorization = 'Bearer ' + token
    const response = await fetch(new URL(path, base), {
      headers, method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined,
      redirect: 'error', signal: AbortSignal.timeout(12000),
    })
    return { ok: response.ok, data: await response.json() }
  }
  const saved = async () => {
    try { return JSON.parse(await readFile(file, 'utf8')) }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  const token = async () => {
    const session = await saved()
    if (!session?.token || Date.parse(session.expiresAt) <= Date.now()) throw new Error('Run png2svg login first.')
    return session.token
  }
  return { directory, file, call, saved, token }
}

export async function login() {
  const { directory, file, call, saved } = client()
  const previous = await saved()
  if (previous?.token) {
    const state = await call('api/session', undefined, previous.token)
    if (state.ok && state.data.signedIn) return console.log('Already signed in with CoinPay.')
  }
  const { ok, data } = await call('auth/device/start', {})
  if (!ok) throw new Error(data.error)
  console.log('Open ' + data.verification_uri + ' and enter code ' + data.user_code)
  const expires = Date.now() + data.expires_in * 1000
  let interval = data.interval * 1000
  while (Date.now() + interval < expires) {
    await delay(interval)
    const poll = await call('auth/device/token', { device_code: data.device_code })
    if (poll.ok) {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      const temporary = file + '.' + randomBytes(8).toString('hex')
      try {
        await writeFile(temporary, JSON.stringify(poll.data) + '\n', { mode: 0o600, flag: 'wx' })
        await rename(temporary, file)
      } finally {
        await rm(temporary, { force: true })
      }
      console.log('Signed in with CoinPay.')
      return
    }
    if (poll.data.error === 'slow_down') interval += 5000
    else if (poll.data.error !== 'authorization_pending') throw new Error(poll.data.error)
  }
  throw new Error('CoinPay sign-in expired. Run png2svg login again.')
}

export async function logout() {
  const { file, call, saved } = client()
  const session = await saved()
  if (session?.token) {
    const result = await call('api/auth/logout', {}, session.token)
    if (!result.ok) throw new Error(result.data.error)
    await rm(file, { force: true })
  }
  console.log('Signed out.')
}

export async function whoami() {
  const { call, token } = client()
  const response = await call('api/session', undefined, await token())
  if (!response.ok || !response.data.signedIn) throw new Error('Run png2svg login first.')
  console.log(response.data.sharedAi ? 'Signed in with CoinPay. Profullstack AI is ready.' : 'Signed in with CoinPay.')
}

export async function generate(brief, output) {
  const { call, token } = client()
  const credential = await token()
  const started = await call('api/logos', { brief }, credential)
  if (!started.ok) throw new Error(started.data.error)
  const { id } = started.data
  const deadline = Date.now() + generationWaitMs
  let queued = false
  while (Date.now() < deadline) {
    await delay(queued ? 5000 : 2000)
    const job = await call('api/logos/' + id, undefined, credential)
    if (!job.ok || job.data.status === 'failed') throw new Error(job.data.error)
    if (job.data.stage === 'queued' && !queued) console.error('Waiting for a c0mpute image worker.')
    queued = job.data.stage === 'queued'
    if (job.data.status === 'done') {
      await writeFile(output, job.data.svg, { flag: 'wx' })
      console.log('Wrote ' + output + ' using ' + job.data.provider + '.')
      return
    }
  }
  throw new Error('Generation took too long.')
}
