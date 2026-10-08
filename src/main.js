import * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { PDFDocument, StandardFonts, degrees, PDFTextField, PDFCheckBox, PDFDropdown, PDFOptionList, PDFRadioGroup } from 'pdf-lib'
import { bake as bakeWith, viewBox, addTextLayer, addField, stampPages, FONTS, arrowHead, ends, MARKS } from './bake.js'
import { parseRange } from './range.js'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
const BASE = import.meta.env.BASE_URL
const pdfjsOpts = { cMapUrl: BASE + 'pdfjs/cmaps/', standardFontDataUrl: BASE + 'pdfjs/standard_fonts/' }
const loadFont = async f => new Uint8Array(await (await fetch(BASE + 'fonts/' + f)).arrayBuffer())
const bake = (bytes, pages) => bakeWith(bytes, pages, loadFont)

const $ = id => document.getElementById(id)
const el = (tag, props = {}) => Object.assign(document.createElement(tag), props)
// Installed web app: register offline cache, and open PDFs sent via "Open with" (manifest file_handlers).
// Not in the desktop app: its files are already local, and WebView2 can't update a service worker there.
if (import.meta.env.PROD && 'serviceWorker' in navigator && !window.__TAURI_INTERNALS__) navigator.serviceWorker.register('sw.js')
window.launchQueue?.setConsumer(async ({ files }) => {
  if (!files.length) return
  const f = await files[0].getFile()
  await open(await f.arrayBuffer(), f.name)
})
addEventListener('unhandledrejection', e => alert(e.reason?.message ?? e.reason))

// doc (pdf-lib) is the source of truth for pages; overlay items live in pages[i].items until Save bakes them in.
let doc = null, pdf = null, pages = [], zoom = 1.25, tool = 'select', stamp = null, sel = null, name = 'document.pdf'
let docBytes = null // what pdf was built from; undo steps share it instead of re-saving
let lockPw = '' // saved files get this password; set when opening a locked PDF or with the Password button
const picked = new Set()
const status = msg => ($('status').textContent = msg)

// ---------- loading & rendering ----------
// Shows a <dialog> holding a <form method="dialog">. Resolves with the value of the button that closed it ('' for Cancel or Esc).
const ask = dlg => new Promise(res => {
  dlg.returnValue = ''
  dlg.showModal()
  dlg.addEventListener('close', () => res(dlg.returnValue), { once: true })
})
// The typed password, or null on Cancel. With confirm it must be typed twice (for setting one).
async function askPassword(msg, confirm = false) {
  $('pwMsg').textContent = msg
  $('pw').value = $('pw2').value = ''
  $('pw2').setCustomValidity('')
  $('pw2Row').hidden = $('pw2').disabled = !confirm
  return (await ask($('pwDlg'))) === 'ok' ? $('pw').value : null
}
$('pw').oninput = $('pw2').oninput = () => $('pw2').setCustomValidity($('pw2').value === $('pw').value ? '' : 'The passwords don’t match.')

// A pdf-lib document for these bytes, asking for the password if the file is locked. {} if the user gives up.
async function loadPdf(bytes, fileName) {
  const d = await PDFDocument.load(bytes, { ignoreEncryption: true })
  if (!d.isEncrypted) return { d, pw: '' }
  const { unlock } = await import('./crypt.js')
  let plain = await unlock(bytes), pw = '', msg = `“${fileName}” is password-protected. Enter its password to open it.`
  while (!plain) {
    pw = await askPassword(msg)
    if (pw === null) return {}
    plain = await unlock(bytes, pw)
    msg = `Wrong password for “${fileName}”. Try again.`
  }
  return { d: await PDFDocument.load(plain), pw }
}

async function open(bytes, fileName) {
  const { d, pw } = await loadPdf(bytes, fileName)
  if (!d) return
  doc = d
  name = fileName
  lockPw = pw
  syncLock()
  status('')
  pages = doc.getPages().map(() => ({ items: [] }))
  picked.clear()
  undos = []
  redos = []
  syncUndo()
  await refresh()
}

async function refresh(forms = true) {
  docBytes = await doc.save()
  // pdf.js transfers the buffer to its worker, so hand it a copy and keep docBytes for undo steps.
  pdf = await pdfjs.getDocument({ data: docBytes.slice(), ...pdfjsOpts }).promise
  await loadAnnots()
  build()
  if (forms) buildForms()
  buildNotes()
}

const observer = new IntersectionObserver(entries => entries.forEach(e => {
  if (!e.isIntersecting) return
  observer.unobserve(e.target)
  paint(e.target.querySelector('canvas'), +e.target.dataset.i, e.target.clientWidth)
  if (e.target.classList.contains('page')) textLayer(e.target)
}), { rootMargin: '400px' })

// Invisible pdf.js text over the canvas so text can be selected and copied. Only the Select tool reaches it (CSS).
async function textLayer(node) {
  const page = await pdf.getPage(+node.dataset.i + 1), container = node.querySelector('.textLayer')
  await new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container, viewport: page.getViewport({ scale: 1 }) }).render()
}

async function paint(canvas, i, cssWidth) {
  const page = await pdf.getPage(i + 1)
  const base = page.getViewport({ scale: 1 })
  const viewport = page.getViewport({ scale: (cssWidth / base.width) * devicePixelRatio })
  Object.assign(canvas, { width: viewport.width, height: viewport.height })
  await page.render({ canvas, viewport }).promise
  canvas.dataset.painted = 1
}

function build() {
  const top = $('viewer').scrollTop
  $('viewer').replaceChildren()
  $('thumbs').replaceChildren()
  observer.disconnect()
  sel = null
  pages.forEach((p, i) => {
    const { w, h } = viewBox(doc.getPage(i))
    const page = el('div', { className: 'page' })
    page.dataset.i = i
    page.style.width = w * zoom + 'px'
    page.style.height = h * zoom + 'px'
    page.style.setProperty('--total-scale-factor', zoom)
    const layer = el('div', { className: 'layer' })
    layer.onpointerdown = e => e.target === layer && startTool(e, i, layer)
    page.onpointerdown = e => e.target.closest('.textLayer') && select(null) // Select tool: clicks pass through to the text
    page.append(el('canvas'), el('div', { className: 'textLayer' }), layer)
    $('viewer').append(page)
    p.items.forEach(it => drawItem(i, it))
    observer.observe(page)

    const t = el('div', { className: 'thumb' + (picked.has(i) ? ' picked' : ''), draggable: true, title: 'Click: go to page · Ctrl+click: pick for Extract · Drag: reorder' })
    t.dataset.i = i
    const rot = el('button', { textContent: '⟳', title: 'Rotate' })
    const del = el('button', { textContent: '✕', title: 'Delete page' })
    rot.onclick = e => (e.stopPropagation(), rotatePage(i))
    del.onclick = e => (e.stopPropagation(), deletePage(i))
    t.append(el('canvas'), el('div', { textContent: i + 1 + ' ' }))
    t.firstChild.style.aspectRatio = `${w} / ${h}` // reserve space before paint
    t.lastChild.append(rot, del)
    t.onclick = e => {
      if (!(e.ctrlKey || e.metaKey)) return page.scrollIntoView({ behavior: 'smooth' })
      picked.has(i) ? picked.delete(i) : picked.add(i)
      t.classList.toggle('picked')
    }
    t.ondragstart = e => e.dataTransfer.setData('text/plain', i)
    t.ondragover = e => e.preventDefault()
    t.ondrop = e => (e.preventDefault(), movePage(+e.dataTransfer.getData('text/plain'), i))
    $('thumbs').append(t)
    observer.observe(t)
  })
  $('viewer').scrollTop = top
  $('pageCount').textContent = '/ ' + pages.length
  $('pageNo').max = pages.length
  $('zoomPct').textContent = Math.round(zoom * 100) + '%'
  drawHits()
  trackPage()
}

// ---------- page number & zoom ----------
// The current page is the one crossing the middle of the viewer. ponytail: linear scan per scroll, fine for hundreds of pages.
let current = 0
function trackPage() {
  const v = $('viewer'), mid = v.getBoundingClientRect().top + v.clientHeight / 2
  const n = [...v.children].findIndex(p => p.getBoundingClientRect().bottom >= mid)
  current = n < 0 ? Math.max(0, pages.length - 1) : n
  if (document.activeElement !== $('pageNo')) $('pageNo').value = pages.length ? current + 1 : ''
}
$('viewer').addEventListener('scroll', trackPage, { passive: true })
$('pageNo').onchange = () => {
  const n = Math.min(Math.max(1, Math.round(+$('pageNo').value) || 1), pages.length)
  $('viewer').children[n - 1]?.scrollIntoView()
  $('pageNo').blur()
  trackPage()
}
function setZoom(z) {
  if (!doc) return
  const keep = current
  zoom = Math.min(Math.max(z, 0.3), 5)
  build()
  $('viewer').children[keep]?.scrollIntoView()
}
$('zoomIn').onclick = () => setZoom(zoom * 1.2)
$('zoomOut').onclick = () => setZoom(zoom / 1.2)
$('fitWidth').onclick = () => {
  if (!doc) return
  const widest = Math.max(...pages.map((_, i) => viewBox(doc.getPage(i)).w))
  setZoom(($('viewer').clientWidth - 40) / widest) // 2 x 16px padding + scrollbar
}

// ---------- undo / redo ----------
// A step is the doc bytes (shared, not copied) plus a deep copy of the overlay items, so it costs
// nothing beyond the save refresh() already did. ponytail: typing inside a text item is not stepped,
// the browser's own undo covers that.
let undos = [], redos = []
const snap = () => ({ bytes: docBytes, items: JSON.parse(JSON.stringify(pages)) })
const syncUndo = () => { $('undo').disabled = !undos.length; $('redo').disabled = !redos.length }

function mark() {
  if (!doc) return
  undos.push(snap())
  if (undos.length > 50) undos.shift()
  redos = []
  syncUndo()
}

async function restore(from, to) {
  const s = from.pop()
  if (!s) return
  to.push(snap())
  pages = s.items
  picked.clear()
  syncUndo()
  if (s.bytes === docBytes) build()
  else { doc = await PDFDocument.load(s.bytes); await refresh() }
}
$('undo').onclick = () => restore(undos, redos)
$('redo').onclick = () => restore(redos, undos)

// ---------- page operations ----------
async function bakeInto(which) {
  // Burns items of the listed pages into doc (needed before rotating so they turn with the page).
  const only = pages.map((p, i) => (which.includes(i) ? p : { items: [] }))
  doc = await PDFDocument.load(await bake(await doc.save(), only))
  which.forEach(i => (pages[i].items = []))
}

async function rotatePage(i) {
  mark()
  if (pages[i].items.length) await bakeInto([i])
  const p = doc.getPage(i)
  p.setRotation(degrees((p.getRotation().angle + 90) % 360))
  await refresh() // doc may be a new object after bakeInto, so rebind form fields
}

async function deletePage(i) {
  if (pages.length === 1) return alert("Can't delete the only page.")
  mark()
  doc.removePage(i)
  pages.splice(i, 1)
  picked.clear()
  await refresh()
}

async function movePage(from, to) {
  if (from === to) return
  mark()
  const p = doc.getPage(from)
  doc.removePage(from)
  doc.insertPage(to, p)
  pages.splice(to, 0, ...pages.splice(from, 1))
  picked.clear()
  await refresh(false)
}

// Appends PDFs and images (one page each). With nothing open, the first file starts a new document.
async function insertFiles(files) {
  if (doc) mark()
  for (const f of files) {
    if (f.type === 'application/pdf') {
      if (!doc) { await open(await f.arrayBuffer(), f.name); continue }
      const { d: other } = await loadPdf(await f.arrayBuffer(), f.name)
      if (!other) continue
      for (const p of await doc.copyPages(other, other.getPageIndices())) {
        doc.addPage(p)
        pages.push({ items: [] })
      }
    } else {
      if (!doc) { doc = await PDFDocument.create(); pages = []; name = f.name.replace(/\.[^.]+$/, '') + '.pdf' }
      // Through a canvas so phone photos come out upright (EXIF) and any format the browser reads works.
      const url = URL.createObjectURL(f), jpg = f.type === 'image/jpeg'
      const data = await toImage(url, jpg ? 'image/jpeg' : 'image/png').finally(() => URL.revokeObjectURL(url))
      const img = await (jpg ? doc.embedJpg(data) : doc.embedPng(data))
      const k = Math.min(0.75, 842 / Math.max(img.width, img.height)) // 96 dpi, capped to A4's long side
      doc.addPage([img.width * k, img.height * k]).drawImage(img, { x: 0, y: 0, width: img.width * k, height: img.height * k })
      pages.push({ items: [] })
    }
  }
  await refresh()
}

function download(bytes, fileName) {
  const a = el('a', { href: URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' })), download: fileName })
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}

$('open').onclick = () => $('file').click()
$('file').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (f) await open(await f.arrayBuffer(), f.name) }
$('merge').onclick = () => $('mergeFile').click()
$('mergeFile').onchange = async e => { const fs = [...e.target.files]; e.target.value = ''; await insertFiles(fs) }
$('blank').onclick = async () => {
  if (!doc) { doc = await PDFDocument.create(); pages = [] } else mark()
  const last = doc.getPageCount() && doc.getPage(doc.getPageCount() - 1)
  doc.addPage(last ? [last.getWidth(), last.getHeight()] : [612, 792])
  pages.push({ items: [] })
  await refresh()
  $('viewer').lastChild.scrollIntoView()
}
$('save').onclick = async () => {
  if (!doc) return
  if (await applyRedactions()) status('Redacted content removed from the saved file.')
  download(await protect(await bake(await doc.save(), pages)), name)
}
// Saved bytes, encrypted when a password is set.
const protect = async bytes => (lockPw ? (await import('./crypt.js')).lock(bytes, lockPw) : bytes)
function syncLock() {
  $('lockBtn').classList.toggle('on', !!lockPw)
  $('lockBtn').title = lockPw ? 'Saved files need a password to open. Click to change or remove it' : 'Password-protect saved files'
}
$('lockBtn').onclick = async () => {
  if (!doc) return
  const pw = await askPassword(lockPw ? 'New password for saved files. Leave both empty to save without one.' : 'Saved files (Save, Extract, Compress) will need this password to open.', true)
  if (pw === null) return
  lockPw = pw
  syncLock()
  status(pw ? 'Password set. It applies to the files you save from now on.' : 'Saved files will not be password-protected.')
}

// ---------- compress ----------
const mb = n => (n / 1048576).toFixed(n < 1048576 ? 2 : 1) + ' MB'
$('compress').onclick = async () => {
  if (!doc) return
  $('compress').disabled = true
  status('Compressing…')
  try {
    await applyRedactions()
    const before = await bake(await doc.save(), pages)
    const out = await (await import('./compress.js')).compress(before, recodeImage)
    download(await protect(out.length < before.length ? out : before), name.replace(/\.pdf$/i, '') + '-compressed.pdf')
    status(out.length < before.length ? `Compressed ${mb(before.length)} to ${mb(out.length)}.` : `Already compact (${mb(before.length)}): saved it unchanged.`)
  } finally {
    $('compress').disabled = false
  }
}

// PDF readers ignore EXIF orientation but browsers apply it when decoding, so drop EXIF blocks first.
function noExif(j) {
  const parts = [j.subarray(0, 2)]
  let p = 2
  while (p + 4 <= j.length && j[p] === 0xff && j[p + 1] !== 0xda) { // marker segments up to start-of-scan
    const len = (j[p + 2] << 8) | j[p + 3]
    if (j[p + 1] !== 0xe1) parts.push(j.subarray(p, p + 2 + len))
    p += 2 + len
  }
  parts.push(j.subarray(p))
  return new Blob(parts, { type: 'image/jpeg' })
}

// Re-encodes one PDF image as JPEG for compress(). ponytail: caps the long side at 2000 px (about 170 dpi
// on a full A4 page) at 75% quality. Sizing each image to its real dpi needs its placement from the content streams.
async function recodeImage(input, width, height) {
  let src
  if (input.jpeg) src = await createImageBitmap(noExif(input.jpeg)).catch(() => null)
  else {
    const { raw, comps } = input, px = new Uint8ClampedArray(width * height * 4), g = comps === 1
    if (raw.length < width * height * comps) return null
    for (let p = 0, q = 0; p < px.length; p += 4, q += comps) {
      px[p] = raw[q]; px[p + 1] = raw[g ? q : q + 1]; px[p + 2] = raw[g ? q : q + 2]; px[p + 3] = 255
    }
    src = await createImageBitmap(new ImageData(px, width, height))
  }
  if (!src || src.width !== width || src.height !== height) return null
  const k = Math.min(1, 2000 / Math.max(width, height))
  const c = new OffscreenCanvas(Math.max(1, Math.round(width * k)), Math.max(1, Math.round(height * k)))
  c.getContext('2d').drawImage(src, 0, 0, c.width, c.height)
  const blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.75 })
  return { data: new Uint8Array(await blob.arrayBuffer()), width: c.width, height: c.height }
}

// ---------- header / footer / watermark ----------
$('ptPos').onchange = () => {
  const wm = $('ptPos').value === 'watermark'
  if (wm && +$('ptSize').value <= 14) { $('ptSize').value = 60; $('ptColor').value = '#808080' }
  if (!wm && +$('ptSize').value >= 40) { $('ptSize').value = 10; $('ptColor').value = '#000000' }
}
$('ptPages').oninput = () => {
  try { $('ptPages').setCustomValidity(parseRange($('ptPages').value, pages.length).length ? '' : 'Enter pages, e.g. 1-3, 5, 8-') }
  catch (e) { $('ptPages').setCustomValidity(e.message) }
}
$('pageText').onclick = async () => {
  if (!doc) return
  $('ptPages').value = `1-${pages.length}`
  $('ptPages').oninput()
  if ((await ask($('ptDlg'))) !== 'ok') return
  mark()
  const opts = { text: $('ptText').value, pos: $('ptPos').value, size: +$('ptSize').value || 10, color: $('ptColor').value, start: +$('ptStart').value || 0 }
  await stampPages(doc, parseRange($('ptPages').value, pages.length), opts, loadFont)
  await refresh(false)
}
$('extract').onclick = async () => {
  if (!doc) return
  const suggest = [...picked].sort((a, b) => a - b).map(i => i + 1).join(', ') || `1-${pages.length}`
  const range = prompt(`Pages to extract, e.g. 1-3, 5, 8- (this document has ${pages.length}):`, suggest)
  if (!range) return
  const which = parseRange(range, pages.length)
  if (!which.length) return
  await applyRedactions()
  const src = await PDFDocument.load(await bake(await doc.save(), pages))
  const out = await PDFDocument.create()
  for (const p of await out.copyPages(src, which)) out.addPage(p)
  download(await protect(await out.save()), name.replace(/\.pdf$/i, '') + '-extract.pdf')
}
// Prints the saved result rendered as images, so it works the same in every browser and the desktop app.
// ponytail: 150 dpi raster, and long documents take memory. For vector output, print the saved PDF from a viewer.
$('print').onclick = async () => {
  if (!doc) return
  $('print').disabled = true
  const box = $('printout'), task = pdfjs.getDocument({ data: await bake(await doc.save(), pages), ...pdfjsOpts })
  const out = await task.promise
  try {
    for (let n = 1; n <= out.numPages; n++) {
      status(`Preparing page ${n}/${out.numPages} for printing\u2026`)
      const page = await out.getPage(n), viewport = page.getViewport({ scale: 150 / 72 })
      const canvas = el('canvas', { width: viewport.width, height: viewport.height })
      await page.render({ canvas, viewport }).promise
      const img = el('img', { src: URL.createObjectURL(await new Promise(r => canvas.toBlob(r))) })
      box.append(img)
      await img.decode()
    }
    status('')
    print()
  } finally {
    box.querySelectorAll('img').forEach(i => URL.revokeObjectURL(i.src))
    box.replaceChildren()
    task.destroy()
    $('print').disabled = false
  }
}
addEventListener('dragover', e => e.preventDefault())
addEventListener('drop', async e => {
  const files = [...e.dataTransfer.files].filter(f => f.type === 'application/pdf' || f.type.startsWith('image/'))
  if (!files.length) return
  e.preventDefault()
  await insertFiles(files)
})

// ---------- forms ----------
function buildForms() {
  const box = $('forms')
  box.replaceChildren(el('h3', { textContent: 'Form fields' }))
  let fields = []
  try { fields = doc.getForm().getFields() } catch { /* malformed AcroForm: just show no fields */ }
  const commit = fn => async () => { mark(); fn(); await refresh(false) }
  for (const f of fields) {
    let input
    if (f instanceof PDFTextField) {
      input = el('input', { value: f.getText() ?? '' })
      input.onchange = commit(() => f.setText(input.value))
    } else if (f instanceof PDFCheckBox) {
      input = el('input', { type: 'checkbox', checked: f.isChecked() })
      input.onchange = commit(() => (input.checked ? f.check() : f.uncheck()))
    } else if (f instanceof PDFDropdown || f instanceof PDFOptionList || f instanceof PDFRadioGroup) {
      input = el('select')
      input.append(el('option'), ...f.getOptions().map(o => el('option', { value: o, textContent: o })))
      input.value = [f.getSelected()].flat()[0] ?? ''
      input.onchange = commit(() => input.value && f.select(input.value))
    } else continue
    input.disabled = f.isReadOnly()
    const label = el('label', { textContent: f.getName() })
    label.append(input)
    box.append(label)
  }
  if (box.children.length === 1) box.replaceChildren() // heading only: no fields to show
  showSide()
}

const showSide = () => ($('side').hidden = $('notes').children.length + $('forms').children.length <= 1)

// ---------- overlay items ----------
function place(node, it) {
  node.style.left = it.x * zoom + 'px'
  node.style.top = it.y * zoom + 'px'
  if (it.type !== 'text') {
    node.style.width = it.w * zoom + 'px'
    node.style.height = it.h * zoom + 'px'
  }
}

function drag(e, onMove, onUp) {
  const [x0, y0] = [e.clientX, e.clientY]
  const move = ev => onMove((ev.clientX - x0) / zoom, (ev.clientY - y0) / zoom)
  addEventListener('pointermove', move)
  addEventListener('pointerup', () => { removeEventListener('pointermove', move); onUp?.() }, { once: true })
}

function select(s) {
  sel?.node.classList.remove('sel')
  sel = s
  sel?.node.classList.add('sel')
}

function remove(i, it) {
  pages[i].items = pages[i].items.filter(x => x !== it)
  if (sel?.it === it) sel = null
  it.node?.remove()
  if (it.type === 'note') buildNotes()
}

function drawItem(i, it) {
  const node = el('div', { className: 'item' })
  it.node?.remove()
  Object.defineProperty(it, 'node', { value: node, configurable: true, enumerable: false })
  if (it.type === 'rect' || it.type === 'redact') {
    node.style.background = it.color
    node.style.opacity = it.opacity
    if (it.type === 'redact') node.classList.add('redact')
  } else if (it.type === 'note') {
    node.classList.add('note')
    node.title = it.text
    node.ondblclick = () => {
      const t = prompt('Comment:', it.text)
      if (t === null) return
      mark()
      it.text = t.trim()
      node.title = it.text
      buildNotes()
    }
  } else if (it.type === 'image') {
    node.append(el('img', { src: it.src, draggable: false }))
  } else if (it.type === 'ink') {
    const pts = it.points.map(p => p.join(',')).join(' ')
    node.innerHTML = `<svg viewBox="0 0 ${it.ow} ${it.oh}" preserveAspectRatio="none" style="overflow:visible"><polyline points="${pts}" fill="none" stroke="${it.color}" stroke-width="${it.width * zoom}" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"/></svg>`
  } else if (it.type === 'shape') {
    node.innerHTML = shapeSvg(it)
  } else if (it.type === 'text') {
    const span = el('span', { contentEditable: 'plaintext-only', innerText: it.text })
    const f = FONTS[it.font ?? StandardFonts.Helvetica]
    span.style.fontSize = it.size * zoom + 'px'
    span.style.fontFamily = f.css
    span.style.fontWeight = f.bold ? 'bold' : ''
    span.style.color = it.color
    span.oninput = () => (it.text = span.innerText)
    span.onfocus = () => { select({ i, it, node }); $('font').value = it.font ?? StandardFonts.Helvetica; $('size').value = it.size; $('color').value = it.color }
    span.onblur = () => !it.text.trim() && remove(i, it)
    node.append(span)
  }
  if (it.type !== 'text' && it.type !== 'note') node.append(el('div', { className: 'handle' }))
  place(node, it)
  node.onpointerdown = e => {
    if (e.target.tagName === 'SPAN') return
    e.preventDefault()
    select({ i, it, node })
    const [x, y, w, h] = [it.x, it.y, it.w, it.h]
    let stepped = false
    const step1 = () => { if (!stepped) { stepped = true; mark() } } // an undo step only if it really moves
    if (e.target.className === 'handle') {
      const keep = it.type === 'image' ? h / w : 0 // images keep aspect ratio
      // a shape is redrawn when the drag ends, so its arrowhead isn't left stretched
      drag(e, (dx, dy) => { step1(); it.w = Math.max(4, w + dx); it.h = keep ? it.w * keep : Math.max(4, h + dy); place(node, it) },
        () => it.type === 'shape' && select({ i, it, node: drawItem(i, it) }))
    } else drag(e, (dx, dy) => { step1(); it.x = x + dx; it.y = y + dy; place(node, it) })
  }
  $('viewer').children[i].querySelector('.layer').append(node)
  return node
}

function startTool(e, i, layer) {
  select(null)
  if (tool !== 'select') mark()
  const r = layer.getBoundingClientRect()
  const x = (e.clientX - r.left) / zoom, y = (e.clientY - r.top) / zoom
  const color = $('color').value, add = it => (pages[i].items.push(it), drawItem(i, it))

  if (tool === 'edit') {
    e.preventDefault()
    editTextAt(i, x, y)
  } else if (tool === 'text') {
    const it = { type: 'text', x, y, size: +$('size').value || 14, color, text: '', font: $('font').value }
    e.preventDefault()
    add(it).querySelector('span').focus()
  } else if (tool === 'note') {
    e.preventDefault()
    const text = prompt('Comment:')
    // 22 view units is the icon size PDF readers draw for a sticky note with no appearance stream.
    if (text && text.trim()) { add({ type: 'note', x: x - 11, y: y - 11, w: 22, h: 22, text: text.trim() }); buildNotes() }
    setTool('select')
  } else if (tool === 'whiteout' || tool === 'highlight' || tool === 'redact' || tool === 'field') {
    const [type, color, opacity] = { whiteout: ['rect', '#ffffff', 1], highlight: ['rect', '#ffeb3b', 0.4], redact: ['redact', '#000000', 1], field: ['rect', '#2563eb', 0.2] }[tool]
    const it = { type, x, y, w: 0, h: 0, color, opacity }
    add(it)
    drag(e, (dx, dy) => {
      Object.assign(it, { x: Math.min(x, x + dx), y: Math.min(y, y + dy), w: Math.abs(dx), h: Math.abs(dy) })
      place(it.node, it)
    }, () => {
      if (tool === 'field') { remove(i, it); if (it.w >= 6 && it.h >= 6) newField(i, it) }
      else if (it.w < 3 && it.h < 3) remove(i, it)
    })
  } else if (['rect', 'ellipse', 'line', 'arrow'].includes(tool)) {
    const it = { type: 'shape', kind: tool, x, y, w: 0, h: 0, a: [0, 0], b: [1, 1], color, width: stroke() }
    add(it)
    drag(e, (dx, dy) => {
      const a = [+(dx < 0), +(dy < 0)] // the corner the drag started from
      Object.assign(it, { x: Math.min(x, x + dx), y: Math.min(y, y + dy), w: Math.abs(dx), h: Math.abs(dy), a, b: a.map(v => 1 - v) })
      drawItem(i, it)
    }, () => it.w < 3 && it.h < 3 ? remove(i, it) : select({ i, it, node: it.node }))
  } else if (tool === 'draw') {
    const { w, h } = viewBox(doc.getPage(i))
    const it = { type: 'ink', x: 0, y: 0, w, h, ow: w, oh: h, points: [[x, y]], color, width: stroke() }
    add(it)
    drag(e, (dx, dy) => { it.points.push([x + dx, y + dy]); drawItem(i, it) }, () => {
      // shrink the page-sized box to the stroke's bounds
      const xs = it.points.map(p => p[0]), ys = it.points.map(p => p[1])
      const [mx, my] = [Math.min(...xs), Math.min(...ys)]
      Object.assign(it, { x: mx, y: my, w: Math.max(1, Math.max(...xs) - mx), h: Math.max(1, Math.max(...ys) - my) })
      Object.assign(it, { ow: it.w, oh: it.h, points: it.points.map(([px, py]) => [px - mx, py - my]) })
      drawItem(i, it)
    })
  } else if (tool === 'check' || tool === 'cross') {
    e.preventDefault()
    const d = (+$('size').value || 14) * 1.2
    add({ type: 'shape', kind: tool, x: x - d / 2, y: y - d / 2, w: d, h: d, a: [0, 0], b: [1, 1], color, width: stroke() })
  } else if (tool === 'date') {
    e.preventDefault()
    const size = +$('size').value || 14
    add({ type: 'text', x, y: y - size * 0.6, size, color, text: new Date().toLocaleDateString(), font: $('font').value })
    setTool('select')
  } else if (tool === 'stamp' && stamp) {
    const img = new Image()
    img.onload = () => {
      const w = Math.min(stamp.width, img.naturalWidth), h = (w * img.naturalHeight) / img.naturalWidth
      add({ type: 'image', x: x - w / 2, y: y - h / 2, w, h, src: stamp.src })
      setTool('select')
    }
    img.src = stamp.src
  }
}

// ---------- new form fields ----------
const fieldNames = () => { try { return new Set(doc.getForm().getFields().map(f => f.getName())) } catch { return new Set() } }
$('fieldName').oninput = () => {
  const n = $('fieldName').value.trim()
  $('fieldName').setCustomValidity(fieldNames().has(n) ? 'A field with this name already exists.' : n.includes('.') ? 'Names can’t contain dots.' : '')
}
$('fieldKind').onchange = () => ($('fieldOptionsRow').hidden = $('fieldKind').value !== 'dropdown')
async function newField(i, box) {
  const taken = fieldNames()
  let n = 1
  while (taken.has('Field ' + n)) n++
  $('fieldName').value = 'Field ' + n
  $('fieldName').oninput()
  $('fieldKind').onchange()
  if ((await ask($('fieldDlg'))) !== 'ok') return
  const options = $('fieldOptions').value.split(',').map(s => s.trim()).filter(Boolean)
  addField(doc, i, { kind: $('fieldKind').value, name: $('fieldName').value.trim(), options, x: box.x, y: box.y, w: box.w, h: box.h })
  await refresh()
  status('Field added. Fill it in the side panel, or drag again to add another.')
}

// Outline, ellipse, line or arrow, drawn in view units relative to the item's box.
function shapeSvg(it) {
  const w = Math.max(it.w, 0.01), h = Math.max(it.h, 0.01)
  const attrs = `fill="none" stroke="${it.color}" stroke-width="${it.width * zoom}" vector-effect="non-scaling-stroke" stroke-linecap="round" stroke-linejoin="round"`
  const rel = pts => pts.map(([x, y]) => `${x - it.x},${y - it.y}`).join(' ')
  let body
  if (it.kind === 'rect') body = `<rect width="${w}" height="${h}" ${attrs}/>`
  else if (it.kind === 'ellipse') body = `<ellipse cx="${w / 2}" cy="${h / 2}" rx="${w / 2}" ry="${h / 2}" ${attrs}/>`
  else if (MARKS[it.kind]) body = MARKS[it.kind].map(l => `<polyline points="${l.map(([u, v]) => `${u * w},${v * h}`).join(' ')}" ${attrs}/>`).join('')
  else {
    const [a, b] = ends(it)
    body = `<polyline points="${rel([a, b])}" ${attrs}/>`
    if (it.kind === 'arrow') { const [p, q] = arrowHead(a, b, it.width); body += `<polyline points="${rel([p, b, q])}" ${attrs}/>` }
  }
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" style="overflow:visible">${body}</svg>`
}

// ---------- edit existing text ----------
// Groups pdf.js text fragments into lines (view units, y = baseline). ponytail: horizontal left-to-right text only.
async function textLines(i) {
  const page = await pdf.getPage(i + 1), vp = page.getViewport({ scale: 1 })
  const { items, styles } = await page.getTextContent()
  const lines = []
  for (const t of items) {
    if (!t.str) continue
    const [a, b, c, d, e, f] = t.transform, n = Math.hypot(a, b), size = Math.hypot(c, d)
    const [x0, y] = vp.convertToViewportPoint(e, f)
    const [x1, y1] = vp.convertToViewportPoint(e + (a / n) * t.width, f + (b / n) * t.width)
    if (Math.abs(y1 - y) > 1 || x1 < x0) continue
    const prev = lines.at(-1)
    if (prev && Math.abs(prev.y - y) < size * 0.2 && Math.abs(prev.size - size) < 1 && x0 > prev.x1 - 1 && x0 - prev.x1 < size) {
      const gap = x0 - prev.x1 > size * 0.15 && !/\s$/.test(prev.text) && !/^\s/.test(t.str)
      prev.text += (gap ? ' ' : '') + t.str
      prev.x1 = x1
    } else lines.push({ text: t.str, x0, x1, y, size, fontName: t.fontName, family: styles[t.fontName]?.fontFamily })
  }
  return { page, lines: lines.filter(l => l.text.trim()) }
}

// Closest standard font to the one used in the PDF.
function matchFont(page, line) {
  const f = page.commonObjs.has(line.fontName) ? page.commonObjs.get(line.fontName) : {}
  const name = f.name ?? '', bold = f.bold || /bold|black|heavy/i.test(name)
  if (/courier|mono|consol/i.test(name) || line.family === 'monospace') return bold ? StandardFonts.CourierBold : StandardFonts.Courier
  if (/times|georgia|garamond|cambria|minion|palatino/i.test(name) || line.family === 'serif') return bold ? StandardFonts.TimesRomanBold : StandardFonts.TimesRoman
  return bold ? StandardFonts.HelveticaBold : StandardFonts.Helvetica
}

// Background = lightest pixel in the box, ink = darkest, read from the rendered page.
// ponytail: assumes dark text on a lighter background.
function sampleColors(i, x, y, w, h) {
  const c = $('viewer').children[i].querySelector('canvas')
  if (!c.dataset.painted) return { bg: '#ffffff', fg: '#000000' }
  const k = c.width / viewBox(doc.getPage(i)).w
  const d = c.getContext('2d', { willReadFrequently: true }).getImageData(x * k, y * k, Math.max(1, w * k), Math.max(1, h * k)).data
  let lo = [0, 0, 0], hi = [255, 255, 255], min = Infinity, max = -1
  for (let p = 0; p < d.length; p += 4) {
    const px = [d[p], d[p + 1], d[p + 2]], L = px[0] * 0.3 + px[1] * 0.59 + px[2] * 0.11
    if (L < min) { min = L; lo = px }
    if (L > max) { max = L; hi = px }
  }
  const hex = px => '#' + px.map(v => v.toString(16).padStart(2, '0')).join('')
  return { bg: hex(hi), fg: hex(lo) }
}

async function editTextAt(i, x, y) {
  const { page, lines } = await textLines(i)
  const l = lines.find(l => x >= l.x0 - 2 && x <= l.x1 + 2 && y >= l.y - l.size && y <= l.y + l.size * 0.3)
  if (!l) return status('No text there. If this is a scanned page, run OCR first.')
  const font = matchFont(page, l), top = l.y - l.size * 1.05, h = l.size * 1.35
  const { bg, fg } = sampleColors(i, l.x0, top, l.x1 - l.x0, h)
  const cover = { type: 'rect', x: l.x0 - 1, y: top, w: l.x1 - l.x0 + 2, h, color: bg, opacity: 1 }
  const text = { type: 'text', x: l.x0, y: l.y - FONTS[font].base * l.size, size: Math.round(l.size * 10) / 10, color: fg, text: l.text.trim(), font }
  pages[i].items.push(cover, text)
  drawItem(i, cover)
  const span = drawItem(i, text).querySelector('span')
  span.focus()
  getSelection().selectAllChildren(span)
  getSelection().collapseToEnd()
  status('Editing text. Click elsewhere when done.')
}

// ---------- OCR ----------
// Runs Tesseract locally on pages that have no text and writes an invisible text layer into the PDF.
async function ocr() {
  if (!doc) return
  const todo = []
  for (let i = 0; i < pages.length; i++) if (!(await textLines(i)).lines.length) todo.push(i)
  if (!todo.length) return status('Every page already has text. OCR is only needed for scans.')
  $('ocr').disabled = true
  status('Loading OCR engine\u2026')
  let n = 0, worker
  try {
    const { createWorker } = await import('tesseract.js')
    const base = new URL(import.meta.env.BASE_URL + 'tesseract/', location.href).href
    worker = await createWorker('eng', 1, {
      workerPath: base + 'worker.min.js', corePath: base + 'core/', langPath: base + 'lang/',
      logger: m => m.status === 'recognizing text' && status(`OCR page ${n}/${todo.length}: ${Math.round(m.progress * 100)}%`),
    })
    const S = 2.5 // ~180 dpi, a good speed/accuracy trade-off
    for (const i of todo) {
      n++
      const page = await pdf.getPage(i + 1), viewport = page.getViewport({ scale: S })
      const canvas = el('canvas', { width: viewport.width, height: viewport.height })
      await page.render({ canvas, viewport }).promise
      const { data } = await worker.recognize(canvas, {}, { blocks: true })
      const lines = (data.blocks ?? []).flatMap(b => b.paragraphs).flatMap(p => p.lines).map(l => ({
        text: l.text,
        x: l.bbox.x0 / S,
        w: (l.bbox.x1 - l.bbox.x0) / S,
        y: (l.baseline?.has_baseline ? l.baseline.y0 : l.bbox.y1) / S,
        size: ((l.rowAttributes?.rowHeight ?? l.bbox.y1 - l.bbox.y0) * 1.1) / S, // rowHeight is ~0.9em
      }))
      await addTextLayer(doc, i, lines)
    }
  } finally {
    await worker?.terminate()
    $('ocr').disabled = false
  }
  await refresh(false)
  status(`OCR done on ${todo.length} page(s). Text is now searchable, selectable and editable with Edit text.`)
}
$('ocr').onclick = ocr

function setTool(t) {
  tool = t
  document.body.className = 'tool-' + t
  document.querySelectorAll('#tools [data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === t))
  // A shortcut for a tool on another tab brings that tab up, so the active tool is always visible.
  const shown = `#tools .panel[data-panel="${$('tools').dataset.tab}"] [data-tool="${t}"]`
  const panel = document.querySelector(`#tools .panel [data-tool="${t}"]`)?.closest('.panel')
  if (panel && !document.querySelector(shown)) showTab(panel.dataset.panel)
  status({
    stamp: 'Click on a page to place it (Esc to cancel)',
    edit: 'Click a line of text to edit it',
    note: 'Click where the comment belongs',
    check: 'Click to place checkmarks (size follows the font size). Esc when done.',
    cross: 'Click to place crosses (size follows the font size). Esc when done.',
    date: "Click to place today's date",
    redact: 'Drag over content to black it out. Saving deletes it from the file.',
    field: 'Drag a box where the form field goes',
  }[t] ?? '')
}
document.querySelectorAll('#tools [data-tool]').forEach(b => (b.onclick = () => setTool(b.dataset.tool)))

// Ribbon tabs only change which tool buttons show; CSS reads data-tab.
function showTab(t) {
  $('tools').dataset.tab = t
  document.querySelectorAll('#tabs [data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === t))
}
document.querySelectorAll('#tabs [data-tab]').forEach(b => (b.onclick = () => showTab(b.dataset.tab)))
showTab('edit')
$('emptyOpen').onclick = () => $('file').click()
$('emptyBlank').onclick = () => $('blank').click()

const useStamp = (src, width) => { stamp = { src, width }; setTool('stamp'); $('sigDlg').close() }

// Color / size / stroke apply to new items and to the selected one.
const stroke = () => Math.max(0.5, +$('stroke').value || 2)
$('color').oninput = () => { if (['text', 'ink', 'shape'].includes(sel?.it.type)) { sel.it.color = $('color').value; select({ ...sel, node: drawItem(sel.i, sel.it) }) } }
$('stroke').onchange = () => { if (['ink', 'shape'].includes(sel?.it.type)) { mark(); sel.it.width = stroke(); select({ ...sel, node: drawItem(sel.i, sel.it) }) } }
$('size').onchange = () => { if (sel?.it.type === 'text') { sel.it.size = +$('size').value || 14; select({ ...sel, node: drawItem(sel.i, sel.it) }) } }
$('font').onchange = () => { if (sel?.it.type === 'text') { sel.it.font = $('font').value; select({ ...sel, node: drawItem(sel.i, sel.it) }) } }
$('font').replaceChildren(...Object.entries({ Sans: 'Helvetica', 'Sans bold': 'HelveticaBold', Serif: 'TimesRoman', 'Serif bold': 'TimesRomanBold', Mono: 'Courier', 'Mono bold': 'CourierBold' }).map(([label, k]) => el('option', { value: StandardFonts[k], textContent: label })))

// ---------- copy / paste / duplicate ----------
let clip = null // a copied item (plain data, no DOM node)
function paste(i, it, offset) {
  const copy = structuredClone(it) // node is non-enumerable, so it isn't cloned
  if (offset) { copy.x += 10; copy.y += 10 }
  pages[i].items.push(copy)
  select({ i, it: copy, node: drawItem(i, copy) })
  if (copy.type === 'note') buildNotes()
}

const LETTERS = { v: 'select', e: 'edit', t: 'text', w: 'whiteout', h: 'highlight', d: 'draw', n: 'note' }
addEventListener('keydown', e => {
  const typing = document.activeElement.isContentEditable || ['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement.tagName)
  if (e.key === 'Escape') { select(null); setTool('select') }
  if ((e.key === 'Delete' || e.key === 'Backspace') && sel && !typing) { mark(); remove(sel.i, sel.it) }
  const k = e.key.toLowerCase()
  if (!(e.ctrlKey || e.metaKey)) {
    if (!typing && !e.altKey && LETTERS[k] && doc) setTool(LETTERS[k])
    return
  }
  if (k === 'f') return e.preventDefault(), $('q').select()
  if (k === 'o') return e.preventDefault(), $('file').click()
  if (k === 's') return e.preventDefault(), $('save').click()
  if (k === 'p') return e.preventDefault(), $('print').click()
  if (k === '=' || k === '+') return e.preventDefault(), setZoom(zoom * 1.2)
  if (k === '-') return e.preventDefault(), setZoom(zoom / 1.2)
  if (k === '0') return e.preventDefault(), $('fitWidth').click()
  // While typing, leave Ctrl+Z / C / V to the field itself.
  if (typing) return
  if (k === 'z' && !e.shiftKey) { e.preventDefault(); restore(undos, redos) }
  else if (k === 'y' || (k === 'z' && e.shiftKey)) { e.preventDefault(); restore(redos, undos) }
  else if (k === 'd' && sel) { e.preventDefault(); mark(); paste(sel.i, sel.it, true) }
  // Copy only when an item is selected and no page text is highlighted, so copying text still works.
  else if (k === 'c' && sel && getSelection().isCollapsed) { e.preventDefault(); clip = structuredClone(sel.it) }
  else if (k === 'v' && clip && doc) { e.preventDefault(); mark(); paste(current, clip, sel?.i === current) }
})


// ---------- find ----------
let hits = [], hitAt = -1, lastQ = ''

async function find(q) {
  lastQ = q
  hits = []
  hitAt = -1
  if (q && doc) for (let i = 0; i < pages.length; i++) {
    for (const l of (await textLines(i)).lines) {
      const t = l.text.toLowerCase()
      // ponytail: the hit box is interpolated across the line, so it is approximate for proportional
      // fonts. Exact boxes would mean matching across pdf.js text items instead of joined lines.
      const per = (l.x1 - l.x0) / t.length
      for (let k = t.indexOf(q); k >= 0; k = t.indexOf(q, k + 1))
        hits.push({ i, x: l.x0 + per * k, y: l.y - l.size, w: per * q.length, h: l.size * 1.25 })
    }
  }
  hits.length ? step(1) : drawHits()
}

function drawHits() {
  document.querySelectorAll('.hit').forEach(n => n.remove())
  hits.forEach((h, n) => {
    const d = el('div', { className: 'hit' + (n === hitAt ? ' on' : '') })
    Object.assign(d.style, { left: h.x * zoom + 'px', top: h.y * zoom + 'px', width: h.w * zoom + 'px', height: h.h * zoom + 'px' })
    $('viewer').children[h.i]?.querySelector('.layer').append(d)
  })
  $('hitCount').textContent = !lastQ ? '' : hits.length ? `${hitAt + 1}/${hits.length}` : 'none'
}

function step(d) {
  if (!hits.length) return drawHits()
  hitAt = (hitAt + d + hits.length) % hits.length
  drawHits()
  $('viewer').children[hits[hitAt].i].scrollIntoView({ block: 'center', behavior: 'smooth' })
}

const go = async d => {
  const q = $('q').value.trim().toLowerCase()
  q === lastQ ? step(d) : await find(q)
}
$('next').onclick = () => go(1)
$('prev').onclick = () => go(-1)
$('q').onsearch = () => go(1)
$('q').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? -1 : 1) } }

// ---------- redaction ----------
// Real redaction: rasterize every page that carries a redaction box, paint the boxes black, and replace
// the page with that image plus an invisible text layer for the lines no box touched. Whatever was under
// a box is gone from the file, and the rest of the page stays searchable and selectable.
// ponytail: the page loses its vector text and any form fields. Rewriting the content stream in place
// would keep them; do that only if someone needs it.
async function applyRedactions() {
  const todo = pages.flatMap((p, i) => (p.items.some(it => it.type === 'redact') ? [i] : []))
  if (!todo.length) return false
  mark()
  status('Applying redactions\u2026')
  const S = 2 // 144 dpi
  for (const i of todo) {
    const boxes = pages[i].items.filter(it => it.type === 'redact')
    const { w, h } = viewBox(doc.getPage(i))
    const page = await pdf.getPage(i + 1), viewport = page.getViewport({ scale: S })
    const canvas = el('canvas', { width: viewport.width, height: viewport.height })
    const g = canvas.getContext('2d')
    g.fillStyle = '#fff'
    g.fillRect(0, 0, canvas.width, canvas.height)
    await page.render({ canvas, viewport }).promise
    g.fillStyle = '#000'
    for (const b of boxes) g.fillRect(b.x * S, b.y * S, b.w * S, b.h * S)
    // Drop a whole line if any box touches it, so half-covered words can't be read back off the text layer.
    const keep = (await textLines(i)).lines
      .filter(l => !boxes.some(b => l.x1 > b.x && l.x0 < b.x + b.w && l.y > b.y && l.y - l.size < b.y + b.h))
      .map(l => ({ text: l.text, x: l.x0, w: l.x1 - l.x0, y: l.y, size: l.size }))
    const tmp = await PDFDocument.create()
    const flatPage = tmp.addPage([w, h])
    flatPage.drawImage(await tmp.embedPng(canvas.toDataURL('image/png')), { x: 0, y: 0, width: w, height: h })
    await addTextLayer(tmp, 0, keep)
    const [copied] = await doc.copyPages(tmp, [0])
    doc.insertPage(i, copied)
    doc.removePage(i + 1)
    pages[i].items = pages[i].items.filter(it => it.type !== 'redact')
  }
  await refresh()
  return true
}

// ---------- comments ----------
// Our own notes, still editable, plus the comments already in the file, which are read-only here.
let incoming = []
async function loadAnnots() {
  incoming = []
  for (let i = 0; i < pages.length; i++)
    for (const a of await (await pdf.getPage(i + 1)).getAnnotations()) {
      const text = (a.contentsObj?.str ?? a.contents ?? '').trim()
      if (text) incoming.push({ i, text, who: (a.titleObj?.str ?? a.title ?? '').trim() })
    }
}

function buildNotes() {
  const box = $('notes')
  box.replaceChildren()
  const mine = pages.flatMap((p, i) => p.items.filter(it => it.type === 'note').map(it => ({ i, it })))
  if (!mine.length && !incoming.length) return showSide()
  box.append(el('h3', { textContent: `Comments (${mine.length + incoming.length})` }))
  for (const r of [...mine, ...incoming].sort((a, b) => a.i - b.i)) {
    const row = el('div', { className: 'note-row', title: 'Go to page ' + (r.i + 1) })
    row.onclick = () => $('viewer').children[r.i]?.scrollIntoView({ behavior: 'smooth' })
    if (r.it) {
      const del = el('button', { textContent: '\u2715', title: 'Delete comment' })
      del.onclick = e => { e.stopPropagation(); mark(); remove(r.i, r.it) }
      row.append(del)
    }
    row.append(el('b', { textContent: `p.${r.i + 1}${r.who ? ' \u00b7 ' + r.who : r.it ? '' : ' \u00b7 in file'}` }), r.it ? r.it.text : r.text)
    box.append(row)
  }
  showSide()
}

// ---------- images ----------
const toImage = (src, type = 'image/png') => new Promise((res, rej) => {
  const img = new Image()
  img.onload = () => {
    const c = el('canvas', { width: img.naturalWidth, height: img.naturalHeight })
    c.getContext('2d').drawImage(img, 0, 0)
    res(c.toDataURL(type, 0.92))
  }
  img.onerror = () => rej(new Error('Could not read that image.'))
  img.src = src
})
$('image').onclick = () => doc && $('imageFile').click()
$('imageFile').onchange = async e => {
  const f = e.target.files[0]
  e.target.value = ''
  if (!f) return
  const url = URL.createObjectURL(f)
  useStamp(await toImage(url), 200)
  URL.revokeObjectURL(url)
}

// ---------- signatures ----------
const pad = $('pad'), ctx = pad.getContext('2d')
let inked = false
function clearPad() { ctx.clearRect(0, 0, pad.width, pad.height); inked = false }
pad.onpointerdown = e => {
  const r = pad.getBoundingClientRect(), k = pad.width / r.width
  Object.assign(ctx, { lineWidth: 3, lineCap: 'round', lineJoin: 'round', strokeStyle: '#0b1f5c' })
  ctx.beginPath()
  ctx.moveTo((e.clientX - r.left) * k, (e.clientY - r.top) * k)
  const move = ev => { ctx.lineTo((ev.clientX - r.left) * k, (ev.clientY - r.top) * k); ctx.stroke(); inked = true }
  pad.onpointermove = move
  pad.onpointerup = pad.onpointerleave = () => (pad.onpointermove = null)
}

// Crop a canvas to its non-transparent pixels.
function trim(c) {
  const { data, width, height } = c.getContext('2d').getImageData(0, 0, c.width, c.height)
  let [x0, y0, x1, y1] = [width, height, 0, 0]
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) if (data[(y * width + x) * 4 + 3]) {
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y)
  }
  const out = el('canvas', { width: x1 - x0 + 7, height: y1 - y0 + 7 })
  out.getContext('2d').drawImage(c, x0 - 3, y0 - 3, out.width, out.height, 0, 0, out.width, out.height)
  return out.toDataURL('image/png')
}

const savedSigs = () => { try { return JSON.parse(localStorage.getItem('folio.sigs')) ?? [] } catch { return [] } }
function useSig(src) {
  try { localStorage.setItem('folio.sigs', JSON.stringify([src, ...savedSigs().filter(s => s !== src)].slice(0, 5))) } catch { /* storage off: just don't remember */ }
  useStamp(src, 180)
}

$('sign').onclick = () => {
  if (!doc) return
  clearPad()
  $('saved').replaceChildren(...savedSigs().map(src => {
    const img = el('img', { src, title: 'Use this signature (right-click to forget)' })
    img.onclick = () => useSig(src)
    img.oncontextmenu = e => { e.preventDefault(); localStorage.setItem('folio.sigs', JSON.stringify(savedSigs().filter(s => s !== src))); img.remove() }
    return img
  }))
  $('sigDlg').showModal()
}
$('padClear').onclick = clearPad
$('padUse').onclick = () => inked && useSig(trim(pad))
$('typedUse').onclick = () => {
  const text = $('typed').value.trim()
  if (!text) return
  const c = el('canvas', { width: 1200, height: 200 }), g = c.getContext('2d')
  g.font = '72px "Segoe Script", "Brush Script MT", "Snell Roundhand", cursive'
  g.fillStyle = '#0b1f5c'
  g.fillText(text, 10, 130)
  useSig(trim(c))
}
$('sigClose').onclick = () => $('sigDlg').close()

// Certificate (PKI) signature over the finished file, downloaded as a new copy.
$('certSign').onclick = () => $('certFile').click()
$('certFile').onchange = async e => {
  const f = e.target.files[0]
  e.target.value = ''
  if (!f) return
  $('sigDlg').close()
  const { readP12, signPdf } = await import('./sign.js')
  const bytes = new Uint8Array(await f.arrayBuffer())
  let id = null, msg = `Password for the certificate “${f.name}”:`
  while (!id) {
    const pw = await askPassword(msg)
    if (pw === null) return
    try { id = readP12(bytes, pw) } catch (err) {
      if (!/password/i.test(err.message)) throw err
      msg = `Wrong password for “${f.name}”. Try again.`
    }
  }
  const reason = prompt(`Signing as ${id.name}. Reason for signing (optional):`, '')
  if (reason === null) return
  status('Signing…')
  await applyRedactions()
  const out = await signPdf(await bake(await doc.save(), pages), id, { reason: reason.trim() })
  download(out, name.replace(/\.pdf$/i, '') + '-signed.pdf')
  status(`Signed by ${id.name}.${lockPw ? ' The signed copy is not password-protected.' : ''} Any later change to that file breaks the signature.`)
}
