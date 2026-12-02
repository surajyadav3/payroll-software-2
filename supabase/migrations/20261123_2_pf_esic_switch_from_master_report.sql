-- =============================================================
-- PF / ESIC Yes-No from the Master Report import, carried forward
-- month to month (23 Nov 2026).
--
-- User, 23 Nov 2026: "I selected PF eligible and ESIC, downloaded the sheet,
-- changed some employees from Yes to No and uploaded it — that must change
-- all over the system, in payroll and everywhere pay according to that …
-- and the PF and ESIC status must move on to the next months, as retention
-- does until probation ends." Asked whether the sheet or the compulsory
-- rule wins: "make it like sheet wins — whatever is saved in the sheet and
-- imported must change at all places."
--
-- What this does:
--   employee_payroll_settings.pf_switches / esic_switches: HR's standing
--   decision from an import, as [{ "from": "YYYY-MM", "on": true|false }],
--   sorted by month. The decision in force for a month is the latest entry
--   whose `from` is that month or earlier, and it applies to every later
--   month until HR imports a different value. Months before the first entry
--   follow the salary rules as before. The rule itself lives in JS
--   (src/lib/raniwalaPayroll.js: raniwalaPfStatus / raniwalaEsicStatus):
--   an entry overrides the compulsory PF / ESIC rule and the UAN rule.
--
-- Additive only: no existing data changes.
-- =============================================================

ALTER TABLE public.employee_payroll_settings
  ADD COLUMN IF NOT EXISTS pf_switches   jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS esic_switches jsonb NOT NULL DEFAULT '[]'::jsonb;

CREATE OR REPLACE FUNCTION public.statutory_switches_valid(p jsonb)
 RETURNS boolean
 LANGUAGE sql
 IMMUTABLE
AS $function$
  SELECT jsonb_typeof(p) = 'array'
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) e
        WHERE jsonb_typeof(e) <> 'object'
           OR COALESCE(e->>'from', '') !~ '^\d{4}-(0[1-9]|1[0-2])$'
           OR jsonb_typeof(e->'on') IS DISTINCT FROM 'boolean');
$function$;

ALTER TABLE public.employee_payroll_settings
  DROP CONSTRAINT IF EXISTS employee_payroll_settings_pf_switches_check,
  DROP CONSTRAINT IF EXISTS employee_payroll_settings_esic_switches_check;
ALTER TABLE public.employee_payroll_settings
  ADD CONSTRAINT employee_payroll_settings_pf_switches_check CHECK (public.statutory_switches_valid(pf_switches)),
  ADD CONSTRAINT employee_payroll_settings_esic_switches_check CHECK (public.statutory_switches_valid(esic_switches));
