-- Raniwala retention: remember WHEN HR decided an employee's retention.
--
-- employee_payroll_settings.retention_percent defaults to 0, so "HR chose
-- None" and "nobody ever filled it" looked the same. User, 12 Nov 2026: every
-- employee on probation (6 months is mandatory) must have retention decided —
-- the web asks for it until it is filled.
--
-- retention_set_at = the moment HR last chose None / 5% / 10%. Null = never
-- decided. The web sends it with every retention save (also when None is
-- picked again); this trigger stamps it on its own whenever the rate changes,
-- so no writer can change the rate without it.
--
-- Additive only: one nullable column + the existing stamp trigger function
-- with two extra lines. Backfill: rows where HR already acted (a rate or a
-- probation date set — 18 Raniwala rows on 12 Nov) count as decided at their
-- last edit; the trigger is off for that UPDATE so updated_at / updated_by
-- keep who really edited them.

ALTER TABLE public.employee_payroll_settings
  ADD COLUMN IF NOT EXISTS retention_set_at timestamptz;

COMMENT ON COLUMN public.employee_payroll_settings.retention_set_at IS
  'When HR last chose the retention rate (None / 5% / 10%). Null = never decided.';

CREATE OR REPLACE FUNCTION public.trg_employee_payroll_settings_stamp()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- Definer, so the check sees the profile whoever is writing; who may write
  -- is the policies' business.
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = NEW.profile_id AND tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'This employee does not belong to the company';
  END IF;
  NEW.father_name := btrim(COALESCE(NEW.father_name, ''));
  -- A changed (or newly set) retention rate is always a decision.
  IF (TG_OP = 'INSERT' AND COALESCE(NEW.retention_percent, 0) <> 0)
     OR (TG_OP = 'UPDATE' AND NEW.retention_percent IS DISTINCT FROM OLD.retention_percent) THEN
    NEW.retention_set_at := now();
  END IF;
  NEW.updated_by  := auth.uid();
  NEW.updated_at  := now();
  RETURN NEW;
END;
$function$;

ALTER TABLE public.employee_payroll_settings DISABLE TRIGGER employee_payroll_settings_stamp;
UPDATE public.employee_payroll_settings
   SET retention_set_at = updated_at
 WHERE retention_set_at IS NULL
   AND (COALESCE(retention_percent, 0) <> 0 OR probation_end_date IS NOT NULL);
ALTER TABLE public.employee_payroll_settings ENABLE TRIGGER employee_payroll_settings_stamp;
