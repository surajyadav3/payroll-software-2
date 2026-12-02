// Browser wiring for resumeText.js: loads pdf.js (and its worker) only when
// the first PDF is read, so pages that never screen a resume don't pay for it.
import { extractResumeText } from './resumeText.js';

let pdfjsPromise = null;

function getPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = Promise.all([
      import('pdfjs-dist/legacy/build/pdf.mjs'),
      import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url'),
    ]).then(([pdfjs, worker]) => {
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      return pdfjs;
    }).catch((e) => { pdfjsPromise = null; throw e; });
  }
  return pdfjsPromise;
}

/** File | Blob | ArrayBuffer → { text, kind, warning } */
export async function readResume(fileOrBytes) {
  const bytes = fileOrBytes instanceof ArrayBuffer || ArrayBuffer.isView(fileOrBytes)
    ? fileOrBytes
    : await fileOrBytes.arrayBuffer();
  return extractResumeText(bytes, { getPdfjs });
}
