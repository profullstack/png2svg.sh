import sharp from 'sharp'
import { contourPolygons, fitContour } from './trace-contours.js'

const pathElement = /<path\b[^>]*\bd="([^"]+)"[^>]*\bfill="([^"]+)"[^>]*\/>/g

export async function refineLogo(svg, rgba, width, height, smooth) {
  const original = [...svg.matchAll(pathElement)]
  if (!original.length || original.length > 255 || width * height > 2_500_000) return svg

  const alpha = new Uint8Array(width * height)
  for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[i * 4 + 3]
  const polygons = contourPolygons(alpha, width, height, 128)
  if (!polygons.length || polygons.length > 255) return svg
  const outlines = polygons.map(polygon => fitContour(polygon, smooth))

  const root = svg.match(/<svg\b[^>]*>/)?.[0]
  if (!root) return svg
  let tracedMask, outlineMask, accents
  try {
    [tracedMask, outlineMask, accents] = await Promise.all([
      labelPaths(root, original.map(path => path[1])),
      labelPaths(root, outlines),
      translucentAccents(root, rgba, alpha, width, height, smooth),
    ])
  } catch {
    return svg
  }

  const sizes = new Uint32Array(original.length)
  const regions = outlines.map(() => ({ size: 0, votes: new Map(), color: [0, 0, 0], squares: [0, 0, 0] }))
  for (let i = 0; i < rgba.length; i += 4) {
    const trace = labelAt(tracedMask, i)
    if (trace) sizes[trace - 1]++
    const outline = labelAt(outlineMask, i)
    if (!outline || rgba[i + 3] < 224) continue
    const region = regions[outline - 1]
    region.size++
    region.votes.set(trace, (region.votes.get(trace) ?? 0) + 1)
    for (let c = 0; c < 3; c++) {
      region.color[c] += rgba[i + c]
      region.squares[c] += rgba[i + c] ** 2
    }
  }

  // Independently editable contours for isolated flat fills such as letters.
  // Require the two masks to agree in both directions before replacing a path.
  const replacements = new Map()
  const isolated = new Set()
  for (const [index, region] of regions.entries()) {
    const { size, votes, color, squares } = region
    if (size < 90 || squares.some((sum, c) => sum / size - (color[c] / size) ** 2 > 90)) continue
    for (const [trace, overlap] of votes) {
      if (!trace || overlap < 0.94 * size || overlap < 0.94 * sizes[trace - 1]) continue
      replacements.set(trace - 1, smooth ? fitContour(polygons[index], true, true) : outlines[index])
      isolated.add(index)
    }
  }

  let definitions = svg.match(/<defs>([\s\S]*?)<\/defs>/)?.[1] ?? ''
  definitions += accents.definitions
  const flat = []
  const multicolor = []
  for (const [i, [, d, fill]] of original.entries()) {
    if (replacements.has(i)) {
      flat.push(`<path d="${replacements.get(i)}" fill="${fill}" fill-rule="evenodd"/>`)
    } else {
      // A small overlap closes rasterized seams between fitted color regions.
      // Clip the overlap to the independently fitted silhouette below.
      const stroke = sizes[i] > 200 ? ` stroke="${fill}" stroke-width="3" stroke-linejoin="round"` : ''
      multicolor.push(`<path d="${d}" fill="${fill}"${stroke}/>`)
    }
  }

  const remaining = outlines.filter((_, i) => !isolated.has(i)).join('')
  if (remaining) definitions += `<clipPath id="trace-outline"><path d="${remaining}" clip-rule="evenodd"/></clipPath>`
  const scene = remaining ? `<g clip-path="url(#trace-outline)">${multicolor.join('\n')}</g>` : ''
  return `${root}\n<defs>${definitions}</defs>\n${accents.paths}${flat.join('\n')}${scene}\n</svg>`
}

function labelPaths(root, paths) {
  const shapes = paths.map((d, i) => {
    const color = ((i + 1) * 257).toString(16).padStart(6, '0')
    return `<path d="${d}" fill="#${color}" fill-rule="evenodd"/>`
  }).join('')
  return sharp(Buffer.from(`${root}${shapes}</svg>`)).ensureAlpha().raw().toBuffer()
}

function labelAt(mask, i) {
  return mask[i] === 0 && mask[i + 3] >= 247 && mask[i + 1] === mask[i + 2] ? mask[i + 1] : 0
}

async function translucentAccents(root, rgba, alpha, width, height, smooth) {
  const middle = p => alpha[p] >= 26 && alpha[p] < 224
  const seed = new Uint8Array(alpha.length)
  const support = new Uint8Array(alpha.length)
  const empty = { definitions: '', paths: '' }
  let hasInterior = false
  // Remove antialias fringes before tracing deliberately translucent shapes.
  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      const p = y * width + x
      if (middle(p) && middle(p - 2) && middle(p + 2) && middle(p - 2 * width) && middle(p + 2 * width)) {
        seed[p] = 1
        hasInterior = true
      }
    }
  }
  if (!hasInterior) return empty

  const offsets = [0, -1, 1, -2, 2, -width, width, -2 * width, 2 * width]
  for (let p = 0; p < alpha.length; p++) {
    if (middle(p) && offsets.some(offset => seed[p + offset])) support[p] = 1
  }
  const outlines = contourPolygons(support, width, height, 0.5, 90).map(polygon => fitContour(polygon, smooth))
  if (!outlines.length || outlines.length > 64) return empty

  const mask = await labelPaths(root, outlines)
  const regions = outlines.map(() => ({
    n: 0, x: 0, y: 0, xx: 0, xy: 0, yy: 0, opacity: 0, ax: 0, ay: 0, color: [0, 0, 0],
    left: width, right: 0, top: height, bottom: 0,
  }))
  for (let p = 0; p < alpha.length; p++) {
    const label = labelAt(mask, p * 4)
    if (!label || !middle(p)) continue
    const s = regions[label - 1]
    const x = p % width
    const y = Math.floor(p / width)
    const a = alpha[p]
    s.n++
    s.x += x
    s.y += y
    s.xx += x * x
    s.xy += x * y
    s.yy += y * y
    s.opacity += a
    s.ax += a * x
    s.ay += a * y
    for (let c = 0; c < 3; c++) s.color[c] += rgba[p * 4 + c] * a
    s.left = Math.min(s.left, x)
    s.right = Math.max(s.right, x)
    s.top = Math.min(s.top, y)
    s.bottom = Math.max(s.bottom, y)
  }

  const accent = { definitions: '', paths: '' }
  for (const [i, r] of regions.entries()) {
    if (r.n < 80) continue
    const fill = '#' + r.color.map(channel => Math.round(channel / r.opacity).toString(16).padStart(2, '0')).join('')
    const gradient = opacityGradient(r, fill, i)
    if (gradient) accent.definitions += gradient
    const paint = gradient ? `fill="url(#trace-opacity-${i})"`
      : `fill="${fill}" fill-opacity="${(r.opacity / r.n / 255).toFixed(3)}"`
    accent.paths += `<path d="${outlines[i]}" ${paint} fill-rule="evenodd"/>\n`
  }
  return accent
}

function opacityGradient(r, fill, index) {
  const mx = r.x / r.n
  const my = r.y / r.n
  const xx = r.xx - r.x * mx
  const xy = r.xy - r.x * my
  const yy = r.yy - r.y * my
  const ax = r.ax - r.opacity * mx
  const ay = r.ay - r.opacity * my
  const det = xx * yy - xy * xy
  if (det < 1) return null
  const sx = (ax * yy - ay * xy) / det
  const sy = (ay * xx - ax * xy) / det
  const slope = Math.hypot(sx, sy)
  if (!slope) return null
  const dx = sx / slope
  const dy = sy / slope
  const project = (x, y) => (x - mx) * dx + (y - my) * dy
  const corners = [project(r.left, r.top), project(r.left, r.bottom), project(r.right, r.top), project(r.right, r.bottom)]
  const start = Math.min(...corners)
  const end = Math.max(...corners)
  if (slope * (end - start) < 24) return null
  const p = t => [(mx + t * dx).toFixed(2), (my + t * dy).toFixed(2)]
  const opacity = t => Math.max(0, Math.min(1, (r.opacity / r.n + slope * t) / 255)).toFixed(3)
  const [x1, y1] = p(start)
  const [x2, y2] = p(end)
  return `<linearGradient id="trace-opacity-${index}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">` +
    `<stop offset="0" stop-color="${fill}" stop-opacity="${opacity(start)}"/>` +
    `<stop offset="1" stop-color="${fill}" stop-opacity="${opacity(end)}"/></linearGradient>`
}
