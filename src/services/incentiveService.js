import { supabase } from '@/lib/supabase';

// monthly_incentives (20261126_2, Raniwala): a monthly amount HR sets per
// employee, paid every month from from_year/from_month until HR removes it
// (to_year/to_month = the last month paid). Run Payroll pays it as an arrear
// on the month's paid days (calcRaniwalaPay). Full HR only (RLS).
// Months here are 1-based, as stored.

export async function listMonthlyIncentives(tenantId) {
  const { data, error } = await supabase
    .from('monthly_incentives')
    .select('*')
    .eq('tenant_id', tenantId)
    .order('created_at', { ascending: true });
  return { data: data || [], error };
}

export async function createMonthlyIncentive(tenantId, createdBy, { profile_id, amount, remark, from_year, from_month }) {
  const { error } = await supabase.from('monthly_incentives').insert([{
    tenant_id: tenantId, profile_id, amount, remark: remark || '', from_year, from_month, created_by: createdBy,
  }]);
  return { error };
}

export async function updateMonthlyIncentive(id, patch) {
  const { error } = await supabase.from('monthly_incentives')
    .update({ ...patch, updated_at: new Date().toISOString() }).eq('id', id);
  return { error };
}

export async function deleteMonthlyIncentive(id) {
  const { error } = await supabase.from('monthly_incentives').delete().eq('id', id);
  return { error };
}
