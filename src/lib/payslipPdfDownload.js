// "Download payslip" on My Payslips: the slip's printable page rendered to
// a one-page A4 PDF and saved straight to the browser's downloads (21 Nov
// 2026 — employees asked for a download, not only Print). Raniwala slips
// use raniwalaPayslipHtml (the same page as Print); other companies get the
// plain slip below. The mobile app makes the same PDF (D:\crewcore
// lib/payslipPdf.ts).
import { fmt } from '@/lib/helpers';

const esc = (v) => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Any other company's slip: details, earnings, deductions and net pay. */
export function standardPayslipHtml({ slip, breakdown, companyName, monthText }) {
  const earnings = breakdown?.earnings || [];
  const deductions = [...(breakdown?.deductions || [])];
  if (Number(slip.advance_deduction) > 0) deductions.push({ name: 'Advance/Loan Recovery', amount: slip.advance_deduction });
  const totalDeductions = (Number(slip.total_deductions) || 0) + (Number(slip.advance_deduction) || 0);
  const rows = (list) => list.map((l) => `<tr><td>${esc(l.name)}</td><td class="r">${esc(fmt(l.amount))}</td></tr>`).join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Payslip · ${esc(slip.emp_name)} · ${esc(monthText)}</title>
    <style>
      html,body{margin:0;padding:0;background:#fff}
      .slip{width:718px;padding:24px 26px;box-sizing:border-box;border:1px solid #000;color:#000;font:12px/1.45 Arial,Helvetica,sans-serif}
      h1{margin:0;text-align:center;font-size:17px}h2{margin:8px 0 14px;text-align:center;font-size:14px}
      .kv{display:grid;grid-template-columns:1fr 1fr;gap:4px 18px;border:1px solid #000;padding:8px 10px;margin-bottom:12px}
      .kv span{color:#444}
      .cols{display:flex;border:1px solid #000;margin-bottom:12px}.cols>div{flex:1}.cols>div+div{border-left:1px solid #000}
      table{width:100%;border-collapse:collapse}th,td{padding:5px 10px;text-align:left}th{background:#f2f2f2;border-bottom:1px solid #000}
      .r{text-align:right}tr.t td{border-top:1px solid #000;font-weight:700}
      .net{border:1px solid #000;background:#f2f2f2;padding:9px;text-align:center;font-size:14px}.net b{font-size:16px}
      .foot{margin-top:14px;text-align:center;color:#444;font-size:11px}
    </style></head><body><div class="slip">
      <h1>${esc(companyName || 'Company')}</h1><h2>Payslip for the month of ${esc(monthText)}</h2>
      <div class="kv">
        <div><span>Name:</span> <b>${esc(slip.emp_name || '—')}</b></div>
        <div><span>Department:</span> <b>${esc(slip.department || '—')}</b></div>
        <div><span>Designation:</span> <b>${esc(slip.designation || '—')}</b></div>
        <div><span>Days Worked:</span> <b>${esc(slip.work_days ?? '—')} of ${esc(slip.total_work_days ?? '—')}</b></div>
      </div>
      <div class="cols">
        <div><table><tr><th>Earnings</th><th class="r">Amount</th></tr>${rows(earnings)}
          <tr class="t"><td>Total Earnings</td><td class="r">${esc(fmt(slip.gross_earnings))}</td></tr></table></div>
        <div><table><tr><th>Deductions</th><th class="r">Amount</th></tr>${rows(deductions)}
          <tr class="t"><td>Total Deductions</td><td class="r">${esc(fmt(totalDeductions))}</td></tr></table></div>
      </div>
      <div class="net">Net Pay <b>${esc(fmt(slip.net_pay))}</b></div>
      <div class="foot">This is a computer-generated payslip and does not need a signature.</div>
    </div></body></html>`;
}

const safeName = (name) => String(name || 'Payslip').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_');

/**
 * Renders a printable payslip page (a full HTML document) off screen and
 * saves it as `<fileName>.pdf`, fitted to one A4 page.
 */
export async function downloadPayslipPdf(html, fileName) {
  const [{ default: html2canvas }, { jsPDF }] = await Promise.all([import('html2canvas'), import('jspdf')]);
  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText = 'position:fixed;left:-12000px;top:0;width:760px;height:1100px;border:0;visibility:hidden';
  document.body.appendChild(iframe);
  try {
    await new Promise((resolve) => {
      iframe.onload = resolve;
      const doc = iframe.contentDocument;
      doc.open(); doc.write(html); doc.close();
      if (doc.readyState === 'complete') resolve();
    });
    const doc = iframe.contentDocument;
    await Promise.all([...doc.images].map((img) => (img.complete ? null
      : new Promise((r) => { img.onload = r; img.onerror = r; }))));
    if (doc.fonts?.ready) await doc.fonts.ready;
    // The print page shrinks itself with CSS zoom to fit A4 when printed;
    // html2canvas does not draw zoom, so render at full size and fit below.
    const wrap = doc.querySelector('.rw-wrap');
    if (wrap) wrap.style.zoom = '1';
    const target = doc.querySelector('.rw-wrap') || doc.querySelector('.slip') || doc.body;
    const canvas = await html2canvas(target, {
      scale: 2, backgroundColor: '#ffffff', useCORS: true, logging: false,
      windowWidth: target.scrollWidth, windowHeight: target.scrollHeight,
    });
    const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation: 'portrait' });
    const margin = 10;
    const maxW = 210 - margin * 2;
    const maxH = 297 - margin * 2;
    const ratio = Math.min(maxW / canvas.width, maxH / canvas.height);
    const w = canvas.width * ratio;
    const h = canvas.height * ratio;
    pdf.addImage(canvas.toDataURL('image/jpeg', 0.95), 'JPEG', (210 - w) / 2, margin, w, h);
    pdf.save(`${safeName(fileName)}.pdf`);
  } finally {
    iframe.remove();
  }
}
