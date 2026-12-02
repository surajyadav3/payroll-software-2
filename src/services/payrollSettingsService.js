import { supabase } from '@/lib/supabase';

// employee_payroll_settings: what HR decides per employee for payroll —
// father's name, probation completion date, retention rate, monthly TDS and
// whether PF / ESIC apply (see 20261010_7_raniwala_payroll_structure.sql).
// An employee with no row is on the defaults.

// retention_set_at: when HR last chose None / 5% / 10% (null = never decided,
// 20261112_3_retention_decided.sql).
// pf_off_months: 'YYYY-MM' months HR switched PF off for (20261123_1); a UAN
// keeps pf_applicable true, see raniwalaPfStatus.
// pf_switches / esic_switches: HR's Yes / No from a Master Report import,
// [{ from: 'YYYY-MM', on }], carried on to later months (20261123_2, see
// statutorySwitchAt).
const SETTINGS_COLUMNS = 'profile_id, father_name, probation_end_date, retention_percent, retention_set_at, tds_monthly, pf_applicable, esic_applicable, pf_off_months, pf_switches, esic_switches';
const cleanSwitches = (list) => {
  const byMonth = new Map();
  (Array.isArray(list) ? list : []).forEach((e) => {
    if (e && /^\d{4}-(0[1-9]|1[0-2])$/.test(e.from)) byMonth.set(e.from, { from: e.from, on: !!e.on });
  });
  return [...byMonth.values()].sort((a, b) => (a.from < b.from ? -1 : 1));
};

/** Every employee's payroll settings for a tenant, as `{ [profile_id]: row }`. */
export async function fetchPayrollSettings(tenantId) {
  const { data, error } = await supabase
    .from('employee_payroll_settings')
    .select(SETTINGS_COLUMNS)
    .eq('tenant_id', tenantId);
  return { data: Object.fromEntries((data || []).map((r) => [r.profile_id, r])), error };
}

/** One employee's payroll settings row, or null (no row = the defaults). */
export async function fetchEmployeePayrollSettings(profileId) {
  const { data, error } = await supabase
    .from('employee_payroll_settings')
    .select(SETTINGS_COLUMNS)
    .eq('profile_id', profileId)
    .maybeSingle();
  return { data: data || null, error };
}

/**
 * Save part of one employee's payroll settings; fields left out of `patch`
 * keep their value. Returns the saved row.
 */
export async function savePayrollSettings(tenantId, profileId, patch) {
  const row = { profile_id: profileId, tenant_id: tenantId };
  if ('father_name' in patch) row.father_name = String(patch.father_name || '').trim().toUpperCase();
  if ('probation_end_date' in patch) row.probation_end_date = patch.probation_end_date || null;
  // Picking a rate — None included — is HR's decision; the DB stamps a
  // changed rate itself, this also records None picked again.
  if ('retention_percent' in patch) {
    row.retention_percent = Number(patch.retention_percent) || 0;
    row.retention_set_at = new Date().toISOString();
  }
  if ('tds_monthly' in patch) row.tds_monthly = Math.max(0, Number(patch.tds_monthly) || 0);
  if ('pf_applicable' in patch) row.pf_applicable = !!patch.pf_applicable;
  if ('esic_applicable' in patch) row.esic_applicable = !!patch.esic_applicable;
  if ('pf_off_months' in patch) {
    row.pf_off_months = [...new Set((patch.pf_off_months || []).filter((k) => /^\d{4}-(0[1-9]|1[0-2])$/.test(k)))].sort();
  }
  if ('pf_switches' in patch) row.pf_switches = cleanSwitches(patch.pf_switches);
  if ('esic_switches' in patch) row.esic_switches = cleanSwitches(patch.esic_switches);

  const { data, error } = await supabase
    .from('employee_payroll_settings')
    .upsert(row, { onConflict: 'profile_id' })
    .select(SETTINGS_COLUMNS)
    .single();
  return { data, error };
}

// Retention + probation end date from the employee record, for any HR login
// of the tenant — full HR or HR Support, who adds Raniwala's new hires and
// cannot read the rest of the payroll settings (20261123_1).

/** `{ [profile_id]: { retention_percent, retention_set_at, probation_end_date } }`; one employee with `profileId`. */
export async function fetchRetentionSettings(tenantId, profileId = null) {
  const { data, error } = await supabase.rpc('employee_retention_settings', {
    p_tenant_id: tenantId, p_profile_id: profileId,
  });
  return { data: Object.fromEntries((data || []).map((r) => [r.profile_id, r])), error };
}

/**
 * Save an employee's retention (None = 0 / 5 / 10; counts as HR's decision)
 * and / or probation end date. Left out (undefined) = keep what is there.
 */
export async function saveEmployeeRetention(profileId, { retention_percent: percent, probation_end_date: probationEnd } = {}) {
  const { data, error } = await supabase.rpc('set_employee_retention', {
    p_profile_id: profileId,
    p_percent: percent === undefined ? null : Number(percent) || 0,
    p_probation_end_date: probationEnd || null,
  });
  return { data, error };
}
