import { convertPixels } from '@visioncortex/vtracer'
import sharp from 'sharp'

// Separate the background from the colors before watershed segmentation.
// Use a key far from the visible palette, so removing it cannot erase a fill.
export function traceColorRegions(pixels, width, height, options) {
  const keys = [[255, 0, 255], [255, 0, 0], [0, 255, 0], [255, 255, 0], [0, 255, 255]]
  const separation = keys.map(() => 255)
  for (let i = 0; i < pixels.length; i += 28) {
    if (!pixels[i + 3]) continue
    for (const [index, [r, g, b]] of keys.entries()) {
      separation[index] = Math.min(separation[index], Math.max(
        Math.abs(pixels[i] - r), Math.abs(pixels[i + 1] - g), Math.abs(pixels[i + 2] - b),
      ))
    }
  }
  const best = Math.max(...separation)
  if (best < 48) return null
  const [r, g, b] = keys[separation.indexOf(best)]
  const keyed = Buffer.from(pixels)
  for (let i = 0; i < keyed.length; i += 4) {
    if (!keyed[i + 3]) {
      keyed[i] = r
      keyed[i + 1] = g
      keyed[i + 2] = b
      keyed[i + 3] = 255
    } else if (keyed[i] === r && keyed[i + 1] === g && keyed[i + 2] === b) return null
  }

  const key = [r, g, b].map(value => value.toString(16).padStart(2, '0')).join('')
  const keyPath = new RegExp(`<path\\b[^>]*\\bfill="#${key}"[^>]*\\/>`, 'gi')
  const svg = convertPixels(keyed, width, height, {
    ...options, clustering: 'watershed', watershedDetail: 150, layerDifference: 16, maxColors: options.maxColors + 1,
  })
  if (!keyPath.test(svg)) return null
  const foreground = svg.replace(keyPath, '')
  return foreground.includes('<path') ? foreground : null
}

export async function closerTrace(reference, candidate, rgba, width, height) {
  const size = { width: 768, height: 768, fit: 'inside', withoutEnlargement: true }
  const render = image => image.resize(size).ensureAlpha().raw().toBuffer()
  const [source, original, alternative] = await Promise.all([
    render(sharp(rgba, { raw: { width, height, channels: 4 } })),
    render(sharp(Buffer.from(reference))),
    render(sharp(Buffer.from(candidate))),
  ])
  return renderError(source, alternative) < renderError(source, original) * 0.95 ? candidate : reference
}

function renderError(source, traced) {
  let error = 0
  for (let i = 0; i < source.length; i += 4) {
    const alpha = source[i + 3] / 255
    const tracedAlpha = traced[i + 3] / 255
    const coverageError = source[i + 3] - traced[i + 3]
    // Compare the colors on both black and white, including lost transparency.
    for (let channel = 0; channel < 3; channel++) {
      const delta = source[i + channel] * alpha - traced[i + channel] * tracedAlpha
      error += delta ** 2 + (delta - coverageError) ** 2
    }
  }
  return error
}
