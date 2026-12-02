import { supabase } from '@/lib/supabase';

// payroll_month_inputs (20261101_1): what HR types on Run Payroll for one
// employee and one month — paid days, late deduction days and OT hours
// (ot_hours, 20261102_3). NULL = not set
// by HR, the page uses its own figure. Saved as HR types, so a reload, a
// login refresh or another browser shows the same figures.

/** HR's inputs for a month, as `{ paidDays, lateDays, otHours }` (each `{ [id]: n }`). `month` is 0-based. */
export async function fetchPayrollMonthInputs(tenantId, month, year) {
  const { data, error } = await supabase
    .from('payroll_month_inputs')
    .select('profile_id, paid_days, late_days, ot_hours')
    .eq('tenant_id', tenantId)
    .eq('year', year)
    .eq('month', month + 1);
  const paidDays = {};
  const lateDays = {};
  const otHours = {};
  (data || []).forEach((r) => {
    if (r.paid_days !== null) paidDays[r.profile_id] = Number(r.paid_days);
    if (r.late_days !== null) lateDays[r.profile_id] = Number(r.late_days);
    if (r.ot_hours !== null) otHours[r.profile_id] = Number(r.ot_hours);
  });
  return { data: { paidDays, lateDays, otHours }, error };
}

/**
 * Save HR's inputs for several employees in one request.
 * `rows` = [{ profile_id, paid_days?, late_days?, ot_hours? }]; a field left out keeps
 * its saved value, null clears it (back to the page's own figure).
 */
export async function savePayrollMonthInputs(tenantId, month, year, rows) {
  if (!rows.length) return { error: null };
  // One upsert per set of columns, so a field left out is not wiped.
  const groups = {};
  rows.forEach((r) => {
    const cols = ['paid_days', 'late_days', 'ot_hours'].filter((c) => c in r);
    (groups[cols.join(',')] ||= []).push({
      profile_id: r.profile_id, tenant_id: tenantId, year, month: month + 1,
      ...Object.fromEntries(cols.map((c) => [c, r[c]])),
    });
  });
  for (const list of Object.values(groups)) {
    const { error } = await supabase.from('payroll_month_inputs').upsert(list, { onConflict: 'profile_id,year,month' });
    if (error) return { error };
  }
  return { error: null };
}

/**
 * The paid days payroll uses for one employee and month (`month` 0-based),
 * through month_paid_days (20261103_1) so an employee can read their own:
 * `{ hrPaidDays, hrLateDays, slipPaidDays, slipMonthDays }` (each a number
 * or null). HR's paid days are before the late deduction days; the slip's
 * are final. HR, HR Support and the employee all get the same figures
 * (20261121_2), so every screen shows one paid-days number. null
 * when nothing could be read (no access, or the DB function is not there yet).
 */
export async function fetchMonthPaidDays(profileId, month, year) {
  const { data, error } = await supabase.rpc('month_paid_days', { p_profile_id: profileId, p_year: year, p_month: month + 1 });
  if (error || !data) return null;
  const num = (v) => (v === null || v === undefined ? null : Number(v));
  return {
    hrPaidDays: num(data.hr_paid_days),
    hrLateDays: num(data.hr_late_days),
    slipPaidDays: num(data.slip_paid_days),
    slipMonthDays: num(data.slip_month_days),
  };
}

/**
 * Paid days on the month's processed payslips (`month` 0-based), as
 * `{ [profileId]: { paidDays, monthDays } }` — only the two numbers, not the
 * whole slip. Through month_payslip_days (20261121_2) so HR Support, which
 * can't read payslips, gets the same days as HR; the direct read (HR only,
 * payslips RLS) is the fallback while that function is not deployed.
 */
export async function fetchMonthPayslipDays(tenantId, month, year) {
  const rpc = await supabase.rpc('month_payslip_days', { p_year: year, p_month: month + 1 });
  if (!rpc.error) {
    const out = {};
    (rpc.data || []).forEach((s) => {
      out[s.profile_id] = { paidDays: Number(s.work_days), monthDays: s.total_work_days ? Number(s.total_work_days) : null };
    });
    return { data: out, error: null };
  }
  const { data, error } = await supabase
    .from('payslips')
    .select('profile_id, work_days, total_work_days, created_at, payrolls!inner(month, year)')
    .eq('tenant_id', tenantId)
    .eq('payrolls.month', month + 1)
    .eq('payrolls.year', year)
    .order('created_at');
  const out = {};
  (data || []).forEach((s) => {
    out[s.profile_id] = { paidDays: Number(s.work_days), monthDays: s.total_work_days ? Number(s.total_work_days) : null };
  });
  return { data: out, error };
}

/**
 * Live changes to payroll_month_inputs (realtime, 20261103_2): HR's paid
 * days / late days / OT hours saved from Run Payroll or the Low Attendance
 * page. Pass `profileId` for one employee (their own screen, or HR's view of
 * them), else `tenantId` for the whole company (HR pages). `onChange(row)`
 * gets the saved row (`profile_id, year, month (1-12), paid_days,
 * late_days, ot_hours`). Returns the unsubscribe function.
 */
export function subscribePayrollMonthInputs({ tenantId, profileId }, onChange) {
  if (!tenantId && !profileId) return () => {};
  const filter = profileId ? `profile_id=eq.${profileId}` : `tenant_id=eq.${tenantId}`;
  const channel = supabase
    .channel(`payroll-month-inputs-${profileId || tenantId}-${Math.random().toString(36).slice(2, 8)}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'payroll_month_inputs', filter }, (payload) => {
      const row = payload.new && Object.keys(payload.new).length ? payload.new : null;
      if (row) onChange(row);
    })
    .subscribe();
  return () => { supabase.removeChannel(channel); };
}
