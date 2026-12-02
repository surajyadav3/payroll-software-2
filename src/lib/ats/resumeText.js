// Turns a resume file (PDF, Word .docx, old Word .doc, or plain text) into
// plain text for the ATS engine. Runs in the browser — the file never leaves
// CrewCore's own storage and no third-party parser sees it.
//
// pdf.js is injected (getPdfjs) so the same code runs under Node in the unit
// tests and with the bundled worker in the web app (see resumeTextBrowser.js).

import JSZip from 'jszip';

export const MAX_RESUME_TEXT = 60000;

/** Real file type from the first bytes — never trust the name or MIME. Same signatures as careers-apply. */
export function sniffResumeType(bytes) {
  const b = bytes;
  if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return 'pdf';
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) return 'docx';
  if (b.length >= 4 && b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return 'doc';
  // Plain text: no NUL bytes in the first 2 KB.
  const head = b.subarray(0, 2048);
  if (head.length && !head.includes(0)) return 'txt';
  return null;
}

const decodeXmlEntities = (s) => s
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&amp;/g, '&');

function wordXmlToText(xml) {
  return decodeXmlEntities(
    xml
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<w:(br|cr)\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tc>/g, '\t')
      .replace(/<[^>]+>/g, ''),
  );
}

export async function docxToText(bytes) {
  const zip = await JSZip.loadAsync(bytes);
  const main = zip.file('word/document.xml');
  if (!main) throw new Error('Not a Word document');
  const parts = [await main.async('string')];
  // Contact details often sit in the header; text boxes live in the main part already.
  for (const name of Object.keys(zip.files).filter((n) => /^word\/header\d*\.xml$/.test(n)).sort()) {
    parts.unshift(await zip.file(name).async('string'));
  }
  return parts.map(wordXmlToText).join('\n');
}

/**
 * Old binary .doc: no parser, just the readable text runs. Word 97+ keeps
 * text as either 8-bit or UTF-16 — try both and keep whichever reads better.
 */
export function legacyDocToText(bytes) {
  const runs8 = [];
  let cur = '';
  for (let i = 0; i < bytes.length; i++) {
    const c = bytes[i];
    if ((c >= 0x20 && c < 0x7f) || c === 0x0d || c === 0x0a || c === 0x09) cur += c === 0x0d ? '\n' : String.fromCharCode(c);
    else { if (cur.length >= 4) runs8.push(cur); cur = ''; }
  }
  if (cur.length >= 4) runs8.push(cur);

  const runs16 = [];
  cur = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    const c = bytes[i] | (bytes[i + 1] << 8);
    if ((c >= 0x20 && c < 0x7f) || (c >= 0xa0 && c < 0x2000) || c === 0x0d || c === 0x0a || c === 0x09) cur += c === 0x0d ? '\n' : String.fromCharCode(c);
    else { if (cur.length >= 4) runs16.push(cur); cur = ''; }
  }
  if (cur.length >= 4) runs16.push(cur);

  const wordy = (runs) => runs.filter((r) => /[a-z]{3,}/i.test(r) && (r.match(/[a-z ]/gi) || []).length / r.length > 0.7);
  const a = wordy(runs8).join('\n');
  const b = wordy(runs16).join('\n');
  return (b.length > a.length ? b : a);
}

/** Reads every page's text from a PDF, keeping line breaks where the PDF moves to a new line. */
export async function pdfToText(bytes, pdfjs) {
  const doc = await pdfjs.getDocument({ data: bytes, isEvalSupported: false, useSystemFonts: false, disableFontFace: true, verbosity: 0 }).promise;
  const pages = [];
  try {
    const last = Math.min(doc.numPages, 15);
    for (let p = 1; p <= last; p++) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      let out = '';
      let lastY = null;
      let lastRight = null;
      for (const item of content.items) {
        if (typeof item.str !== 'string') continue;
        const x = item.transform?.[4] ?? 0;
        const y = item.transform?.[5] ?? 0;
        if (lastY !== null && Math.abs(y - lastY) > 2) out += '\n';
        else if (lastRight !== null && x - lastRight > 1.5 && !out.endsWith(' ') && !item.str.startsWith(' ')) out += ' ';
        out += item.str;
        if (item.hasEOL) { out += '\n'; lastY = null; lastRight = null; continue; }
        lastY = y;
        lastRight = x + (item.width || 0);
      }
      pages.push(out);
      page.cleanup?.();
    }
  } finally {
    await doc.destroy?.();
  }
  return pages.join('\n\n');
}

/**
 * bytes → { text, kind, warning }. `warning` is set when the text is
 * probably incomplete (old .doc), so the report can say so.
 */
export async function extractResumeText(bytes, { getPdfjs } = {}) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const kind = sniffResumeType(u8);
  let text = '';
  let warning = '';
  if (kind === 'pdf') {
    if (!getPdfjs) throw new Error('PDF reader not available');
    // pdf.js transfers the buffer to its worker — give it a copy so the caller's bytes stay usable.
    text = await pdfToText(u8.slice(), await getPdfjs());
  } else if (kind === 'docx') {
    text = await docxToText(u8);
  } else if (kind === 'doc') {
    text = legacyDocToText(u8);
    warning = 'Old Word (.doc) file — some text may be missing. Ask for a PDF or .docx if the score looks wrong.';
  } else if (kind === 'txt') {
    text = new TextDecoder('utf-8', { fatal: false }).decode(u8);
  } else {
    throw new Error('Unsupported file — use PDF or Word');
  }
  return { text: text.slice(0, MAX_RESUME_TEXT), kind, warning };
}
