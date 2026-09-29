// Password-protected PDFs, via the @cantoo fork of pdf-lib (the one we use elsewhere can't decrypt or encrypt).
import { PDFDocument } from '@cantoo/pdf-lib'

// Decrypted bytes, or null when the password is wrong. Many PDFs are "encrypted" with an empty
// open password just to set permissions, so try '' first.
export async function unlock(bytes, password = '') {
  try { return await (await PDFDocument.load(bytes, { password })).save() }
  catch (e) { if (/password/i.test(e.message)) return null; throw e }
}

// AES-256, the same password to open and to change permissions.
export async function lock(bytes, password) {
  const doc = await PDFDocument.load(bytes)
  doc.encrypt({ userPassword: password, ownerPassword: password })
  return doc.save()
}
