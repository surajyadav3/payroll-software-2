import { supabase } from '@/lib/supabase';
import { salaryMapAsOf } from '@/lib/salaryAsOf';
import { slipSalaryForMonth } from '@/lib/salaryIncrements';

// Employee salary (monthly gross, CTC, actual gross, and the Gross Advance =
// gross - actual gross, a generated column from 20261019_2) lives in
// employee_salaries, not on the profile, for a tenant with
// tenants.salary_private (Raniwala) — migration 20261014_4. RLS lets HR
// (incl. the HR Support login, 20261021_8) read the tenant's rows and an
// employee read only their own; a manager or HOD gets nothing back. Every
// change is kept in employee_salary_history (payroll HR only).

const SALARY_COLS = 'profile_id, gross, ctc, actual_gross, gross_advance, updated_at';

/** { [profileId]: salaryRow } for the given employees (or the whole tenant). */
export async function fetchSalaryMap(tenantId, profileIds = null) {
  let q = supabase.from('employee_salaries').select(SALARY_COLS).eq('tenant_id', tenantId);
  if (profileIds) {
    if (!profileIds.length) return { data: {}, error: null };
    q = q.in('profile_id', profileIds);
  }
  const { data, error } = await q;
  return { data: Object.fromEntries((data || []).map((s) => [s.profile_id, s])), error };
}

/**
 * Puts each employee's salary on their row the way the rest of the app reads
 * it: `ctc` = monthly gross (what payroll runs on), plus `salary_ctc`,
 * `actual_gross` and `gross_advance`. Rows without a salary row are left as they are, so other
 * tenants (salary still on the profile) are unaffected.
 */
export function mergeSalaries(rows, salaryMap) {
  return (rows || []).map((r) => {
    const s = salaryMap?.[r.id];
    if (!s) return r;
    return {
      ...r,
      ctc: Number(s.gross) || 0,
      salary_ctc: s.ctc == null ? null : Number(s.ctc),
      actual_gross: s.actual_gross == null ? null : Number(s.actual_gross),
      gross_advance: Number(s.gross_advance) || 0,
    };
  });
}

/** A `{ data, error }` employee list with salaries merged in (salary-private tenants only). */
export async function withSalaries(tenant, res) {
  if (!tenant?.salary_private || res?.error || !res?.data?.length) return res;
  const { data: map } = await fetchSalaryMap(tenant.id, res.data.length > 200 ? null : res.data.map((r) => r.id));
  return { ...res, data: mergeSalaries(res.data, map) };
}

// `pending` / `applied_at` (20261112_2): a change saved for a later month.
const REVISION_COLS = 'id, profile_id, gross, ctc, actual_gross, prev_gross, prev_ctc, prev_actual_gross, effective_from, source, note, changed_by, changed_at, pending, applied_at';

/** One employee's salary changes, oldest first (payroll HR only, by RLS). */
export async function fetchEmployeeSalaryRevisions(profileId) {
  const { data, error } = await supabase.from('employee_salary_history')
    .select(REVISION_COLS).eq('profile_id', profileId).order('changed_at').order('id');
  return { data: data || [], error };
}

/**
 * The Increment List's data: every salary change of the tenant and the
 * people they belong to (working or not), in two requests.
 */
export async function fetchIncrementData(tenantId) {
  const [rev, people] = await Promise.all([
    fetchTenantSalaryRevisions(tenantId),
    supabase.from('profiles')
      .select('id, first_name, middle_name, last_name, employee_id, essl_employee_code, department, designation, division, outlet_id, join_date, status, role')
      .eq('tenant_id', tenantId).neq('role', 'superadmin'),
  ]);
  return { data: { revisions: rev.data || [], people: people.data || [] }, error: rev.error || people.error };
}

/** Every salary change of the tenant (payroll HR only, by RLS), paged. */
export async function fetchTenantSalaryRevisions(tenantId) {
  const PAGE = 1000;
  const rows = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from('employee_salary_history')
      .select(REVISION_COLS)
      .eq('tenant_id', tenantId).order('changed_at').order('id').range(from, from + PAGE - 1);
    if (error) return { data: null, error };
    rows.push(...(data || []));
    if (!data || data.length < PAGE) return { data: rows, error: null };
  }
}

/**
 * Like withSalaries, but with the salary in force for a payroll month
 * (`onDate` = the month's last day, 'YYYY-MM-DD'): an increment saved today
 * effective from the 1st of that month counts, one effective from a later
 * month does not (lib/salaryAsOf). Without the history (a login that cannot
 * read it) the current salary is used, as before.
 */
export async function withSalariesAsOf(tenant, res, onDate) {
  if (!tenant?.salary_private || res?.error || !res?.data?.length) return res;
  const [{ data: map }, { data: history }] = await Promise.all([
    fetchSalaryMap(tenant.id, res.data.length > 200 ? null : res.data.map((r) => r.id)),
    fetchTenantSalaryRevisions(tenant.id),
  ]);
  const monthMap = history?.length ? salaryMapAsOf(map, history, onDate) : map;
  const merged = mergeSalaries(res.data, monthMap);
  if (!history?.length) return { ...res, data: merged };
  // What the month's payslip shows: its CTC (`slip_ctc`) and an increment
  // that takes effect in the month (`salary_increment`), see slipSalaryForMonth.
  const byProfile = {};
  history.forEach((h) => { (byProfile[h.profile_id] ||= []).push(h); });
  return {
    ...res,
    data: merged.map((r) => {
      if (!map?.[r.id] && !byProfile[r.id]) return r;
      const { ctc, increment } = slipSalaryForMonth(byProfile[r.id], map?.[r.id] || null, onDate.slice(0, 7));
      return { ...r, slip_ctc: ctc, salary_increment: increment };
    }),
  };
}

/**
 * Set an employee's salary. `null`/`undefined` keeps what is there; 0 clears
 * CTC / actual gross. Only HR may call this (checked in the DB).
 */
export async function setEmployeeSalary({ profileId, gross, ctc, actualGross, effectiveFrom = null, source = 'manual', note = null }) {
  const n = (v) => (v === undefined || v === null || v === '' ? null : Number(v));
  const { data, error } = await supabase.rpc('set_employee_salary', {
    p_profile_id: profileId,
    p_gross: n(gross),
    p_ctc: n(ctc),
    p_actual_gross: n(actualGross),
    p_effective_from: effectiveFrom,
    p_source: source,
    p_note: note,
  });
  return { data, error };
}

/** The signed-in employee's own salary row (or null). */
export async function fetchMySalary(profileId) {
  const { data, error } = await supabase.from('employee_salaries').select(SALARY_COLS).eq('profile_id', profileId).maybeSingle();
  return { data, error };
}

/**
 * Everything HR needs to see an employee's pay over time:
 *   revisions  every salary change (newest first)
 *   months     pay per month: two-run months from payroll_part_runs (each
 *              part, with HR's sheet extras), processed months from payslips
 *   advances   advances with their repayments
 */
export async function fetchSalaryHistory(tenantId, profileId) {
  const [rev, runs, slips, advs] = await Promise.all([
    supabase.from('employee_salary_history')
      .select('id, gross, ctc, actual_gross, gross_advance, prev_gross, prev_ctc, prev_actual_gross, effective_from, source, note, changed_at, pending, changer:profiles!employee_salary_history_changed_by_fkey(first_name, last_name)')
      .eq('profile_id', profileId).order('changed_at', { ascending: false }),
    supabase.from('payroll_part_runs').select('year, month, part, from_date, to_date, pf_rule, lines').eq('tenant_id', tenantId)
      .order('year', { ascending: false }).order('month', { ascending: false }).order('part'),
    supabase.from('payslips').select('id, work_days, total_work_days, gross_earnings, total_deductions, net_pay, breakdown, payrolls!inner(month, year, released_at)')
      .eq('profile_id', profileId),
    supabase.from('advances').select('id, type, amount, emi, paid, balance, status, remarks, created_at, advance_repayments(amount, month, year)')
      .eq('profile_id', profileId).order('created_at', { ascending: false }),
  ]);
  const error = rev.error || runs.error || slips.error || advs.error;
  const parts = (runs.data || []).flatMap((r) => {
    const line = (r.lines || []).find((l) => l.profileId === profileId);
    return line ? [{ ...line, year: r.year, month: r.month, part: r.part, fromDate: r.from_date, toDate: r.to_date }] : [];
  });
  return {
    data: { revisions: rev.data || [], parts, payslips: slips.data || [], advances: advs.data || [] },
    error,
  };
}
