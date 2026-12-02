-- =============================================================
-- Raniwala: PF follows the UAN, a month-wise PF switch, and retention
-- from the employee record for HR Support (23 Nov 2026).
--
-- User, 23 Nov 2026:
--   1. "In the master report PF & ESIC enabled is No for all employees,
--      even for employees whose UAN number is updated. If UAN no is filled
--      for an employee his PF is on for forever; HR can turn off
--      particularly for a month if she wants, but as default if UAN is
--      present mark that PF on in sheet and on system."
--      + "If UAN present means PF on" and "the compulsory rule stays":
--      PF for a Basic of Rs.25,000 or less is compulsory every month
--      (HR, 9-13 Nov 2026), so a month can be switched off only above that.
--   2. "We chose the option of Retention while adding an employee, it's not
--      reflecting in the downloaded sheet."
--
-- Why it happened:
--   1. The Raniwala employee form has no Compliance tick, so every save
--      wrote profiles.pf_enabled = false; the Master Report printed that.
--      Payroll reads employee_payroll_settings.pf_applicable instead, which
--      HR had unticked for 2 employees with a UAN (Basic above Rs.25,000),
--      so their PF was really not deducted.
--   2. Raniwala adds every hire from the HR Support login, and the employee
--      form hid Retention from it: employee_payroll_settings is under the
--      "hr support: no payroll" policy (20261012_1). 5 hires since 6 Nov
--      have no retention at all. HR Support already sets the salary on the
--      employee record ("employee HR", 20261021_8); retention and the
--      probation end date on that record now go the same way, through two
--      functions. Everything else in payroll stays closed to HR Support.
--
-- What this does:
--   a. employee_payroll_settings.pf_off_months: months ('YYYY-MM') HR
--      switched PF off for this employee. The rules on which month may be
--      off live with the salary rules (src/lib/raniwalaPayroll.js,
--      raniwalaPfStatus): never where PF is compulsory.
--   b. Raniwala, a UAN on the profile:
--        - profiles.pf_enabled = true (and false once the UAN is cleared),
--        - employee_payroll_settings.pf_applicable is kept true: HR cannot
--          switch PF off for good, only for a month (a).
--   c. set_employee_retention() / employee_retention_settings(): read and
--      set retention + probation end date, for any HR login of the tenant
--      (full HR or HR Support) or the superadmin.
--   d. Backfill: pf_enabled for the 79 active employees with a UAN, and
--      pf_applicable back on for the 2 above.
--
-- Other tenants: unchanged (b only acts on Raniwala).
-- =============================================================


-- ── a. Month-wise PF switch ─────────────────────────────────────────────────
ALTER TABLE public.employee_payroll_settings
  ADD COLUMN IF NOT EXISTS pf_off_months text[] NOT NULL DEFAULT '{}';

ALTER TABLE public.employee_payroll_settings
  DROP CONSTRAINT IF EXISTS employee_payroll_settings_pf_off_months_check;
ALTER TABLE public.employee_payroll_settings
  ADD CONSTRAINT employee_payroll_settings_pf_off_months_check
  CHECK (array_to_string(pf_off_months, ',') ~ '^(\d{4}-(0[1-9]|1[0-2])(,|$))*$');


-- ── b. A UAN keeps PF on ────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.raniwala_is_tenant(p_tenant uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (SELECT 1 FROM tenants WHERE id = p_tenant AND company_name ILIKE '%Raniwala%');
$function$;
REVOKE ALL ON FUNCTION public.raniwala_is_tenant(uuid) FROM PUBLIC, anon;

-- profiles: pf_enabled = "a UAN is on file" for Raniwala.
CREATE OR REPLACE FUNCTION public.trg_profiles_raniwala_pf_from_uan()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF raniwala_is_tenant(NEW.tenant_id) THEN
    NEW.pf_enabled := btrim(COALESCE(NEW.pf_number, '')) <> '';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_profiles_raniwala_pf_from_uan() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS profiles_raniwala_pf_from_uan ON public.profiles;
CREATE TRIGGER profiles_raniwala_pf_from_uan
  BEFORE INSERT OR UPDATE OF pf_number, pf_enabled ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.trg_profiles_raniwala_pf_from_uan();

-- profiles: a UAN filled in turns HR's "PF applies" back on.
CREATE OR REPLACE FUNCTION public.trg_profiles_raniwala_uan_pf_applicable()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF btrim(COALESCE(NEW.pf_number, '')) <> '' AND raniwala_is_tenant(NEW.tenant_id) THEN
    UPDATE employee_payroll_settings SET pf_applicable = true
     WHERE profile_id = NEW.id AND pf_applicable = false;
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_profiles_raniwala_uan_pf_applicable() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS profiles_raniwala_uan_pf_applicable ON public.profiles;
CREATE TRIGGER profiles_raniwala_uan_pf_applicable
  AFTER INSERT OR UPDATE OF pf_number ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.trg_profiles_raniwala_uan_pf_applicable();

-- employee_payroll_settings: with a UAN, PF applies (only a month can be off);
-- the off months are kept unique and in order.
CREATE OR REPLACE FUNCTION public.trg_employee_payroll_settings_pf()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  NEW.pf_off_months := COALESCE(
    (SELECT array_agg(DISTINCT m ORDER BY m) FROM unnest(NEW.pf_off_months) m WHERE m IS NOT NULL),
    '{}'::text[]);
  IF NEW.pf_applicable = false AND EXISTS (
       SELECT 1 FROM profiles p
        WHERE p.id = NEW.profile_id
          AND btrim(COALESCE(p.pf_number, '')) <> ''
          AND raniwala_is_tenant(p.tenant_id)) THEN
    NEW.pf_applicable := true;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_employee_payroll_settings_pf() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS employee_payroll_settings_pf ON public.employee_payroll_settings;
CREATE TRIGGER employee_payroll_settings_pf
  BEFORE INSERT OR UPDATE ON public.employee_payroll_settings
  FOR EACH ROW EXECUTE FUNCTION public.trg_employee_payroll_settings_pf();


-- ── c. Retention from the employee record (full HR and HR Support) ──────────
-- NULL = leave as it is. A rate passed (None = 0 included) is HR's decision,
-- so it is stamped retention_set_at even when unchanged.
CREATE OR REPLACE FUNCTION public.set_employee_retention(
  p_profile_id uuid,
  p_percent numeric DEFAULT NULL,
  p_probation_end_date date DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tenant uuid;
  v_row    employee_payroll_settings;
BEGIN
  SELECT tenant_id INTO v_tenant FROM profiles WHERE id = p_profile_id;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;
  IF NOT (my_role() = 'superadmin' OR (my_is_employee_hr() AND my_tenant_id() = v_tenant)) THEN
    RAISE EXCEPTION 'Only HR can set retention';
  END IF;
  IF p_percent IS NOT NULL AND p_percent NOT IN (0, 5, 10) THEN
    RAISE EXCEPTION 'Retention is None, 5%% or 10%%';
  END IF;

  INSERT INTO employee_payroll_settings AS s (profile_id, tenant_id, retention_percent, retention_set_at, probation_end_date)
  VALUES (
    p_profile_id, v_tenant, COALESCE(p_percent, 0),
    CASE WHEN p_percent IS NOT NULL THEN now() END,
    p_probation_end_date
  )
  ON CONFLICT (profile_id) DO UPDATE SET
    retention_percent  = COALESCE(p_percent, s.retention_percent),
    retention_set_at   = CASE WHEN p_percent IS NOT NULL THEN now() ELSE s.retention_set_at END,
    probation_end_date = COALESCE(p_probation_end_date, s.probation_end_date)
  RETURNING * INTO v_row;

  RETURN jsonb_build_object(
    'profile_id', v_row.profile_id,
    'retention_percent', v_row.retention_percent,
    'retention_set_at', v_row.retention_set_at,
    'probation_end_date', v_row.probation_end_date);
END;
$function$;
REVOKE ALL ON FUNCTION public.set_employee_retention(uuid, numeric, date) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_employee_retention(uuid, numeric, date) TO authenticated;

-- Retention + probation end date of a tenant's employees (one, with
-- p_profile_id). Rows exist only for employees HR ever saved settings for.
CREATE OR REPLACE FUNCTION public.employee_retention_settings(p_tenant_id uuid, p_profile_id uuid DEFAULT NULL)
 RETURNS TABLE (profile_id uuid, retention_percent numeric, retention_set_at timestamptz, probation_end_date date)
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT (my_role() = 'superadmin' OR (my_is_employee_hr() AND my_tenant_id() = p_tenant_id)) THEN
    RAISE EXCEPTION 'Only HR can read retention';
  END IF;
  RETURN QUERY
    SELECT s.profile_id, s.retention_percent, s.retention_set_at, s.probation_end_date
      FROM employee_payroll_settings s
     WHERE s.tenant_id = p_tenant_id
       AND (p_profile_id IS NULL OR s.profile_id = p_profile_id);
END;
$function$;
REVOKE ALL ON FUNCTION public.employee_retention_settings(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.employee_retention_settings(uuid, uuid) TO authenticated;


-- ── d. Backfill ─────────────────────────────────────────────────────────────
UPDATE public.profiles p SET pf_enabled = true
 WHERE raniwala_is_tenant(p.tenant_id)
   AND btrim(COALESCE(p.pf_number, '')) <> ''
   AND p.pf_enabled IS DISTINCT FROM true;

UPDATE public.employee_payroll_settings s SET pf_applicable = true
  FROM public.profiles p
 WHERE p.id = s.profile_id
   AND raniwala_is_tenant(p.tenant_id)
   AND btrim(COALESCE(p.pf_number, '')) <> ''
   AND s.pf_applicable = false;
