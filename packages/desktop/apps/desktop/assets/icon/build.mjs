// Regenerate every Theia Code icon derivative from the vector masters in this
// directory (theia-logo-dark.svg / theia-logo-light.svg / theia-logo-dev.svg).
//
// Run from anywhere: bun packages/desktop/apps/desktop/assets/icon/build.mjs
// Requires `sharp` (resolved from services/site/node_modules or the workspace
// .bun store; override with THEIA_SHARP=/path/to/sharp).
//
// Outputs preserve the existing filenames and size sets:
//   ../icon-prod, ../icon-dev        macOS icns, Windows ico, Linux + tray PNGs,
//                                    Liquid Glass icon.icon (prod)
//   ../icon.icns, ../icon.ico,
//   ../stray-icon.icns, ./art-512.png, ./icon-1024.png, ./linux
//   ../../../../web/pwa/icons       PWA + apple-touch + maskable PNGs
//   ../../../../../ui/.../favicon   favicon svg/ico/png + web-app-manifest PNGs
//   services/site/public favicon copies (+ public/docs/favicon.svg)
//   ../../../../../identity          mark svg/png set (sdks/vscode icon.png symlinks here;
//                                    its button-*.svg are the same square marks)
//   ../../plugins/browser/icons      console-logo.svg squircle mark
import { createRequire } from "node:module"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, "..", "..", "..", "..", "..", "..")
const ASSETS = join(HERE, "..")

function loadSharp() {
  const candidates = [
    process.env.THEIA_SHARP,
    "sharp",
    join(ROOT, "services/site/node_modules/sharp"),
    join(ROOT, "node_modules/.bun/node_modules/sharp"),
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      return createRequire(import.meta.url)(candidate)
    } catch {}
  }
  throw new Error("sharp not found; set THEIA_SHARP to a sharp module path")
}
const sharp = loadSharp()

const master = (name) => readFileSync(join(HERE, name), "utf8")
const DARK = master("theia-logo-dark.svg")
const LIGHT = master("theia-logo-light.svg")
const DEV = master("theia-logo-dev.svg")

function markInner(svg) {
  const match = svg.match(/<g data-mark>([\s\S]*?)<\/g>/)
  if (!match) throw new Error("master SVG has no <g data-mark> group")
  return match[1].trim()
}
function bgFill(svg) {
  const match = svg.match(/<rect width="512" height="512"[^>]*fill="([^"]+)"/)
  if (!match) throw new Error("master SVG has no background rect")
  return match[1]
}
const BG = { dark: bgFill(DARK), light: bgFill(LIGHT), dev: bgFill(DEV) }
const MARK = { dark: markInner(DARK), light: markInner(LIGHT), dev: markInner(DEV) }

// `kind` selects the master: dark (prod), dev (blue channel), light.
function svgFor(kind, { opaque = false, markScale = 1 } = {}) {
  const rect = opaque
    ? `<rect width="512" height="512" fill="${BG[kind]}"/>`
    : `<rect width="512" height="512" rx="114" fill="${BG[kind]}"/>`
  const inner = MARK[kind]
  const group =
    markScale === 1
      ? `<g>${inner}</g>`
      : `<g transform="translate(${256 * (1 - markScale)} ${256 * (1 - markScale)}) scale(${markScale})">${inner}</g>`
  return `<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" fill="none">${rect}${group}</svg>`
}

async function render(svg, size) {
  return sharp(Buffer.from(svg), { density: 288 }).resize(size, size).png().toBuffer()
}
const flat = (kind, size) => render(svgFor(kind), size)
const opaque = (kind, size, markScale = 1) => render(svgFor(kind, { opaque: true, markScale }), size)

// macOS grid render (legacy build.py): art body at 824/1024 of the canvas,
// centred, with a soft drop shadow shifted down 12px at 1024 and blurred.
function boxBlur(src, w, h, radius) {
  const tmp = new Float32Array(w * h)
  const out = new Float32Array(w * h)
  for (let y = 0; y < h; y++) {
    let acc = 0
    for (let x = -radius; x <= radius; x++) acc += src[y * w + Math.min(w - 1, Math.max(0, x))]
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = acc / (2 * radius + 1)
      const sub = src[y * w + Math.max(0, x - radius)]
      const add = src[y * w + Math.min(w - 1, x + radius + 1)]
      acc += add - sub
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0
    for (let y = -radius; y <= radius; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x]
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / (2 * radius + 1)
      const sub = tmp[Math.max(0, y - radius) * w + x]
      const add = tmp[Math.min(h - 1, y + radius + 1) * w + x]
      acc += add - sub
    }
  }
  return out
}

const macGridCache = new Map()
async function macGrid(kind, size) {
  const key = `${kind}:${size}`
  if (macGridCache.has(key)) return macGridCache.get(key)
  const body = Math.round((size * 824) / 1024)
  const off = Math.floor((size - body) / 2)
  const shift = Math.round((12 * size) / 1024)
  const radius = Math.max(1, Math.round((12 * size) / 1024))
  const bodyPng = await flat(kind, body)
  const { data } = await sharp(bodyPng).raw().toBuffer({ resolveWithObject: true })
  const alpha = new Float32Array(size * size)
  for (let y = 0; y < body; y++) {
    for (let x = 0; x < body; x++) {
      alpha[(y + off + shift) * size + (x + off)] = data[(y * body + x) * 4 + 3] / 255
    }
  }
  let blurred = alpha
  for (let i = 0; i < 3; i++) blurred = boxBlur(blurred, size, size, radius)
  const shadowRaw = Buffer.alloc(size * size * 4)
  for (let i = 0; i < size * size; i++) {
    shadowRaw[i * 4 + 3] = Math.round(Math.min(1, blurred[i] * 0.35) * 255)
  }
  const shadowPng = await sharp(shadowRaw, { raw: { width: size, height: size, channels: 4 } }).png().toBuffer()
  const png = await sharp({
    create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
  })
    .composite([
      { input: shadowPng, left: 0, top: 0 },
      { input: bodyPng, left: off, top: off },
    ])
    .png()
    .toBuffer()
  macGridCache.set(key, png)
  return png
}

function write(path, buf) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, buf)
  console.log("wrote", path.replace(ROOT + "/", ""))
}

async function buildIco(path, pngForSize, sizes) {
  const entries = []
  for (const size of sizes) entries.push([size, await pngForSize(size)])
  const header = Buffer.alloc(6)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(entries.length, 4)
  let offset = 6 + entries.length * 16
  const parts = [header]
  const bodies = []
  for (const [size, png] of entries) {
    const entry = Buffer.alloc(16)
    entry[0] = size >= 256 ? 0 : size
    entry[1] = size >= 256 ? 0 : size
    entry[2] = 0
    entry[3] = 0
    entry.writeUInt16LE(1, 4)
    entry.writeUInt16LE(32, 6)
    entry.writeUInt32LE(png.length, 8)
    entry.writeUInt32LE(offset, 12)
    parts.push(entry)
    bodies.push(png)
    offset += png.length
  }
  write(path, Buffer.concat([...parts, ...bodies]))
}

async function buildIcns(path, kind, slots) {
  const bodies = []
  for (const [type, size] of slots) bodies.push([type, await macGrid(kind, size)])
  const total = 8 + bodies.reduce((sum, [, png]) => sum + 8 + png.length, 0)
  const out = Buffer.alloc(total)
  out.write("icns", 0, "ascii")
  out.writeUInt32BE(total, 4)
  let pos = 8
  for (const [type, png] of bodies) {
    out.write(type, pos, "ascii")
    out.writeUInt32BE(8 + png.length, pos + 4)
    png.copy(out, pos + 8)
    pos += 8 + png.length
  }
  write(path, out)
}

// PNG-carrying icns slots, matching the previous icon.icns pixel-size set
// (ic04/ic05 are the legacy 16@2x / 32@2x slots, PNG payloads as iconutil writes).
const ICNS_SLOTS = [
  ["ic04", 32],
  ["ic11", 32],
  ["ic05", 64],
  ["ic12", 64],
  ["ic07", 128],
  ["ic13", 256],
  ["ic08", 256],
  ["ic14", 512],
  ["ic09", 512],
  ["ic10", 1024],
]
const LINUX_SIZES = [16, 22, 24, 32, 48, 64, 128, 256]

async function buildDesktopChannel(dir, kind, { liquidGlass = false, icon1024 = false } = {}) {
  const art = await flat(kind, 512)
  write(join(dir, "art-512.png"), art)
  write(join(dir, "icon.png"), art)
  for (const [name, size] of [["32x32", 32], ["64x64", 64], ["128x128", 128], ["128x128@2x", 256]]) {
    write(join(dir, `${name}.png`), await flat(kind, size))
  }
  for (const size of LINUX_SIZES) write(join(dir, "linux", `${size}.png`), await flat(kind, size))
  await buildIco(join(dir, "icon.ico"), (size) => flat(kind, size), [16, 24, 32, 48, 64, 256])
  await buildIcns(join(dir, "icon.icns"), kind, ICNS_SLOTS)
  if (icon1024) write(join(dir, "icon-1024.png"), await macGrid(kind, 1024))
  if (liquidGlass) {
    // Liquid Glass asset: full-bleed (no squircle mask; the system applies the
    // shape and glass material to this 1024 layer).
    write(join(dir, "icon.icon", "Assets", "icon.png"), await opaque(kind, 1024))
    const jsonPath = join(dir, "icon.icon", "icon.json")
    const json = readFileSync(jsonPath, "utf8").replaceAll('"OpenCode"', '"Theia Code"')
    write(jsonPath, Buffer.from(json))
  }
}

// --- desktop channels + top-level assets ---
await buildDesktopChannel(join(ASSETS, "icon-prod"), "dark", { liquidGlass: true })
await buildDesktopChannel(join(ASSETS, "icon-dev"), "dev", { icon1024: true })

const art = await flat("dark", 512)
write(join(HERE, "art-512.png"), art)
write(join(HERE, "icon-1024.png"), await macGrid("dark", 1024))
for (const size of LINUX_SIZES) write(join(HERE, "linux", `${size}.png`), await flat("dark", size))
await buildIcns(join(ASSETS, "icon.icns"), "dark", ICNS_SLOTS)
await buildIco(join(ASSETS, "icon.ico"), (size) => flat("dark", size), [16, 20, 24, 32, 40, 48, 64, 96, 128, 256])
await buildIcns(join(ASSETS, "stray-icon.icns"), "dark", [["ic13", 256]])

// --- desktop web PWA ---
const pwa = join(ROOT, "packages/desktop/apps/web/pwa/icons")
write(join(pwa, "icon-512.png"), await flat("dark", 512))
write(join(pwa, "icon-192.png"), await flat("dark", 192))
write(join(pwa, "favicon-96.png"), await flat("dark", 96))
write(join(pwa, "favicon-32.png"), await flat("dark", 32))
write(join(pwa, "apple-touch-icon.png"), await opaque("dark", 180))
write(join(pwa, "maskable-192.png"), await opaque("dark", 192, 0.8))
write(join(pwa, "maskable-512.png"), await opaque("dark", 512, 0.8))
const pwaManifest = join(ROOT, "packages/desktop/apps/web/pwa/manifest.webmanifest")
write(pwaManifest, Buffer.from(readFileSync(pwaManifest, "utf8").replaceAll('"OpenCode"', '"Theia Code"')))

// --- shared ui favicon set + services/site copies ---
const faviconSvg = svgFor("dark", { opaque: true })
async function buildFaviconSet(dir) {
  write(join(dir, "favicon.svg"), Buffer.from(faviconSvg))
  write(join(dir, "favicon-v3.svg"), Buffer.from(faviconSvg))
  await buildIco(join(dir, "favicon.ico"), (size) => opaque("dark", size), [16, 32, 48])
  await buildIco(join(dir, "favicon-v3.ico"), (size) => opaque("dark", size), [16, 32, 48])
  write(join(dir, "favicon-96x96.png"), await opaque("dark", 96))
  write(join(dir, "favicon-96x96-v3.png"), await opaque("dark", 96))
  write(join(dir, "apple-touch-icon.png"), await opaque("dark", 180))
  write(join(dir, "apple-touch-icon-v3.png"), await opaque("dark", 180))
  write(join(dir, "web-app-manifest-192x192.png"), await opaque("dark", 192, 0.8))
  write(join(dir, "web-app-manifest-512x512.png"), await opaque("dark", 512, 0.8))
}
await buildFaviconSet(join(ROOT, "packages/ui/src/assets/favicon"))
await buildFaviconSet(join(ROOT, "services/site/public"))
write(join(ROOT, "services/site/public/docs/favicon.svg"), Buffer.from(faviconSvg))

// --- identity package marks (+ vscode SDK icon/button copies of the same marks) ---
const identity = join(ROOT, "packages/identity")
const darkSquareSvg = svgFor("dark", { opaque: true })
const lightSquareSvg = svgFor("light", { opaque: true })
write(join(identity, "mark.svg"), Buffer.from(darkSquareSvg))
write(join(identity, "mark-light.svg"), Buffer.from(lightSquareSvg))
write(join(identity, "mark-96x96.png"), await opaque("dark", 96))
write(join(identity, "mark-192x192.png"), await opaque("dark", 192))
write(join(identity, "mark-512x512.png"), await opaque("dark", 512))
write(join(identity, "mark-512x512-light.png"), await opaque("light", 512))
// sdks/vscode/images/icon.png is a symlink to identity/mark-512x512.png.
// button-*.svg are the status-bar copies of the same square marks.
const vscodeImages = join(ROOT, "sdks/vscode/images")
write(join(vscodeImages, "button-dark.svg"), Buffer.from(darkSquareSvg))
write(join(vscodeImages, "button-light.svg"), Buffer.from(lightSquareSvg))

// --- desktop browser plugin console logo (16px squircle mark) ---
const consoleLogo = svgFor("dark").replace('width="512" height="512"', 'width="16" height="16"')
write(
  join(ROOT, "packages/desktop/plugins/browser/icons/console-logo.svg"),
  Buffer.from(consoleLogo),
)

for (const manifest of [
  join(ROOT, "packages/ui/src/assets/favicon/site.webmanifest"),
  join(ROOT, "services/site/public/site.webmanifest"),
]) {
  const text = readFileSync(manifest, "utf8")
    .replaceAll('"OpenCode"', '"Theia Code"')
    .replaceAll('"#080808"', `"${BG.dark}"`)
  write(manifest, Buffer.from(text))
}

console.log("done")
