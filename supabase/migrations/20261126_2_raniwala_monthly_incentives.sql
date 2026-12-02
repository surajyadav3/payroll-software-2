-- =============================================================
-- Raniwala: monthly incentive (26 Nov 2026).
--
-- HR adds an employee + a monthly amount on Payroll › Incentive. From the
-- start month on, every month's Run Payroll pays it as an arrear (ARREAR /
-- INCENTIVE (+/-) column, remark "Incentive: <HR remark>") on the month's
-- paid days:  amount × paid days ÷ month days  (same days as the salary,
-- after HR's late deduction). It keeps going every month until HR removes it,
-- which sets the last month paid (to_year / to_month). A month already
-- processed keeps what its payslip has.
--
-- Full HR only; HR Support and employees can't read or write it.
-- Mobile app: nothing to do.
-- =============================================================

CREATE TABLE IF NOT EXISTS public.monthly_incentives (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  profile_id  uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  amount      numeric NOT NULL CHECK (amount > 0),   -- full-month rupees
  remark      text NOT NULL DEFAULT '',
  from_year   integer NOT NULL,
  from_month  integer NOT NULL CHECK (from_month BETWEEN 1 AND 12),
  to_year     integer,                                -- last month paid; null = until removed
  to_month    integer CHECK (to_month BETWEEN 1 AND 12),
  created_by  uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT monthly_incentives_to_both CHECK ((to_year IS NULL) = (to_month IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_monthly_incentives_tenant ON public.monthly_incentives (tenant_id);

ALTER TABLE public.monthly_incentives ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.monthly_incentives FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.monthly_incentives TO authenticated;

DROP POLICY IF EXISTS "monthly_incentives: full hr" ON public.monthly_incentives;
CREATE POLICY "monthly_incentives: full hr" ON public.monthly_incentives
  FOR ALL TO authenticated
  USING (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) IN ('admin', 'superadmin'))
  WITH CHECK (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) IN ('admin', 'superadmin'));

DROP POLICY IF EXISTS "hr support: no payroll" ON public.monthly_incentives;
CREATE POLICY "hr support: no payroll" ON public.monthly_incentives AS RESTRICTIVE FOR ALL TO authenticated
  USING (NOT (SELECT my_is_hr_support())) WITH CHECK (NOT (SELECT my_is_hr_support()));

-- HR's first list (26 Nov 2026): PF cash settlement, from November 2026.
DO $$
DECLARE
  v_tenant uuid;
  v_added  integer := 0;
  r        record;
BEGIN
  SELECT id INTO v_tenant FROM tenants WHERE company_name ILIKE '%Raniwala%';
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Raniwala tenant not found -- aborting, nothing changed';
  END IF;
  FOR r IN SELECT * FROM (VALUES ('249', 1668), ('267', 1546), ('268', 1546), ('539', 1717)) AS v(code, amount) LOOP
    INSERT INTO public.monthly_incentives (tenant_id, profile_id, amount, remark, from_year, from_month)
    SELECT v_tenant, p.id, r.amount, 'PF Cash settlement', 2026, 11
    FROM profiles p
    WHERE p.tenant_id = v_tenant AND p.employee_id = r.code
      AND NOT EXISTS (SELECT 1 FROM public.monthly_incentives m WHERE m.profile_id = p.id AND m.to_year IS NULL);
    IF FOUND THEN v_added := v_added + 1; ELSE RAISE NOTICE 'EMP % not added (not found or already has one)', r.code; END IF;
  END LOOP;
  RAISE NOTICE 'Raniwala monthly incentives: % added', v_added;
END $$;

NOTIFY pgrst, 'reload schema';
