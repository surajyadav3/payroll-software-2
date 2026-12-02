-- =============================================================
-- Attendance difference → arrear, on HR's approval (21 Nov 2026).
--
-- Everyone sees the paid days they were paid for (20261121_2). When the
-- attendance of a processed month later gives a different figure than the
-- payslip (a regularisation approved after the run, HR's own figure on Run
-- Payroll, …), only full HR sees it — Difference › Attendance Difference —
-- and decides per employee:
--   approved  → an "Arrear" salary_additions row (earning for days owed,
--               deduction for days overpaid) due in the NEXT payroll month,
--               so that run pays / takes it like any arrear;
--   dismissed → the payslip stands, the difference is not shown as open.
-- Nothing reaches the next payroll without HR's approval.
--
-- One review per employee per month. HR Support and employees can't read or
-- write it (no policy for them + the "hr support: no payroll" restriction).
--
-- Mobile app: nothing to do.
-- =============================================================

CREATE TABLE IF NOT EXISTS public.attendance_arrear_reviews (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  profile_id         uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  year               integer NOT NULL,
  month              integer NOT NULL CHECK (month BETWEEN 1 AND 12),  -- the month that was short / over paid
  attendance_days    numeric NOT NULL,   -- attendance paid days, after HR's late days
  paid_days          numeric NOT NULL,   -- payslip paid days
  diff_days          numeric NOT NULL,   -- attendance − paid: + owed to the employee, − overpaid
  amount             numeric NOT NULL DEFAULT 0,  -- rupees, positive; the sign is in diff_days
  decision           text NOT NULL CHECK (decision IN ('approved', 'dismissed')),
  arrear_month       integer CHECK (arrear_month BETWEEN 1 AND 12),
  arrear_year        integer,
  salary_addition_id uuid REFERENCES public.salary_additions(id) ON DELETE SET NULL,
  note               text NOT NULL DEFAULT '',
  decided_by         uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  decided_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT attendance_arrear_reviews_one UNIQUE (profile_id, year, month)
);

CREATE INDEX IF NOT EXISTS idx_attendance_arrear_reviews_tenant_month
  ON public.attendance_arrear_reviews (tenant_id, year, month);

ALTER TABLE public.attendance_arrear_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.attendance_arrear_reviews FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.attendance_arrear_reviews TO authenticated;

DROP POLICY IF EXISTS "attendance_arrear_reviews: full hr" ON public.attendance_arrear_reviews;
CREATE POLICY "attendance_arrear_reviews: full hr" ON public.attendance_arrear_reviews
  FOR ALL TO authenticated
  USING (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) IN ('admin', 'superadmin'))
  WITH CHECK (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) IN ('admin', 'superadmin'));

DROP POLICY IF EXISTS "hr support: no payroll" ON public.attendance_arrear_reviews;
CREATE POLICY "hr support: no payroll" ON public.attendance_arrear_reviews AS RESTRICTIVE FOR ALL TO authenticated
  USING (NOT (SELECT my_is_hr_support())) WITH CHECK (NOT (SELECT my_is_hr_support()));

NOTIFY pgrst, 'reload schema';
