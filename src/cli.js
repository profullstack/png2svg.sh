#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { generate, login, logout, whoami } from './cli-auth.js'
import { tracePng } from './trace.js'

const usage = 'Usage: png2svg input.png output.svg\n       png2svg login|logout|whoami\n       png2svg generate "design brief" output.svg'
const args = process.argv.slice(2)
const [command, source, destination] = args
const sessionCommands = { login, logout, whoami }
try {
  if (command === '--help' || command === '-h') console.log(usage)
  else if (Object.hasOwn(sessionCommands, command) && args.length === 1) await sessionCommands[command]()
  else if (command === 'generate' && args.length === 3) await generate(source, destination)
  else if (args.length === 2 && !Object.hasOwn(sessionCommands, command) && command !== 'generate') {
    const result = await tracePng(await readFile(command))
    await writeFile(source, result.svg, { flag: 'wx' })
  } else {
    console.error(usage)
    process.exitCode = 1
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
