// The same illustration for story maps and a model's preview. Coordinates are in cells.
// Only the renderer supplies shapes, paths, element names, ids and paint servers.
import { LINE_WEIGHT, PROP_RADIUS, TOKEN_RADIUS, type Board, type BoardItem, type BoardMark } from "./board.ts"

type Attributes = Readonly<Record<string, string | number>>
export interface Ink {
  readonly tag: "g" | "rect" | "path" | "circle" | "text" | "defs" | "pattern" | "image" | "clipPath" | "use"
  readonly attrs: Attributes
  readonly children?: ReadonlyArray<Ink> | string
}
const group = (children: ReadonlyArray<Ink>, attrs: Attributes = {}): Ink => ({ tag: "g", attrs, children })
const box = (x: number, y: number, width: number, height: number, fill: string, more: Attributes = {}): Ink => ({
  tag: "rect",
  attrs: { x, y, width, height, fill, ...more }
})
const disc = (cx: number, cy: number, r: number, fill: string, more: Attributes = {}): Ink => ({
  tag: "circle",
  attrs: { cx, cy, r, fill, ...more }
})
const draw = (d: string, fill: string, stroke = "none", strokeWidth = 0.04, more: Attributes = {}): Ink => ({
  tag: "path",
  attrs: { d, fill, stroke, strokeWidth, strokeLinecap: "round", strokeLinejoin: "round", ...more }
})
const lettering = (
  x: number,
  y: number,
  children: string,
  fontSize: number,
  fill: string,
  more: Attributes = {}
): Ink => ({
  tag: "text",
  attrs: {
    x,
    y,
    fill,
    fontSize,
    fontFamily: "DejaVu Sans, sans-serif",
    fontWeight: 700,
    textAnchor: "middle",
    ...more
  },
  children
})
const pigment = (value: string | undefined, fallback: string) =>
  value && /^#[a-fA-F0-9]{6}$/.test(value) ? value : fallback
// Pigments are part of the map and are the same in dark and light interfaces.
const themes = {
  stone: ["#434948", "#303636", "#626862", "#beb7a1", "#f3dfb2"],
  parchment: ["#d9c696", "#a18d60", "#f1dfae", "#796641", "#473821"],
  forest: ["#5b735c", "#334e42", "#89966b", "#c1cb98", "#faf2d0"],
  night: ["#1e2b43", "#121c31", "#36445c", "#91b7c8", "#c0ebff"]
} as const
const dark = "#19232a",
  ivory = "#fff2ce",
  brass = "#deb469",
  slate = "#92988b"
const column = (n: number): string =>
  (n >= 26 ? column(Math.floor(n / 26) - 1) : "") + String.fromCharCode(65 + (n % 26))
const tidy = (s: string, n: number) =>
  Array.from(s).length <= n
    ? s
    : Array.from(s)
        .slice(0, n - 1)
        .join("") + "…"
const shadow = () => disc(0.06, 0.1, 0.47, dark, { opacity: 0.43 })

function prop(mark: BoardMark, fill: string): Ink[] {
  const rim = { stroke: dark, strokeWidth: 0.045 }
  switch (mark) {
    case "pillar":
      return [
        shadow(),
        box(-0.43, -0.43, 0.86, 0.86, "#676c69", { rx: 0.07, ...rim }),
        disc(0, 0, 0.37, "#747b7b", rim),
        disc(-0.03, -0.05, 0.31, fill, { stroke: ivory, strokeWidth: 0.025 }),
        disc(-0.03, -0.05, 0.23, fill, { stroke: "#636960", strokeWidth: 0.035 }),
        draw("M-.15 -.32l.08 .14 -.06 .06 .07 .11", "none", dark, 0.025)
      ]
    case "altar":
      return [
        box(-0.46, -0.32, 0.92, 0.72, dark, { rx: 0.06 }),
        box(-0.44, -0.38, 0.88, 0.67, fill, rim),
        box(-0.36, -0.31, 0.72, 0.52, "#704345", { stroke: brass, strokeWidth: 0.025 }),
        draw("M0 -.27L.09 -.05 0 .16 -.09 -.05Z", brass),
        ...[-0.26, 0.26].map((x) => disc(x, -0.06, 0.046, ivory))
      ]
    case "torch":
      return [
        disc(0, 0, 0.76, "#efab52", { opacity: 0.18 }),
        disc(0, 0, 0.54, "#ffbe4f", { opacity: 0.22 }),
        box(-0.06, 0.04, 0.12, 0.43, brass, rim),
        draw("M0 .21Q-.37 .1 -.2 -.27L-.11 -.12Q.02 -.25 .02 -.49Q.45 .02 0 .21Z", "#ee7838", dark),
        draw("M0 .16Q-.18 .06 .02 -.15Q.18 .09 0 .16Z", "#ffec92")
      ]
    case "tree":
      return [
        shadow(),
        draw(
          "M0 -.5L.24 -.37 .26 -.24 .47 -.07 .41 .13 .31 .16 .22 .4 0 .48 -.2 .37 -.37 .36 -.47 .14 -.4 -.05 -.45 -.19 -.26 -.29 -.22 -.42Z",
          "#355945",
          dark
        ),
        disc(-0.07, -0.09, 0.32, fill === slate ? "#7fa462" : fill),
        draw("M-.34 -.03Q-.23 -.38 -.02 -.3M.17 -.23L.29 -.09M-.24 .17L-.1 .22", "none", "#ccda89", 0.045)
      ]
    case "rock":
      return [
        shadow(),
        draw("M-.44 .11L-.3 -.31 .12 -.44 .43 -.16 .37 .24 -.08 .41 -.38 .32Z", fill, dark),
        draw("M-.44 .11L-.1 .01 .12 -.44 .43 -.16 .37 .24 -.08 .41Z", dark, "none", 0, { opacity: 0.32 }),
        draw("M-.32 -.1L-.19 -.28 .04 -.34", "none", ivory, 0.036)
      ]
    case "chest":
      return [
        box(-0.45, -0.29, 0.9, 0.65, "#9d5736", { rx: 0.1, ...rim }),
        box(-0.43, -0.29, 0.86, 0.3, "#bd7f42", { rx: 0.06, ...rim }),
        ...[-0.35, 0.27].map((x) => box(x, -0.27, 0.08, 0.56, brass)),
        box(-0.09, -0.08, 0.18, 0.21, brass, rim)
      ]
    case "stairs":
      return [
        box(-0.43, -0.44, 0.86, 0.88, dark),
        ...Array.from({ length: 5 }, (_, i) =>
          box(-0.37 + i * 0.034, -0.39 + i * 0.16, 0.74 - i * 0.068, 0.12, fill, { opacity: 1 - i * 0.12 })
        )
      ]
    case "tent":
      return [
        draw("M-.49 .29L-.1 -.39 .22 -.3 .5 .25 .09 .4Z", brass, dark),
        draw("M-.49 .29L-.1 -.39 .09 .4Z", ivory, dark),
        draw("M-.33 .29L-.12 -.1 -.07 .34Z", dark)
      ]
    case "tower":
      return [
        shadow(),
        box(-0.28, -0.27, 0.56, 0.67, fill, rim),
        draw("M-.42 -.12V-.43H-.25V-.28H-.09V-.43H.09V-.28H.25V-.43H.42V-.12Z", ivory, dark),
        draw("M-.09 .39V.15Q0 0 .09 .15V.39Z", dark)
      ]
    case "well":
      return [
        shadow(),
        disc(0, 0, 0.44, fill, rim),
        disc(0, 0, 0.3, "#376d78", rim),
        draw("M-.25 0Q-.08 -.1 .02 0T.25 0", "none", "#98d2cc"),
        draw("M-.45 -.13H.45", "none", brass, 0.08)
      ]
  }
}

export interface BoardArtOptions {
  readonly grid?: boolean
  readonly labels?: boolean
  readonly media?: ReadonlyMap<string, string>
  readonly width?: number
}
function paper(board: Board): Ink[] {
  const [base, shade, light] = themes[board.theme]
  const tiles: Ink[] = [box(0, 0, 4, 4, base)]
  for (let i = 0; i < 32; i++) {
    const x = ((i * 73) % 127) / 32,
      y = ((i * 53) % 127) / 32
    tiles.push(disc(x, y, i % 3 === 0 ? 0.025 : 0.014, i % 2 ? light : shade, { opacity: 0.52 }))
  }
  if (board.theme === "stone") {
    for (let i = 0; i < 16; i++) {
      const x = i % 4,
        y = Math.floor(i / 4)
      tiles.push(
        box(x + 0.012, y + 0.012, 0.976, 0.976, i % 3 ? light : shade, { rx: 0.06, opacity: i % 3 ? 0.14 : 0.24 }),
        draw(`M${x + 0.04} ${y + 0.87}v-.78l.05 -.05h.78`, "none", light, 0.018, { opacity: 0.7 })
      )
    }
    tiles.push(
      draw("M1.3 1l.14 -.19 -.08 -.08 .27 -.32M1.44 .81l.22 -.04M3 3.6l.17 .04 .13 -.12 .11 .01", "none", shade, 0.027)
    )
  } else if (board.theme === "forest") {
    for (const [x, y] of [
      [0.5, 0.4],
      [2.7, 1.3],
      [1.2, 3.8],
      [3.6, 2.9]
    ] as const)
      tiles.push(draw(`M${x} ${y}l-.05 -.13m.1 .12l.06 -.19m.01 .2l.09 -.08`, "none", light, 0.032))
  } else if (board.theme === "night") {
    tiles.push(draw("M1 .66v.22M.89 .77h.22M3 2.8v.1M2.95 2.85h.1", "none", "#adc4c9", 0.018))
  } else {
    tiles.push(
      draw("M.2 1.8Q.9 1.9 1.8 1.4T3.8 1.1M.28 1.9Q.94 2 1.84 1.5T3.78 1.2", "none", shade, 0.015, { opacity: 0.4 })
    )
  }
  return tiles
}

/** Render a board that has already been validated and filtered for its audience. */
export function boardArt(board: Board, prefix: string, options: BoardArtOptions = {}): Ink[] {
  const { width: w, height: h } = board
  const [, shade, , grid, ink] = themes[board.theme]
  const id = prefix.replace(/[^A-Za-z0-9_-]/g, "")
  const defs: Ink[] = [
    {
      tag: "pattern",
      attrs: { id: id + "floor", width: 4, height: 4, patternUnits: "userSpaceOnUse" },
      children: paper(board)
    }
  ]
  const layers: Ink[] = [box(0, 0, w, h, `url(#${id}floor)`)]
  const images = new Map<string, string>()
  const picture = (mediaId: string): Ink | undefined => {
    let key = images.get(mediaId)
    if (!key) {
      const src = options.media?.get(mediaId)
      if (
        !src ||
        !/^(?:data:image\/(?:png|jpeg|webp);base64,[a-zA-Z0-9+/=]+|\/library\/media\?id=[^\s"<>]+)$/.test(src)
      )
        return
      key = id + "img" + images.size
      images.set(mediaId, key)
      defs.push({
        tag: "image",
        attrs: {
          id: key,
          href: src,
          x: 0,
          y: 0,
          width: 1,
          height: 1,
          preserveAspectRatio: mediaId === board.background?.mediaId ? "none" : "xMidYMid slice"
        }
      })
    }
    return { tag: "use", attrs: { href: "#" + key } }
  }
  const bg = board.background
  if (bg) {
    const image = picture(bg.mediaId)
    const width = bg.width ?? w,
      height = bg.height ?? h
    if (image)
      layers.push(
        group([image], {
          opacity: bg.opacity ?? 1,
          transform: `translate(${bg.x ?? 0} ${bg.y ?? 0}) rotate(${bg.rotation ?? 0} ${width / 2} ${height / 2}) scale(${width} ${height})`
        })
      )
  }
  const captions: Ink[] = []
  const objects: Ink[] = []
  let clip = 0
  const shown = (t: BoardItem): Ink => {
    const x = t.x ?? 0,
      y = t.y ?? 0
    const outline = pigment(t.stroke, dark),
      fill = pigment(t.fill, slate),
      weight = t.weight ?? 0.045
    const style = { stroke: outline, strokeWidth: weight }
    const shape: Ink[] = []
    const label = t.label
    if (t.kind === "rect") shape.push(box(x, y, t.width!, t.height!, fill, style))
    else if (t.kind === "line" || t.kind === "wall" || t.kind === "polygon") {
      const d =
        "M" + t.points!.map(([px, py]) => `${px + 0.5} ${py + 0.5}`).join("L") + (t.kind === "polygon" ? "Z" : "")
      if (t.kind === "wall") {
        const thickness = t.weight ?? LINE_WEIGHT
        shape.push(
          draw(d, "none", dark, thickness),
          draw(d, "none", pigment(t.stroke, "#ada994"), thickness * 0.69),
          draw(d, "none", "#fff3ce", Math.min(thickness * 0.2, 0.03), { opacity: 0.64, strokeDasharray: ".14 .18" })
        )
      } else
        shape.push(
          draw(
            d,
            t.kind === "line" ? "none" : fill,
            pigment(t.stroke, ink),
            t.weight ?? (t.kind === "line" ? LINE_WEIGHT : 0.07)
          )
        )
    } else {
      const items: Ink[] = []
      switch (t.kind) {
        case "prop":
          {
            const r = t.radius ?? PROP_RADIUS
            const image = t.mediaId && picture(t.mediaId)
            if (image) items.push(group([image], { transform: `scale(${2 * r}) translate(-.5 -.5)` }))
            else items.push(group(prop(t.mark ?? "rock", fill), { transform: `scale(${r / PROP_RADIUS})` }))
          }
          break
        case "door":
          items.push(
            box(-0.49, -0.41, 0.98, 0.82, "#3d3025", { rx: 0.04, ...style }),
            box(-0.39, -0.32, 0.78, 0.64, t.open ? shade : "#b77a46", { ...style }),
            t.open
              ? draw("M-.32 .27V-.27H.36", "none", brass, 0.064)
              : draw("M-.34 -.17H.35M-.34 .17H.35", "none", "#513428", 0.07),
            disc(0.22, 0, 0.06, brass)
          )
          break
        case "circle":
          items.push(disc(0, 0, t.radius!, fill, style))
          break
        case "text":
          items.push(
            lettering(0, 0.1, label ?? "", t.radius ?? 0.36, pigment(t.fill, ivory), {
              stroke: dark,
              strokeWidth: 0.075,
              paintOrder: "stroke"
            })
          )
          break
        case "token": {
          const r = t.radius ?? TOKEN_RADIUS,
            color = pigment(t.fill, "#337c91")
          const avatar = t.mediaId && picture(t.mediaId)
          items.push(
            disc(0.04, 0.08, r + 0.05, dark, { opacity: 0.55 }),
            disc(0, 0, r + 0.04, dark),
            disc(0, 0, r, color, { stroke: pigment(t.stroke, ivory), strokeWidth: 0.044 })
          )
          if (avatar) {
            const key = id + "mask" + clip++
            defs.push({ tag: "clipPath", attrs: { id: key }, children: [disc(0, 0, r * 0.87, dark)] })
            items.push(
              group([group([avatar], { transform: `scale(${r * 1.74}) translate(-.5 -.5)` })], {
                clipPath: `url(#${key})`
              })
            )
          } else {
            const words = (label || t.id).trim().split(/\s+/)
            const initials = words
              .slice(0, 2)
              .map((s) => Array.from(s)[0])
              .join("")
              .toUpperCase()
            items.push(
              lettering(0, r * 0.35, initials, r * (words.length > 1 ? 0.94 : 1.13), ivory, {
                stroke: dark,
                strokeWidth: 0.035,
                paintOrder: "stroke"
              })
            )
          }
          if (label && options.labels !== false) {
            const title = tidy(label, 15),
              width = Array.from(title).length * 0.17 + 0.28
            const left = Math.max(0, Math.min(w - width, x + 0.5 - width / 2))
            const top = y + 0.5 + r + 0.34 > h ? y + 0.5 - r - 0.35 : y + 0.5 + r
            captions.push(
              box(left, top, width, 0.34, dark, { rx: 0.09, opacity: 0.94 }),
              lettering(left + width / 2, top + 0.245, title, 0.226, ivory)
            )
          }
          break
        }
      }
      shape.push(group(items, { transform: `translate(${x + 0.5} ${y + 0.5})` }))
    }
    return group(shape, { opacity: (t.opacity ?? 1) * (t.hidden ? 0.55 : 1) })
  }
  for (const item of board.items) {
    if (["rect", "circle", "polygon", "line"].includes(item.kind)) layers.push(shown(item))
  }
  if (options.grid ?? board.grid) {
    const d =
      Array.from({ length: w - 1 }, (_, i) => `M${i + 1} 0v${h}`).join("") +
      Array.from({ length: h - 1 }, (_, i) => `M0 ${i + 1}h${w}`).join("")
    if (d) layers.push(draw(d, "none", dark, 0.034, { opacity: 0.36 }), draw(d, "none", grid, 0.018, { opacity: 0.68 }))
    const step = Math.max(1, Math.ceil(Math.max(w, h) / 42))
    for (let x = 0; x < w; x += step)
      layers.push(
        lettering(x + 0.5, 0.25, column(x), 0.22, ivory, { stroke: dark, strokeWidth: 0.075, paintOrder: "stroke" })
      )
    for (let y = 0; y < h; y += step)
      layers.push(
        lettering(0.19, y + 0.58, String(y + 1), 0.2, ivory, { stroke: dark, strokeWidth: 0.075, paintOrder: "stroke" })
      )
  }
  for (const kind of ["wall", "door", "prop", "text", "token"] as const)
    for (const t of board.items) if (t.kind === kind) objects.push(shown(t))
  return [{ tag: "defs", attrs: {}, children: defs }, ...layers, ...objects, ...captions]
}

const escapeXml = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replace(/[^\u{20}-\u{d7ff}\u{e000}-\u{fffd}\u{10000}-\u{10ffff}]/gu, " ")
function svgNode({ tag, attrs, children }: Ink): string {
  const props = Object.entries(attrs)
    .map(([k, v]) => {
      const name =
        k === "href"
          ? "xlink:href"
          : k === "patternUnits" || k === "preserveAspectRatio"
            ? k
            : k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())
      return ` ${name}="${escapeXml(String(v))}"`
    })
    .join("")
  return `<${tag}${props}>${typeof children === "string" ? escapeXml(children) : (children?.map(svgNode).join("") ?? "")}</${tag}>`
}
export function boardSvg(board: Board, options: BoardArtOptions = {}): string {
  const width = Math.max(
    1,
    Math.min(4096, Math.round(options.width ?? Math.min(1280, (1280 * board.width) / board.height)))
  )
  const height = Math.max(1, Math.min(4096, Math.round((width * board.height) / board.width)))
  const media = new Map<string, string>()
  for (const [key, url] of options.media ?? []) if (url.startsWith("data:image/")) media.set(key, url)
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${board.width} ${board.height}">${boardArt(
    board,
    "map-",
    { ...options, media }
  )
    .map(svgNode)
    .join("")}</svg>`
}
