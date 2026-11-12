-- =============================================================
-- Employee sees their own OT hours for a month in the app (2 Nov 2026).
--
-- User: Raniwala employees must see their OT hours in the app's
-- Attendance log. Day by day the app works OT out from the day's hours
-- (same slabs as Run Payroll). Where HR set the month's OT hours on Run
-- Payroll (payroll_month_inputs.ot_hours, 20261102_3) that figure is what
-- payroll pays, so the app shows it.
--
-- payroll_month_inputs is HR-only (it also holds HR's draft paid days and
-- late days), so the employee reads just this one number for themselves
-- through this function. NULL = HR did not set one.
-- =============================================================

CREATE OR REPLACE FUNCTION public.my_month_ot_hours(p_year integer, p_month integer)
 RETURNS numeric
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT ot_hours
  FROM payroll_month_inputs
  WHERE profile_id = auth.uid()
    AND year = p_year
    AND month = p_month;   -- 1..12
$function$;

REVOKE ALL ON FUNCTION public.my_month_ot_hours(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_month_ot_hours(integer, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';
