// Makes a PDF smaller: drops objects nothing refers to, re-encodes big or losslessly stored photos as
// JPEG, and packs objects into compressed object streams. Pure pdf-lib; the image re-encoding itself is
// passed in (the browser does it with a canvas, see main.js), so this runs in Node too.
import { PDFDocument, PDFName, PDFNumber, PDFRef, PDFDict, PDFArray, PDFStream, PDFRawStream, decodePDFRawStream } from 'pdf-lib'

// Deletes every indirect object that can't be reached from the document catalog or info dictionary.
export function prune(ctx) {
  const seen = new Set(), stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info].filter(Boolean)
  while (stack.length) {
    let o = stack.pop()
    if (o instanceof PDFRef) {
      if (seen.has(o)) continue
      seen.add(o)
      o = ctx.lookup(o)
    }
    if (o instanceof PDFStream) o = o.dict
    if (o instanceof PDFDict) stack.push(...o.values())
    else if (o instanceof PDFArray) stack.push(...o.asArray())
  }
  let n = 0
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref)) { ctx.delete(ref); n++ }
  return n
}

const N = n => PDFName.of(n)
// Colour components of an image colour space we can safely re-encode as a plain RGB JPEG, else 0.
function comps(ctx, cs) {
  cs = ctx.lookup(cs)
  if (cs === N('DeviceRGB')) return 3
  if (cs === N('DeviceGray')) return 1
  if (cs instanceof PDFArray && cs.get(0) === N('ICCBased')) {
    const n = ctx.lookup(cs.get(1))?.dict?.get(N('N'))
    return n instanceof PDFNumber && [1, 3].includes(n.asNumber()) ? n.asNumber() : 0
  }
  return 0
}

// recode({ jpeg } | { raw, comps }, width, height) -> { data: JPEG bytes, width, height } or null to keep it.
export async function compress(bytes, recode) {
  const doc = await PDFDocument.load(bytes)
  const ctx = doc.context
  prune(ctx)
  for (const [ref, obj] of ctx.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue
    const d = obj.dict, get = k => ctx.lookup(d.get(N(k)))
    if (get('Subtype') !== N('Image') || get('ImageMask') || get('Mask') || get('Decode')) continue
    const filter = get('Filter'), bpc = get('BitsPerComponent')?.asNumber(), k = comps(ctx, d.get(N('ColorSpace')))
    const width = get('Width')?.asNumber(), height = get('Height')?.asNumber()
    if (!k || bpc !== 8 || !width || !height) continue
    let input
    if (filter === N('DCTDecode')) input = { jpeg: obj.contents }
    else if (filter === N('FlateDecode')) {
      // ponytail: PNG predictors (DecodeParms) are skipped. pdf-lib never writes them, some other tools do.
      if (get('DecodeParms')) continue
      input = { raw: decodePDFRawStream(obj).decode(), comps: k }
    } else continue
    const out = await recode(input, width, height)
    if (!out || out.data.length >= obj.contents.length) continue
    const dict = d.clone(ctx)
    dict.set(N('Filter'), N('DCTDecode'))
    dict.set(N('Width'), PDFNumber.of(out.width))
    dict.set(N('Height'), PDFNumber.of(out.height))
    dict.delete(N('DecodeParms'))
    if (k === 1) dict.set(N('ColorSpace'), N('DeviceRGB')) // canvas JPEGs are always 3-channel
    ctx.assign(ref, PDFRawStream.of(dict, out.data))
  }
  return doc.save({ useObjectStreams: true })
}
