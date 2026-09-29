// Burns overlay items into the PDF. Pure pdf-lib, so it runs in Node too (see test/).
// Item coords are "view units": the page as displayed (rotation applied) at zoom 1, y down.
import {
  PDFDocument, PDFString, StandardFonts, LineCapStyle, TextRenderingMode, rgb, degrees,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix, setTextRenderingMode, setCharacterSqueeze,
} from 'pdf-lib'

// Standard PDF fonts we can write with, the CSS stack that looks like each on screen, where the
// baseline sits inside a 1.2 line-height box (as a fraction of font size) for that CSS font, and the
// DejaVu TTF embedded instead when the text has characters the standard font lacks (Cyrillic, Greek...).
const sans = { css: 'Helvetica, Arial, sans-serif', base: 0.95, ttf: 'DejaVuSans' }
const serif = { css: '"Times New Roman", Times, serif', base: 0.94, ttf: 'DejaVuSerif' }
const mono = { css: '"Courier New", Courier, monospace', base: 0.87, ttf: 'DejaVuSansMono' }
const bold = f => ({ ...f, bold: true, ttf: f.ttf + '-Bold' })
export const FONTS = {
  [StandardFonts.Helvetica]: sans, [StandardFonts.HelveticaBold]: bold(sans),
  [StandardFonts.TimesRoman]: serif, [StandardFonts.TimesRomanBold]: bold(serif),
  [StandardFonts.Courier]: mono, [StandardFonts.CourierBold]: bold(mono),
}
export const TTF_FILES = Object.values(FONTS).map(f => f.ttf + '.ttf')

// Displayed size of a page + matrix mapping local coords (view units, y up) to PDF user space.
export function viewBox(page) {
  const { x, y, width: w, height: h } = page.getCropBox()
  const r = ((page.getRotation().angle % 360) + 360) % 360
  const M = { 0: [1, 0, 0, 1, x, y], 90: [0, 1, -1, 0, x + w, y], 180: [-1, 0, 0, -1, x + w, y + h], 270: [0, -1, 1, 0, x, y + h] }[r]
  return r % 180 ? { w: h, h: w, M } : { w, h, M }
}

// View units (y up, rotation applied) -> PDF user space, for things that ignore the content matrix (annotations).
const toUser = (M, x, y) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]]

const hex = (c = '#000000') => rgb(...[1, 3, 5].map(i => parseInt(c.slice(i, i + 2), 16) / 255))

// Wrap existing content in q/Q so a page that leaves the graphics state dirty can't skew our drawing.
function isolate(page) {
  const ctx = page.doc.context
  page.node.normalize()
  page.node.wrapContentStreams(
    ctx.register(ctx.contentStream([pushGraphicsState()])),
    ctx.register(ctx.contentStream([popGraphicsState()])),
  )
  // pdf-lib keeps drawing into one cached stream whose encoded bytes are cached on save(), so anything drawn
  // after a save would be lost (Header/Footer twice on one document). Make it start a new stream.
  page.contentStream = undefined
}

const fonts = new WeakMap() // doc -> Map(name -> embedded font)
// A standard font by name, or with load (file name -> bytes) a TTF, subset to the glyphs used.
async function getFont(doc, name, load) {
  if (!fonts.has(doc)) fonts.set(doc, new Map())
  const m = fonts.get(doc)
  if (!m.has(name)) {
    if (load) doc.registerFontkit((await import('@pdf-lib/fontkit')).default)
    m.set(name, load ? doc.embedFont(await load(name + '.ttf'), { subset: true }) : doc.embedFont(name))
  }
  return m.get(name)
}
const missing = (font, s) => { const set = new Set(font.getCharacterSet()); return [...s].filter(ch => ch !== '\n' &&!set.has(ch.codePointAt(0))) }
// Characters the font can't draw become '?' (the TTFs cover most scripts, but not emoji or CJK).
const clean = (font, s) => { const bad = new Set(missing(font, s)); return [...s].map(ch => (bad.has(ch) ? '?' : ch)).join('') }

// Two barbs of an arrowhead at b, pointing away from a. View units.
export function arrowHead([ax, ay], [bx, by], width) {
  const t = Math.atan2(by - ay, bx - ax), len = 6 + width * 3
  return [t + 2.7, t - 2.7].map(u => [bx + len * Math.cos(u), by + len * Math.sin(u)])
}
// Checkmark and cross stamps: polylines as fractions of the item's box.
export const MARKS = { check: [[[0, 0.55], [0.35, 0.9], [1, 0.1]]], cross: [[[0, 0], [1, 1]], [[1, 0], [0, 1]]] }
// A shape's line/arrow end points in view units: a and b are fractions of its box, so resizing scales them.
export const ends = it => [it.a, it.b].map(([u, v]) => [it.x + u * it.w, it.y + v * it.h])

// Writes invisible text (OCR results) onto page i of doc so it becomes searchable, selectable and editable.
// lines: [{ text, x, y, size, w }] in view units, y = baseline. Each line is squeezed to span exactly w.
export async function addTextLayer(doc, i, lines) {
  const page = doc.getPage(i), font = await getFont(doc, StandardFonts.Helvetica)
  const { h: H, M } = viewBox(page)
  isolate(page)
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...M), setTextRenderingMode(TextRenderingMode.Invisible))
  for (const l of lines) {
    const text = clean(font, l.text.trim()), natural = font.widthOfTextAtSize(text, l.size)
    if (!text || !natural) continue
    page.pushOperators(setCharacterSqueeze((100 * l.w) / natural))
    page.drawText(text, { x: l.x, y: H - l.y, size: l.size, font })
  }
  page.pushOperators(popGraphicsState())
}

// A fillable form field over a box on page i (view units). kind: text | multiline | checkbox | dropdown.
// The widget turns with the page rotation, so it reads upright as displayed.
export function addField(doc, i, { kind, name, options = [], x, y, w, h }) {
  const page = doc.getPage(i), { h: H, M } = viewBox(page), form = doc.getForm()
  const r = ((page.getRotation().angle % 360) + 360) % 360
  const [x0, y0] = toUser(M, x, H - y - h), [x1, y1] = toUser(M, x + w, H - y)
  const rx = Math.min(x0, x1), ry = Math.min(y0, y1), bw = 1, b = bw / 2
  // addToPage anchors the box at a corner that depends on the rotation; undo that so it lands on rx, ry.
  const [ax, ay] = { 0: [rx + b, ry + b], 90: [rx + h - b, ry + b], 180: [rx + w - b, ry + h - b], 270: [rx + b, ry + w - b] }[r]
  let f
  if (kind === 'checkbox') f = form.createCheckBox(name)
  else if (kind === 'dropdown') { f = form.createDropdown(name); f.addOptions(options) }
  else { f = form.createTextField(name); if (kind === 'multiline') f.enableMultiline() }
  f.addToPage(page, { x: ax, y: ay, width: w - bw, height: h - bw, rotate: degrees(r), borderWidth: bw, borderColor: rgb(0.6, 0.6, 0.6), backgroundColor: rgb(1, 1, 1) })
  return f
}

// Text on each listed page: a header, a footer or a diagonal watermark. In text, {n} is the page's number
// (counting from start), {N} the last number, and {n:6} pads with zeros to 6 digits (Bates numbering).
// pos: header-left|center|right, footer-left|center|right, watermark.
export async function stampPages(doc, which, { text, pos, size = 10, color = '#000000', start = 1 }, loadFont) {
  const last = start + which.length - 1, M0 = 30
  for (const [k, i] of which.entries()) {
    const s = text.replace(/\{(n|N)(?::(\d+))?\}/g, (_, v, pad) => String(v === 'n' ? start + k : last).padStart(+pad || 0, '0'))
    let font = await getFont(doc, StandardFonts.Helvetica)
    if (loadFont && missing(font, s).length) font = await getFont(doc, FONTS[StandardFonts.Helvetica].ttf, loadFont)
    const line = clean(font, s), tw = font.widthOfTextAtSize(line, size), cap = size * 0.7
    const page = doc.getPage(i), { w: W, h: H, M } = viewBox(page)
    const opts = { size, font, color: hex(color) }
    if (pos === 'watermark') {
      const a = Math.atan2(H, W)
      Object.assign(opts, {
        x: W / 2 - (tw / 2) * Math.cos(a) + (cap / 2) * Math.sin(a),
        y: H / 2 - (tw / 2) * Math.sin(a) - (cap / 2) * Math.cos(a),
        rotate: degrees((a * 180) / Math.PI), opacity: 0.25,
      })
    } else {
      const [v, hz] = pos.split('-')
      opts.y = v === 'header' ? H - M0 - cap : M0
      opts.x = hz === 'left' ? M0 : hz === 'right' ? W - M0 - tw : (W - tw) / 2
    }
    isolate(page)
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...M))
    page.drawText(line, opts)
    page.pushOperators(popGraphicsState())
  }
}

// loadFont(fileName) -> TTF bytes. Without it, text the standard fonts can't draw is saved with '?'.
export async function bake(bytes, pages, loadFont) {
  const doc = await PDFDocument.load(bytes)
  const images = new Map()

  for (const [i, { items }] of pages.entries()) {
    if (!items.length) continue
    const page = doc.getPage(i)
    const { h: H, M } = viewBox(page)
    isolate(page)
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...M))
    for (const it of items) {
      if (it.type === 'rect' || it.type === 'redact') {
        // 'redact' normally never gets here: main.js rasterizes those pages first so the content is really gone.
        page.drawRectangle({ x: it.x, y: H - it.y - it.h, width: it.w, height: it.h, color: hex(it.color), opacity: it.opacity })
      } else if (it.type === 'image') {
        if (!images.has(it.src)) images.set(it.src, await doc.embedPng(it.src))
        page.drawImage(images.get(it.src), { x: it.x, y: H - it.y - it.h, width: it.w, height: it.h })
      } else if (it.type === 'text') {
        const name = it.font ?? StandardFonts.Helvetica
        let font = await getFont(doc, name)
        if (loadFont && missing(font, it.text).length) font = await getFont(doc, FONTS[name].ttf, loadFont)
        it.text.split('\n').forEach((line, n) =>
          page.drawText(clean(font, line), { x: it.x, y: H - it.y - (n * 1.2 + FONTS[name].base) * it.size, size: it.size, font, color: hex(it.color) }))
      } else if (it.type === 'shape') {
        const stroke = { borderColor: hex(it.color), borderWidth: it.width }
        if (it.kind === 'rect') page.drawRectangle({ x: it.x, y: H - it.y - it.h, width: it.w, height: it.h, ...stroke })
        else if (it.kind === 'ellipse') page.drawEllipse({ x: it.x + it.w / 2, y: H - it.y - it.h / 2, xScale: it.w / 2, yScale: it.h / 2, ...stroke })
        else if (MARKS[it.kind]) {
          const pt = ([u, v]) => ({ x: it.x + u * it.w, y: H - it.y - v * it.h })
          for (const l of MARKS[it.kind]) for (let k = 1; k < l.length; k++)
            page.drawLine({ start: pt(l[k - 1]), end: pt(l[k]), thickness: it.width, color: hex(it.color), lineCap: LineCapStyle.Round })
        } else {
          const [a, b] = ends(it), segs = [[a, b]]
          if (it.kind === 'arrow') arrowHead(a, b, it.width).forEach(p => segs.push([p, b]))
          for (const [p, q] of segs)
            page.drawLine({ start: { x: p[0], y: H - p[1] }, end: { x: q[0], y: H - q[1] }, thickness: it.width, color: hex(it.color), lineCap: LineCapStyle.Round })
        }
      } else if (it.type === 'note') {
        // A real PDF sticky note, so other readers see the comment. ponytail: no /AP, viewers draw their own icon.
        const [x0, y0] = toUser(M, it.x, H - it.y - it.h), [x1, y1] = toUser(M, it.x + it.w, H - it.y)
        page.node.addAnnot(doc.context.register(doc.context.obj({
          Type: 'Annot', Subtype: 'Text', Name: 'Comment', Open: false, C: [1, 0.85, 0.3],
          Rect: [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)],
          T: PDFString.of(it.who || 'Folio'), Contents: PDFString.of(it.text),
        })))
      } else if (it.type === 'ink') {
        const pts = it.points.map(([px, py]) => ({ x: it.x + px * it.w / it.ow, y: H - it.y - py * it.h / it.oh }))
        if (pts.length === 1) pts.push(pts[0])
        for (let k = 1; k < pts.length; k++)
          page.drawLine({ start: pts[k - 1], end: pts[k], thickness: it.width, color: hex(it.color), lineCap: LineCapStyle.Round })
      }
    }
    page.pushOperators(popGraphicsState())
  }
  return doc.save()
}
