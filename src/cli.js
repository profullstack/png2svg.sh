#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { tracePng } from './trace.js'

const [, , source, destination] = process.argv
if (!source || !destination || process.argv.length !== 4) {
  console.error('Usage: png2svg input.png output.svg')
  process.exitCode = 1
} else {
  try {
    const result = await tracePng(await readFile(source))
    await writeFile(destination, result.svg, { flag: 'wx' })
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
