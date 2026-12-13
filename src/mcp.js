import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { generationSchema } from './generate.js'
import { penpotOptions, sendToPenpot } from './penpot.js'
import { RequestError, tracePng, traceSchema } from './trace.js'

const success = output => ({
  structuredContent: output,
  content: [{ type: 'text', text: JSON.stringify(output) }],
})

function tool(handler) {
  return async input => {
    try {
      return success(await handler(input))
    } catch (error) {
      const detail = error instanceof RequestError ? error.message : 'The operation failed.'
      return { isError: true, content: [{ type: 'text', text: detail }] }
    }
  }
}

export function createMcp(generation, actor) {
  const mcp = new McpServer({ name: 'png2svg.sh', version: '0.1.0' })
  mcp.registerTool('convert_png_to_svg', {
    description: 'Trace a base64 PNG into editable SVG paths using VTracer.',
    inputSchema: traceSchema.shape,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, tool(({ png, ...settings }) => tracePng(Buffer.from(png, 'base64'), settings)))
  mcp.registerTool('generate_logo', {
    description: 'Start a logo generation job. c0mpute generates the PNG first, with Claude and Codex as configured fallbacks. Poll get_logo.',
    inputSchema: generationSchema.shape,
  }, tool(input => generation.start(input, actor)))
  mcp.registerTool('get_logo', {
    description: 'Read a generation job by its ID, returning base64 PNG and editable SVG when complete.',
    inputSchema: { id: z.uuid() },
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, tool(({ id }) => generation.get(id, actor)))
  mcp.registerTool('send_logo_to_penpot', {
    description: 'Trace a PNG and insert the SVG as an editable group in the specified connected Penpot session.',
    inputSchema: { ...traceSchema.shape, ...penpotOptions.shape },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  }, tool(async ({ png, colors, smooth, ...penpot }) => {
    const { svg } = await tracePng(Buffer.from(png, 'base64'), { colors, smooth })
    return sendToPenpot(svg, penpot)
  }))
  return mcp
}
