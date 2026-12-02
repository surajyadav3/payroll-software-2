-- =============================================================
-- Raniwala managers see their OWN payslip again (18 Nov 2026).
--
-- Bug: every Raniwala login with role 'manager' (36 people) saw no payslip
-- at all, on the web (My Payslips) and the mobile app, while employees and
-- HODs saw theirs. Both clients read a slip in two steps:
--   1. payrolls  ?month=..&year=..  -> the run id
--   2. payslips  ?profile_id=me&payroll_id=in.(..)
-- "payrolls: raniwala hr only" (RESTRICTIVE, FOR ALL) hid every payroll run
-- from a Raniwala manager, so step 1 came back empty and step 2 never ran.
-- "payslips: own only once released" also looks the run up in payrolls
-- under RLS, so even a direct payslip read returned nothing.
--
-- Fix:
--   * A Raniwala manager may READ a payroll run only when it holds their
--     own payslip (payroll_has_my_payslip). A payrolls row carries no money
--     (id, month, year, status, release stamp), and every employee can
--     already read their tenant's runs. Insert / update / delete stay
--     blocked for Raniwala managers, as before.
--   * Payslips are unchanged for reading: "payslips: raniwala hr only"
--     still limits a Raniwala manager to their own slip, and "own only once
--     released" still hides it until HR releases the run.
--   * Closes a gap the bug was hiding: the payslip restrictive policy is
--     FOR ALL with USING "own slip", and "admin/manager can write" is
--     permissive for managers, so a Raniwala manager who can see their slip
--     could DELETE it (INSERT / UPDATE were already stopped by WITH CHECK).
--     Raniwala managers now cannot insert, update or delete any payslip.
--
-- payroll_has_my_payslip is SECURITY DEFINER so the payrolls policy does not
-- read payslips under RLS (payslips' own policy reads payrolls: doing it
-- the other way round would recurse).
-- =============================================================

CREATE OR REPLACE FUNCTION public.payroll_has_my_payslip(p_payroll_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM payslips
    WHERE payroll_id = p_payroll_id AND profile_id = auth.uid()
  );
$function$;

REVOKE ALL ON FUNCTION public.payroll_has_my_payslip(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.payroll_has_my_payslip(uuid) TO authenticated;

-- ── payrolls: read own runs, never write ────────────────────────────────────
DROP POLICY IF EXISTS "payrolls: raniwala hr only" ON public.payrolls;

DROP POLICY IF EXISTS "payrolls: raniwala manager reads own runs only" ON public.payrolls;
CREATE POLICY "payrolls: raniwala manager reads own runs only" ON public.payrolls
  AS RESTRICTIVE FOR SELECT TO public
  USING (
    NOT ((SELECT my_role()) = 'manager' AND (SELECT my_is_raniwala()))
    OR public.payroll_has_my_payslip(id)
  );

DROP POLICY IF EXISTS "payrolls: raniwala manager no insert" ON public.payrolls;
CREATE POLICY "payrolls: raniwala manager no insert" ON public.payrolls
  AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (NOT ((SELECT my_role()) = 'manager' AND (SELECT my_is_raniwala())));

DROP POLICY IF EXISTS "payrolls: raniwala manager no update" ON public.payrolls;
CREATE POLICY "payrolls: raniwala manager no update" ON public.payrolls
  AS RESTRICTIVE FOR UPDATE TO public
  USING (NOT ((SELECT my_role()) = 'manager' AND (SELECT my_is_raniwala())))
  WITH CHECK (NOT ((SELECT my_role()) = 'manager' AND (SELECT my_is_raniwala())));

DROP POLICY IF EXISTS "payrolls: raniwala manager no delete" ON public.payrolls;
CREATE POLICY "payrolls: raniwala manager no delete" ON public.payrolls
  AS RESTRICTIVE FOR DELETE TO public
  USING (NOT ((SELECT my_role()) = 'manager' AND (SELECT my_is_raniwala())));

-- ── payslips: a Raniwala manager can read their own, never change any ───────
DROP POLICY IF EXISTS "payslips: raniwala manager no update" ON public.payslips;
CREATE POLICY "payslips: raniwala manager no update" ON public.payslips
  AS RESTRICTIVE FOR UPDATE TO public
  USING (NOT ((SELECT my_role()) = 'manager' AND (SELECT my_is_raniwala())))
  WITH CHECK (NOT ((SELECT my_role()) = 'manager' AND (SELECT my_is_raniwala())));

DROP POLICY IF EXISTS "payslips: raniwala manager no delete" ON public.payslips;
CREATE POLICY "payslips: raniwala manager no delete" ON public.payslips
  AS RESTRICTIVE FOR DELETE TO public
  USING (NOT ((SELECT my_role()) = 'manager' AND (SELECT my_is_raniwala())));
