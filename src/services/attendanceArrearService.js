import { supabase } from '@/lib/supabase';

// attendance_arrear_reviews (20261121_3): full HR's decision on a processed
// month whose attendance now gives other paid days than the payslip.
// approved = an "Arrear" pay item due in a later payroll month; dismissed =
// the payslip stands. HR only (RLS); HR Support and employees read nothing.

/** The month's reviews (`month` 0-based) as `{ [profileId]: row }`. */
export async function fetchAttendanceArrearReviews(tenantId, month, year) {
  const { data, error } = await supabase
    .from('attendance_arrear_reviews')
    .select('*')
    .eq('tenant_id', tenantId)
    .eq('year', year)
    .eq('month', month + 1);
  return { data: Object.fromEntries((data || []).map((r) => [r.profile_id, r])), error };
}

/**
 * HR approves a difference: an "Arrear" salary_additions row (earning when
 * days are owed, deduction when overpaid) due in `arrearMonth` / `arrearYear`
 * (`arrearMonth` 0-based), and the review that points at it. The review is
 * written first, so a second click or a second HR can't add the arrear twice
 * (one review per employee per month); if the arrear can't be added the
 * review is taken back.
 */
export async function approveAttendanceArrear(tenantId, hrId, {
  profileId, month, year, attendanceDays, paidDays, diffDays, amount, arrearMonth, arrearYear, reason,
}) {
  const review = {
    tenant_id: tenantId, profile_id: profileId, year, month: month + 1,
    attendance_days: attendanceDays, paid_days: paidDays, diff_days: diffDays, amount,
    decision: 'approved', arrear_month: arrearMonth + 1, arrear_year: arrearYear,
    note: reason, decided_by: hrId, decided_at: new Date().toISOString(), salary_addition_id: null,
  };
  // A stale review (its arrear was removed on the Arrears tab) is replaced.
  await supabase.from('attendance_arrear_reviews').delete()
    .eq('profile_id', profileId).eq('year', year).eq('month', month + 1).is('salary_addition_id', null).eq('decision', 'approved');
  const { data: rev, error: revErr } = await supabase.from('attendance_arrear_reviews').insert([review]).select('id').single();
  if (revErr) {
    return { error: revErr.code === '23505' ? new Error('Already decided — reload the page') : revErr };
  }
  const { data: add, error: addErr } = await supabase.from('salary_additions').insert([{
    tenant_id: tenantId,
    profile_id: profileId,
    component_name: 'Arrear',
    category: diffDays < 0 ? 'deduction' : 'earning',
    amount,
    is_recurring: false,
    effective_month: arrearMonth + 1,
    effective_year: arrearYear,
    reason,
    status: 'Approved',
    created_by: hrId,
  }]).select('id').single();
  if (addErr) {
    await supabase.from('attendance_arrear_reviews').delete().eq('id', rev.id);
    return { error: addErr };
  }
  const { error } = await supabase.from('attendance_arrear_reviews').update({ salary_addition_id: add.id }).eq('id', rev.id);
  return { error };
}

/** HR keeps the payslip as it is: the difference is closed with no arrear. */
export async function dismissAttendanceArrear(tenantId, hrId, { profileId, month, year, attendanceDays, paidDays, diffDays, note = '' }) {
  const { error } = await supabase.from('attendance_arrear_reviews').upsert([{
    tenant_id: tenantId, profile_id: profileId, year, month: month + 1,
    attendance_days: attendanceDays, paid_days: paidDays, diff_days: diffDays, amount: 0,
    decision: 'dismissed', arrear_month: null, arrear_year: null, salary_addition_id: null,
    note, decided_by: hrId, decided_at: new Date().toISOString(),
  }], { onConflict: 'profile_id,year,month' });
  return { error };
}

/**
 * Open the difference again. An approved arrear that is still due is removed
 * with it; one already paid in a payslip can't be undone here.
 */
export async function reopenAttendanceArrear(review) {
  if (review.salary_addition_id) {
    const { error } = await supabase.from('salary_additions').delete()
      .eq('id', review.salary_addition_id).neq('status', 'Paid');
    if (error) return { error };
  }
  const { error } = await supabase.from('attendance_arrear_reviews').delete().eq('id', review.id);
  return { error };
}

/** Status of the arrears the reviews added: `{ [salaryAdditionId]: status }`. */
export async function fetchArrearStatuses(ids) {
  if (!ids.length) return { data: {}, error: null };
  const { data, error } = await supabase.from('salary_additions').select('id, status').in('id', ids);
  return { data: Object.fromEntries((data || []).map((r) => [r.id, r.status])), error };
}
