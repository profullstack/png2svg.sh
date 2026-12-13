import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { z } from 'zod'
import { RequestError } from './trace.js'

export const penpotOptions = z.strictObject({
  sessionId: z.string().trim().regex(/^[a-zA-Z0-9_-]{4,64}$/),
  penpotKey: z.string().trim().min(24).max(1500).optional(),
  name: z.string().trim().min(1).max(100).default('Logo'),
})

export async function sendToPenpot(svg, input, env = process.env) {
  const { sessionId, name, penpotKey } = penpotOptions.parse(input)
  const token = penpotKey || env.PNG2SVG_PENPOT_KEY
  if (!token) throw new RequestError(400, 'Enter your Penpot MCP key.')
  const transport = new StreamableHTTPClientTransport(new URL('https://design.penpot.app/mcp/stream'), {
    requestInit: { headers: { Authorization: 'Bearer ' + token, 'User-Agent': 'png2svg.sh/0.1' } },
  })
  const client = new Client({ name: 'png2svg.sh', version: '0.1.0' })
  const code = [
    'if (!penpot?.currentPage) throw new Error("Open a Penpot design file first.");',
    'const logo = penpot.createShapeFromSvg(' + JSON.stringify(svg) + ');',
    'if (!logo) throw new Error("Penpot could not import the SVG.");',
    'logo.name = ' + JSON.stringify(name) + ';',
    'return { id: logo.id, name: logo.name };',
  ].join('\n')
  try {
    await client.connect(transport, { timeout: 8000 })
    const result = await client.callTool({ name: 'execute_code', arguments: { code, sessionId } }, undefined, { timeout: 20000 })
    if (result.isError) throw new Error('Penpot rejected the import')
    return { sent: true, name }
  } catch {
    throw new RequestError(502, 'Penpot did not confirm the import. Check the connected file, session ID, and key.')
  } finally {
    await client.close()
  }
}
