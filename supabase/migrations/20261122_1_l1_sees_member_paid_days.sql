-- =============================================================
-- L1 SPOC sees the paid days of their own people (22 Nov 2026).
--
-- "do it only paid day for only who are under that particular L1 so l1 can
-- tell the employee about their paid days of a month."
--
-- An L1 (20261024_1) looks after employees who can't use CrewCore. They
-- could see the member's attendance, but not the Paid Days figure the
-- employee sees on My Attendance / My Payslips. Now they get the same one:
-- payslip days, else HR's Run Payroll days less late days, else attendance.
--
-- Only day counts, never an amount (month_paid_days returns no money), and
-- only for the people whose l1_spoc_id is this user (my_l1_member_ids: active
-- members, same company via trg_profiles_l1_spoc_guard).
--
-- 1. month_paid_days: answers for the caller's L1 members too.
-- 2. leave_sandwich_days: the L1 reads their members' rows (date + paid flag),
--    which the attendance figure needs — same rule as "attendance: l1 sees
--    own people".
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
             AND EXISTS (SELECT 1 FROM profiles WHERE id = p_profile_id AND tenant_id = my_tenant_id())) AS hr,
           (p_profile_id = ANY (my_l1_member_ids())) AS l1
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
  WHERE who.self OR who.hr OR who.l1;
$function$;

REVOKE ALL ON FUNCTION public.month_paid_days(uuid, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.month_paid_days(uuid, integer, integer) TO authenticated;

DROP POLICY IF EXISTS "leave_sandwich_days: l1 sees own people" ON public.leave_sandwich_days;
CREATE POLICY "leave_sandwich_days: l1 sees own people" ON public.leave_sandwich_days
  FOR SELECT TO authenticated
  USING (profile_id = ANY ((SELECT my_l1_member_ids())::uuid[]));

NOTIFY pgrst, 'reload schema';
