-- =============================================================
-- HR's Run Payroll inputs saved per employee per month (1 Nov 2026).
--
-- User: HR types paid days, late deduction days, arrears and details on
-- Run Payroll, and after some time it goes back to the old figures. Make
-- whatever HR sets stay, saved as soon as it is typed - no button.
--
-- Before: the paid days HR typed lived only on the screen (worked out again
-- from attendance on every reload, and every hourly login refresh reloads
-- the page's data), and the late deduction days only in that one browser.
--
-- payroll_month_inputs keeps them: one row per employee per payroll month.
-- NULL = not set by HR, the page uses its own figure. The web saves a row
-- as HR types (debounced) and lays it over the worked-out figures on load.
-- Process Payroll still stores the figures in the payslip as before.
--
-- Who: tenant admin (HR) reads and writes their company's rows, a manager
-- of the company reads them (Run Payroll is read-only for managers).
-- =============================================================

CREATE TABLE IF NOT EXISTS public.payroll_month_inputs (
  profile_id  uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  year        integer NOT NULL,
  month       integer NOT NULL,             -- 1..12
  paid_days   numeric(5,1),                 -- HR's paid days (before the late deduction)
  late_days   numeric(5,1),                 -- HR's late deduction days
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (profile_id, year, month),
  CONSTRAINT payroll_month_inputs_month_check CHECK (month BETWEEN 1 AND 12),
  CONSTRAINT payroll_month_inputs_paid_check CHECK (paid_days IS NULL OR (paid_days >= 0 AND paid_days <= 31)),
  CONSTRAINT payroll_month_inputs_late_check CHECK (late_days IS NULL OR (late_days >= 0 AND late_days <= 31))
);

CREATE INDEX IF NOT EXISTS idx_payroll_month_inputs_tenant_month
  ON public.payroll_month_inputs (tenant_id, year, month);

CREATE OR REPLACE FUNCTION public.trg_payroll_month_inputs_stamp()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM profiles WHERE id = NEW.profile_id AND tenant_id = NEW.tenant_id) THEN
    RAISE EXCEPTION 'This employee does not belong to the company';
  END IF;
  NEW.updated_by := auth.uid();
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.trg_payroll_month_inputs_stamp() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS payroll_month_inputs_stamp ON public.payroll_month_inputs;
CREATE TRIGGER payroll_month_inputs_stamp
  BEFORE INSERT OR UPDATE ON public.payroll_month_inputs
  FOR EACH ROW EXECUTE FUNCTION public.trg_payroll_month_inputs_stamp();

ALTER TABLE public.payroll_month_inputs ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.payroll_month_inputs FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.payroll_month_inputs TO authenticated;

DROP POLICY IF EXISTS "payroll_month_inputs: hr manages tenant" ON public.payroll_month_inputs;
CREATE POLICY "payroll_month_inputs: hr manages tenant" ON public.payroll_month_inputs
  FOR ALL TO authenticated
  USING (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) = 'admin')
  WITH CHECK (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) = 'admin');

DROP POLICY IF EXISTS "payroll_month_inputs: manager reads tenant" ON public.payroll_month_inputs;
CREATE POLICY "payroll_month_inputs: manager reads tenant" ON public.payroll_month_inputs
  FOR SELECT TO authenticated
  USING (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) = 'manager');

NOTIFY pgrst, 'reload schema';
