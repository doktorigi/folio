// node --test : form fields, page text (headers/footers/watermark), compression, passwords, certificate signatures.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, createPublicKey, verify, randomBytes } from 'node:crypto'
import forge from 'node-forge'
import { PDFDocument, PDFName, PDFRawStream, PDFNumber, degrees, StandardFonts, rgb } from 'pdf-lib'
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs'
import { addField, stampPages } from '../src/bake.js'
import { compress, prune } from '../src/compress.js'
import { lock, unlock } from '../src/crypt.js'
import { readP12, signPdf, toBin } from '../src/sign.js'

const rotated = async () => {
  const doc = await PDFDocument.create()
  for (const r of [0, 90, 180, 270]) {
    const p = doc.addPage([300, 500])
    p.setCropBox(10, 20, 280, 460)
    p.setRotation(degrees(r))
  }
  return doc
}
// An annotation's rect as [x, y, w, h] in view units.
const viewRect = (vp, r) => {
  const [a, b] = [vp.convertToViewportPoint(r[0], r[1]), vp.convertToViewportPoint(r[2], r[3])]
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1])]
}

test('new form fields land on the drawn box and turn with the page', async () => {
  const doc = await rotated()
  for (let i = 0; i < 4; i++) {
    addField(doc, i, { kind: 'text', name: 'name' + i, x: 40, y: 60, w: 120, h: 24 })
    addField(doc, i, { kind: 'checkbox', name: 'ok' + i, x: 40, y: 100, w: 14, h: 14 })
    addField(doc, i, { kind: 'dropdown', name: 'pick' + i, options: ['A', 'B'], x: 40, y: 130, w: 80, h: 20 })
  }
  const pdf = await getDocument({ data: await doc.save() }).promise
  for (let i = 0; i < 4; i++) {
    const page = await pdf.getPage(i + 1), vp = page.getViewport({ scale: 1 })
    const annots = await page.getAnnotations()
    assert.deepEqual(annots.map(a => a.fieldType), ['Tx', 'Btn', 'Ch'])
    for (const [a, want] of annots.map((a, k) => [a, [[40, 60, 120, 24], [40, 100, 14, 14], [40, 130, 80, 20]][k]]))
      viewRect(vp, a.rect).forEach((v, k) => assert.ok(Math.abs(v - want[k]) < 0.6, `page ${i} ${a.fieldType}: ${viewRect(vp, a.rect)} vs ${want}`))
    const tx = await PDFDocument.load(await doc.save())
    const w = tx.getForm().getTextField('name' + i).acroField.getWidgets()[0]
    assert.equal(w.getAppearanceCharacteristics()?.getRotation() ?? 0, i * 90)
  }
  assert.deepEqual((await PDFDocument.load(await doc.save())).getForm().getDropdown('pick0').getOptions(), ['A', 'B'])
})

test('headers and footers sit at the page edges as displayed, with page numbers', async () => {
  const doc = await rotated()
  await stampPages(doc, [1, 2, 3], { text: 'Page {n} of {N}', pos: 'footer-center', size: 10 })
  await doc.save() // the app saves between edits; drawing after that must not be lost
  await stampPages(doc, [0, 1, 2, 3], { text: 'ACME{n:6}', pos: 'header-right', size: 10, start: 42 })
  const pdf = await getDocument({ data: await doc.save() }).promise
  for (let i = 0; i < 4; i++) {
    const page = await pdf.getPage(i + 1), vp = page.getViewport({ scale: 1 })
    const items = (await page.getTextContent()).items.filter(t => t.str.trim())
    const at = s => { const t = items.find(t => t.str === s); assert.ok(t, `page ${i}: "${s}" in ${items.map(t => t.str)}`); return vp.convertToViewportPoint(t.transform[4], t.transform[5]) }
    const [hx, hy] = at('ACME' + String(42 + i).padStart(6, '0'))
    assert.ok(Math.abs(hy - (30 + 7)) < 0.5 && hx > vp.width / 2 && hx < vp.width - 30, `page ${i} header at ${hx},${hy}`)
    if (i) {
      const [fx, fy] = at(`Page ${i} of 3`)
      assert.ok(Math.abs(fy - (vp.height - 30)) < 0.5 && Math.abs(fx - vp.width / 2) < 40, `page ${i} footer at ${fx},${fy}`)
    }
  }
})

test('a watermark runs corner to corner through the middle of the page', async () => {
  const doc = await rotated()
  await stampPages(doc, [0, 1], { text: 'DRAFT', pos: 'watermark', size: 60, color: '#888888' })
  const pdf = await getDocument({ data: await doc.save() }).promise
  for (const n of [1, 2]) {
    const page = await pdf.getPage(n), vp = page.getViewport({ scale: 1 })
    const [t] = (await page.getTextContent()).items
    assert.equal(t.str, 'DRAFT')
    const [a, b] = t.transform, s = Math.hypot(a, b)
    const [x0, y0] = vp.convertToViewportPoint(t.transform[4], t.transform[5])
    const [x1, y1] = vp.convertToViewportPoint(t.transform[4] + (a / s) * t.width, t.transform[5] + (b / s) * t.width)
    // baseline rises left to right along the diagonal, centred on the page
    assert.ok(x1 > x0 && y1 < y0, `page ${n}: ${x0},${y0} -> ${x1},${y1}`)
    assert.ok(Math.abs((x0 + x1) / 2 - vp.width / 2) < 20 && Math.abs((y0 + y1) / 2 - vp.height / 2) < 25, `page ${n}: centre ${(x0 + x1) / 2},${(y0 + y1) / 2}`)
  }
})

test('compress drops orphaned objects and swaps in smaller re-encoded images', async () => {
  const doc = await PDFDocument.create()
  const page = doc.addPage([200, 200])
  page.drawText('keep me', { x: 10, y: 10, font: await doc.embedFont(StandardFonts.Helvetica), size: 12 })
  // a 64x64 RGB image stored losslessly, the way pdf-lib stores PNGs
  const raw = new Uint8Array(randomBytes(64 * 64 * 3)) // noise: Flate can't shrink it
  const img = doc.context.register(doc.context.flateStream(raw, { Type: 'XObject', Subtype: 'Image', Width: 64, Height: 64, ColorSpace: 'DeviceRGB', BitsPerComponent: 8 }))
  page.node.Resources().set(PDFName.of('XObject'), doc.context.obj({ Im0: img }))
  doc.context.register(doc.context.stream(new Uint8Array(randomBytes(5000)))) // nothing points here
  const before = await doc.save()

  const seen = []
  const out = await compress(before, (input, w, h) => {
    seen.push([input.raw?.length, input.comps, w, h])
    return { data: new Uint8Array(50), width: 32, height: 32 } // stand-in for the browser's JPEG
  })
  assert.deepEqual(seen, [[64 * 64 * 3, 3, 64, 64]])
  const again = await PDFDocument.load(out)
  assert.equal(prune(again.context), 0, 'nothing left to prune')
  const im = [...again.context.enumerateIndirectObjects()].map(([, o]) => o).find(o => o instanceof PDFRawStream && o.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'))
  assert.equal(im.dict.get(PDFName.of('Filter')), PDFName.of('DCTDecode'))
  assert.equal(im.dict.get(PDFName.of('Width')).asNumber(), 32)
  assert.ok(out.length < before.length - 15000, `${before.length} -> ${out.length}`)
  const text = (await (await (await getDocument({ data: out.slice() }).promise).getPage(1)).getTextContent()).items[0].str
  assert.equal(text, 'keep me')
  // a re-encode that isn't smaller is ignored
  const same = await compress(before, () => ({ data: new Uint8Array(1e6), width: 64, height: 64 }))
  assert.equal((await PDFDocument.load(same)).context.enumerateIndirectObjects().some(([, o]) => o.dict?.get(PDFName.of('Filter')) === PDFName.of('DCTDecode')), false)
})

test('locked PDFs need the password and read back unchanged', async () => {
  const doc = await PDFDocument.create()
  doc.addPage([200, 200]).drawText('secret', { x: 10, y: 10 })
  const locked = await lock(await doc.save(), 'hunter2')
  assert.equal((await PDFDocument.load(locked, { ignoreEncryption: true })).isEncrypted, true)
  assert.equal(await unlock(locked), null)
  assert.equal(await unlock(locked, 'nope'), null)
  const open = await unlock(locked, 'hunter2')
  assert.equal((await PDFDocument.load(open)).isEncrypted, false)
  const page = await (await getDocument({ data: open }).promise).getPage(1)
  assert.equal((await page.getTextContent()).items[0].str, 'secret')
  // pdf.js (what the viewer renders with) opens our locked file with the password too
  assert.equal((await getDocument({ data: locked.slice(), password: 'hunter2' }).promise).numPages, 1)
})

test('certificate signature covers the whole file and verifies against the signer key', async () => {
  const keys = forge.pki.rsa.generateKeyPair(2048)
  const cert = forge.pki.createCertificate()
  Object.assign(cert, { publicKey: keys.publicKey, serialNumber: '01' })
  cert.validity.notBefore = new Date(Date.now() - 864e5)
  cert.validity.notAfter = new Date(Date.now() + 864e5 * 365)
  const subject = [{ name: 'commonName', value: 'Test Signer' }]
  cert.setSubject(subject)
  cert.setIssuer(subject)
  cert.sign(keys.privateKey, forge.md.sha256.create())
  const p12 = Uint8Array.from(forge.asn1.toDer(forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], 'pw', { algorithm: '3des' })).getBytes(), c => c.charCodeAt(0))

  assert.throws(() => readP12(p12, 'wrong'))
  const id = readP12(p12, 'pw')
  assert.equal(id.name, 'Test Signer')

  const doc = await PDFDocument.create()
  doc.addPage([200, 200]).drawRectangle({ x: 10, y: 10, width: 50, height: 50, color: rgb(1, 0, 0) })
  const out = await signPdf(await doc.save(), id, { reason: 'Approved' })

  const text = new TextDecoder('latin1').decode(out)
  const [, ...br] = /\/ByteRange\s*\[\s*(\d+) (\d+) (\d+) (\d+)/.exec(text).map(Number)
  assert.equal(br[0], 0)
  assert.equal(br[2] + br[3], out.length, 'the ranges reach the end of the file')
  assert.equal(text[br[1]], '<')
  assert.equal(text[br[2] - 1], '>')
  const signed = Buffer.concat([out.subarray(0, br[1]), out.subarray(br[2])])
  const der = Buffer.from(text.slice(br[1] + 1, br[2] - 1).replace(/(00)+$/, ''), 'hex')

  // Check the CMS: its messageDigest is the file's hash, and the RSA signature over the signed attributes holds.
  const msg = forge.pkcs7.messageFromAsn1(forge.asn1.fromDer(toBin(der)))
  const attrs = msg.rawCapture.authenticatedAttributes
  const digest = attrs.find(a => forge.asn1.derToOid(a.value[0].value) === forge.pki.oids.messageDigest).value[1].value[0].value
  assert.equal(Buffer.from(digest, 'binary').toString('hex'), createHash('sha256').update(signed).digest('hex'))
  const set = forge.asn1.toDer(forge.asn1.create(forge.asn1.Class.UNIVERSAL, forge.asn1.Type.SET, true, attrs)).getBytes()
  const pub = createPublicKey(forge.pki.publicKeyToPem(keys.publicKey))
  assert.ok(verify('sha256', Buffer.from(set, 'binary'), pub, Buffer.from(msg.rawCapture.signature, 'binary')))

  const pdf = await getDocument({ data: out.slice() }).promise
  const [w] = await (await pdf.getPage(1)).getAnnotations()
  assert.equal(w.fieldType, 'Sig')
})
