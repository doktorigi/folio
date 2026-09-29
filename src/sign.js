// Certificate-based (PKI) digital signatures: an invisible signature field holding a detached CMS
// signature (adbe.pkcs7.detached, SHA-256) over the whole file except the signature itself.
// PDF readers then report who signed it and whether the file changed since.
import forge from 'node-forge'
import { PDFDocument, PDFName, PDFNumber, PDFArray, PDFHexString, PDFString } from 'pdf-lib'

const SIG_BYTES = 16384 // room for the signature: the certificate chain plus the RSA signature, as DER
const PLACEHOLDER = '**********'
const { oids } = forge.pki

// Uint8Array <-> forge's binary strings, in chunks so big files don't overflow the argument list.
const toBin = u => { let s = ''; for (let k = 0; k < u.length; k += 0x8000) s += String.fromCharCode(...u.subarray(k, k + 0x8000)); return s }


// Key, certificate chain (signer first) and signer name from a .p12 / .pfx file. Throws on a wrong password.
// ponytail: RSA keys only (node-forge has no ECDSA). Most personal and company signing certificates are RSA.
export function readP12(bytes, password) {
  const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(toBin(bytes)), password)
  const bag = type => p12.getBags({ bagType: type })[type] ?? []
  const key = [...bag(oids.pkcs8ShroudedKeyBag), ...bag(oids.keyBag)][0]?.key
  if (!key) throw new Error('No private key in this certificate file.')
  if (!key.n) throw new Error('Only RSA certificates are supported.')
  const certs = bag(oids.certBag).map(b => b.cert).filter(Boolean)
  const mine = certs.findIndex(c => c.publicKey.n?.equals(key.n))
  if (mine < 0) throw new Error('No certificate matches the private key in this file.')
  certs.unshift(...certs.splice(mine, 1))
  return { key, certs, name: certs[0].subject.getField('CN')?.value ?? 'Signer' }
}

export async function signPdf(bytes, { key, certs, name }, { reason } = {}) {
  const doc = await PDFDocument.load(bytes)
  const ctx = doc.context, page = doc.getPage(0), form = doc.getForm()
  const byteRange = PDFArray.withContext(ctx)
  byteRange.push(PDFNumber.of(0))
  for (let k = 0; k < 3; k++) byteRange.push(PDFName.of(PLACEHOLDER))
  const sig = ctx.register(ctx.obj({
    Type: 'Sig', Filter: 'Adobe.PPKLite', SubFilter: 'adbe.pkcs7.detached',
    ByteRange: byteRange, Contents: PDFHexString.of('0'.repeat(SIG_BYTES * 2)),
    Name: PDFString.of(name), M: PDFString.fromDate(new Date()),
    ...(reason ? { Reason: PDFString.of(reason) } : {}),
  }))
  const taken = new Set(form.getFields().map(f => f.getName()))
  let n = 1
  while (taken.has('Signature' + n)) n++
  const widget = ctx.register(ctx.obj({
    Type: 'Annot', Subtype: 'Widget', FT: 'Sig', Rect: [0, 0, 0, 0], F: 132, // print + locked
    V: sig, T: PDFString.of('Signature' + n), P: page.ref,
  }))
  page.node.addAnnot(widget)
  form.acroForm.addField(widget)
  form.acroForm.dict.set(PDFName.of('SigFlags'), PDFNumber.of(3)) // has signatures, append only

  // Plain (not object-stream) output keeps the placeholders as literal text we can find and fill in.
  const pdf = await doc.save({ useObjectStreams: false })
  const text = new TextDecoder('latin1').decode(pdf) // one char per byte, so indices match
  const star = PLACEHOLDER.replace(/\*/g, '\\*')
  const br = new RegExp(`\\[\\s*0\\s+/${star}\\s+/${star}\\s+/${star}\\s*\\]`).exec(text)
  const a = text.indexOf('<' + '0'.repeat(SIG_BYTES * 2) + '>'), b = a + SIG_BYTES * 2 + 2
  const range = `[0 ${a} ${b} ${pdf.length - b}]`
  pdf.set(new TextEncoder().encode(range.padEnd(br[0].length)), br.index)

  const signed = new Uint8Array(pdf.length - (b - a))
  signed.set(pdf.subarray(0, a))
  signed.set(pdf.subarray(b), a)
  const p7 = forge.pkcs7.createSignedData()
  p7.content = forge.util.createBuffer(toBin(signed))
  certs.forEach(c => p7.addCertificate(c))
  p7.addSigner({
    key, certificate: certs[0], digestAlgorithm: oids.sha256,
    authenticatedAttributes: [{ type: oids.contentType, value: oids.data }, { type: oids.messageDigest }, { type: oids.signingTime, value: new Date() }],
  })
  p7.sign({ detached: true })
  const hex = forge.util.bytesToHex(forge.asn1.toDer(p7.toAsn1()).getBytes())
  if (hex.length > SIG_BYTES * 2) throw new Error('This certificate chain is too long to fit in the signature.')
  pdf.set(new TextEncoder().encode(hex), a + 1)
  return pdf
}

export { toBin }
