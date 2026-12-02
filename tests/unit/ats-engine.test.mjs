import { test } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import {
  analyzeResume, scoreResume, suggestCriteriaFromJob, normalizeCriteria, criteriaHash,
  matchTerm, parseExperienceRequirement, guessName, hasCriteria,
} from '../../src/lib/ats/atsEngine.js';
import { extractResumeText, sniffResumeType } from '../../src/lib/ats/resumeText.js';

// ATS resume screening (20261128_7): what the engine reads out of a resume and how it scores it.

const NOW = new Date('2026-11-28T10:00:00Z');

const ACCOUNTANT = `
RAHUL SHARMA
Jaipur, Rajasthan | +91 98290 12345 | rahul.sharma88@gmail.com

PROFILE SUMMARY
Accounts executive with 4+ years of experience in GST returns, TDS and bank reconciliation.

WORK EXPERIENCE
Senior Accountant – Shree Jewellers Pvt Ltd, Jaipur          Apr 2023 – Present
• Tally Prime voucher entry, GSTR-1 and GSTR-3B filing
• Bank reco, debtors follow-up, monthly MIS in Advanced Excel (VLOOKUP, pivot tables)

Accounts Assistant – Gupta Traders                              Jun 2021 – Mar 2023
• Purchase and sales entries in Tally ERP 9

EDUCATION
B.Com, University of Rajasthan                                  2017 – 2020
12th, RBSE                                                      2017

SKILLS
Tally, GST, TDS, MS Excel, Hindi, English
`;

const SALES = `
Curriculum Vitae
Name: priya meena
Mobile: 7023456789   Email: priya.meena@yahoo.in

Career Objective
To work in a reputed jewellery showroom.

Experience
Sales Executive, Kalyan Jewellers, Ajmer (Jan 2022 - Dec 2022)
Handling customers at the gold counter, explaining hallmark and purity.
Floor Sales, Tanishq, Ajmer (Aug 2023 – Sep 2024)

Qualification
12th from RBSE in 2019
Pursuing B.A. (final year)

Languages Known: Hindi, English, Marwari
`;

const FRESHER = `
AMIT KUMAR
amitk@gmail.com  9876543210
Objective: Fresher looking for a back office role.
Education
BCA, ABC College, 2023 - 2026
Skills: MS Office, typing 40 wpm
`;

test('reads contacts, name, experience, education and skills from an accountant resume', () => {
  const p = analyzeResume(ACCOUNTANT, { now: NOW });
  assert.equal(p.readable, true);
  assert.equal(p.name, 'Rahul Sharma');
  assert.deepEqual(p.contacts.emails, ['rahul.sharma88@gmail.com']);
  assert.deepEqual(p.contacts.phones, ['9829012345']);
  assert.equal(p.experience.stated, 4);
  assert.equal(p.experience.years, 4);
  assert.equal(p.experience.source, 'stated');
  // Jun 2021 – Mar 2023 (22 months) + Apr 2023 – Nov 2026 (44 months); the B.Com dates are not a job.
  assert.equal(p.experience.total_months, 66);
  assert.equal(p.experience.gaps.length, 0);
  assert.equal(p.education.level, 'Graduate');
  assert.ok(p.education.found.includes('B.Com'));
  for (const s of ['Tally', 'GST', 'TDS', 'Bank Reconciliation', 'MS Excel', 'MIS Reporting', 'Hindi']) {
    assert.ok(p.skills_found.includes(s), `expected ${s} in ${p.skills_found.join(', ')}`);
  }
});

test('synonyms count: "Tally Prime", "GSTR-3B", "Bank reco" and "VLOOKUP" satisfy Tally / GST / Bank Reconciliation / Excel', () => {
  const r = scoreResume(ACCOUNTANT, {
    must_have: ['Tally', 'GST', 'Bank Reconciliation', 'Excel'],
    nice_to_have: ['SAP', 'Payroll'],
    min_experience: 3, max_experience: 6, education: 'Graduate', locations: ['Jaipur'],
  }, { now: NOW });
  assert.deepEqual(r.must.map((m) => m.matched), [true, true, true, true]);
  assert.deepEqual(r.nice.map((m) => m.matched), [false, false]);
  assert.match(r.must[0].evidence, /Tally/);
  // 45 + 0 + 25 + 10 + 5 of 100
  assert.equal(r.score, 85);
  assert.equal(r.verdict, 'strong');
  assert.equal(r.knockouts.length, 0);
});

test('work dates are used when no total is stated, with gaps and the half-finished degree flagged', () => {
  const p = analyzeResume(SALES, { now: NOW });
  assert.equal(p.name, 'Priya Meena');
  assert.deepEqual(p.contacts.phones, ['7023456789']);
  assert.equal(p.experience.source, 'dates');
  assert.equal(p.experience.total_months, 12 + 14);
  assert.equal(p.experience.years, 2.2);
  assert.equal(p.experience.gaps.length, 1);
  assert.equal(p.experience.gaps[0].months, 7);
  assert.ok(p.experience.months_since_last_job >= 6);
  assert.equal(p.education.level, 'Graduate');
  assert.equal(p.education.pursuing, true);
  assert.ok(p.flags.some((f) => /Gap of 7 months/.test(f)));
  assert.ok(p.flags.some((f) => /pursued/.test(f)));
  assert.ok(p.skills_found.includes('Gold Knowledge'));
  assert.ok(p.skills_found.includes('Marwari / Rajasthani'));
});

test('a typed phrase matches loosely when the words are close together in another order', () => {
  const text = SALES;
  const m = matchTerm(text, text.toLowerCase(), 'customer handling');
  assert.equal(m.matched, true); // library synonym "handling customers"
  const loose = matchTerm(text, text.toLowerCase(), 'gold counter sales experience');
  assert.equal(loose.matched, true);
  assert.equal(loose.partial, true);
  const miss = matchTerm(text, text.toLowerCase(), 'diamond grading');
  assert.equal(miss.matched, false);
});

test('either-or terms and short exact terms', () => {
  const t = 'Worked on Busy software and C programming. Got a C grade? No.';
  const lower = t.toLowerCase();
  assert.equal(matchTerm(t, lower, 'Tally | Busy').matched, true);
  assert.equal(matchTerm(t, lower, 'Tally / Busy Accounting').matched, true);
  assert.equal(matchTerm(t, lower, 'SAP or Oracle').matched, false);
  assert.equal(matchTerm('I like excellence', 'i like excellence', 'Excel').matched, false);
  assert.equal(matchTerm('Skills: ms-excel', 'skills: ms-excel', 'MS Excel').matched, true);
  assert.equal(matchTerm('Skills: JavaScript', 'skills: javascript', 'Java').matched, false);
});

test('knock-out rules turn a high score into "Not a match" with the reason', () => {
  const r = scoreResume(FRESHER, {
    must_have: ['MS Office', 'Typing'], min_experience: 2, education: 'Graduate',
    knockouts: { experience: true },
  }, { now: NOW });
  assert.equal(r.parsed.experience.years, 0);
  assert.equal(r.parsed.experience.source, 'fresher');
  assert.equal(r.parsed.education.level, 'Graduate');
  assert.equal(r.verdict, 'knocked_out');
  assert.match(r.knockouts[0], /0 yrs experience, 2 yrs required/);
  // Must-haves 45 (full) + experience 25 (0) + education 10 (full) = 55/80
  assert.equal(r.score, 69);
});

test('missing must-have knock-out names the skill', () => {
  const r = scoreResume(ACCOUNTANT, { must_have: ['Tally', 'SAP'], knockouts: { must_have: true } }, { now: NOW });
  assert.equal(r.verdict, 'knocked_out');
  assert.deepEqual(r.knockouts, ['Missing must-have: SAP']);
  assert.equal(r.score, 50);
});

test('unreadable (scanned) resumes and jobs without criteria get their own verdict, not a 0', () => {
  assert.equal(scoreResume('   \n  ', { must_have: ['Tally'] }).verdict, 'unreadable');
  assert.equal(scoreResume('   \n  ', { must_have: ['Tally'] }).score, null);
  const none = scoreResume(ACCOUNTANT, {});
  assert.equal(none.verdict, 'no_criteria');
  assert.equal(hasCriteria({}), false);
  assert.equal(hasCriteria({ education: 'Graduate' }), true);
});

test('over-qualified candidates lose a little, under-qualified lose in proportion', () => {
  const crit = { min_experience: 1, max_experience: 2 };
  const over = scoreResume(ACCOUNTANT, crit, { now: NOW }); // 4 yrs
  assert.ok(over.score >= 60 && over.score < 100, String(over.score));
  const under = scoreResume(SALES, { min_experience: 4 }, { now: NOW }); // 2.2 yrs
  assert.equal(under.score, 55);
});

test('stated experience in words, with a colon, or in months', () => {
  const y = (t) => analyzeResume(`${t}\nWorked at ABC Pvt Ltd as accountant handling Tally and GST for clients across Jaipur and Ajmer.`, { now: NOW }).experience.stated;
  assert.equal(y('I have two years of experience in sales.'), 2);
  assert.equal(y('Total Experience : 6.5'), 6.5);
  assert.equal(y('Experience: 3 yrs 6 months in accounts'), 3.5);
  assert.equal(y('8 months of experience as an intern'), 0.7);
  assert.equal(y('Age: 25 years. Looking for a job.'), null);
});

test('open-ended ranges ("since 2022", "2019 onwards") run to today', () => {
  const p = analyzeResume('Experience\nStore Manager at Raniwala Jewellers since Mar 2022\nHandling a team of 12, daily sales, stock audits and customer complaints.', { now: NOW });
  assert.equal(p.experience.total_months, 57);
  assert.equal(p.experience.jobs[0].to, 'Present');
});

test('names: letter-spaced headings, all caps, and "Name:" lines', () => {
  assert.equal(guessName('R A H U L\nAccountant'), 'Rahul');
  assert.equal(guessName('RESUME\nSUNITA DEVI\nJaipur'), 'Sunita Devi');
  assert.equal(guessName('Resume\nName : mohan lal saini\nAddress: Jaipur'), 'Mohan Lal Saini');
});

test('criteria suggested from a job posting', () => {
  const c = suggestCriteriaFromJob({
    title: 'Accountant',
    location: 'Jaipur / Remote',
    experience_required: '2-4 years',
    description: 'Handle day-to-day accounts. Knowledge of SAP is a plus.',
    responsibilities: 'Bank reconciliation, vendor payments',
    requirements: 'B.Com or M.Com. Must know Tally and GST, good Excel.',
  });
  assert.deepEqual(c.must_have.sort(), ['GST', 'MS Excel', 'Tally']);
  assert.ok(c.nice_to_have.includes('SAP'));
  assert.ok(c.nice_to_have.includes('Bank Reconciliation'));
  assert.equal(c.min_experience, 2);
  assert.equal(c.max_experience, 4);
  assert.equal(c.education, 'Graduate');
  assert.deepEqual(c.locations, ['Jaipur']);
});

test('experience requirement wording', () => {
  assert.deepEqual(parseExperienceRequirement('3+ yrs'), { min: 3, max: null });
  assert.deepEqual(parseExperienceRequirement('Minimum 5 years'), { min: 5, max: null });
  assert.deepEqual(parseExperienceRequirement('Fresher'), { min: 0, max: null });
  assert.deepEqual(parseExperienceRequirement('1 to 3 years'), { min: 1, max: 3 });
  assert.deepEqual(parseExperienceRequirement('3 Months'), { min: 0.3, max: null });
  assert.deepEqual(parseExperienceRequirement('6+ months'), { min: 0.5, max: null });
  assert.deepEqual(parseExperienceRequirement(''), { min: null, max: null });
});

test('criteria are cleaned and fingerprinted', () => {
  const c = normalizeCriteria({ must_have: [' Tally ', 'tally', ''], min_experience: '5', max_experience: '2', education: 'Nope', shortlist_score: 0 });
  assert.deepEqual(c.must_have, ['Tally']);
  assert.equal(c.min_experience, 2);
  assert.equal(c.max_experience, 5);
  assert.equal(c.education, 'Any');
  assert.equal(c.shortlist_score, 1);
  assert.equal(criteriaHash({ must_have: ['Tally'] }), criteriaHash({ must_have: ['Tally', 'tally'] }));
  assert.notEqual(criteriaHash({ must_have: ['Tally'] }), criteriaHash({ must_have: ['GST'] }));
});

// ── File reading ────────────────────────────────────────────────────────

test('reads a .docx including its header', async () => {
  const zip = new JSZip();
  const p = (t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
  zip.file('[Content_Types].xml', '<Types/>');
  zip.file('word/header1.xml', `<w:hdr>${p('neha.jain@gmail.com | 9414012345')}</w:hdr>`);
  zip.file('word/document.xml', `<w:document><w:body>${p('NEHA JAIN')}${p('Experience')}${p('HR Executive at Alpha Pvt Ltd, Jan 2020 - Dec 2024')}${p('Payroll &amp; PF/ESIC compliance')}</w:body></w:document>`);
  const bytes = await zip.generateAsync({ type: 'uint8array' });
  assert.equal(sniffResumeType(bytes), 'docx');
  const { text, kind } = await extractResumeText(bytes);
  assert.equal(kind, 'docx');
  const a = analyzeResume(text, { now: NOW });
  assert.equal(a.name, 'Neha Jain');
  assert.deepEqual(a.contacts.emails, ['neha.jain@gmail.com']);
  assert.equal(a.experience.total_months, 60);
  assert.ok(a.skills_found.includes('Payroll'));
  assert.ok(a.skills_found.includes('PF / ESIC Compliance'));
});

/** A minimal one-page PDF with the given lines of text (uncompressed, Helvetica). */
function makePdf(lines) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const stream = `BT /F1 11 Tf 50 780 Td 14 TL ${lines.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`;
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = [];
  objs.forEach((o, i) => { offsets.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return new TextEncoder().encode(out);
}

test('reads a PDF line by line', async () => {
  const bytes = makePdf(['VIKAS SAINI', 'vikas.saini@gmail.com  9928012345', 'Experience', 'Machine Operator at Beta Industries, 03/2019 - 06/2025', 'CNC, quality check, 5S', 'ITI Fitter']);
  assert.equal(sniffResumeType(bytes), 'pdf');
  const getPdfjs = async () => import('pdfjs-dist/legacy/build/pdf.mjs');
  const { text, kind } = await extractResumeText(bytes, { getPdfjs });
  assert.equal(kind, 'pdf');
  const a = analyzeResume(text, { now: NOW });
  assert.equal(a.name, 'Vikas Saini');
  assert.equal(a.experience.total_months, 76);
  assert.equal(a.education.level, 'Diploma / ITI');
  assert.ok(a.skills_found.includes('Machine Operation'));
  assert.ok(a.skills_found.includes('5S / Lean'));
});

test('unknown binary files are refused', async () => {
  await assert.rejects(() => extractResumeText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0])), /Unsupported/);
});
