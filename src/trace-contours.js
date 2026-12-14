import { contours } from 'd3-contour'
import fitCurve from 'fit-curve'

function ringArea(ring) {
  let sum = 0
  for (let i = 1; i < ring.length; i++) {
    sum += ring[i - 1][0] * ring[i][1] - ring[i][0] * ring[i - 1][1]
  }
  return Math.abs(sum) / 2
}

export function contourPolygons(values, width, height, threshold, minArea = 4) {
  return contours().size([width, height]).contour(values, threshold).coordinates
    .filter(polygon => ringArea(polygon[0]) > minArea)
    .map(polygon => polygon.filter(ring => ring.length >= 6 && ringArea(ring) > 4))
    .filter(polygon => polygon.length)
}

export function fitContour(polygon, smooth, compact = false) {
  return polygon.map(ring => traceRing(ring, smooth, compact)).join('')
}

function traceRing(ring, smooth, compact) {
  const points = ring.slice(0, -1)
  const size = points.length
  if (size < 5) return ''
  if (smooth && compact) {
    const circle = fitCircle(points)
    if (circle) return circle
  }
  const reach = Math.min(5, Math.floor((size - 1) / 2))
  const turns = points.map(([x, y], i) => {
    const [lx, ly] = points[(i + size - reach) % size]
    const [rx, ry] = points[(i + reach) % size]
    const incoming = [x - lx, y - ly]
    const outgoing = [rx - x, ry - y]
    const dot = incoming[0] * outgoing[0] + incoming[1] * outgoing[1]
    const lengths = Math.hypot(...incoming) * Math.hypot(...outgoing)
    return lengths ? 1 - dot / lengths : 0
  })

  const corners = []
  for (let i = 0; i < size; i++) {
    if (turns[i] < 0.38) continue
    let peak = true
    for (let d = 1; d <= reach; d++) {
      if (turns[(i + size - d) % size] > turns[i] || turns[(i + d) % size] >= turns[i]) {
        peak = false
        break
      }
    }
    if (peak) corners.push(i)
  }

  // Split closed smooth curves into open runs for the cubic fitter.
  if (corners.length < 2) {
    const first = corners[0] ?? 0
    for (let i = 0; i < 4; i++) {
      const next = (first + Math.floor(size * i / 4)) % size
      if (!corners.includes(next)) corners.push(next)
    }
    corners.sort((a, b) => a - b)
  }

  const ringPoints = [...points, ...points]
  const runs = corners.map((start, i) => ringPoints.slice(start, (corners[i + 1] ?? corners[0] + size) + 1))
  const straight = runs.map(run => run.length >= 10 && simplifyLines(run, 1.1).length === 1 ? fitLine(run) : null)
  const joints = runs.map((run, i) => snapJoint(run[0], straight.at(i - 1), straight[i]))
  const coords = point => point.map(n => Number(n.toFixed(2))).join(',')
  let d = 'M' + coords(joints[0])
  for (const [i, run] of runs.entries()) {
    run[0] = joints[i]
    run[run.length - 1] = joints[(i + 1) % joints.length]
    if (straight[i]) {
      d += 'L' + coords(run.at(-1))
      continue
    }
    const lines = simplifyLines(run, 0.85)
    if (!smooth || lines.length === 1) {
      for (const point of lines) d += 'L' + coords(point)
    } else {
      const samples = compact ? curveSamples(run) : run
      const tolerance = Math.min(1.1, 0.75 + run.length / 200)
      const error = compact && samples !== run ? tolerance ** 2 : 0.65
      for (const [, a, b, c] of fitCurve(samples, error)) d += `C${coords(a)} ${coords(b)} ${coords(c)}`
    }
  }
  return d + 'Z'
}

function curveSamples(run) {
  if (run.length < 8) return run
  // Average away marching-squares pixel steps without moving the corners.
  const samples = [run[0]]
  const stride = Math.max(2, Math.min(8, Math.floor(run.length / 12)))
  for (let i = stride; i < run.length - 2; i += stride) {
    samples.push(run[i].map((value, axis) => (
      run[i - 2][axis] + 4 * run[i - 1][axis] + 6 * value +
      4 * run[i + 1][axis] + run[i + 2][axis]
    ) / 16))
  }
  samples.push(run.at(-1))
  return samples
}

function fitCircle(points) {
  if (points.length < 28) return ''
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity
  for (const [x, y] of points) {
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  const width = right - left
  const height = bottom - top
  if (Math.abs(width - height) > 1.2) return ''
  const x = (right + left) / 2
  const y = (bottom + top) / 2
  const radius = points.reduce((sum, [px, py]) => sum + Math.hypot(px - x, py - y), 0) / points.length
  if (radius < 5 || points.some(([px, py]) => Math.abs(Math.hypot(px - x, py - y) - radius) > 0.65)) return ''

  const n = value => Number(value.toFixed(2))
  const start = `${n(x - radius)},${n(y)}`
  const opposite = `${n(x + radius)},${n(y)}`
  const arc = `A${n(radius)},${n(radius)} 0 1 0 `
  return `M${start}${arc}${opposite}${arc}${start}Z`
}

function fitLine(run) {
  // Leave the corner pixels out of the fit so their diagonal pixel steps do
  // not turn an otherwise horizontal or vertical stroke into a slanted one.
  const samples = run.slice(2, -2)
  let x = 0, y = 0, xx = 0, xy = 0, yy = 0
  for (const [px, py] of samples) {
    x += px
    y += py
    xx += px * px
    xy += px * py
    yy += py * py
  }
  const mx = x / samples.length
  const my = y / samples.length
  const angle = 0.5 * Math.atan2(2 * (xy - x * my), xx - x * mx - yy + y * my)
  const normal = [-Math.sin(angle), Math.cos(angle)].map(v => Math.abs(v) < 0.005 ? 0 : v)
  const norm = Math.hypot(...normal)
  const [a, b] = normal.map(v => v / norm)
  return [a, b, a * mx + b * my]
}

function snapJoint(point, before, after) {
  const [x, y] = point
  if (before && after) {
    const [a, b, c] = before
    const [d, e, f] = after
    const det = a * e - b * d
    if (Math.abs(det) > 0.15) {
      const px = (c * e - b * f) / det
      const py = (a * f - c * d) / det
      if (Math.hypot(px - x, py - y) <= 2) return [px, py]
    }
  } else if (before || after) {
    const [a, b, c] = before ?? after
    const offset = a * x + b * y - c
    if (Math.abs(offset) <= 1) return [x - a * offset, y - b * offset]
  }
  return point
}

function simplifyLines(points, tolerance) {
  const last = points.length - 1
  const ranges = [[0, last]]
  const result = []
  while (ranges.length) {
    const [start, end] = ranges.pop()
    const [x, y] = points[start]
    const dx = points[end][0] - x
    const dy = points[end][1] - y
    const length = Math.hypot(dx, dy)
    let farthest = 0
    let distance = tolerance
    for (let i = start + 1; i < end; i++) {
      const [px, py] = points[i]
      const offset = (px - x) * dx + (py - y) * dy
      const away = offset <= 0 ? Math.hypot(px - x, py - y)
        : offset >= length * length ? Math.hypot(px - points[end][0], py - points[end][1])
          : Math.abs((px - x) * dy - (py - y) * dx) / length
      if (away > distance) {
        distance = away
        farthest = i
      }
    }
    if (farthest) ranges.push([farthest, end], [start, farthest])
    else result.push(points[end])
  }
  return result
}
