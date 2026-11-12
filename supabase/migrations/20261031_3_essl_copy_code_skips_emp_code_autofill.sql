-- =============================================================
-- 20261031_3: an account that copies another employee's attendance
-- (profiles.essl_mirror_code, "Copy attendance from ESSL code" on the
-- Employees form) never gets its own ESSL code from its EMP code.
--
-- 20260928_7 fills essl_employee_code := employee_id for Raniwala. A copy
-- account's days are written by attendance_mirror_sync_day (20261023_4); if
-- it also had its own ESSL code the feed would write the same days a second
-- way. So the auto-fill is skipped whenever a copy code is set, and the form
-- saves the copy account with no ESSL code of its own.
--
-- Body is the live definition with one extra condition.
-- =============================================================

CREATE OR REPLACE FUNCTION public.trg_profiles_essl_code_from_emp_code()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE
  v_code text := NULLIF(upper(trim(NEW.employee_id)), '');
BEGIN
  IF NULLIF(trim(NEW.essl_employee_code), '') IS NULL
     AND NULLIF(trim(NEW.essl_mirror_code), '') IS NULL
     AND v_code IS NOT NULL
     AND EXISTS (SELECT 1 FROM tenants t WHERE t.id = NEW.tenant_id AND t.essl_code_is_emp_code)
     AND NOT EXISTS (
       SELECT 1 FROM profiles p
       WHERE p.tenant_id = NEW.tenant_id AND p.essl_employee_code = v_code AND p.id <> NEW.id
     ) THEN
    NEW.essl_employee_code := v_code;
  END IF;
  RETURN NEW;
END;
$function$;
