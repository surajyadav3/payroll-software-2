// CrewCore ATS — resume screening engine.
//
// Pure functions, no network and no AI: the same resume and the same
// criteria always give the same score, and every point of the score can be
// explained back to HR ("Tally found: 'Tally ERP 9, GST returns…'").
//
//   analyzeResume(text)            → what the resume says (contacts, years of
//                                    experience, education, skills, gaps)
//   scoreResume(text, criteria)    → 0–100 score + verdict + breakdown for
//                                    one job's screening criteria
//   suggestCriteriaFromJob(job)    → starting criteria read from the job
//                                    posting's description / requirements
//
// Bump ATS_ENGINE_VERSION whenever a change here would move scores, so
// saved screenings are re-scored the next time HR opens the job.

import { SKILL_LIBRARY } from './skillLibrary.js';

export const ATS_ENGINE_VERSION = 1;

export const EDUCATION_LEVELS = ['Any', '10th', '12th', 'Diploma / ITI', 'Graduate', 'Post Graduate', 'Doctorate'];
const EDU_RANK = Object.fromEntries(EDUCATION_LEVELS.map((l, i) => [l, i]));

export const DEFAULT_WEIGHTS = { must: 45, nice: 15, experience: 25, education: 10, location: 5 };
export const WEIGHT_LABELS = {
  must: 'Must-have skills',
  nice: 'Good-to-have skills',
  experience: 'Experience',
  education: 'Education',
  location: 'Location',
};

export const DEFAULT_CRITERIA = Object.freeze({
  must_have: [],
  nice_to_have: [],
  min_experience: null,
  max_experience: null,
  education: 'Any',
  locations: [],
  knockouts: { must_have: false, experience: false, education: false },
  shortlist_score: 70,
  weights: DEFAULT_WEIGHTS,
});

export const VERDICTS = {
  strong: { label: 'Strong match', badge: 'badge-success', hint: 'Recommended for shortlist' },
  possible: { label: 'Possible match', badge: 'badge-info', hint: 'Worth a closer look' },
  weak: { label: 'Weak match', badge: 'badge-warning', hint: 'Misses much of what the job needs' },
  knocked_out: { label: 'Not a match', badge: 'badge-danger', hint: 'Fails a must-pass rule' },
  unreadable: { label: "Can't read", badge: 'badge-secondary', hint: 'Scanned or empty file — check it by hand' },
  no_criteria: { label: 'No criteria', badge: 'badge-secondary', hint: 'Set the screening criteria for this job first' },
};
export const VERDICT_ORDER = ['strong', 'possible', 'weak', 'knocked_out', 'unreadable', 'no_criteria'];

const num = (v) => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
};
const uniqTerms = (arr) => {
  const seen = new Set();
  const out = [];
  for (const t of Array.isArray(arr) ? arr : []) {
    const s = String(t ?? '').trim().slice(0, 80);
    const k = s.toLowerCase();
    if (s && !seen.has(k)) { seen.add(k); out.push(s); }
  }
  return out.slice(0, 40);
};

/** Fills in defaults and drops anything malformed, so saved JSON from any version is safe to score with. */
export function normalizeCriteria(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const weights = { ...DEFAULT_WEIGHTS };
  for (const k of Object.keys(DEFAULT_WEIGHTS)) {
    const w = num(c.weights?.[k]);
    if (w !== null) weights[k] = Math.min(100, w);
  }
  let min = num(c.min_experience);
  let max = num(c.max_experience);
  if (min !== null && max !== null && max < min) [min, max] = [max, min];
  const shortlist = num(c.shortlist_score);
  return {
    must_have: uniqTerms(c.must_have),
    nice_to_have: uniqTerms(c.nice_to_have),
    min_experience: min,
    max_experience: max,
    education: EDU_RANK[c.education] !== undefined ? c.education : 'Any',
    locations: uniqTerms(c.locations),
    knockouts: {
      must_have: !!c.knockouts?.must_have,
      experience: !!c.knockouts?.experience,
      education: !!c.knockouts?.education,
    },
    shortlist_score: shortlist === null ? 70 : Math.min(100, Math.max(1, Math.round(shortlist))),
    weights,
  };
}

/** True when the criteria ask for anything at all (otherwise every score would be meaningless). */
export function hasCriteria(criteria) {
  const c = normalizeCriteria(criteria);
  return c.must_have.length > 0 || c.nice_to_have.length > 0 || c.min_experience !== null
    || c.max_experience !== null || c.education !== 'Any' || c.locations.length > 0;
}

/** Short stable fingerprint of the criteria, saved with each screening to spot stale scores. */
export function criteriaHash(criteria) {
  const s = JSON.stringify(normalizeCriteria(criteria));
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return `${ATS_ENGINE_VERSION}-${(h >>> 0).toString(36)}`;
}

// ── Text clean-up ───────────────────────────────────────────────────────

/** Normalises what a PDF/Word extractor hands back: dashes, quotes, odd spaces, blank runs. */
export function cleanText(raw) {
  return String(raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u00a0\u2000-\u200b\u202f\u205f\u3000\ufeff]/g, ' ')
    .replace(/[\u2010-\u2015\u2212\ufe58\ufe63\uff0d]/g, '-')
    .replace(/[\u2018\u2019\u201a\u2032`]/g, "'")
    .replace(/[\u201c\u201d\u201e\u2033]/g, '"')
    .replace(/[\u2022\u25aa\u25cf\u25e6\u25a0\u25a1\u25ba\u27a2\u2713\u2714\u2756\uf0b7\uf0a7\uf0d8\uf076]/g, '\u2022')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const normKey = (s) => String(s).toLowerCase().replace(/[^a-z0-9+#]+/g, '');

function aliasSource(alias) {
  return alias.trim().toLowerCase().split(/\s+/).map(escapeRe).join('[\\s\\-_.]*');
}

// ── Skill terms ─────────────────────────────────────────────────────────

const LIB_INDEX = (() => {
  const m = new Map();
  for (const s of SKILL_LIBRARY) {
    m.set(normKey(s.name), s);
    for (const a of s.aliases) if (!m.has(normKey(a))) m.set(normKey(a), s);
  }
  return m;
})();

/** The library entry a typed term refers to ("ms-excel" → MS Excel), if any. */
export function findLibrarySkill(term) {
  return LIB_INDEX.get(normKey(term)) || null;
}

const termCache = new Map();

const STOP_WORDS = new Set(['and', 'the', 'for', 'with', 'from', 'into', 'knowledge', 'experience', 'skills', 'skill', 'good', 'basic', 'strong', 'working', 'ability', 'years', 'year']);
// "customers" → "custom", "handling" → "handl": a loose prefix so word order and endings don't matter.
const stemSource = (w) => escapeRe(w.length > 5 ? w.slice(0, Math.max(4, w.length - 3)) : w);
const LOOSE_WINDOW = 160;

/** All words of a typed phrase within a short stretch of text ("handling customers" for "customer handling"). */
function looseMatch(lower, regexes) {
  const [first, ...others] = regexes;
  first.lastIndex = 0;
  let m;
  while ((m = first.exec(lower)) !== null) {
    const win = lower.slice(Math.max(0, m.index - LOOSE_WINDOW), m.index + LOOSE_WINDOW);
    if (others.every((re) => { re.lastIndex = 0; return re.test(win); })) return m.index;
  }
  return -1;
}

/**
 * Turns what HR typed into a matcher. "Tally | Busy" (or "Tally / Busy",
 * "Tally or Busy") is satisfied by either; each side expands to its
 * library synonyms. Terms of one or two letters that aren't in the library
 * (e.g. "C") only match when written in the same case, so ordinary words
 * don't count.
 */
export function resolveTerm(term) {
  const label = String(term ?? '').trim();
  if (termCache.has(label)) return termCache.get(label);
  // A library name like "PF / ESIC Compliance" is one skill, not an either-or.
  const alts = findLibrarySkill(label) ? [label] : label.split(/\s*\|\s*|\s+\/\s+|\s+or\s+/i).map((s) => s.trim()).filter(Boolean);
  const aliases = new Set();
  const exact = [];
  const library = [];
  const loose = [];
  for (const alt of alts) {
    const lib = findLibrarySkill(alt);
    if (lib) {
      library.push(lib.name);
      lib.aliases.forEach((a) => aliases.add(a.toLowerCase()));
      aliases.add(lib.name.toLowerCase());
    } else if (alt.replace(/[^A-Za-z0-9]/g, '').length <= 2) {
      exact.push(alt);
    } else {
      aliases.add(alt.toLowerCase());
      const words = alt.toLowerCase().split(/[^a-z0-9+#]+/).filter((wd) => wd.length >= 3 && !STOP_WORDS.has(wd));
      if (words.length >= 2 && words.length <= 5) loose.push(words.map(stemSource));
    }
  }
  // Longest first so "advanced excel" wins over "excel" for the evidence snippet.
  const sorted = [...aliases].sort((a, b) => b.length - a.length);
  const resolved = {
    label,
    library,
    re: sorted.length ? new RegExp(`(?<![a-z0-9])(?:${sorted.map(aliasSource).join('|')})(?![a-z0-9])`, 'g') : null,
    exactRe: exact.length ? new RegExp(`(?<![A-Za-z0-9])(?:${exact.map(escapeRe).join('|')})(?![A-Za-z0-9])`, 'g') : null,
    loose: loose.map((stems) => stems.map((s) => new RegExp(`(?<![a-z0-9])${s}`, 'g'))),
  };
  termCache.set(label, resolved);
  return resolved;
}

function snippetAt(text, index, length) {
  const from = Math.max(0, index - 45);
  const to = Math.min(text.length, index + length + 45);
  return `${from > 0 ? '…' : ''}${text.slice(from, to).replace(/\s+/g, ' ').trim()}${to < text.length ? '…' : ''}`;
}

/** Does the resume mention this term? With hit count and the first place it appears. */
export function matchTerm(text, lower, term) {
  const t = resolveTerm(term);
  let hits = 0;
  let first = null;
  const scan = (re, src) => {
    if (!re) return;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(src)) !== null) {
      hits++;
      if (!first || m.index < first.index) first = { index: m.index, length: m[0].length };
      if (m[0].length === 0) re.lastIndex++;
    }
  };
  scan(t.re, lower);
  scan(t.exactRe, text);
  let partial = false;
  if (!hits) {
    for (const group of t.loose) {
      const at = looseMatch(lower, group);
      if (at >= 0) { hits = 1; partial = true; first = { index: at, length: 10 }; break; }
    }
  }
  const sameLength = text.length === lower.length;
  return {
    label: t.label,
    matched: hits > 0,
    partial,
    hits,
    evidence: first ? snippetAt(sameLength ? text : lower, first.index, first.length) : '',
  };
}

/** Every library skill the text mentions — the "other skills" list in a report. */
export function findLibrarySkills(lower) {
  const found = [];
  for (const s of SKILL_LIBRARY) {
    const t = resolveTerm(s.name);
    t.re.lastIndex = 0;
    if (t.re.test(lower)) found.push(s.name);
  }
  return found;
}

// ── Sections ────────────────────────────────────────────────────────────

const HEADINGS = [
  ['education', /^(education(al)?( qualifications?| details| background| profile)?|academic( qualifications?| details| profile| background| record)?|qualifications?|scholastic( profile| record)?)$/],
  ['experience', /^((work|professional|job|industry|relevant|employment) (experience|history|details|profile)|experience( details| summary)?|employment|career (history|profile)|internships?|organisational experience|organizational experience)$/],
  ['skills', /^((key|technical|core|it|computer|software|professional|soft) skills|skills( set| summary)?|skill set|core competencies|competencies|computer (knowledge|proficiency)|areas of expertise|expertise|technical (knowledge|proficiency))$/],
  ['projects', /^((academic|key|major|minor|personal) projects?|projects?( undertaken| details)?)$/],
  ['certifications', /^(certifications?|certificates?|trainings?|training (and|&) certifications?|courses?( attended)?|workshops?)$/],
  ['personal', /^(personal (details|information|profile|data)|declaration|hobbies|interests|languages( known)?|strengths|references|achievements|awards|extra.?curricular.*|(career )?objective|(profile |professional )?summary|profile|about me)$/],
];

function headingOf(line) {
  const s = line.toLowerCase().replace(/^[•\-*#>\s]+/, '').replace(/[:\-–\s]+$/, '').trim();
  if (!s || s.length > 42) return null;
  for (const [key, re] of HEADINGS) if (re.test(s)) return key;
  return null;
}

/** Splits the text into labelled sections by their headings; text before the first heading is 'top'. */
export function splitSections(text) {
  const out = [];
  let current = { key: 'top', start: 0 };
  let pos = 0;
  for (const line of text.split('\n')) {
    const key = headingOf(line);
    if (key) {
      out.push({ ...current, end: pos });
      current = { key, start: pos };
    }
    pos += line.length + 1;
  }
  out.push({ ...current, end: text.length });
  return out.filter((s) => s.end > s.start);
}

const sectionAt = (sections, index) => (sections.find((s) => index >= s.start && index < s.end) || { key: 'top' }).key;

// ── Experience ──────────────────────────────────────────────────────────

const MON = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const DATE_SRC = `(?:${MON}\\.?[\\s,'\\-]*(?:(?:19|20)\\d{2}|\\d{2})|\\d{1,2}[/.\\-]\\d{1,2}[/.\\-](?:19|20)\\d{2}|\\d{1,2}[/.\\-](?:19|20)\\d{2}|(?:19|20)\\d{2})`;
const PRESENT_SRC = '(?:present|current(?:ly)?|till date|till now|to date|now|today|ongoing|continuing|running|working)';
const RANGE_RE = new RegExp(`(?<![a-z0-9/.])(${DATE_SRC})\\s*(?:-|to|till|until|upto|up to)\\s*(${DATE_SRC}|${PRESENT_SRC})(?![a-z0-9])`, 'g');
const SINCE_RE = new RegExp(`(?<![a-z])(?:since|from)\\s+(${DATE_SRC})(?![a-z0-9])(?!\\s*(?:-|to|till|until|upto|up to)\\s*[a-z0-9])`, 'g');
const ONWARDS_RE = new RegExp(`(?<![a-z0-9/.])(${DATE_SRC})\\s*(?:-\\s*)?(?:onwards|on wards|onward)(?![a-z])`, 'g');
const MONTH_NUM = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

const EDU_LINE_RE = /\b(b\.?\s?com|m\.?\s?com|b\.?\s?sc|m\.?\s?sc|b\.?\s?tech|m\.?\s?tech|bca|mca|bba|mba|pgdm|b\.?a\.|m\.?a\.|b\.?e\.|10th|12th|x th|xii|hsc|ssc|cbse|rbse|icse|matric\w*|secondary|school|college|university|vidyalaya|degree|graduat\w*|diploma|polytechnic|iti|bachelor\w*|master\w*|board|cgpa|percentage|semester)\b/;
const JOB_LINE_RE = /\b(pvt|private|ltd|limited|llp|inc|company|co\.|corporation|industries|enterprises|jewell?ers?|technologies|solutions|services|worked|working|employed|executive|manager|assistant|officer|associate|engineer|developer|intern(ship)?|trainee|analyst|consultant|supervisor|operator|accountant|clerk|salesman|incharge|in-charge|head)\b/;

function parseDateToken(tok, isEnd, now) {
  const s = tok.toLowerCase().trim();
  if (new RegExp(`^${PRESENT_SRC}$`).test(s)) return { y: now.y, m: now.m, present: true };
  const mon = s.match(/^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)/);
  if (mon) {
    const yy = s.match(/(\d{2,4})$/);
    if (!yy) return null;
    let y = Number(yy[1]);
    if (yy[1].length === 2) y = y <= (now.y % 100) + 1 ? 2000 + y : 1900 + y;
    return { y, m: MONTH_NUM[mon[1]], monthKnown: true };
  }
  let m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
  if (m) return Number(m[2]) >= 1 && Number(m[2]) <= 12 ? { y: Number(m[3]), m: Number(m[2]), monthKnown: true } : null;
  m = s.match(/^(\d{1,2})[/.-](\d{4})$/);
  if (m) return Number(m[1]) >= 1 && Number(m[1]) <= 12 ? { y: Number(m[2]), m: Number(m[1]), monthKnown: true } : null;
  m = s.match(/^(\d{4})$/);
  if (m) return { y: Number(m[1]), m: 1, monthKnown: false, isEnd };
  return null;
}

const monthIdx = (d) => d.y * 12 + (d.m - 1);
const idxLabel = (i) => `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][((i % 12) + 12) % 12]} ${Math.floor(i / 12)}`;
const round1 = (n) => Math.round(n * 10) / 10;

const SKIP_RANGE_SECTIONS = new Set(['education', 'projects', 'certifications']);

/** Work-history date ranges → merged periods, total months, gaps and short stints. */
export function extractWorkHistory(text, lower, sections, now) {
  const jobs = [];
  const found = [];
  let m;
  RANGE_RE.lastIndex = 0;
  while ((m = RANGE_RE.exec(lower)) !== null) found.push({ index: m.index, length: m[0].length, from: m[1], to: m[2] });
  // Open-ended: "since Mar 2021", "2019 onwards".
  for (const re of [SINCE_RE, ONWARDS_RE]) {
    re.lastIndex = 0;
    while ((m = re.exec(lower)) !== null) {
      const at = m.index;
      if (!found.some((f) => at >= f.index && at < f.index + f.length)) found.push({ index: at, length: m[0].length, from: m[1], to: 'present' });
    }
  }

  for (const f of found) {
    if (SKIP_RANGE_SECTIONS.has(sectionAt(sections, f.index))) continue;
    const lineStart = lower.lastIndexOf('\n', f.index) + 1;
    const lineEndRaw = lower.indexOf('\n', f.index + f.length);
    const line = lower.slice(lineStart, lineEndRaw === -1 ? lower.length : lineEndRaw);
    // A range on a degree/school line is a course, not a job.
    if (EDU_LINE_RE.test(line) && !JOB_LINE_RE.test(line)) continue;

    const start = parseDateToken(f.from, false, now);
    const end = parseDateToken(f.to, true, now);
    if (!start || !end) continue;
    let s = monthIdx(start);
    let e = monthIdx(end);
    if (start.monthKnown && end.monthKnown) e += 1; // "Jan 2020 - Mar 2020" is three months
    else if (!end.present && !end.monthKnown && start.y === end.y) e = s + 6;
    if (end.present) e = monthIdx(now) + 1;
    if (start.y < 1970 || s > monthIdx(now) + 1 || e <= s || e - s > 45 * 12) continue;
    e = Math.min(e, monthIdx(now) + 1);
    jobs.push({ start: s, end: e, months: e - s, present: !!end.present, text: snippetAt(text.length === lower.length ? text : lower, f.index, f.length) });
  }

  const sorted = [...jobs].sort((a, b) => a.start - b.start);
  const merged = [];
  for (const j of sorted) {
    const last = merged[merged.length - 1];
    if (last && j.start <= last.end) last.end = Math.max(last.end, j.end);
    else merged.push({ start: j.start, end: j.end });
  }
  const totalMonths = merged.reduce((t, p) => t + (p.end - p.start), 0);
  const gaps = [];
  for (let i = 1; i < merged.length; i++) {
    const g = merged[i].start - merged[i - 1].end;
    if (g >= 6) gaps.push({ from: idxLabel(merged[i - 1].end), to: idxLabel(merged[i].start - 1), months: g });
  }
  const lastEnd = merged.length ? merged[merged.length - 1].end : null;
  const sinceLast = lastEnd === null ? null : monthIdx(now) + 1 - lastEnd;
  return {
    jobs: jobs.map((j) => ({ from: idxLabel(j.start), to: j.present ? 'Present' : idxLabel(j.end - 1), months: j.months, text: j.text })),
    total_months: totalMonths,
    gaps,
    short_stints: jobs.filter((j) => !j.present && j.months < 12).length,
    months_since_last_job: sinceLast !== null && sinceLast >= 6 ? sinceLast : null,
  };
}

const STATED_RE = /(?<![\d.])(\d{1,2}(?:\.\d{1,2})?)\s*\+?\s*(?:years?|yrs?)\.?(?:\s*(?:and|&|,)?\s*(\d{1,2})\s*(?:months?|mos?|mnths?))?(?![a-z])/g;
const MONTHS_ONLY_RE = /(?<![\d.])(\d{1,2})\s*(?:months?|mnths?)\s+(?:of\s+)?(?:work(?:ing)?\s+|job\s+|industry\s+|professional\s+)?(?:experience|exp\b)/g;
// "Total Experience : 4", "Experience (in years) - 6.5"
const EXP_COLON_RE = /(?:total\s+|overall\s+|work\s+|relevant\s+)?(?:experience|exp\.?)\s*(?:\((?:in\s+)?(?:years?|yrs?)\)|in\s+(?:years?|yrs?))?\s*[:\-–]\s*(\d{1,2}(?:\.\d{1,2})?)(?!\d)(?!\s*(?:years?|yrs?|months?|mnths?|\/|-|to\s*\d))/g;
const WORD_NUMBERS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, fifteen: 15, twenty: 20 };
const WORD_NUM_RE = new RegExp(`\\b(${Object.keys(WORD_NUMBERS).join('|')})\\b(?=\\s*\\+?\\s*(?:years?|yrs?|months?)\\b)`, 'g');

/** "5+ years of experience", "Total Exp: 3 yrs 6 months" — what the candidate says about themselves. */
export function extractStatedExperience(rawLower, sections) {
  // "two years" → "2   years", padded so every index still lines up with the sections.
  const lower = rawLower.replace(WORD_NUM_RE, (w) => String(WORD_NUMBERS[w]).padEnd(w.length, ' '));
  const found = [];
  const consider = (value, index, length) => {
    if (sectionAt(sections, index) === 'education') return;
    const before = lower.slice(Math.max(0, index - 70), index);
    const after = lower.slice(index + length, index + length + 50);
    const near = before + ' ' + after;
    if (!/experience|\bexp\b|\bexp\.|working|worked/.test(near)) return;
    if (/\bage\b|\baged\b|d\.?o\.?b/.test(lower.slice(Math.max(0, index - 20), index)) || /^\s*old\b/.test(after)) return;
    if (/^\s*(?:-|to)\s*\d/.test(after)) return; // "3 - 5 years" in a JD-style line, not a claim
    if (value > 45) return;
    found.push({ value, total: /total|overall|over all/.test(before.slice(-40)) });
  };
  STATED_RE.lastIndex = 0;
  let m;
  while ((m = STATED_RE.exec(lower)) !== null) consider(Number(m[1]) + (m[2] ? Number(m[2]) / 12 : 0), m.index, m[0].length);
  MONTHS_ONLY_RE.lastIndex = 0;
  while ((m = MONTHS_ONLY_RE.exec(lower)) !== null) consider(Number(m[1]) / 12, m.index, m[0].length);
  EXP_COLON_RE.lastIndex = 0;
  while ((m = EXP_COLON_RE.exec(lower)) !== null) {
    const v = Number(m[1]);
    if (v <= 45 && sectionAt(sections, m.index) !== 'education') found.push({ value: v, total: true });
  }
  if (!found.length) return null;
  const pool = found.some((f) => f.total) ? found.filter((f) => f.total) : found;
  return round1(Math.max(...pool.map((f) => f.value)));
}

// ── Education ───────────────────────────────────────────────────────────

// [level, label, regex, test against original text (case-sensitive)?]
const EDU_PATTERNS = [
  ['Doctorate', 'PhD', /\bph\.?\s?d\b|\bdoctorate\b|\bdoctor of philosophy\b/],
  ['Post Graduate', 'MBA', /\bmba\b|\bmaster of business administration\b/],
  ['Post Graduate', 'PGDM', /\bpgd(m|ba)\b|\bpost[\s-]?graduate diploma\b/],
  ['Post Graduate', 'M.Com', /\bm\.?\s?com\b|\bmaster of commerce\b/],
  ['Post Graduate', 'MCA', /\bmca\b|\bmaster of computer applications?\b/],
  ['Post Graduate', 'M.Tech / M.E.', /\bm\.?\s?tech\b|\bm\.e\.|\bmaster of (technology|engineering)\b/],
  ['Post Graduate', 'M.Sc', /\bm\.?\s?sc\b|\bmaster of science\b/],
  ['Post Graduate', 'M.A.', /\bM\.\s?A\.|\bMA\b(?! ?\d)|\bmaster of arts\b/, true],
  ['Post Graduate', 'CA', /\bCA\b(?!\s*(?:inter|ipcc|foundation|cpt|student))|\bchartered accountant\b(?!\s*(?:student|intermediate))/, true],
  ['Post Graduate', 'CS', /\bcompany secretary\b|\bACS\b|\bFCS\b/, true],
  ['Post Graduate', 'CMA', /\bcma\b|\bicwa\b|\bcost accountant\b/],
  ['Post Graduate', 'Post Graduate', /\bpost[\s-]?graduat\w*|\bmaster'?s? (degree|of|in)\b/],
  ['Graduate', 'B.Com', /\bb\.?\s?com\b|\bbachelor of commerce\b/],
  ['Graduate', 'BBA', /\bbba\b|\bbachelor of business administration\b/],
  ['Graduate', 'BCA', /\bbca\b|\bbachelor of computer applications?\b/],
  ['Graduate', 'B.Tech / B.E.', /\bb\.?\s?tech\b|\bb\.e\.|\bbachelor of (technology|engineering)\b/],
  ['Graduate', 'B.Sc', /\bb\.?\s?sc\b|\bbachelor of science\b/],
  ['Graduate', 'B.A.', /\bB\.\s?A\.|\bBA\b(?! ?\d)|\bbachelor of arts\b/, true],
  ['Graduate', 'Other graduate degree', /\b(llb|mbbs|bds|b\.?\s?pharm|b\.?\s?ed|bhm|b\.?\s?arch|bfa|b\.?\s?des|bms|bbm)\b/],
  ['Graduate', 'Graduate', /\bgraduat(e|ion)\b|\bbachelor'?s?\b|\bunder[\s-]?graduate\b/],
  ['Diploma / ITI', 'Diploma', /\bdiploma\b|\bpolytechnic\b|\bd\.?\s?pharm\b/],
  ['Diploma / ITI', 'ITI', /\biti\b|\bindustrial training institute\b/],
  ['12th', '12th', /\b12th\b|\bxii(th)?\b|\bclass (12|twelve)\b|\bh\.?\s?s\.?\s?c\b|\bhigher secondary\b|\bsenior secondary\b|\bsr\.? secondary\b|\bintermediate\b|\bplus two\b|\bpuc\b/],
  ['10th', '10th', /\b10th\b|\bclass (x|10|ten)\b|\bs\.?\s?s\.?\s?c\b|\bmatric(ulation)?\b|\bhigh school\b|\bsecondary school\b/],
];

/** Highest (or, for a job description, lowest) education level the text mentions, with what was seen. */
export function detectEducation(text, lower, { lowest = false } = {}) {
  const seen = [];
  for (const [level, label, re, cs] of EDU_PATTERNS) {
    if (re.test(cs ? text : lower)) seen.push({ level, label });
  }
  // A bare "graduate" alongside a post-grad degree adds nothing.
  const labels = [...new Set(seen.map((s) => s.label))].filter((l, _, all) => !(l === 'Graduate' && all.length > 1) && !(l === 'Post Graduate' && all.length > 1));
  if (!seen.length) return { level: null, found: [], pursuing: false };
  const ranks = seen.map((s) => EDU_RANK[s.level]);
  const rank = lowest ? Math.min(...ranks) : Math.max(...ranks);
  return {
    level: EDUCATION_LEVELS[rank],
    found: labels,
    pursuing: /\b(pursuing|currently studying|appearing|final year|perusing)\b/.test(lower),
  };
}

// ── Contacts & name ─────────────────────────────────────────────────────

export function extractContacts(text) {
  const emails = [...new Set((text.match(/[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,}/gi) || []).map((e) => e.toLowerCase()))].slice(0, 3);
  const phones = [];
  const phoneRe = /(?<!\d)(?:\+?91[\s.-]?|0)?([6-9]\d{2}[\s.-]?\d{3}[\s.-]?\d{4}|[6-9]\d{4}[\s.-]?\d{5})(?!\d)/g;
  let m;
  while ((m = phoneRe.exec(text)) !== null) {
    const d = m[1].replace(/\D/g, '');
    if (d.length === 10 && !phones.includes(d)) phones.push(d);
  }
  const linkedin = (text.match(/(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/in\/[A-Za-z0-9_%-]+/i) || [])[0] || '';
  return { emails, phones: phones.slice(0, 3), linkedin };
}

const NOT_A_NAME = /\b(resume|résumé|curriculum|vitae|cv|bio[\s-]?data|profile|objective|contact|address|email|e-mail|phone|mobile|summary|career|personal|details|experience|education|skills|declaration|page)\b/i;

const titleCase = (s) => s.toLowerCase().replace(/(^|[\s.'-])([a-z])/g, (_, p, c) => p + c.toUpperCase());

/** Best guess at the candidate's name — "Name: …" if written, else the first name-like line at the top. */
export function guessName(text) {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  for (const l of lines.slice(0, 60)) {
    const m = l.match(/^(?:full\s+)?name\s*[:\-–]\s*([A-Za-z][A-Za-z .']{2,50})$/i);
    if (m && !NOT_A_NAME.test(m[1])) return titleCase(m[1].trim().replace(/\s+/g, ' '));
  }
  for (const l of lines.slice(0, 8)) {
    const cleaned = l.replace(/\s+/g, ' ');
    if (!/^[A-Za-z][A-Za-z .']{2,45}$/.test(cleaned) || NOT_A_NAME.test(cleaned)) continue;
    const words = cleaned.split(' ').filter(Boolean);
    // Letter-spaced headings ("R A H U L") come out as single letters.
    if (words.length >= 3 && words.every((w) => w.length === 1)) return titleCase(words.join(''));
    if (words.length < 1 || words.length > 4) continue;
    return titleCase(cleaned);
  }
  return '';
}

// ── Whole-resume analysis ───────────────────────────────────────────────

const MIN_READABLE_LETTERS = 80;

const nowParts = (now) => {
  const d = now instanceof Date ? now : new Date();
  return { y: d.getFullYear(), m: d.getMonth() + 1 };
};

/**
 * Everything the screener reads out of a resume, independent of any job.
 * Saved as `parsed` on the screening row so the report opens instantly.
 */
export function analyzeResume(rawText, { now } = {}) {
  const text = cleanText(rawText);
  const lower = text.toLowerCase();
  const letters = (text.match(/[A-Za-z]/g) || []).length;
  const readable = letters >= MIN_READABLE_LETTERS;
  const n = nowParts(now);
  const sections = splitSections(text);
  const history = readable ? extractWorkHistory(text, lower, sections, n) : { jobs: [], total_months: 0, gaps: [], short_stints: 0, months_since_last_job: null };
  const stated = readable ? extractStatedExperience(lower, sections) : null;
  const fresher = /\bfresher\b|\bfresh graduate\b|\bno (work )?experience\b/.test(lower);
  const fromDates = history.total_months > 0 ? round1(history.total_months / 12) : null;

  let years = null;
  let source = 'none';
  if (stated !== null) { years = stated; source = 'stated'; }
  else if (fromDates !== null) { years = fromDates; source = 'dates'; }
  else if (fresher) { years = 0; source = 'fresher'; }

  const flags = [];
  if (stated !== null && fromDates !== null && stated - fromDates > 1.5) {
    flags.push(`Says ${stated} yrs of experience, but the job dates on the resume add up to about ${fromDates} yrs.`);
  }
  for (const g of history.gaps) flags.push(`Gap of ${g.months} months between jobs (${g.from} – ${g.to}).`);
  if (history.short_stints >= 3) flags.push(`${history.short_stints} jobs lasted under a year — frequent job changes.`);
  if (history.months_since_last_job) flags.push(`No current job listed — last job ended about ${history.months_since_last_job} months ago.`);

  const contacts = extractContacts(text);
  if (readable && !contacts.emails.length && !contacts.phones.length) flags.push('No email or phone number found on the resume.');
  const education = readable ? detectEducation(text, lower) : { level: null, found: [], pursuing: false };
  if (education.pursuing) flags.push('Mentions a course still being pursued — check if the degree is complete.');

  return {
    engine_version: ATS_ENGINE_VERSION,
    readable,
    chars: text.length,
    name: readable ? guessName(text) : '',
    contacts,
    experience: { years, source, stated, from_dates: fromDates, fresher, ...history },
    education,
    skills_found: readable ? findLibrarySkills(lower) : [],
    sections: [...new Set(sections.map((s) => s.key))].filter((k) => k !== 'top'),
    flags,
  };
}

// ── Scoring ─────────────────────────────────────────────────────────────

function experienceRatio(years, min, max) {
  if (years === null) return { ratio: 0, detail: 'Experience not found on the resume' };
  if (min !== null && years < min) {
    return { ratio: min > 0 ? Math.max(0, years / min) : 0, detail: `${years} yrs — below the ${min} yrs asked` };
  }
  if (max !== null && years > max) {
    const over = years - max;
    return { ratio: Math.max(0.6, 1 - over / Math.max(max, 1) * 0.4), detail: `${years} yrs — above the ${max} yrs range (may be over-qualified)` };
  }
  const range = min !== null && max !== null ? `${min}–${max} yrs` : min !== null ? `${min}+ yrs` : `up to ${max} yrs`;
  return { ratio: 1, detail: `${years} yrs — fits ${range}` };
}

function locationMatch(lower, locations) {
  const hits = [];
  for (const loc of locations) {
    const re = new RegExp(`(?<![a-z])${aliasSource(loc)}(?![a-z])`);
    if (re.test(lower)) hits.push(loc);
  }
  if (hits.length) return { ratio: 1, detail: `Mentions ${hits.join(', ')}`, hits };
  if (/\b(willing|ready|open) to (re-?locate|relocation|travel)\b|\brelocat(e|ion) (anywhere|is fine)\b/.test(lower)) {
    return { ratio: 0.6, detail: 'Not local, but willing to relocate', hits };
  }
  return { ratio: 0, detail: `No mention of ${locations.join(' / ')}`, hits };
}

/**
 * Scores one resume against one job's criteria.
 * `parsed` (from analyzeResume) is optional — pass it when already known.
 */
export function scoreResume(rawText, rawCriteria, { parsed: given, now } = {}) {
  const criteria = normalizeCriteria(rawCriteria);
  const text = cleanText(rawText);
  const lower = text.toLowerCase();
  const parsed = given || analyzeResume(text, { now });
  const base = { score: null, parsed, must: [], nice: [], components: [], knockouts: [], flags: parsed.flags || [], hash: criteriaHash(criteria) };

  if (!parsed.readable) return { ...base, verdict: 'unreadable' };
  if (!hasCriteria(criteria)) return { ...base, verdict: 'no_criteria' };

  const must = criteria.must_have.map((t) => matchTerm(text, lower, t));
  const nice = criteria.nice_to_have.map((t) => matchTerm(text, lower, t));
  const w = criteria.weights;
  const components = [];
  const add = (key, ratio, detail) => components.push({ key, label: WEIGHT_LABELS[key], weight: w[key], ratio: Math.max(0, Math.min(1, ratio)), detail });

  if (must.length) {
    const hit = must.filter((m) => m.matched).length;
    add('must', hit / must.length, `${hit} of ${must.length} found`);
  }
  if (nice.length) {
    const hit = nice.filter((m) => m.matched).length;
    add('nice', hit / nice.length, `${hit} of ${nice.length} found`);
  }
  const years = parsed.experience?.years ?? null;
  if (criteria.min_experience !== null || criteria.max_experience !== null) {
    const e = experienceRatio(years, criteria.min_experience, criteria.max_experience);
    add('experience', e.ratio, e.detail);
  }
  const edu = parsed.education || { level: null, found: [] };
  if (criteria.education !== 'Any') {
    const need = EDU_RANK[criteria.education];
    if (!edu.level) add('education', 0.3, `Education not found — ${criteria.education} needed`);
    else {
      const have = EDU_RANK[edu.level];
      add('education', have >= need ? 1 : have === need - 1 ? 0.5 : 0,
        `${edu.found.join(', ') || edu.level} — ${have >= need ? 'meets' : 'below'} ${criteria.education}`);
    }
  }
  let location = null;
  if (criteria.locations.length) {
    location = locationMatch(lower, criteria.locations);
    add('location', location.ratio, location.detail);
  }

  const totalWeight = components.reduce((t, c) => t + c.weight, 0);
  for (const c of components) c.points = totalWeight > 0 ? Math.round((c.weight * c.ratio / totalWeight) * 1000) / 10 : 0;
  const score = totalWeight > 0 ? Math.round(components.reduce((t, c) => t + c.weight * c.ratio, 0) / totalWeight * 100) : 0;

  const knockouts = [];
  if (criteria.knockouts.must_have) {
    const missing = must.filter((m) => !m.matched).map((m) => m.label);
    if (missing.length) knockouts.push(`Missing must-have: ${missing.join(', ')}`);
  }
  if (criteria.knockouts.experience && criteria.min_experience !== null && years !== null && years < criteria.min_experience) {
    knockouts.push(`${years} yrs experience, ${criteria.min_experience} yrs required`);
  }
  if (criteria.knockouts.education && criteria.education !== 'Any' && edu.level && EDU_RANK[edu.level] < EDU_RANK[criteria.education]) {
    knockouts.push(`${edu.level} education, ${criteria.education} required`);
  }
  const flags = [...(parsed.flags || [])];
  if (criteria.knockouts.experience && criteria.min_experience !== null && years === null) flags.unshift('Experience could not be read — check the minimum-experience rule by hand.');
  if (criteria.knockouts.education && criteria.education !== 'Any' && !edu.level) flags.unshift('Education could not be read — check the minimum-education rule by hand.');

  let verdict;
  if (knockouts.length) verdict = 'knocked_out';
  else if (score >= criteria.shortlist_score) verdict = 'strong';
  else if (score >= Math.max(0, criteria.shortlist_score - 20)) verdict = 'possible';
  else verdict = 'weak';

  return { ...base, score, verdict, must, nice, components, knockouts, flags, location };
}

// ── Criteria from the job posting ───────────────────────────────────────

/** Reads "2-4 years", "3+ yrs", "Fresher", "Minimum 5 years" from a job's experience field. */
export function parseExperienceRequirement(s) {
  const t = String(s || '').toLowerCase();
  if (!t.trim()) return { min: null, max: null };
  let m = t.match(/(\d{1,2}(?:\.\d)?)\s*(?:-|to|–)\s*(\d{1,2}(?:\.\d)?)/);
  if (m) return { min: Number(m[1]), max: Number(m[2]) };
  // "3 Months", "6+ months" — in years, to one decimal (3 months → 0.3).
  m = t.match(/(\d{1,2})\s*\+?\s*(?:months?|mnths?|mos?)\b/);
  if (m && !/(?:years?|yrs?)/.test(t)) return { min: round1(Number(m[1]) / 12), max: null };
  m = t.match(/(\d{1,2}(?:\.\d)?)\s*\+/) || t.match(/(?:min(?:imum)?|at least|atleast|over|more than)\s*(\d{1,2}(?:\.\d)?)/) || t.match(/(\d{1,2}(?:\.\d)?)\s*(?:years?|yrs?)/);
  if (m) return { min: Number(m[1]), max: null };
  if (/fresher|no experience|entry level/.test(t)) return { min: 0, max: null };
  return { min: null, max: null };
}

/**
 * Starting criteria for a job, read from its posting: skills named in the
 * requirements become must-haves, the rest of the description's skills
 * become good-to-haves; experience, education and location come from their
 * own fields. HR reviews and saves — nothing is applied silently.
 */
export function suggestCriteriaFromJob(job) {
  const req = cleanText(job?.requirements || '');
  const rest = cleanText([job?.title, job?.description, job?.responsibilities].filter(Boolean).join('\n'));
  const reqLower = req.toLowerCase();
  const restLower = rest.toLowerCase();
  const fromReq = req ? findLibrarySkills(reqLower) : [];
  const fromRest = findLibrarySkills(restLower).filter((s) => !fromReq.includes(s));
  // Without a separate requirements field, the strongest description skills become the must-haves.
  const must = fromReq.length ? fromReq : fromRest.slice(0, 5);
  const nice = fromReq.length ? fromRest : fromRest.slice(5);
  const exp = parseExperienceRequirement(job?.experience_required);
  const eduText = `${req}\n${rest}`;
  const edu = detectEducation(eduText, eduText.toLowerCase(), { lowest: true });
  const locations = String(job?.location || '')
    .split(/[,/|;]| and /i)
    .map((s) => s.trim())
    .filter((s) => s && !/remote|anywhere|pan india|multiple/i.test(s));
  return normalizeCriteria({
    must_have: must.slice(0, 10),
    nice_to_have: nice.slice(0, 10),
    min_experience: exp.min,
    max_experience: exp.max,
    education: edu.level || 'Any',
    locations,
  });
}
