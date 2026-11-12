-- =============================================================
-- Paid days HR sets reach every screen live (3 Nov 2026).
--
-- User: the paid days HR changes on the Low Attendance page must be synced
-- with Run Payroll at once, and with the employee too.
--
-- Run Payroll, the Low Attendance page, HR's Employee Calendar, the
-- employee's My Attendance (web) and the app's Attendance tab all read the
-- month's figure from payroll_month_inputs (20261101_1, read through
-- month_paid_days 20261103_1 for the employee). Each now listens for
-- changes to it (Supabase realtime), so a figure saved on one screen shows
-- on the others without a reload.
--
-- 1. payroll_month_inputs joins the supabase_realtime publication. Writes
--    are rare (HR typing paid / late days / OT hours), so the extra load is
--    a few events a day.
-- 2. An employee may read their own rows (realtime only delivers rows the
--    subscriber can SELECT). Nothing new is shown: month_paid_days and
--    my_month_ot_hours already return these figures to the employee.
-- =============================================================

DROP POLICY IF EXISTS "payroll_month_inputs: employee reads own" ON public.payroll_month_inputs;
CREATE POLICY "payroll_month_inputs: employee reads own" ON public.payroll_month_inputs
  FOR SELECT TO authenticated
  USING (profile_id = (SELECT auth.uid()));

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_publication_tables
     WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'payroll_month_inputs'
  ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE public.payroll_month_inputs;
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';
