import { serve } from '@hono/node-server'
import { createApp } from './app.js'

process.umask(0o077)
const app = createApp()
serve({ fetch: app.fetch, port: Number(process.env.PORT || 8080), hostname: '0.0.0.0' },
  info => console.log('PNG2SVG listening on port ' + info.port))
