import { supabase } from '@/lib/supabase';

/*
 * Financial Summary (Raniwala Management, 20261126_4 — also open to HR):
 * what payroll paid, month by month and by sector (division), department
 * and outlet. Read-only; everything comes from processed payroll runs.
 * Months here are 1-based, as stored on payrolls.
 */

// PostgREST caps a response at 1000 rows; page through anything bigger.
async function fetchAllPages(build, pageSize = 1000) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) return { data: rows, error };
    rows.push(...(data || []));
    if (!data || data.length < pageSize) return { data: rows, error: null };
  }
}

const num = (v) => Number(v) || 0;

/**
 * Every processed month with its company totals (both country-group runs
 * of a month are added together), newest first.
 */
export async function fetchPayrollMonths(tenantId) {
  const { data: runs, error } = await supabase
    .from('payrolls')
    .select('id, month, year, country_group, status, released_at')
    .eq('tenant_id', tenantId)
    .order('year', { ascending: false })
    .order('month', { ascending: false });
  if (error) return { data: [], error };
  if (!runs?.length) return { data: [], error: null };

  const ids = runs.map((r) => r.id);
  const { data: slips, error: slipErr } = await fetchAllPages(() => supabase
    .from('payslips')
    .select('payroll_id, gross_earnings, total_deductions, advance_deduction, net_pay, pf_er:breakdown->raniwala->pfEmployer, esic_er:breakdown->raniwala->esicEmployer')
    .in('payroll_id', ids)
    .order('id'));

  const byRun = new Map(runs.map((r) => [r.id, r]));
  const months = new Map();
  runs.forEach((r) => {
    const key = `${r.year}-${r.month}`;
    if (!months.has(key)) {
      months.set(key, {
        key, year: r.year, month: r.month, runIds: [], released: true,
        headcount: 0, gross: 0, deductions: 0, advance: 0, net: 0, employerPf: 0, employerEsic: 0,
      });
    }
    const m = months.get(key);
    m.runIds.push(r.id);
    if (!r.released_at) m.released = false;
  });
  (slips || []).forEach((s) => {
    const run = byRun.get(s.payroll_id);
    const m = run && months.get(`${run.year}-${run.month}`);
    if (!m) return;
    m.headcount += 1;
    m.gross += num(s.gross_earnings);
    m.deductions += num(s.total_deductions);
    m.advance += num(s.advance_deduction);
    m.net += num(s.net_pay);
    m.employerPf += num(s.pf_er);
    m.employerEsic += num(s.esic_er);
  });
  const list = [...months.values()].map((m) => ({ ...m, employerCost: m.gross + m.employerPf + m.employerEsic }));
  return { data: list, error: slipErr };
}

/**
 * One month in full: its payslips, plus who is in which sector / department
 * / outlet today, the outlets, and the Factory OT HR released for it
 * (paid outside the payslip, ot_payments).
 */
export async function fetchMonthDetail(tenantId, runIds, year, month) {
  const [slips, directory, outlets, ot] = await Promise.all([
    fetchAllPages(() => supabase.from('payslips').select('*').in('payroll_id', runIds).order('id')),
    fetchAllPages(() => supabase.from('profile_directory')
      .select('id, employee_id, first_name, middle_name, last_name, department, designation, division, outlet_id, outlet_location')
      .eq('tenant_id', tenantId).order('id')),
    supabase.from('outlets').select('id, name').eq('tenant_id', tenantId),
    supabase.from('ot_payments').select('profile_id, hours, pay').eq('tenant_id', tenantId).eq('year', year).eq('month', month),
  ]);
  return {
    slips: slips.data || [],
    directory: directory.data || [],
    outlets: outlets.data || [],
    ot: ot.data || [],
    error: slips.error || directory.error || outlets.error || ot.error || null,
  };
}
