import { convertBuffer } from '@visioncortex/vtracer'
import sharp from 'sharp'
import { z } from 'zod'

export const maxPngBytes = 2 * 1024 * 1024
export const uploadPngBytes = 480 * 1024
export const maxUploadBytes = 10 * 1024 * 1024
export const maxSvgBytes = 512 * 1024
const maxPixels = 16_777_216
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

export async function tracePng(png, settings = {}, maxBytes = maxUploadBytes) {
  const { colors, smooth } = optionsSchema.parse(settings)
  if (png.length > maxBytes) throw new RequestError(413, 'The PNG exceeds the upload size limit.')
  if (!png.subarray(0, 8).equals(magic)) throw new RequestError(400, 'Upload a PNG image.')
  let source
  try {
    source = await sharp(png, { limitInputPixels: maxPixels })
      .resize({ width: 2048, height: 2048, fit: 'inside', withoutEnlargement: true })
      .png().toBuffer({ resolveWithObject: true })
  } catch {
    throw new RequestError(400, 'Use a valid PNG with at most 16.7 million pixels.')
  }
  const svg = convertBuffer(source.data, {
    preset: 'poster',
    // Absorb edge shades during segmentation and fit each shared boundary once.
    colorPrecision: 6,
    layerDifference: 36,
    hierarchical: 'cutout',
    maxColors: colors,
    mode: smooth ? 'spline' : 'polygon',
    filterSpeckle: 3,
    simplify: 1.25,
    pathPrecision: 2,
    optimize: 1,
  })
  if (!svg.includes('<path')) throw new RequestError(422, 'The image has no visible shapes to trace.')
  if (Buffer.byteLength(svg) > maxSvgBytes) {
    throw new RequestError(422, 'The SVG is too large. Try fewer colors or a simpler source image.')
  }
  return { svg, width: source.info.width, height: source.info.height }
}
