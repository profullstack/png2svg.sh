import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { createGeneration } from './generate.js'
import { createMcp } from './mcp.js'

await createMcp(createGeneration()).connect(new StdioServerTransport())
