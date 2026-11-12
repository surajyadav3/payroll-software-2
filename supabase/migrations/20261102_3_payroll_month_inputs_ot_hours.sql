-- =============================================================
-- HR's OT hours per employee per payroll month (2 Nov 2026).
--
-- User: some staff were set up for comp off but are OT people, so HR gives
-- them a fixed number of OT hours for the month instead of comp off.
--
-- payroll_month_inputs.ot_hours: NULL = not set by HR, Run Payroll works the
-- OT hours out from attendance as before. A figure = those are the month's
-- OT hours (Factory: on the Factory OT Sheet), whatever attendance gives.
-- Same RLS as the rest of the table (HR writes, manager reads).
-- =============================================================

ALTER TABLE public.payroll_month_inputs
  ADD COLUMN IF NOT EXISTS ot_hours numeric(6,1);

ALTER TABLE public.payroll_month_inputs
  DROP CONSTRAINT IF EXISTS payroll_month_inputs_ot_check;
ALTER TABLE public.payroll_month_inputs
  ADD CONSTRAINT payroll_month_inputs_ot_check CHECK (ot_hours IS NULL OR (ot_hours >= 0 AND ot_hours <= 500));

NOTIFY pgrst, 'reload schema';
