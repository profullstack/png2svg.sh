import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie'
import { createRemoteJWKSet, jwtVerify } from 'jose'
import { z } from 'zod'
import { RequestError } from './trace.js'

const random = () => randomBytes(32).toString('base64url')
const digest = value => createHash('sha256').update(value).digest('hex')
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code'
const deviceErrors = new Set(['authorization_pending', 'slow_down', 'access_denied', 'expired_token', 'invalid_grant'])
const day = 86400000
const formBody = z.strictObject({ device_code: z.string().min(1).max(250) })
const handoffBody = z.strictObject({ code: z.string().regex(/^[A-Za-z0-9_-]{43}$/) })
const tokenPattern = /^Bearer (p2s_[A-Za-z0-9_-]{43})$/i
const deviceStart = z.object({
  device_code: z.string().min(1).max(250),
  user_code: z.string().min(1).max(40),
  expires_in: z.number().int().min(1).max(1800),
  interval: z.number().int().min(1).max(60),
})

export function createAuth({ env = process.env, fetcher = fetch } = {}) {
  const { COINPAY_OAUTH_CLIENT_ID: web, COINPAY_OAUTH_CLIENT_SECRET: secret, COINPAY_CLI_CLIENT_ID: cli } = env
  const allow = new Set((env.COINPAY_ALLOWED_SUBS || '').split(',').map(value => value.trim()).filter(Boolean))
  const enabled = Boolean(web && secret)
  const publicUrl = new URL(env.STUDIO_PUBLIC_URL || 'http://localhost:8080/')
  if (!publicUrl.pathname.endsWith('/')) publicUrl.pathname += '/'
  const callback = new URL('auth/coinpay/callback', publicUrl).href
  const secure = publicUrl.protocol === 'https:'
  const cookieName = secure ? '__Secure-png2svg-flow' : 'png2svg-flow'
  const cookie = { path: new URL('auth/coinpay', publicUrl).pathname, secure, httpOnly: true, sameSite: 'Lax' }
  const issuer = new URL(env.COINPAY_OAUTH_ISSUER || 'https://coinpayportal.com')
  if (issuer.protocol !== 'https:' && !(env.NODE_ENV === 'test' && issuer.protocol === 'http:' && issuer.hostname === '127.0.0.1')) {
    throw new Error('CoinPay requires an HTTPS issuer')
  }
  const endpoint = path => new URL('/api/oauth/' + path, issuer)
  const keys = createRemoteJWKSet(endpoint('jwks'), { timeoutDuration: 5000 })
  const db = enabled || cli ? new DatabaseSync(env.STUDIO_DB || ':memory:') : null
  db?.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS studio_sessions (
      digest TEXT PRIMARY KEY, subject TEXT NOT NULL, channel TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS studio_sessions_expiry ON studio_sessions(expires);
  `)

  function mint(subject, channel, ttl) {
    const raw = (channel === 'handoff' ? '' : 'p2s_') + random()
    const expires = Date.now() + ttl
    db.prepare('DELETE FROM studio_sessions WHERE expires <= ?').run(Date.now())
    db.prepare('INSERT INTO studio_sessions VALUES (?, ?, ?, ?)').run(digest(raw), subject, channel, expires)
    return { token: raw, expiresAt: new Date(expires).toISOString() }
  }

  function actor(c) {
    const raw = tokenPattern.exec(c.req.header('authorization') || '')?.[1]
    if (!raw || !db) return null
    const row = db.prepare("SELECT subject FROM studio_sessions WHERE digest = ? AND expires > ? AND channel <> 'handoff'")
      .get(digest(raw), Date.now())
    return row ? { subject: row.subject, shared: allow.has(row.subject) } : null
  }

  async function form(path, data, confidential = false) {
    try {
      const headers = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }
      if (confidential) headers.Authorization = 'Basic ' + Buffer.from(web + ':' + secret).toString('base64')
      const response = await fetcher(endpoint(path), {
        method: 'POST', headers, body: new URLSearchParams(data), redirect: 'error', signal: AbortSignal.timeout(8000),
      })
      return { ok: response.ok, payload: await response.json() }
    } catch {
      throw new RequestError(502, 'CoinPay sign-in is temporarily unavailable.')
    }
  }

  async function verify(token, audience, nonce) {
    if (typeof token !== 'string') throw new RequestError(401, 'CoinPay did not return a sign-in token.')
    try {
      const { payload } = await jwtVerify(token, keys, {
        issuer: issuer.origin, audience, algorithms: ['RS256'], requiredClaims: ['sub', 'iat', 'exp'],
        maxTokenAge: '10m', clockTolerance: 60,
      })
      if (nonce && payload.nonce !== nonce) throw new Error('Invalid nonce')
      if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== audience) throw new Error('Invalid audience')
      if (!payload.sub || payload.sub.length > 250) throw new Error('Invalid subject')
      return payload.sub
    } catch {
      throw new RequestError(401, 'CoinPay sign-in did not verify.')
    }
  }

  function mount(app, json) {
    app.get('/auth/coinpay', async c => {
      if (!enabled) throw new RequestError(503, 'CoinPay sign-in is not configured.')
      const prefix = c.req.header('x-forwarded-prefix')
      if (prefix && prefix !== publicUrl.pathname.slice(0, -1)) {
        return c.redirect(new URL('auth/coinpay', publicUrl).href)
      }
      const flow = { state: random(), nonce: random(), verifier: random(), expires: Date.now() + 600000 }
      await setSignedCookie(c, cookieName, JSON.stringify(flow), secret, { ...cookie, maxAge: 600 })
      const authorize = endpoint('authorize')
      authorize.search = new URLSearchParams({
        client_id: web, redirect_uri: callback, response_type: 'code', scope: 'openid',
        state: flow.state, nonce: flow.nonce, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(flow.verifier).digest('base64url'),
      })
      return c.redirect(authorize.href)
    })
    app.get('/auth/coinpay/callback', async c => {
      if (!enabled) throw new RequestError(503, 'CoinPay sign-in is not configured.')
      const saved = await getSignedCookie(c, secret, cookieName)
      deleteCookie(c, cookieName, cookie)
      const home = new URL(publicUrl)
      const fail = () => {
        home.searchParams.set('sign-in', 'again')
        return c.redirect(home.href)
      }
      const flow = saved && JSON.parse(saved)
      const state = c.req.query('state') || ''
      const code = c.req.query('code')
      if (!flow || flow.expires <= Date.now() || state.length !== flow.state.length ||
        !timingSafeEqual(Buffer.from(digest(state)), Buffer.from(digest(flow.state))) ||
        c.req.query('error') || !code || code.length > 250) return fail()
      try {
        const { ok, payload } = await form('token', {
          grant_type: 'authorization_code', code, redirect_uri: callback, code_verifier: flow.verifier,
        }, true)
        if (!ok) return fail()
        const subject = await verify(payload.id_token, web, flow.nonce)
        home.hash = 'sign-in=' + mint(subject, 'handoff', 90000).token
        return c.redirect(home.href)
      } catch (error) {
        if (error instanceof RequestError) return fail()
        throw error
      }
    })
    app.post('/api/auth/exchange', async c => {
      if (!enabled) throw new RequestError(503, 'CoinPay sign-in is not configured.')
      const { code } = handoffBody.parse(await json(c))
      const claimed = db.prepare("DELETE FROM studio_sessions WHERE digest = ? AND channel = 'handoff' AND expires > ? RETURNING subject")
        .get(digest(code), Date.now())
      if (!claimed) throw new RequestError(401, 'This sign-in link expired. Sign in with CoinPay again.')
      return c.json(mint(claimed.subject, 'web', 8 * 3600000))
    })
    app.post('/api/auth/logout', c => {
      const raw = tokenPattern.exec(c.req.header('authorization') || '')?.[1]
      if (raw && db) db.prepare('DELETE FROM studio_sessions WHERE digest = ?').run(digest(raw))
      return c.json({ signedOut: true })
    })
    app.post('/auth/device/start', async c => {
      if (!cli) throw new RequestError(503, 'CoinPay device sign-in is not configured.')
      const { ok, payload } = await form('device_authorization', { client_id: cli, scope: 'openid' })
      const parsed = deviceStart.safeParse(payload)
      if (!ok || !parsed.success) throw new RequestError(502, 'CoinPay could not start device sign-in.')
      return c.json({ ...parsed.data, verification_uri: new URL('/oauth/device', issuer).href })
    })
    app.post('/auth/device/token', async c => {
      if (!cli) throw new RequestError(503, 'CoinPay device sign-in is not configured.')
      const { device_code } = formBody.parse(await json(c))
      const { ok, payload } = await form('token', { grant_type: deviceGrant, device_code, client_id: cli })
      if (!ok && deviceErrors.has(payload.error)) return c.json({ error: payload.error }, 400)
      if (!ok) throw new RequestError(502, 'CoinPay could not complete device sign-in.')
      return c.json(mint(await verify(payload.id_token, cli), 'cli', 7 * day))
    })
  }

  return { actor, enabled, mount, close: () => db?.close() }
}
