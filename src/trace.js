import { convertPixels } from '@visioncortex/vtracer'
import sharp from 'sharp'
import { z } from 'zod'
import { fitGradients } from './trace-gradients.js'

export const maxPngBytes = 2 * 1024 * 1024
export const uploadPngBytes = 480 * 1024
export const maxUploadBytes = 10 * 1024 * 1024
export const maxSvgBytes = 512 * 1024
const maxPixels = 16_777_216
const maxTracePixels = 4_194_304
const magic = Buffer.from('89504e470d0a1a0a', 'hex')

export const optionsSchema = z.strictObject({
  colors: z.number().int().min(2).max(24).default(8),
  smooth: z.boolean().default(true),
})
export const pngSchema = z.base64().max(Math.ceil(uploadPngBytes / 3) * 4)
export const traceSchema = optionsSchema.extend({ png: pngSchema })

export class RequestError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function tracePixels(rgba) {
  let clear = 0
  let opaque = 0
  let partial = 0
  let hasCoverage = false
  let hasFaintPixels = false
  for (let i = 3; i < rgba.length; i += 4) {
    const alpha = rgba[i]
    if (alpha > 0 && alpha < 255) hasCoverage = true
    if (alpha < 32) {
      clear++
      if (alpha > 0) hasFaintPixels = true
    } else if (alpha >= 224) opaque++
    else partial++
  }

  // A nearly binary alpha channel uses coverage for the antialiased boundary.
  // VTracer only keys pixels with zero alpha, so even barely visible pixels
  // would otherwise become opaque shapes and compete with the logo colors.
  const logo = partial <= opaque / 8
  if (!clear || !opaque || !(logo ? hasCoverage : hasFaintPixels)) return rgba
  const pixels = Buffer.from(rgba)
  for (let i = 3; i < pixels.length; i += 4) {
    pixels[i] = logo ? (rgba[i] >= 128 ? 255 : 0) : (rgba[i] < 32 ? 0 : rgba[i])
  }
  return pixels
}

export async function tracePng(png, settings = {}, maxBytes = maxUploadBytes) {
  const { colors, smooth } = optionsSchema.parse(settings)
  if (png.length > maxBytes) throw new RequestError(413, 'The PNG exceeds the upload size limit.')
  if (!png.subarray(0, 8).equals(magic)) throw new RequestError(400, 'Upload a PNG image.')
  let source
  try {
    const input = sharp(png, { limitInputPixels: maxPixels })
    const { width, height } = await input.metadata()
    const scale = Math.min(1, Math.sqrt(maxTracePixels / (width * height)), 4096 / Math.max(width, height))
    source = await input.resize({
      width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)), fit: 'fill',
    }).toColourspace('srgb').ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  } catch {
    throw new RequestError(400, 'Use a valid PNG with at most 16.7 million pixels.')
  }
  const { width, height } = source.info
  let svg = convertPixels(tracePixels(source.data), width, height, {
    preset: 'poster',
    colorPrecision: 7,
    layerDifference: 20,
    hierarchical: 'cutout',
    maxColors: colors,
    mode: smooth ? 'spline' : 'polygon',
    filterSpeckle: 2,
    simplify: 0.75,
    pathPrecision: 2,
    optimize: 1,
  })
  if (!svg.includes('<path')) throw new RequestError(422, 'The image has no visible shapes to trace.')
  if (Buffer.byteLength(svg) > maxSvgBytes) {
    throw new RequestError(422, 'The SVG is too large. Try fewer colors or a simpler source image.')
  }
  if (colors >= 8) {
    const shaded = await fitGradients(svg, source.data, width, height)
    if (Buffer.byteLength(shaded) <= maxSvgBytes) svg = shaded
  }
  return { svg, width, height }
}
