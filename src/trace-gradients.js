import sharp from 'sharp'

// VTracer emits solid fills. Use it to find the geometry, then sample the
// original pixels inside each path to distinguish smooth ramps from flat fills.
const pathFill = /(<path\b[^>]*\bfill=")#[0-9a-f]{6}("[^>]*\/>)/gi

export async function fitGradients(svg, rgba, width, height) {
  const count = [...svg.matchAll(pathFill)].length
  if (!count || count > 255 || Math.min(width, height) < 12) return svg

  let id = 0
  const maskSvg = svg.replace(pathFill, (_, start, end) => {
    // Encode each path in two channels so blended boundary pixels can be skipped.
    const label = (++id * 257).toString(16).padStart(6, '0')
    return `${start}#${label}${end}`
  })
  let mask
  try {
    mask = await sharp(Buffer.from(maskSvg)).ensureAlpha().raw().toBuffer()
  } catch {
    return svg
  }

  const regions = Array.from({ length: count }, () => ({
    n: 0, x: 0, y: 0, xx: 0, xy: 0, yy: 0,
    left: width, right: 0, top: height, bottom: 0,
    color: [0, 0, 0], colorX: [0, 0, 0], colorY: [0, 0, 0], colorSquare: [0, 0, 0],
  }))
  const row = width * 4
  for (let y = 2; y < height - 2; y += 2) {
    for (let x = 2; x < width - 2; x += 2) {
      const i = y * row + x * 4
      const label = mask[i + 1]
      const region = regions[label - 1]
      if (!region || mask[i] !== 0 || mask[i + 2] !== label || mask[i + 3] < 250 || rgba[i + 3] < 224) continue
      if (mask[i - 7] !== label || mask[i + 9] !== label ||
          mask[i + 1 - row * 2] !== label || mask[i + 1 + row * 2] !== label) continue

      region.n++
      region.x += x
      region.y += y
      region.xx += x * x
      region.xy += x * y
      region.yy += y * y
      region.left = Math.min(region.left, x)
      region.right = Math.max(region.right, x)
      region.top = Math.min(region.top, y)
      region.bottom = Math.max(region.bottom, y)
      for (let channel = 0; channel < 3; channel++) {
        const value = rgba[i + channel]
        region.color[channel] += value
        region.colorX[channel] += value * x
        region.colorY[channel] += value * y
        region.colorSquare[channel] += value * value
      }
    }
  }

  const gradients = regions.map(linearGradient)
  const definitions = gradients.filter(Boolean)
  if (!definitions.length) return svg
  id = 0
  const painted = svg.replace(pathFill, (path, start, end) => {
    const index = id++
    return gradients[index] ? `${start}url(#trace-gradient-${index})${end}` : path
  })
  return painted.replace(/<svg\b[^>]*>/, opening => `${opening}\n<defs>${definitions.join('\n')}</defs>`)
}

function linearGradient(region, index) {
  const { n, x, y, left, right, top, bottom, color, colorX, colorY, colorSquare } = region
  if (n < 180) return null

  const meanX = x / n
  const meanY = y / n
  const xx = region.xx - x * meanX
  const xy = region.xy - x * meanY
  const yy = region.yy - y * meanY
  const det = xx * yy - xy * xy
  if (det < 1) return null

  const mean = color.map(value => value / n)
  const variance = colorSquare.map((value, c) => value - color[c] * mean[c])
  if (Math.max(...variance) < 30 * n) return null

  // Fit color over x and y, then use the strongest channel's slope as the
  // common gradient direction and refit all three channels along that axis.
  const cx = colorX.map((value, c) => value - color[c] * meanX)
  const cy = colorY.map((value, c) => value - color[c] * meanY)
  const directions = cx.map((value, c) => [(value * yy - cy[c] * xy) / det, (cy[c] * xx - value * xy) / det])
  directions.sort((a, b) => Math.hypot(...b) - Math.hypot(...a))
  const magnitude = Math.hypot(...directions[0])
  if (!magnitude) return null
  const [dx, dy] = directions[0].map(value => value / magnitude)
  const axisVariance = xx * dx * dx + 2 * xy * dx * dy + yy * dy * dy
  const covariance = cx.map((value, c) => value * dx + cy[c] * dy)
  const fit = covariance.reduce((sum, value) => sum + value * value / axisVariance, 0)
  if (fit < 0.35 * variance.reduce((sum, value) => sum + value, 0)) return null

  const project = (px, py) => (px - meanX) * dx + (py - meanY) * dy
  const corners = [project(left, top), project(left, bottom), project(right, top), project(right, bottom)]
  const start = Math.min(...corners)
  const end = Math.max(...corners)
  const slopes = covariance.map(value => value / axisVariance)
  if (Math.max(...slopes.map(Math.abs)) * (end - start) < 22) return null

  const point = t => [(meanX + t * dx).toFixed(2), (meanY + t * dy).toFixed(2)]
  const paint = t => '#' + mean.map((value, c) => Math.max(0, Math.min(255, Math.round(value + t * slopes[c])))
    .toString(16).padStart(2, '0')).join('')
  const [x1, y1] = point(start)
  const [x2, y2] = point(end)
  return `<linearGradient id="trace-gradient-${index}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">` +
    `<stop offset="0" stop-color="${paint(start)}"/><stop offset="1" stop-color="${paint(end)}"/></linearGradient>`
}
