import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { serve } from '@hono/node-server'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { test } from 'node:test'
import sharp from 'sharp'
import { createAuth } from '../src/auth.js'
import { createApp } from '../src/app.js'
import { createGeneration } from '../src/generate.js'

const subject = 'profullstack-owner'
const web = 'test-web'
const cli = 'test-cli'
const publicUrl = 'http://localhost:8080/studio/'
const deviceGrant = 'urn:ietf:params:oauth:grant-type:device_code'
const exec = promisify(execFile)

async function coinpay(t) {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const jwk = { ...await exportJWK(publicKey), kid: 'test', alg: 'RS256' }
  let issuer
  let nonce
  let polls = 0
  const sign = (audience, attrs) => new SignJWT(attrs).setProtectedHeader({ alg: 'RS256', kid: 'test' })
    .setIssuer(issuer).setAudience(audience).setSubject(subject).setIssuedAt().setExpirationTime('10m').sign(privateKey)
  const provider = createServer(async (req, res) => {
    try {
      const reply = (status, body) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body))
      if (req.url === '/api/oauth/jwks') return reply(200, { keys: [jwk] })
      const form = new URLSearchParams(await new Response(req).text())
      if (req.url === '/api/oauth/device_authorization') {
        assert.equal(form.get('client_id'), cli)
        return reply(200, { device_code: 'device-code', user_code: 'PNG2-SVGX', interval: 1, expires_in: 30 })
      }
      assert.equal(req.url, '/api/oauth/token')
      if (form.get('grant_type') === deviceGrant) {
        assert.equal(form.get('client_id'), cli)
        assert.equal(form.get('device_code'), 'device-code')
        if (!polls++) return reply(400, { error: 'authorization_pending' })
        return reply(200, { id_token: await sign(cli, {}) })
      }
      assert.equal(form.get('redirect_uri'), publicUrl + 'auth/coinpay/callback')
      assert.equal(form.get('grant_type'), 'authorization_code')
      assert.match(form.get('code_verifier'), /^[A-Za-z0-9_-]{43}$/)
      assert.equal(req.headers.authorization, 'Basic ' + Buffer.from(web + ':web-test-secret').toString('base64'))
      return reply(200, { id_token: await sign(web, { nonce }) })
    } catch (error) {
      t.diagnostic(error.message)
      res.writeHead(500).end()
    }
  }).listen(0, '127.0.0.1')
  await once(provider, 'listening')
  t.after(() => provider.close())
  issuer = 'http://127.0.0.1:' + provider.address().port
  const auth = createAuth({ env: { NODE_ENV: 'test', STUDIO_PUBLIC_URL: publicUrl,
    COINPAY_OAUTH_ISSUER: issuer, COINPAY_OAUTH_CLIENT_ID: web, COINPAY_OAUTH_CLIENT_SECRET: 'web-test-secret',
    COINPAY_CLI_CLIENT_ID: cli, COINPAY_ALLOWED_SUBS: subject } })
  t.after(() => auth.close())
  return { auth, setNonce: value => { nonce = value } }
}

function post(app, path, body, token) {
  const headers = { 'Content-Type': 'application/json' }
  if (token) headers.Authorization = 'Bearer ' + token
  return app.request(path, { method: 'POST', headers, body: JSON.stringify(body) })
}

test('CoinPay browser sign-in protects shared generation and private job results', async t => {
  const { auth, setNonce } = await coinpay(t)
  const png = await sharp({ create: { width: 32, height: 32, channels: 4, background: '#fd8977' } }).png().toBuffer()
  const generation = createGeneration({ env: { C0MPUTE_API_KEY: 'native-studio-key' }, pause: async () => {},
    fetcher: async (url, options) => {
      assert.equal(options.headers.Authorization, 'Bearer native-studio-key')
      return options.method === 'POST' ? Response.json({ id: '12345678-1234-4321-8765-123456789abc' }, { status: 202 })
        : new Response(png, { headers: { 'Content-Type': 'image/png' } })
    },
  })
  const app = createApp({ auth, generation })
  const brief = 'A clean bright logo'
  assert.equal((await post(app, '/api/logos', { brief })).status, 401)
  const gateway = await app.request('/auth/coinpay', { headers: { 'X-Forwarded-Prefix': '/a/20b5ebce4210049be676' } })
  assert.equal(gateway.headers.get('location'), new URL('auth/coinpay', publicUrl).href)
  assert.equal(gateway.headers.get('set-cookie'), null)
  const start = await app.request('/auth/coinpay')
  const authorize = new URL(start.headers.get('location'))
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(authorize.searchParams.get('client_id'), web)
  assert.match(start.headers.get('set-cookie'), /Path=\/studio\/auth\/coinpay/)
  setNonce(authorize.searchParams.get('nonce'))
  const headers = { Cookie: start.headers.get('set-cookie').split(';')[0] }
  const rejected = await app.request('/auth/coinpay/callback?code=auth-code&state=wrong', { headers })
  assert.equal(rejected.headers.get('location'), publicUrl + '?sign-in=again')
  const callback = await app.request('/auth/coinpay/callback?code=auth-code&state=' + authorize.searchParams.get('state'), { headers })
  const home = new URL(callback.headers.get('location'))
  const code = new URLSearchParams(home.hash.slice(1)).get('sign-in')
  assert.match(code, /^[A-Za-z0-9_-]{43}$/)
  const exchanged = await post(app, '/api/auth/exchange', { code })
  const { token } = await exchanged.json()
  assert.match(token, /^p2s_/)
  assert.equal((await post(app, '/api/auth/exchange', { code })).status, 401)
  const session = await app.request('/api/session', { headers: { Authorization: 'Bearer ' + token } })
  assert.equal((await session.json()).sharedAi, true)
  const started = await post(app, '/api/logos', { brief }, token)
  assert.equal(started.status, 202)
  const { id } = await started.json()
  assert.equal((await app.request('/api/logos/' + id)).status, 404)
  assert.equal((await post(app, '/api/shares', { generationId: id })).status, 404)
  assert.equal((await app.request('/api/logos/' + id, { headers: { Authorization: 'Bearer ' + token } })).status, 200)
  assert.equal((await post(app, '/api/auth/logout', {}, token)).status, 200)
  assert.equal((await post(app, '/api/logos', { brief }, token)).status, 401)
})

test('CLI device login saves a private token and logout revokes it', { timeout: 15000 }, async t => {
  const { auth } = await coinpay(t)
  const app = createApp({ auth, generation: createGeneration({ env: { C0MPUTE_API_KEY: 'studio-test-key' } }) })
  const host = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 })
  await once(host, 'listening')
  t.after(() => host.close())
  const config = await mkdtemp(join(tmpdir(), 'png2svg-cli-test-'))
  t.after(() => rm(config, { recursive: true, force: true }))
  const env = { ...process.env, XDG_CONFIG_HOME: config, PNG2SVG_URL: 'http://127.0.0.1:' + host.address().port }
  const run = command => exec(process.execPath, ['src/cli.js', command], { env, timeout: 10000 })
  assert.match((await run('login')).stdout, /PNG2-SVGX[\s\S]*Signed in/)
  const dir = join(config, 'png2svg')
  const [session] = await readdir(dir)
  assert.equal((await stat(join(dir, session))).mode & 0o777, 0o600)
  assert.match((await run('whoami')).stdout, /Profullstack AI is ready/)
  assert.match((await run('logout')).stdout, /Signed out/)
  assert.deepEqual(await readdir(dir), [])
})
