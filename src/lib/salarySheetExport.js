// Raniwala's salary sheet as a formatted Excel workbook (ExcelJS), outlet
// wise: a Summary sheet (one line per outlet + grand total), an "All Outlets"
// sheet, one sheet per outlet and a "How to read" sheet. Every table sheet has
// a title block, a coloured section band over its columns (Employee, Salary,
// Days, Earnings, Deductions, …), a filter dropdown on each column header,
// frozen header + name columns, rupee number formats and a total row (kept one
// blank row below the data, so filtering never hides it).

const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3864' } };
const TOTAL_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDDEBF7' } };
const ZEBRA_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF7F9FC' } };
const THIN = { style: 'thin', color: { argb: 'FFD0D7E2' } };
const BOX = { top: THIN, left: THIN, bottom: THIN, right: THIN };
const MONEY = '#,##0;[Red]-#,##0;"-"';
const TITLE_ROWS = 3; // title, subtitle, section band — the header is row 4

const solid = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });

// Columns that are text, not rupees.
const TEXT_KEYS = new Set([
  'OUTLET', 'EMP CODE', 'EMPLOYEE NAME', 'DIVISION', 'DEPARTMENT', 'DESIGNATION', 'DATE OF JOINING', 'ARREAR REMARK',
  'BANK NAME', 'BANK ACCOUNT NO', 'IFSC',
]);
// Counts / percentages — numbers, but not summed as rupees.
const isCountKey = (k) => /DAYS|RETENTION %|\(Y\/N\)|^EMPLOYEES$/.test(k);
const isMoneyKey = (k) => !TEXT_KEYS.has(k) && !isCountKey(k);

const WIDTHS = { 'OUTLET': 22, 'EMP CODE': 10, 'EMPLOYEE NAME': 28, 'DIVISION': 16, 'DEPARTMENT': 18, 'DESIGNATION': 20, 'DATE OF JOINING': 13, 'ARREAR REMARK': 28, 'BANK NAME': 18, 'BANK ACCOUNT NO': 20, 'IFSC': 14 };

/** A valid, unique Excel sheet name (31 chars, no []:*?/\). */
function sheetName(name, used) {
  const base = (String(name || 'No outlet').replace(/[[\]:*?/\\]/g, ' ').trim() || 'Sheet').slice(0, 31);
  let n = base;
  for (let i = 2; used.has(n.toLowerCase()); i++) n = `${base.slice(0, 31 - String(i).length - 1)} ${i}`;
  used.add(n.toLowerCase());
  return n;
}

function titleBlock(ws, colCount, title, subtitle) {
  const last = Math.max(colCount, 6);
  ws.mergeCells(1, 1, 1, last);
  ws.mergeCells(2, 1, 2, last);
  ws.getCell(1, 1).value = title;
  ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: 'FF1F3864' } };
  ws.getCell(2, 1).value = subtitle;
  ws.getCell(2, 1).font = { italic: true, size: 10, color: { argb: 'FF595959' } };
  ws.getRow(1).height = 22;
}

/** key -> its section ({ title, color, tint }), for the keys a section lists. */
const sectionMap = (sections) => new Map((sections || []).flatMap((s) => s.keys.map((k) => [k, s])));

function headerRow(ws, keys, sectionOf) {
  const row = ws.getRow(TITLE_ROWS + 1);
  keys.forEach((k, i) => {
    const c = row.getCell(i + 1);
    const s = sectionOf.get(k);
    c.value = k;
    // Under a section band the header takes the section's light tint, so each
    // group of columns reads as one block.
    c.font = { bold: true, color: { argb: s ? 'FF1F1F1F' : 'FFFFFFFF' }, size: 10 };
    c.fill = s ? solid(s.tint) : HEADER_FILL;
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    c.border = BOX;
  });
  row.height = 42;
}

/** Row 3: one merged, coloured cell over each run of columns in the same section. */
function sectionBand(ws, keys, sectionOf) {
  let start = 0;
  for (let i = 1; i <= keys.length; i++) {
    const s = sectionOf.get(keys[start]);
    if (i < keys.length && sectionOf.get(keys[i]) === s) continue;
    if (s) {
      if (i - 1 > start) ws.mergeCells(TITLE_ROWS, start + 1, TITLE_ROWS, i);
      const c = ws.getCell(TITLE_ROWS, start + 1);
      c.value = s.title;
      c.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
      c.fill = solid(s.color);
      c.alignment = { vertical: 'middle', horizontal: 'center' };
      c.border = BOX;
    }
    start = i;
  }
  ws.getRow(TITLE_ROWS).height = 18;
}

function sumOf(records, key) {
  return records.reduce((t, r) => t + (Number(r[key]) || 0), 0);
}

// ── Column formulas ─────────────────────────────────────────────────────────
// A formula is written with column names in braces, e.g.
// '{TOTAL EARNINGS} - {TOTAL DEDUCTIONS}', using + - * / < > ( ) and the
// Excel functions ROUND, MIN, MAX, IF, AND. In each sheet the names become
// that line's cells (N() around each, so a blank cell counts as 0; a column
// the sheet does not have counts as 0), so HR clicks a cell and sees how it
// is worked out. A line only gets the formula when it gives exactly the
// figure payroll worked out for it — a line worked out another way (a
// two-run month, PF switched off, an arrear deduction…) keeps the figure.

/** Excel's ROUND: half away from zero, on the 15 significant digits Excel keeps. */
function excelRound(x, digits = 0) {
  const p = 10 ** digits;
  const y = Number((Math.abs(x) * p).toPrecision(15));
  return (Math.sign(x) * Math.round(y)) / p;
}

const FUNCS = {
  ROUND: (x, d = 0) => excelRound(x, d),
  MIN: (...a) => Math.min(...a),
  MAX: (...a) => Math.max(...a),
  IF: (c, a, b = false) => (c ? a : b),
  AND: (...a) => a.every(Boolean),
};

/** Works a formula out for one line; `get(name)` gives a column's number. */
export function evalFormula(formula, get) {
  const tokens = formula.match(/\{[^}]+\}|\d+(?:\.\d+)?|[A-Z]+|<=|>=|<>|[-+*/(),<>=]/g) || [];
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];
  const expect = (t) => { if (next() !== t) throw new Error(`Formula "${formula}": expected ${t}`); };
  const primary = () => {
    const t = next();
    if (t === undefined) throw new Error(`Formula "${formula}" ends too early`);
    if (t === '(') { const v = compare(); expect(')'); return v; }
    if (t === '-') return -primary();
    if (t[0] === '{') return get(t.slice(1, -1));
    if (/^\d/.test(t)) return Number(t);
    const fn = FUNCS[t];
    if (!fn) throw new Error(`Formula "${formula}": unknown ${t}`);
    expect('(');
    const args = [];
    if (peek() !== ')') { args.push(compare()); while (peek() === ',') { next(); args.push(compare()); } }
    expect(')');
    return fn(...args);
  };
  const product = () => {
    let v = primary();
    while (peek() === '*' || peek() === '/') v = next() === '*' ? v * primary() : v / primary();
    return v;
  };
  const sum = () => {
    let v = product();
    while (peek() === '+' || peek() === '-') v = next() === '+' ? v + product() : v - product();
    return v;
  };
  const compare = () => {
    const v = sum();
    const op = peek();
    if (!['<', '>', '<=', '>=', '=', '<>'].includes(op)) return v;
    next();
    const w = sum();
    return { '<': v < w, '>': v > w, '<=': v <= w, '>=': v >= w, '=': v === w, '<>': v !== w }[op];
  };
  const v = compare();
  if (i !== tokens.length) throw new Error(`Formula "${formula}": unexpected ${peek()}`);
  return v;
}

/** The Excel formula for one line: each {NAME} -> N(<cell>), or 0 when the sheet has no such column. */
const excelFormula = (formula, refOf) =>
  formula.replace(/\{([^}]+)\}/g, (_, k) => (refOf(k) ? `N(${refOf(k)})` : '0')).replace(/\s+/g, '');

/** The formula as HR reads it: [COLUMN NAME] with × ÷ − signs. */
export const readableFormula = (formula) => formula
  .split(/(\{[^}]+\})/)
  .map((part) => (part.startsWith('{')
    ? `[${part.slice(1, -1)}]`
    : part.replace(/\*/g, ' × ').replace(/\//g, ' ÷ ').replace(/-/g, ' − ').replace(/\+/g, ' + ').replace(/,/g, ', ').replace(/\s+/g, ' ')))
  .join('')
  .replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();

/** One table sheet: title, section band, header with filters, data, blank row, total row. */
function addTableSheet(wb, name, keys, records, { title, subtitle, unit = 'employees', sections, strongKeys, formulas = null, headerNotes = null }) {
  const ws = wb.addWorksheet(name, { properties: { defaultRowHeight: 16 } });
  const sectionOf = sectionMap(sections);
  const strong = new Set(strongKeys || []);
  titleBlock(ws, keys.length, title, subtitle);
  sectionBand(ws, keys, sectionOf);
  headerRow(ws, keys, sectionOf);
  ws.columns = keys.map((k) => ({ key: k, width: WIDTHS[k] || Math.min(Math.max(k.length + 2, 11), 16) }));

  // Hover note on each header: what the column is and its formula.
  if (headerNotes || formulas) {
    const header = ws.getRow(TITLE_ROWS + 1);
    keys.forEach((k, j) => {
      const meaning = headerNotes?.[k];
      const formula = formulas?.[k];
      if (!meaning && !formula) return;
      header.getCell(j + 1).note = [meaning, formula ? `Formula: = ${readableFormula(formula)}` : '']
        .filter(Boolean).join('\n\n');
    });
  }

  const colOf = new Map(keys.map((k, j) => [k, ws.getColumn(j + 1).letter]));
  // As Excel sees it: text / blank = 0, a column not on this sheet = 0.
  const numberOf = (rec) => (k) => (colOf.has(k) ? Number(rec[k]) || 0 : 0);
  // The cell for a column: its formula when that gives the line's figure.
  const valueFor = (rec, k, rowNo) => {
    const v = rec[k] ?? '';
    const formula = formulas?.[k];
    if (!formula || typeof v !== 'number') return v;
    let worked;
    try { worked = evalFormula(formula, numberOf(rec)); } catch { return v; }
    if (typeof worked !== 'number' || !Number.isFinite(worked) || Math.abs(worked - v) > 0.005) return v;
    return { formula: excelFormula(formula, (name) => (colOf.has(name) ? `${colOf.get(name)}${rowNo}` : null)), result: v };
  };

  records.forEach((rec, i) => {
    const rowNo = TITLE_ROWS + 2 + i;
    const row = ws.getRow(rowNo);
    keys.forEach((k, j) => {
      const c = row.getCell(j + 1);
      c.value = valueFor(rec, k, rowNo);
      c.border = BOX;
      if (i % 2 === 1) c.fill = ZEBRA_FILL;
      if (isMoneyKey(k)) c.numFmt = MONEY;
      if (strong.has(k)) c.font = { bold: true };
      if (k === 'ARREAR REMARK') c.alignment = { wrapText: true, vertical: 'top' };
    });
  });

  const firstData = TITLE_ROWS + 2;
  const lastData = TITLE_ROWS + 1 + records.length;
  // Filter dropdowns on every header cell, over the data rows only.
  ws.autoFilter = { from: { row: TITLE_ROWS + 1, column: 1 }, to: { row: Math.max(lastData, TITLE_ROWS + 1), column: keys.length } };

  // Total row, one blank row below the data so a filter never hides it.
  const total = ws.getRow(lastData + 2);
  keys.forEach((k, j) => {
    const c = total.getCell(j + 1);
    if (j === 0) c.value = `TOTAL · ${records.length} ${records.length === 1 ? unit.replace(/s$/, '') : unit}`;
    else if (k === 'EMPLOYEES') c.value = sumOf(records, k);
    else if (isMoneyKey(k)) {
      const col = ws.getColumn(j + 1).letter;
      c.value = records.length
        ? { formula: `SUBTOTAL(9,${col}${firstData}:${col}${lastData})`, result: sumOf(records, k) }
        : 0;
      c.numFmt = MONEY;
    }
    c.font = { bold: true };
    c.fill = TOTAL_FILL;
    c.border = BOX;
  });

  // Header and the code/name columns stay in view while scrolling.
  const nameCol = keys.indexOf('EMPLOYEE NAME') + 1;
  ws.views = [{ state: 'frozen', ySplit: TITLE_ROWS + 1, xSplit: nameCol > 0 ? nameCol : 0 }];
  ws.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, printTitlesRow: `${TITLE_ROWS}:${TITLE_ROWS + 1}` };
  return ws;
}

/**
 * A totals block on the Summary sheet, from `startRow`: a heading, a header
 * row, one line per label (employees, monthly CTC, budget = net pay) and a
 * total row. By default one line per department. Returns the row after the
 * total row; the sheet keeps its own filter.
 */
function departmentBlock(ws, startRow, records, { ctcKey, budgetKey }, {
  heading: headingText = 'DEPARTMENT-WISE TOTALS',
  labelCol = 'DEPARTMENT',
  labelOf = (r) => String(r.DEPARTMENT || '').trim() || 'No department',
  order = null,
  unit = ['department', 'departments'],
  budgetCol = 'DEPARTMENT BUDGET (NET PAY)',
} = {}) {
  const DEPT_COLS = [labelCol, 'EMPLOYEES', 'MONTHLY CTC', budgetCol];
  const byDept = new Map();
  records.forEach((r) => {
    const d = labelOf(r);
    if (!byDept.has(d)) byDept.set(d, []);
    byDept.get(d).push(r);
  });
  const rank = (d) => (order ? order.indexOf(d) : 0);
  const lines = [...byDept]
    .sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b))
    .map(([d, list]) => [d, list.length, sumOf(list, ctcKey), sumOf(list, budgetKey)]);

  ws.mergeCells(startRow, 1, startRow, DEPT_COLS.length);
  const heading = ws.getCell(startRow, 1);
  heading.value = headingText;
  heading.font = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
  heading.fill = HEADER_FILL;
  heading.alignment = { vertical: 'middle', horizontal: 'center' };

  const head = ws.getRow(startRow + 1);
  DEPT_COLS.forEach((k, i) => {
    const c = head.getCell(i + 1);
    c.value = k;
    c.font = { bold: true, size: 10 };
    c.fill = solid('FFD9E1F2');
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    c.border = BOX;
  });
  head.height = 32;

  const firstData = startRow + 2;
  lines.forEach((vals, i) => {
    const row = ws.getRow(firstData + i);
    vals.forEach((v, j) => {
      const c = row.getCell(j + 1);
      c.value = v;
      c.border = BOX;
      if (i % 2 === 1) c.fill = ZEBRA_FILL;
      if (j >= 2) c.numFmt = MONEY;
      if (j === 3) c.font = { bold: true };
    });
  });

  const lastData = firstData + lines.length - 1;
  const total = ws.getRow(lastData + 1);
  const totals = [
    `TOTAL · ${lines.length} ${lines.length === 1 ? unit[0] : unit[1]}`,
    records.length, sumOf(records, ctcKey), sumOf(records, budgetKey),
  ];
  totals.forEach((v, j) => {
    const c = total.getCell(j + 1);
    const col = ws.getColumn(j + 1).letter;
    c.value = j >= 1 && lines.length ? { formula: `SUM(${col}${firstData}:${col}${lastData})`, result: v } : v;
    if (j >= 2) c.numFmt = MONEY;
    c.font = { bold: true };
    c.fill = TOTAL_FILL;
    c.border = BOX;
  });
  [3, 4].forEach((n) => { ws.getColumn(n).width = Math.max(ws.getColumn(n).width || 0, 16); });
  return lastData + 2;
}

/**
 * The Summary sheet's budget part, from `startRow`. With `split` (outlet ->
 * block name, e.g. Factory / Office) each block gets its own department-wise
 * table, then one line per block with the grand total; without it, one
 * department-wise table for everyone.
 */
function budgetBlocks(ws, startRow, groups, departmentTotals) {
  const { split, splitOrder = null } = departmentTotals;
  const all = groups.flatMap((g) => g.records);
  if (!split) return departmentBlock(ws, startRow, all, departmentTotals);
  const blockOf = new Map();
  groups.forEach((g) => {
    const name = split(g.outlet);
    if (!blockOf.has(name)) blockOf.set(name, []);
    blockOf.get(name).push(...g.records);
  });
  const rank = (n) => (splitOrder ? splitOrder.indexOf(n) : 0);
  const blocks = [...blockOf].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
  let row = startRow;
  blocks.forEach(([name, records]) => {
    row = departmentBlock(ws, row, records, departmentTotals, {
      heading: `${name.toUpperCase()} — DEPARTMENT-WISE TOTALS`,
      budgetCol: `${name.toUpperCase()} BUDGET (NET PAY)`,
    }) + 2;
  });
  if (blocks.length > 1) {
    const recordBlock = new Map(blocks.flatMap(([name, records]) => records.map((r) => [r, name])));
    departmentBlock(ws, row, all, departmentTotals, {
      heading: 'TOTAL BUDGET — ' + blocks.map(([n]) => n.toUpperCase()).join(' + '),
      labelCol: 'UNIT',
      labelOf: (r) => recordBlock.get(r),
      order: blocks.map(([n]) => n),
      unit: ['unit', 'units'],
      budgetCol: 'TOTAL BUDGET (NET PAY)',
    });
  }
  return row;
}

/** "How to read": every column, the section it sits in, what it means and its formula. */
function addNotesSheet(wb, name, notes, sections, title, formulas = null) {
  const ws = wb.addWorksheet(name);
  const sectionOf = sectionMap(sections);
  const cols = formulas ? 4 : 3;
  ws.columns = [{ width: 18 }, { width: 34 }, { width: 80 }, ...(formulas ? [{ width: 70 }] : [])];
  ws.mergeCells(1, 1, 1, cols);
  ws.getCell(1, 1).value = `${title} — how to read this sheet`;
  ws.getCell(1, 1).font = { bold: true, size: 14, color: { argb: 'FF1F3864' } };
  if (formulas) {
    ws.mergeCells(2, 1, 2, cols);
    ws.getCell(2, 1).value = 'Columns with a formula are worked out in the sheet: click a cell to see it, or hover over the column header. '
      + 'A line worked out another way (a two-run month, PF switched off, the old PF rule, an arrear deduction) holds the figure itself.';
    ws.getCell(2, 1).font = { italic: true, size: 10, color: { argb: 'FF595959' } };
    ws.getCell(2, 1).alignment = { wrapText: true };
    ws.getRow(2).height = 30;
  }
  const head = ws.getRow(3);
  ['SECTION', 'COLUMN', 'WHAT IT MEANS', ...(formulas ? ['FORMULA IN THE SHEET'] : [])].forEach((h, i) => {
    const c = head.getCell(i + 1);
    c.value = h;
    c.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = HEADER_FILL;
    c.border = BOX;
  });
  notes.forEach(([column, meaning], i) => {
    const s = sectionOf.get(column);
    const row = ws.getRow(4 + i);
    row.getCell(1).value = s?.title || '';
    if (s) {
      row.getCell(1).fill = solid(s.color);
      row.getCell(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
    }
    row.getCell(2).value = column;
    row.getCell(2).font = { bold: true };
    row.getCell(3).value = meaning;
    row.getCell(3).alignment = { wrapText: true, vertical: 'top' };
    if (formulas) {
      row.getCell(4).value = formulas[column] ? `= ${readableFormula(formulas[column])}` : '';
      row.getCell(4).font = { name: 'Consolas', size: 10, color: { argb: 'FF1F3864' } };
      row.getCell(4).alignment = { wrapText: true, vertical: 'top' };
    }
    for (let n = 1; n <= cols; n++) row.getCell(n).border = BOX;
  });
  ws.views = [{ state: 'frozen', ySplit: 3 }];
}

/**
 * Builds the workbook.
 *   groups    [{ outlet: 'Office Staff', records: [{ 'EMP CODE': …, … }] }]
 *   allRecords  the "All Outlets" sheet's lines, in order (default: every
 *             group's records); `allNote` its subtitle note
 *   title    e.g. 'Raniwala Jewellers — Salary Sheet — September 2026'
 *   subtitle  e.g. 'Draft (not processed) · generated 14 Oct 2026'
 *   sections  [{ title: 'EARNINGS', color, tint, keys: ['BASIC', …] }] — the
 *             column order of every sheet; a key no record has is left out
 *   summaryKeys  rupee columns to total per outlet on the Summary sheet
 *   departmentTotals  { ctcKey, budgetKey } — adds a department-wise table
 *             (monthly CTC + budget = net pay) to the Summary sheet; with one
 *             outlet the Summary sheet holds only that table. `split`
 *             (outlet -> block name) + `splitOrder` give each block (e.g.
 *             Factory, Office) its own table plus a total-budget table
 *   strongKeys   columns printed in bold (e.g. NET PAY)
 *   notes     [[column, meaning]] for the "How to read" sheet and the
 *             column headers' hover notes
 *   formulas  { column: '{BASIC} + {HRA}' } — worked out in the employee
 *             sheets as Excel formulas (see evalFormula), shown on the
 *             header notes and the "How to read" sheet
 */
export function buildSalaryWorkbook(ExcelJS, { groups, allRecords = null, allNote = null, title, subtitle, sections, summaryKeys, departmentTotals = null, strongKeys, notes, formulas = null }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'CrewCore HRMS';
  wb.created = new Date();
  const used = new Set();
  const all = groups.flatMap((g) => g.records);
  const present = new Set(all.flatMap((r) => Object.keys(r)));
  const keys = sections.flatMap((s) => s.keys).filter((k) => present.has(k));
  const opts = { sections, strongKeys };
  // Employee sheets: formulas in the cells + a note on every header.
  const lineOpts = { ...opts, formulas, headerNotes: notes ? Object.fromEntries(notes) : null };

  if (groups.length > 1) {
    // Summary: one line per outlet.
    const sumKeys = ['OUTLET', 'EMPLOYEES', ...summaryKeys.filter((k) => present.has(k))];
    const summary = groups.map((g) => ({
      OUTLET: g.outlet,
      EMPLOYEES: g.records.length,
      ...Object.fromEntries(summaryKeys.filter((k) => present.has(k)).map((k) => [k, sumOf(g.records, k)])),
    }));
    const ws = addTableSheet(wb, sheetName('Summary', used), sumKeys, summary, { ...opts, title, subtitle: `${subtitle} · outlet-wise totals`, unit: 'outlets' });
    ws.getColumn(1).width = 28;
    // Department-wise below the outlet table (its total row + 2 blank rows).
    if (departmentTotals) budgetBlocks(ws, TITLE_ROWS + 1 + summary.length + 5, groups, departmentTotals);

    addTableSheet(wb, sheetName('All Outlets', used), keys, allRecords || all, { ...lineOpts, title, subtitle: `${subtitle} · ${allNote || 'all outlets (filter the OUTLET column for one)'}` });
  } else if (departmentTotals) {
    // One outlet: the Summary sheet is the department-wise table alone.
    const ws = wb.addWorksheet(sheetName('Summary', used));
    titleBlock(ws, 4, title, `${subtitle} · department-wise totals`);
    ws.getColumn(1).width = 28;
    ws.getColumn(2).width = 11;
    budgetBlocks(ws, TITLE_ROWS, groups, departmentTotals);
  }
  groups.forEach((g) => {
    // An outlet's sheet has only the columns its lines have (Factory: no OT).
    const has = new Set(g.records.flatMap((r) => Object.keys(r)));
    const outletKeys = (groups.length > 1 ? keys.filter((k) => k !== 'OUTLET') : keys).filter((k) => has.has(k));
    addTableSheet(wb, sheetName(g.outlet, used), outletKeys, g.records, { ...lineOpts, title, subtitle: `${subtitle} · ${g.outlet}` });
  });
  if (notes?.length) addNotesSheet(wb, sheetName('How to read', used), notes.filter(([k]) => present.has(k)), sections, title, formulas);
  return wb;
}

/** Saves an ExcelJS workbook as a download. */
export async function downloadWorkbook(wb, filename) {
  const buffer = await wb.xlsx.writeBuffer();
  const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}
