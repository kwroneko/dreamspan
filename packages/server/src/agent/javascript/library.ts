// `lib`: the pure math and geometry a script can call (spec/JAVASCRIPT.md §4 "Computational
// libraries"). The implementation, its documentation and its worked examples live together here;
// the catalog is generated from `libraryDocs`, and the tests run every example against the exports.
// No domain rules, drawing, randomness or board state.
//
// `createLibrary` runs inside the guest: catalog.ts sends its source text. It must therefore be
// self-contained (no imports, nothing from this module's scope) and use plain ECMAScript only.

/** Frozen with a run. Raise it whenever an export's behaviour or documentation changes. */
export const LIBRARY_VERSION = "2"

type Point = readonly [number, number]
type Cell = [number, number]

export const createLibrary = () => {
  const MAX_CELLS = 262_144
  const METRICS = ["euclidean", "manhattan", "chebyshev"]

  const fail = (name: string, message: string): never => {
    throw new TypeError(`lib.${name}: ${message}`)
  }

  /** The one argument object, with no unknown or missing keys. */
  const read = (
    name: string,
    input: unknown,
    required: ReadonlyArray<string>,
    optional: ReadonlyArray<string> = []
  ): Record<string, unknown> => {
    const takes = [...required, ...optional.map((key) => `${key}?`)].join(", ")
    if (input === null || typeof input !== "object" || Array.isArray(input))
      return fail(name, `pass one object with ${takes}.`)
    const args = input as Record<string, unknown>
    for (const key of Object.keys(args))
      if (!required.includes(key) && !optional.includes(key))
        fail(name, `unknown argument ${JSON.stringify(key.slice(0, 40))}; it takes ${takes}.`)
    for (const key of required) if (args[key] === undefined) fail(name, `${key} is missing; it takes ${takes}.`)
    return args
  }

  const number = (name: string, key: string, value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : fail(name, `${key} must be a finite number.`)

  const point = (name: string, key: string, value: unknown): Point => {
    if (!Array.isArray(value) || value.length !== 2) return fail(name, `${key} must be [x,y].`)
    return [number(name, `${key}[0]`, value[0]), number(name, `${key}[1]`, value[1])]
  }

  const cell = (name: string, key: string, value: unknown): Point => {
    const at = point(name, key, value)
    return Number.isSafeInteger(at[0]) && Number.isSafeInteger(at[1])
      ? at
      : fail(name, `${key} must have integer coordinates.`)
  }

  /** Every index is read, so a hole in a sparse array is refused like any other missing value. */
  const list = <T>(
    name: string,
    key: string,
    value: unknown,
    least: number,
    entry: (name: string, key: string, value: unknown) => T
  ): ReadonlyArray<T> => {
    if (!Array.isArray(value) || value.length < least)
      return fail(name, `${key} must be an array of at least ${least}.`)
    const entries: Array<T> = []
    for (let i = 0; i < value.length; i++) entries.push(entry(name, `${key}[${i}]`, value[i]))
    return entries
  }

  const points = (name: string, key: string, value: unknown, least: number): ReadonlyArray<Point> =>
    list(name, key, value, least, point)

  const numbers = (name: string, key: string, value: unknown, least: number): ReadonlyArray<number> =>
    list(name, key, value, least, number)

  const metricOf = (name: string, value: unknown): string =>
    value === undefined
      ? "euclidean"
      : typeof value === "string" && METRICS.includes(value)
        ? value
        : fail(name, `metric must be one of ${METRICS.join(", ")}.`)

  /** Inputs near the largest numbers can overflow; the result is never Infinity or NaN. */
  const finite = (name: string, value: number): number =>
    Number.isFinite(value) ? value : fail(name, "the result is too large.")

  const between = (metric: string, a: Point, b: Point): number => {
    const dx = Math.abs(a[0] - b[0])
    const dy = Math.abs(a[1] - b[1])
    return metric === "manhattan" ? dx + dy : metric === "chebyshev" ? Math.max(dx, dy) : Math.hypot(dx, dy)
  }

  const boundsOf = (name: string, key: string, value: unknown): { readonly min: Point; readonly max: Point } => {
    if (value === null || typeof value !== "object") return fail(name, `${key} must be {min:[x,y], max:[x,y]}.`)
    const box = value as { readonly min?: unknown; readonly max?: unknown }
    const min = point(name, `${key}.min`, box.min)
    const max = point(name, `${key}.max`, box.max)
    if (min[0] > max[0] || min[1] > max[1]) fail(name, `${key}.min must not be greater than ${key}.max.`)
    return { min, max }
  }

  const quantileOf = (sorted: ReadonlyArray<number>, q: number): number => {
    const at = (sorted.length - 1) * q
    const low = Math.floor(at)
    const a = sorted[low]!
    const b = sorted[Math.min(low + 1, sorted.length - 1)]!
    const t = at - low
    // Rounding must not move it past its neighbours.
    return a === b ? a : Math.min(b, Math.max(a, a * (1 - t) + b * t))
  }

  const geometry = {
    line: (input: unknown): Array<Cell> => {
      const name = "geometry.line"
      const args = read(name, input, ["from", "to"])
      const from = cell(name, "from", args.from)
      const to = cell(name, "to", args.to)
      const dx = Math.abs(to[0] - from[0])
      const dy = Math.abs(to[1] - from[1])
      if (Math.max(dx, dy) >= MAX_CELLS) fail(name, `the line is longer than ${MAX_CELLS} cells.`)
      const stepX = to[0] > from[0] ? 1 : -1
      const stepY = to[1] > from[1] ? 1 : -1
      const cells: Array<Cell> = []
      let [x, y] = from
      let error = dx - dy
      for (;;) {
        cells.push([x, y])
        if (x === to[0] && y === to[1]) return cells
        const twice = 2 * error
        if (twice > -dy) {
          error -= dy
          x += stepX
        }
        if (twice < dx) {
          error += dx
          y += stepY
        }
      }
    },

    disc: (input: unknown): Array<Cell> => {
      const name = "geometry.disc"
      const args = read(name, input, ["center", "radius"], ["metric"])
      const center = cell(name, "center", args.center)
      const radius = number(name, "radius", args.radius)
      const metric = metricOf(name, args.metric)
      if (radius < 0) fail(name, "radius must not be negative.")
      const reach = Math.floor(radius)
      if ((2 * reach + 1) ** 2 > MAX_CELLS) fail(name, `the area is larger than ${MAX_CELLS} cells.`)
      // Past these, adding 1 no longer reaches the next integer.
      for (const at of center)
        if (!Number.isSafeInteger(at - reach) || !Number.isSafeInteger(at + reach))
          fail(name, "the area reaches past the largest safe integers.")
      const cells: Array<Cell> = []
      for (let y = center[1] - reach; y <= center[1] + reach; y++)
        for (let x = center[0] - reach; x <= center[0] + reach; x++)
          if (between(metric, center, [x, y]) <= radius) cells.push([x, y])
      return cells
    },

    distance: (input: unknown): number => {
      const name = "geometry.distance"
      const args = read(name, input, ["from", "to"], ["metric"])
      const metric = metricOf(name, args.metric)
      return finite(name, between(metric, point(name, "from", args.from), point(name, "to", args.to)))
    },

    nearest: (input: unknown): { index: number; point: Cell; distance: number } => {
      const name = "geometry.nearest"
      const args = read(name, input, ["from", "points"], ["metric"])
      const from = point(name, "from", args.from)
      const metric = metricOf(name, args.metric)
      const all = points(name, "points", args.points, 1)
      let index = 0
      let best = Infinity
      all.forEach((candidate, i) => {
        const away = between(metric, from, candidate)
        if (away < best) {
          index = i
          best = away
        }
      })
      return { index, point: [...all[index]!], distance: finite(name, best) }
    },

    pathLength: (input: unknown): number => {
      const name = "geometry.pathLength"
      const args = read(name, input, ["points"], ["metric"])
      const metric = metricOf(name, args.metric)
      const all = points(name, "points", args.points, 1)
      let length = 0
      for (let i = 1; i < all.length; i++) length += between(metric, all[i - 1]!, all[i]!)
      return finite(name, length)
    },

    bounds: (input: unknown): { min: Cell; max: Cell; width: number; height: number } => {
      const name = "geometry.bounds"
      const all = points(name, "points", read(name, input, ["points"]).points, 1)
      const min: Cell = [...all[0]!]
      const max: Cell = [...all[0]!]
      for (const [x, y] of all) {
        min[0] = Math.min(min[0], x)
        min[1] = Math.min(min[1], y)
        max[0] = Math.max(max[0], x)
        max[1] = Math.max(max[1], y)
      }
      return { min, max, width: finite(name, max[0] - min[0]), height: finite(name, max[1] - min[1]) }
    },

    contains: (input: unknown): boolean => {
      const name = "geometry.contains"
      const args = read(name, input, ["bounds", "point"])
      const { min, max } = boundsOf(name, "bounds", args.bounds)
      const [x, y] = point(name, "point", args.point)
      return x >= min[0] && x <= max[0] && y >= min[1] && y <= max[1]
    },

    overlap: (input: unknown): { min: Cell; max: Cell } | null => {
      const name = "geometry.overlap"
      const args = read(name, input, ["a", "b"])
      const a = boundsOf(name, "a", args.a)
      const b = boundsOf(name, "b", args.b)
      const min: Cell = [Math.max(a.min[0], b.min[0]), Math.max(a.min[1], b.min[1])]
      const max: Cell = [Math.min(a.max[0], b.max[0]), Math.min(a.max[1], b.max[1])]
      return min[0] <= max[0] && min[1] <= max[1] ? { min, max } : null
    },

    polygonArea: (input: unknown): number => {
      const name = "geometry.polygonArea"
      const all = points(name, "polygon", read(name, input, ["polygon"]).polygon, 3)
      // Relative to the first corner, so a small polygon far from the origin keeps its precision.
      const [ox, oy] = all[0]!
      let twice = 0
      for (let i = 1; i + 1 < all.length; i++) {
        const a = all[i]!
        const b = all[i + 1]!
        twice += (a[0] - ox) * (b[1] - oy) - (b[0] - ox) * (a[1] - oy)
      }
      return finite(name, Math.abs(twice) / 2)
    },

    polygonContains: (input: unknown): boolean => {
      const name = "geometry.polygonContains"
      const args = read(name, input, ["polygon", "point"])
      const all = points(name, "polygon", args.polygon, 3)
      const [x, y] = point(name, "point", args.point)
      let inside = false
      for (let i = 0, j = all.length - 1; i < all.length; j = i++) {
        const [ax, ay] = all[i]!
        const [bx, by] = all[j]!
        const cross = (bx - ax) * (y - ay) - (by - ay) * (x - ax)
        if (
          cross === 0 &&
          x >= Math.min(ax, bx) &&
          x <= Math.max(ax, bx) &&
          y >= Math.min(ay, by) &&
          y <= Math.max(ay, by)
        )
          return true
        if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside
      }
      return inside
    }
  }

  const math = {
    summary: (input: unknown) => {
      const name = "math.summary"
      const values = numbers(name, "values", read(name, input, ["values"]).values, 1)
      const sorted = [...values].sort((a, b) => a - b)
      // Neumaier's sum and Welford's variance: neither drifts over long lists.
      let sum = 0
      let lost = 0
      let mean = 0
      let squares = 0
      values.forEach((value, i) => {
        const next = sum + value
        lost += Math.abs(sum) >= Math.abs(value) ? sum - next + value : value - next + sum
        sum = next
        const delta = value - mean
        mean += delta / (i + 1)
        squares += delta * (value - mean)
      })
      const total = finite(name, sum + lost)
      const variance = finite(name, squares / values.length)
      return {
        count: values.length,
        sum: total,
        mean: total / values.length,
        min: sorted[0]!,
        max: sorted[sorted.length - 1]!,
        median: quantileOf(sorted, 0.5),
        variance,
        stdDev: Math.sqrt(variance)
      }
    },

    quantile: (input: unknown): number => {
      const name = "math.quantile"
      const args = read(name, input, ["values", "q"])
      const q = number(name, "q", args.q)
      if (q < 0 || q > 1) fail(name, "q must be from 0 to 1.")
      const sorted = [...numbers(name, "values", args.values, 1)].sort((a, b) => a - b)
      return quantileOf(sorted, q)
    },

    clamp: (input: unknown): number => {
      const name = "math.clamp"
      const args = read(name, input, ["value", "min", "max"])
      const min = number(name, "min", args.min)
      const max = number(name, "max", args.max)
      if (min > max) fail(name, "min must not be greater than max.")
      return Math.min(max, Math.max(min, number(name, "value", args.value)))
    },

    lerp: (input: unknown): number => {
      const name = "math.lerp"
      const args = read(name, input, ["from", "to", "t"])
      const t = number(name, "t", args.t)
      return finite(name, number(name, "from", args.from) * (1 - t) + number(name, "to", args.to) * t)
    },

    remap: (input: unknown): number => {
      const name = "math.remap"
      const args = read(name, input, ["value", "from", "to"])
      const value = number(name, "value", args.value)
      const from = point(name, "from", args.from)
      const to = point(name, "to", args.to)
      if (from[0] === from[1]) fail(name, "from must be a range of two different numbers.")
      const t = (value - from[0]) / (from[1] - from[0])
      return finite(name, to[0] * (1 - t) + to[1] * t)
    },

    interpolate: (input: unknown): number => {
      const name = "math.interpolate"
      const args = read(name, input, ["points", "x"])
      const x = number(name, "x", args.x)
      const all = points(name, "points", args.points, 1)
      for (let i = 1; i < all.length; i++)
        if (all[i]![0] <= all[i - 1]![0]) fail(name, "points must be in increasing order of x.")
      if (x <= all[0]![0]) return all[0]![1]
      for (let i = 1; i < all.length; i++) {
        const a = all[i - 1]!
        const b = all[i]!
        if (x > b[0]) continue
        const t = (x - a[0]) / (b[0] - a[0])
        return finite(name, a[1] * (1 - t) + b[1] * t)
      }
      return all[all.length - 1]![1]
    }
  }

  return Object.freeze({ geometry: Object.freeze(geometry), math: Object.freeze(math) })
}

export interface LibraryDoc {
  /** `module.export`, as called under `lib`. */
  readonly name: string
  /** Each argument's type, in order; a name ending in `?` is optional. */
  readonly params: Readonly<Record<string, string>>
  readonly result: string
  readonly summary: string
  /** Limits and edge cases. */
  readonly notes: string
  /** Other words people use for it, for the search. */
  readonly aliases: ReadonlyArray<string>
  readonly example: { readonly args: unknown; readonly result: unknown }
}

export const libraryModules = [
  { id: "geometry", purpose: "Grid lines and areas, distances, bounds and polygons." },
  { id: "math", purpose: "Statistics, interpolation and ranges." }
] as const

const METRIC = '"euclidean"|"manhattan"|"chebyshev"'
const BOUNDS = "{min:[x,y], max:[x,y]}"

export const libraryDocs: ReadonlyArray<LibraryDoc> = [
  {
    name: "geometry.line",
    params: { from: "[x,y]", to: "[x,y]" },
    result: "[x,y][]",
    summary: "The grid cells on a straight line between two cells.",
    notes: "Integer coordinates. Inclusive endpoints, one cell per step along the longer axis. At most 262144 cells.",
    aliases: ["path", "raster", "bresenham", "ray", "sight"],
    example: {
      args: { from: [2, 7], to: [4, 7] },
      result: [
        [2, 7],
        [3, 7],
        [4, 7]
      ]
    }
  },
  {
    name: "geometry.disc",
    params: { center: "[x,y]", radius: "number", "metric?": METRIC },
    result: "[x,y][]",
    summary: "The grid cells within a radius of a cell, the centre included.",
    notes:
      "Integer centre. metric defaults to euclidean; manhattan gives a diamond, chebyshev a square. Row by row. The surrounding square may hold at most 262144 cells.",
    aliases: ["circle", "area", "burst", "range", "raster", "square", "diamond"],
    example: {
      args: { center: [0, 0], radius: 1 },
      result: [
        [0, -1],
        [-1, 0],
        [0, 0],
        [1, 0],
        [0, 1]
      ]
    }
  },
  {
    name: "geometry.distance",
    params: { from: "[x,y]", to: "[x,y]", "metric?": METRIC },
    result: "number",
    summary: "The distance between two points.",
    notes: "metric defaults to euclidean. chebyshev counts a diagonal step as 1, manhattan as 2.",
    aliases: ["range", "far", "measure", "steps"],
    example: { args: { from: [0, 0], to: [3, 4] }, result: 5 }
  },
  {
    name: "geometry.nearest",
    params: { from: "[x,y]", points: "[x,y][]", "metric?": METRIC },
    result: "{index:integer, point:[x,y], distance:number}",
    summary: "The point closest to another one.",
    notes: "metric defaults to euclidean. The first one wins a tie. points must not be empty.",
    aliases: ["closest", "target"],
    example: {
      args: {
        from: [0, 0],
        points: [
          [5, 5],
          [0, 2]
        ]
      },
      result: { index: 1, point: [0, 2], distance: 2 }
    }
  },
  {
    name: "geometry.pathLength",
    params: { points: "[x,y][]", "metric?": METRIC },
    result: "number",
    summary: "The length of a path through points in order.",
    notes: "metric defaults to euclidean. One point has length 0.",
    aliases: ["route", "travel", "perimeter"],
    example: {
      args: {
        points: [
          [0, 0],
          [3, 0],
          [3, 4]
        ]
      },
      result: 7
    }
  },
  {
    name: "geometry.bounds",
    params: { points: "[x,y][]" },
    result: "{min:[x,y], max:[x,y], width:number, height:number}",
    summary: "The smallest rectangle around points.",
    notes: "width and height are max minus min: a span of grid cells holds one more. points must not be empty.",
    aliases: ["box", "extent", "rectangle", "size"],
    example: {
      args: {
        points: [
          [1, 5],
          [4, 2]
        ]
      },
      result: { min: [1, 2], max: [4, 5], width: 3, height: 3 }
    }
  },
  {
    name: "geometry.contains",
    params: { bounds: BOUNDS, point: "[x,y]" },
    result: "boolean",
    summary: "Whether a point is inside a rectangle.",
    notes: "Edges count as inside. Takes the result of lib.geometry.bounds.",
    aliases: ["inside", "within", "hit", "rectangle"],
    example: { args: { bounds: { min: [0, 0], max: [4, 4] }, point: [4, 2] }, result: true }
  },
  {
    name: "geometry.overlap",
    params: { a: BOUNDS, b: BOUNDS },
    result: `${BOUNDS}|null`,
    summary: "The rectangle two rectangles share, or null when they don't touch.",
    notes: "Rectangles that only touch share a rectangle of no width or height.",
    aliases: ["intersection", "intersect", "collision", "rectangle"],
    example: {
      args: { a: { min: [0, 0], max: [4, 4] }, b: { min: [2, 3], max: [9, 9] } },
      result: { min: [2, 3], max: [4, 4] }
    }
  },
  {
    name: "geometry.polygonArea",
    params: { polygon: "[x,y][]" },
    result: "number",
    summary: "The area of a polygon given its corners in order.",
    notes: "At least 3 corners, in either direction, without repeating the first. Edges must not cross.",
    aliases: ["surface", "size", "shape"],
    example: {
      args: {
        polygon: [
          [0, 0],
          [4, 0],
          [4, 3]
        ]
      },
      result: 6
    }
  },
  {
    name: "geometry.polygonContains",
    params: { polygon: "[x,y][]", point: "[x,y]" },
    result: "boolean",
    summary: "Whether a point is inside a polygon.",
    notes: "At least 3 corners in order. A point exactly on an edge counts as inside.",
    aliases: ["inside", "within", "region", "shape", "hit"],
    example: {
      args: {
        polygon: [
          [0, 0],
          [4, 0],
          [4, 3]
        ],
        point: [3, 1]
      },
      result: true
    }
  },
  {
    name: "math.summary",
    params: { values: "number[]" },
    result:
      "{count:integer, sum:number, mean:number, min:number, max:number, median:number, variance:number, stdDev:number}",
    summary: "Summary statistics of a list of numbers.",
    notes: "Population variance and standard deviation. values must not be empty.",
    aliases: ["statistics", "stats", "average", "total", "deviation", "aggregate"],
    example: {
      args: { values: [2, 4, 4, 6] },
      result: { count: 4, sum: 16, mean: 4, min: 2, max: 6, median: 4, variance: 2, stdDev: Math.SQRT2 }
    }
  },
  {
    name: "math.quantile",
    params: { values: "number[]", q: "number" },
    result: "number",
    summary: "The value below which a fraction q of the numbers lies.",
    notes: "q is from 0 to 1. Interpolates between neighbours. values must not be empty.",
    aliases: ["percentile", "quartile", "median", "statistics"],
    example: { args: { values: [10, 20, 30, 40, 50], q: 0.25 }, result: 20 }
  },
  {
    name: "math.clamp",
    params: { value: "number", min: "number", max: "number" },
    result: "number",
    summary: "A number kept between a minimum and a maximum.",
    notes: "min must not be greater than max.",
    aliases: ["limit", "restrict", "cap"],
    example: { args: { value: 14, min: 0, max: 10 }, result: 10 }
  },
  {
    name: "math.lerp",
    params: { from: "number", to: "number", t: "number" },
    result: "number",
    summary: "Linear interpolation between two numbers.",
    notes: "t 0 gives from and 1 gives to; outside that range it extrapolates.",
    aliases: ["interpolation", "blend", "mix", "tween"],
    example: { args: { from: 10, to: 20, t: 0.25 }, result: 12.5 }
  },
  {
    name: "math.remap",
    params: { value: "number", from: "[start,end]", to: "[start,end]" },
    result: "number",
    summary: "A number converted from one range to another.",
    notes: "Extrapolates outside the range; clamp the result if it must stay inside.",
    aliases: ["scale", "normalize", "convert", "interpolation"],
    example: { args: { value: 5, from: [0, 10], to: [0, 100] }, result: 50 }
  },
  {
    name: "math.interpolate",
    params: { points: "[x,y][]", x: "number" },
    result: "number",
    summary: "The y at x on straight segments between known points.",
    notes: "points must be in increasing order of x. Before the first or after the last point, that point's y.",
    aliases: ["interpolation", "curve", "table", "lookup", "piecewise"],
    example: {
      args: {
        points: [
          [0, 0],
          [10, 100]
        ],
        x: 4
      },
      result: 40
    }
  }
]
