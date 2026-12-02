// Master Report › Import: HR downloads a report, corrects it in Excel and
// imports it back; whatever the sheet says that differs from the system is
// saved for that employee (user, 12 Nov 2026).
//
// Rules:
//   - Rows are matched by EMP CODE (unique per Raniwala employee), never by
//     name; a name in the sheet that does not match the system is flagged.
//   - A blank cell changes nothing (an import never wipes data); a
//     placeholder ('-', 'NA', 'nil', 'NOT FILLED' …) counts as blank, so it
//     is never written into the system (user, 23 Nov 2026).
//   - PF / ESIC Enabled (Yes / No): HR's decision, saved from a month on and
//     carried on to later months (statutory, 20261123_2). The sheet wins over
//     the compulsory rule (user, 23 Nov 2026).
//   - Only columns that mean one stored value are imported (IMPORT_FIELDS);
//     report figures (days, totals, balances …) and fields with their own
//     flow (login email / phone, outlet, manager, leave balances) are listed
//     as not imported.
//   - A value that does not parse (bad date, PAN, IFSC …) is reported, not
//     guessed. Two different values for one field of one employee in the
//     file are a conflict and neither is used.
//
// Pure functions only — the page reads the workbook and saves the plan.

/** 'Bank A/c No.' → 'bankacno'. */
export const normHeader = (h) => String(h ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const CODE_HEADERS = ['employeecode', 'empcode', 'esslemployeecode', 'code', 'employeeid'];
const NAME_HEADERS = ['employeename', 'name'];

/**
 * Importable columns. target: profile (profiles row), details
 * (profile_details — update only), settings (employee_payroll_settings),
 * salary (set_employee_salary for a salary-private tenant, else profiles.ctc),
 * statutory (PF / ESIC on or off: Raniwala's pf_switches / esic_switches from
 * a month on, other tenants' profiles.pf_enabled / esic_enabled).
 * payroll = hidden from HR Support; risky = applied only when HR ticks it.
 */
export const IMPORT_FIELDS = [
  { key: 'fatherName', label: "Father's Name", headers: ['fathersname', 'fathername'], target: 'settings', column: 'father_name', type: 'upper', payroll: true },
  { key: 'gender', label: 'Gender', headers: ['gender'], target: 'details', column: 'gender', type: 'gender' },
  { key: 'dob', label: 'Date of Birth', headers: ['dateofbirth', 'dob'], target: 'profile', column: 'date_of_birth', type: 'date' },
  { key: 'maritalStatus', label: 'Marital Status', headers: ['maritalstatus'], target: 'details', column: 'marital_status', type: 'title' },
  { key: 'bloodGroup', label: 'Blood Group', headers: ['bloodgroup'], target: 'details', column: 'blood_group', type: 'upper' },
  { key: 'nationality', label: 'Nationality', headers: ['nationality'], target: 'details', column: 'nationality', type: 'title' },
  { key: 'personalEmail', label: 'Personal Email', headers: ['personalemail'], target: 'details', column: 'personal_email', type: 'email' },
  { key: 'altPhone', label: 'Alternate Phone', headers: ['alternatephone', 'alternatenumber'], target: 'details', column: 'work_number', type: 'phone' },
  { key: 'department', label: 'Department', headers: ['department'], target: 'profile', column: 'department', type: 'text' },
  { key: 'designation', label: 'Designation', headers: ['designation'], target: 'profile', column: 'designation', type: 'text' },
  { key: 'division', label: 'Division', headers: ['division'], target: 'profile', column: 'division', type: 'text' },
  { key: 'joinDate', label: 'Join Date', headers: ['joindate', 'doj', 'dateofjoining'], target: 'profile', column: 'join_date', type: 'date', risky: 'Re-pulls the attendance from the new date and re-credits joining leave' },
  { key: 'pan', label: 'PAN', headers: ['pan', 'panno', 'pannumber'], target: 'profile', column: 'pan', type: 'pan' },
  { key: 'aadhar', label: 'Aadhaar', headers: ['aadhaar', 'aadhar', 'aadhaarno', 'aadharno'], target: 'profile', column: 'aadhar', type: 'aadhaar' },
  { key: 'bankName', label: 'Bank Name', headers: ['bankname'], target: 'profile', column: 'bank_name', type: 'upper', payroll: true },
  { key: 'bankAcc', label: 'Bank A/c No.', headers: ['bankacno', 'bankaccountno', 'bankaccountnumber', 'accountno', 'acno'], target: 'profile', column: 'bank_acc', type: 'account', payroll: true },
  // HR Support fills IFSC codes too (user, 29 Nov 2026); the account no. stays payroll-only.
  { key: 'ifsc', label: 'IFSC', headers: ['ifsc', 'ifsccode'], target: 'profile', column: 'ifsc_code', type: 'ifsc' },
  { key: 'gross', label: 'Monthly Gross', headers: ['monthlygross', 'gross', 'grosssalary'], target: 'salary', column: 'gross', type: 'money', payroll: true, salaryPrivateOnly: true },
  { key: 'salaryCtc', label: 'CTC', headers: ['ctc', 'monthlyctc'], target: 'salary', column: 'ctc', type: 'money', payroll: true },
  { key: 'actualGross', label: 'Actual Gross', headers: ['actualgross'], target: 'salary', column: 'actual_gross', type: 'money', payroll: true, salaryPrivateOnly: true },
  { key: 'pfNumber', label: 'PF / UAN No.', headers: ['pfuanno', 'uanno', 'uan', 'pfno'], target: 'profile', column: 'pf_number', type: 'code', payroll: true },
  { key: 'esicNumber', label: 'ESIC No.', headers: ['esicno', 'esicnumber'], target: 'profile', column: 'esic_number', type: 'code', payroll: true },
  { key: 'pfOn', label: 'PF Enabled', headers: ['pfenabled', 'pfeligible', 'pfapplicable', 'pfeligibility'], target: 'statutory', column: 'pf', type: 'yesno', payroll: true },
  { key: 'esicOn', label: 'ESIC Enabled', headers: ['esicenabled', 'esiceligible', 'esicapplicable', 'esiceligibility'], target: 'statutory', column: 'esic', type: 'yesno', payroll: true },
  { key: 'otApplicable', label: 'OT Applicable', headers: ['otapplicable'], target: 'profile', column: 'overtime_applicable', type: 'yesno' },
  { key: 'compOffEligible', label: 'Comp Off Eligible', headers: ['compoffeligible'], target: 'profile', column: 'comp_off_eligible', type: 'yesno' },
  { key: 'probationMonths', label: 'Probation (Months)', headers: ['probationmonths', 'probation'], target: 'profile', column: 'probation_months', type: 'int' },
  { key: 'passport', label: 'Passport No.', headers: ['passportno', 'passportnumber'], target: 'profile', column: 'passport_number', type: 'code' },
  { key: 'retention', label: 'Retention', headers: ['retentionset', 'retention', 'retentionpercent', 'retentionrate'], target: 'settings', column: 'retention_percent', type: 'retention', payroll: true },
  { key: 'probationEnd', label: 'Probation Ends', headers: ['probationends', 'probationenddate', 'probationend'], target: 'settings', column: 'probation_end_date', type: 'date', payroll: true },
];

// Columns HR may expect to import that have their own screen.
const NOT_HERE = {
  email: 'login email — change it on the Employees page',
  employeestatus: 'leavers are set on the Offboarding page',
  exitdate: 'set on the Offboarding page',
  lastworkingday: 'set on the Offboarding page',
  phone: 'login phone — change it on the Employees page',
  manager: 'set on the Employees page / Org chart',
  hod: 'set on the Employees page / Org chart',
  location: 'outlet — use Transfer on the Employees page',
  outlet: 'outlet — use Transfer on the Employees page',
  earnedleavebalance: 'use Leave Balances (+ / −)',
  compoffbalance: 'use Leave Balances (+ / −)',
  compoffbalancetoday: 'use Leave Balances (+ / −)',
  weeklyoff: 'set on the Employees page',
  defaultshift: 'set on the Employees page',
  shift: 'set on the Employees page',
  esslcode: 'ESSL mapping — set on the Employees page',
  currentaddress: 'address — the employee fills it in My Profile',
  permanentaddress: 'address — the employee fills it in My Profile',
  emergencycontact: 'the employee fills it in My Profile',
  pfbasis: 'why PF is on or off — change PF Enabled (Yes / No) instead',
  esicbasis: 'why ESIC is on or off — change ESIC Enabled (Yes / No) instead',
  pfamount: 'worked out from the gross — change PF Enabled (Yes / No) instead',
  esicamount: 'worked out from the gross — change ESIC Enabled (Yes / No) instead',
};

// Cells that mean "nothing here": never written into the system.
const PLACEHOLDERS = new Set(['-', '--', '—', '–', 'na', 'n/a', 'nil', 'null', 'notfilled', 'not filled', 'notapplicable', 'not applicable']);

// Sheets that show the past or one month's figures (salary that month, an
// increment's old salary …), not the employee's current details: importing
// them would rewrite today's data from a snapshot.
const SNAPSHOT_SHEETS = [/^increment history/i, /^anniversary/i, /^salary month-?wise/i, /^monthly payroll/i];

const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');
const validYmd = (y, m, d) => {
  if (!(y > 1900 && y < 2100 && m >= 1 && m <= 12 && d >= 1)) return null;
  if (d > new Date(y, m, 0).getDate()) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
};

/** A date cell (Date, Excel serial, 'YYYY-MM-DD', 'DD/MM/YYYY', '01-Sep-26', '1 Sep 2026') → 'YYYY-MM-DD' | null. */
export function parseDate(v) {
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    // Sheet dates are calendar dates; read them in UTC so the day never shifts.
    return validYmd(v.getUTCFullYear(), v.getUTCMonth() + 1, v.getUTCDate());
  }
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    return validYmd(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
  if (m) return validYmd(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/);
  if (m) return validYmd(m[3].length === 2 ? 2000 + +m[3] : +m[3], +m[2], +m[1]);
  m = s.match(/^(\d{1,2})[\s-]([A-Za-z]{3})[A-Za-z]*[\s,-]+(\d{2}|\d{4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return validYmd(m[3].length === 2 ? 2000 + +m[3] : +m[3], MONTHS[m[2].toLowerCase()], +m[1]);
  return null;
}

const toTitle = (s) => s.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

/**
 * One cell → { value } | { error } | null (blank: no change). `raw` is the
 * cell as read; `text` the text Excel shows (to catch rounded numbers).
 */
export function parseValue(type, raw) {
  if (raw == null || (typeof raw === 'string' && !raw.trim())) return null;
  const s = String(raw instanceof Date ? '' : raw).trim().replace(/\s+/g, ' ');
  if (PLACEHOLDERS.has(s.toLowerCase())) return null;
  switch (type) {
    case 'text': return { value: s };
    case 'upper': return { value: s.toUpperCase() };
    case 'title': return { value: toTitle(s) };
    case 'code': return { value: s.replace(/\s/g, '').toUpperCase() };
    case 'date': {
      const d = parseDate(raw);
      return d ? { value: d } : { error: `"${s || raw}" is not a date (use DD/MM/YYYY)` };
    }
    case 'int': {
      const n = Number(s.replace(/,/g, ''));
      return Number.isInteger(n) && n >= 0 ? { value: n } : { error: `"${s}" is not a whole number` };
    }
    case 'money': {
      const n = Number(s.replace(/[₹,\s]/g, ''));
      return Number.isFinite(n) && n >= 0 ? { value: Math.round(n * 100) / 100 } : { error: `"${s}" is not an amount` };
    }
    case 'yesno': {
      const t = s.toLowerCase();
      if (['yes', 'y', 'true', '1'].includes(t)) return { value: true };
      if (['no', 'n', 'false', '0'].includes(t)) return { value: false };
      return { error: `"${s}" — use Yes or No` };
    }
    case 'gender': {
      const t = s.toLowerCase();
      if (['m', 'male'].includes(t)) return { value: 'Male' };
      if (['f', 'female'].includes(t)) return { value: 'Female' };
      if (['other', 'o'].includes(t)) return { value: 'Other' };
      return { error: `"${s}" — use Male, Female or Other` };
    }
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? { value: s.toLowerCase() } : { error: `"${s}" is not an email address` };
    case 'phone': {
      const d = s.replace(/[\s()+-]/g, '');
      return /^\d{10,13}$/.test(d) ? { value: d } : { error: `"${s}" is not a phone number` };
    }
    case 'pan': {
      const p = s.replace(/\s/g, '').toUpperCase();
      return /^[A-Z]{5}\d{4}[A-Z]$/.test(p) ? { value: p } : { error: `"${s}" is not a PAN (ABCDE1234F)` };
    }
    case 'aadhaar': {
      const a = s.replace(/[\s-]/g, '');
      if (typeof raw === 'number' && a.length > 12) return { error: 'Excel rounded the number — format the column as Text and type it again' };
      return /^\d{12}$/.test(a) ? { value: a } : { error: `"${s}" is not a 12-digit Aadhaar` };
    }
    case 'ifsc': {
      const i = s.replace(/\s/g, '').toUpperCase();
      return /^[A-Z]{4}0[A-Z0-9]{6}$/.test(i) ? { value: i } : { error: `"${s}" is not an IFSC (e.g. HDFC0001234)` };
    }
    case 'account': {
      // Excel keeps 15 significant digits: a long number typed into a
      // General cell comes back rounded (…000) or as 5.0E+13.
      if (typeof raw === 'number' && (raw >= 1e15 || /e/i.test(String(raw)))) {
        return { error: 'Excel rounded this account number — format the column as Text and type it again' };
      }
      const a = s.replace(/[\s-]/g, '').toUpperCase();
      return /^[0-9A-Z]{6,20}$/.test(a) ? { value: a } : { error: `"${s}" is not an account number` };
    }
    case 'retention': {
      const t = s.toLowerCase().replace(/\s/g, '');
      if (['none', 'no', '0', '0%'].includes(t)) return { value: 0 };
      const n = Number(t.replace('%', ''));
      // A % cell reads back as 0.05 / 0.1.
      const pct = n > 0 && n < 1 ? Math.round(n * 100) : n;
      return [5, 10].includes(pct) ? { value: pct } : { error: `"${s}" — use None, 5% or 10%` };
    }
    default: return { value: s };
  }
}

/**
 * Reads the sheets ([{ name, rows: cell[][] }], cells as read with dates as
 * Date) into what each employee code's rows say:
 *   { sheets: [{ name, fields: [labels], ignored: [{ header, why }], skipped }],
 *     records: { [CODE]: { code, names: Set, values: { key: [{ parsed, sheet, row }] } } } }
 */
export function readSheets(sheets) {
  const records = {};
  const out = [];
  sheets.forEach(({ name, rows }) => {
    const snapshot = SNAPSHOT_SHEETS.find((re) => re.test(String(name).trim()));
    if (snapshot) { out.push({ name, fields: [], ignored: [], skipped: 'history / month snapshot — not imported' }); return; }
    // Header row: the first of the top 5 rows with an employee-code column.
    const headerAt = rows.slice(0, 5).findIndex((r) => (r || []).some((c) => CODE_HEADERS.includes(normHeader(c))));
    if (headerAt < 0) { out.push({ name, fields: [], ignored: [], skipped: 'no EMP CODE column' }); return; }
    const header = rows[headerAt].map(normHeader);
    const codeCol = CODE_HEADERS.map((h) => header.indexOf(h)).find((i) => i >= 0);
    const nameCol = NAME_HEADERS.map((h) => header.indexOf(h)).find((i) => i >= 0);
    const cols = [];
    const ignored = [];
    header.forEach((h, i) => {
      if (!h || i === codeCol || i === nameCol) return;
      const field = IMPORT_FIELDS.find((f) => f.headers.includes(h));
      if (field && !cols.some((c) => c.field.key === field.key)) cols.push({ field, i });
      else if (!field) ignored.push({ header: String(rows[headerAt][i]).trim(), why: NOT_HERE[h] || 'report figure — not imported' });
    });
    out.push({ name, fields: cols.map((c) => c.field.label), ignored, skipped: cols.length ? null : 'no column that can be imported' });
    if (!cols.length) return;
    // Employee Details lists leavers too (Employee Status Left / Inactive):
    // they are no longer on the roster, so their rows are not imported.
    const statusCol = header.indexOf('employeestatus');
    rows.slice(headerAt + 1).forEach((r, idx) => {
      const code = String(r?.[codeCol] ?? '').trim().toUpperCase();
      if (!code) return;
      if (statusCol >= 0 && /^(left|inactive)/i.test(String(r?.[statusCol] ?? '').trim())) return;
      const rec = (records[code] ||= { code, names: new Set(), values: {} });
      if (nameCol != null && r[nameCol]) rec.names.add(String(r[nameCol]).trim());
      cols.forEach(({ field, i }) => {
        const parsed = parseValue(field.type, r[i]);
        if (parsed) (rec.values[field.key] ||= []).push({ parsed, sheet: name, row: headerAt + idx + 2 });
      });
    });
  });
  return { sheets: out, records };
}

const sameValue = (type, a, b) => {
  if (a == null || a === '') return b == null || b === '';
  if (b == null || b === '') return false;
  if (['money', 'int', 'retention'].includes(type)) return Number(a) === Number(b);
  if (type === 'yesno') return !!a === !!b;
  return String(a).trim().replace(/\s+/g, ' ').toLowerCase() === String(b).trim().replace(/\s+/g, ' ').toLowerCase();
};

const nameTokens = (s) => new Set(String(s || '').toLowerCase().split(/[^a-z]+/).filter((t) => t.length > 1));

/** Adds `months` to 'YYYY-MM-DD' (end-of-month safe). */
export function addMonthsYmd(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(Math.min(d, last))}`;
}

/**
 * What the import would change.
 *   employees  [{ id, employee_id, essl_employee_code, first_name, …, join_date }]
 *   current    { [id]: { [fieldKey]: value } } — the stored values, plus
 *              `_hasDetails` (a profile_details row exists; HR saves either way)
 *   opts       { salaryPrivate, payroll (may see payroll fields),
 *                defaultProbationMonths (Raniwala: 0 on record = this many) }
 * Returns { rows: [{ emp, sheetName, nameMismatch, items: [{ field, from, to, risky, derived }],
 *           errors: [text] }], unmatched: [{ code, name }], fieldsSeen }
 */
export function planImport({ records, employees, current, opts = {} }) {
  const byCode = {};
  const byEssl = {};
  (employees || []).forEach((e) => {
    const c = String(e.employee_id || '').trim().toUpperCase();
    if (c) (byCode[c] ||= []).push(e);
    const x = String(e.essl_employee_code || '').trim().toUpperCase();
    if (x) (byEssl[x] ||= []).push(e);
  });
  const rows = [];
  const unmatched = [];
  Object.values(records).forEach((rec) => {
    const hits = byCode[rec.code] || byEssl[rec.code] || [];
    const sheetName = [...rec.names][0] || '';
    if (hits.length !== 1) {
      unmatched.push({ code: rec.code, name: sheetName, why: hits.length ? `${hits.length} employees share this code` : 'no employee with this EMP CODE' });
      return;
    }
    const emp = hits[0];
    const cur = current[emp.id] || {};
    const items = [];
    const errors = [];
    const fullName = [emp.first_name, emp.middle_name, emp.last_name].filter(Boolean).join(' ');
    const sys = nameTokens(fullName);
    const nameMismatch = [...rec.names].some((n) => {
      const t = nameTokens(n);
      return t.size && sys.size && ![...t].some((x) => sys.has(x));
    }) ? sheetName : null;

    // Raniwala: probation 0 on record = the standard months (the sheets
    // print the standard figure), so that is what the sheet is compared to.
    const stdProbation = Number(opts.defaultProbationMonths) || 0;
    const curOf = (key) => (key === 'probationMonths' && stdProbation && !(Number(cur.probationMonths) > 0) ? stdProbation : cur[key]);

    IMPORT_FIELDS.forEach((f) => {
      const seen = rec.values[f.key];
      if (!seen?.length) return;
      if (f.payroll && !opts.payroll) return;
      if (f.salaryPrivateOnly && !opts.salaryPrivate) return;
      const bad = seen.filter((v) => v.parsed.error);
      bad.forEach((v) => errors.push(`${f.label} (${v.sheet} row ${v.row}): ${v.parsed.error}`));
      const good = seen.filter((v) => !v.parsed.error);
      if (!good.length) return;
      const distinct = good.filter((v, i) => good.findIndex((w) => sameValue(f.type, w.parsed.value, v.parsed.value)) === i);
      if (distinct.length > 1) {
        errors.push(`${f.label}: the file has different values (${distinct.map((v) => `${v.parsed.value} in ${v.sheet}`).join(', ')}) — not changed`);
        return;
      }
      const to = good[0].parsed.value;
      if (sameValue(f.type, curOf(f.key), to)) return;
      if (f.key === 'probationMonths' && stdProbation && to < stdProbation) {
        errors.push(`Probation ${to} months: at least ${stdProbation} months (more to extend it) — not changed`);
        return;
      }
      items.push({ field: f, from: curOf(f.key) ?? null, to, risky: f.risky || null });
    });

    // Retention needs a probation period to run against (same as the form).
    const ret = items.find((i) => i.field.key === 'retention');
    if (ret && ret.to > 0) {
      const months = items.find((i) => i.field.key === 'probationMonths')?.to ?? curOf('probationMonths');
      const end = items.find((i) => i.field.key === 'probationEnd')?.to ?? cur.probationEnd;
      if (!end && !(Number(months) > 0)) {
        items.splice(items.indexOf(ret), 1);
        errors.push(`Retention ${ret.to}%: no probation period or probation end date — fill one, then import again`);
      }
    }
    // New probation months move a probation end date already set (as the form does).
    const pm = items.find((i) => i.field.key === 'probationMonths');
    const joinDate = items.find((i) => i.field.key === 'joinDate')?.to ?? emp.join_date;
    if (pm && opts.payroll && cur.probationEnd && !items.some((i) => i.field.key === 'probationEnd') && joinDate && pm.to > 0) {
      const f = IMPORT_FIELDS.find((x) => x.key === 'probationEnd');
      const to = addMonthsYmd(String(joinDate).slice(0, 10), pm.to);
      if (to !== cur.probationEnd) items.push({ field: f, from: cur.probationEnd, to, risky: null, derived: 'from the new probation months' });
    }
    const probEnd = items.find((i) => i.field.key === 'probationEnd');
    if (probEnd && joinDate && probEnd.to <= String(joinDate).slice(0, 10)) {
      items.splice(items.indexOf(probEnd), 1);
      errors.push(`Probation Ends ${probEnd.to} is on or before the join date — not changed`);
    }

    if (items.length || errors.length || nameMismatch) rows.push({ emp, sheetName, nameMismatch, items, errors });
  });
  rows.sort((a, b) => String(a.emp.employee_id).localeCompare(String(b.emp.employee_id), undefined, { numeric: true }));
  return { rows, unmatched };
}

/**
 * The writes for one employee's chosen items:
 *   { profile: {col: v}, details: {col: v}, settings: {col: v}, salary: { gross, ctc, actualGross },
 *     statutory: { pf?: bool, esic?: bool } }
 * `salaryPrivate` false → a CTC goes on the profile.
 */
export function writesFor(items, { salaryPrivate }) {
  const w = { profile: {}, details: {}, settings: {}, salary: {}, statutory: {} };
  items.forEach(({ field, to }) => {
    if (field.target === 'salary') {
      if (!salaryPrivate) { w.profile.ctc = to; return; }
      w.salary[field.key === 'salaryCtc' ? 'ctc' : field.key === 'actualGross' ? 'actualGross' : 'gross'] = to;
    } else {
      w[field.target][field.column] = to;
    }
  });
  return w;
}
