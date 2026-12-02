-- =============================================================
-- Paid days: one figure on the HR portal, HR Support and the employee
-- (21 Nov 2026).
--
-- Reported: SHIVANI SONI, Oct 2026 — HR Support showed 30 paid days, the
-- HR portal 29. HR had set 29 on Run Payroll and the payslip (released)
-- says 29 of 31. month_paid_days (20261103_1) gave HR Support NULL ("no
-- payroll"), so its Employee Calendar fell back to attendance alone (30).
-- Low Attendance had the same gap: HR Support can't read `payslips`
-- (restrictive "hr support: no payroll" policy, 20261012_1), so the
-- payslip's days never reached it.
--
-- Paid days are attendance, not pay: only day counts come back here, never
-- an amount, so HR Support still sees no payroll.
--
-- 1. month_paid_days: HR Support reads it like HR, and the employee reads
--    the payslip's days as soon as the payslip is processed (was: only once
--    released). Every screen then follows the same order — payslip, else
--    HR's figure less late days, else attendance — on the same numbers:
--    web Employee Calendar (HR + HR Support), web My Attendance, the app.
-- 2. month_payslip_days(year, month): the payslip days of the whole
--    company for the Low Attendance page, readable by HR Support too.
--
-- Mobile app: nothing to do — it calls month_paid_days.
-- =============================================================

CREATE OR REPLACE FUNCTION public.month_paid_days(p_profile_id uuid, p_year integer, p_month integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH who AS (
    SELECT p_profile_id = auth.uid() AS self,
           (my_role() IN ('admin', 'superadmin')
             AND EXISTS (SELECT 1 FROM profiles WHERE id = p_profile_id AND tenant_id = my_tenant_id())) AS hr
  )
  SELECT jsonb_build_object(
    'hr_paid_days', (SELECT i.paid_days FROM payroll_month_inputs i
                      WHERE i.profile_id = p_profile_id AND i.year = p_year AND i.month = p_month),
    'hr_late_days', (SELECT i.late_days FROM payroll_month_inputs i
                      WHERE i.profile_id = p_profile_id AND i.year = p_year AND i.month = p_month),
    'slip_paid_days', s.work_days,
    'slip_month_days', s.total_work_days
  )
  FROM who
  LEFT JOIN LATERAL (
    SELECT ps.work_days, ps.total_work_days
      FROM payslips ps
      JOIN payrolls pr ON pr.id = ps.payroll_id
     WHERE ps.profile_id = p_profile_id AND pr.year = p_year AND pr.month = p_month
     ORDER BY ps.created_at DESC
     LIMIT 1
  ) s ON true
  WHERE who.self OR who.hr;
$function$;

REVOKE ALL ON FUNCTION public.month_paid_days(uuid, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.month_paid_days(uuid, integer, integer) TO authenticated;

-- The latest processed payslip's days per employee of the caller's company,
-- for one month (1-12). HR and HR Support only; days, no amounts.
CREATE OR REPLACE FUNCTION public.month_payslip_days(p_year integer, p_month integer)
 RETURNS TABLE (profile_id uuid, work_days numeric, total_work_days numeric)
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT DISTINCT ON (ps.profile_id) ps.profile_id, ps.work_days::numeric, ps.total_work_days::numeric
    FROM payslips ps
    JOIN payrolls pr ON pr.id = ps.payroll_id
   WHERE my_role() IN ('admin', 'superadmin')
     AND ps.tenant_id = my_tenant_id()
     AND pr.year = p_year AND pr.month = p_month
   ORDER BY ps.profile_id, ps.created_at DESC;
$function$;

REVOKE ALL ON FUNCTION public.month_payslip_days(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.month_payslip_days(integer, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';
