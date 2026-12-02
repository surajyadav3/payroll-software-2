-- =============================================================
-- Factory OT shown to employees only once HR releases it (21 Nov 2026).
--
-- User: show the OT payment to the employee when HR releases the OT
-- payment for that month — not before.
--
-- Before (20261121_4): my_month_ot_pay worked the OT out live in SQL and
-- showed the hours at once and the amount once the month's PAYSLIP was
-- released. The OT is paid on its own sheet, so it needs its own release.
--
-- ot_payments: one row per employee per month, written when HR presses
-- "Release OT" on Run Payroll — the figures of HR's Factory OT sheet at
-- that moment (hours, per hour, amount). The employee sees exactly what
-- was released, even if attendance changes afterwards; HR releases again
-- to update it, or holds it to take it back.
--
-- my_month_ot_pay now only reads the employee's released row: NULL (no
-- OT card on the website or the app) until HR releases the month.
-- =============================================================

CREATE TABLE IF NOT EXISTS public.ot_payments (
  profile_id  uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  tenant_id   uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  year        integer NOT NULL,
  month       integer NOT NULL,             -- 1..12
  hours       numeric(7,2) NOT NULL,
  per_hour    numeric(12,2) NOT NULL,
  pay         numeric(12,2) NOT NULL,
  month_days  integer NOT NULL,
  released_at timestamptz NOT NULL DEFAULT now(),
  released_by uuid,
  PRIMARY KEY (profile_id, year, month),
  CONSTRAINT ot_payments_month_check CHECK (month BETWEEN 1 AND 12),
  CONSTRAINT ot_payments_values_check CHECK (hours >= 0 AND per_hour >= 0 AND pay >= 0)
);

CREATE INDEX IF NOT EXISTS idx_ot_payments_tenant_month
  ON public.ot_payments (tenant_id, year, month);

ALTER TABLE public.ot_payments ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.ot_payments FROM anon;
GRANT SELECT ON public.ot_payments TO authenticated;

-- HR reads the company's rows (to show what is released); an employee their own.
DROP POLICY IF EXISTS "ot_payments: hr reads tenant" ON public.ot_payments;
CREATE POLICY "ot_payments: hr reads tenant" ON public.ot_payments
  FOR SELECT TO authenticated
  USING (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) = 'admin');

DROP POLICY IF EXISTS "ot_payments: employee reads own" ON public.ot_payments;
CREATE POLICY "ot_payments: employee reads own" ON public.ot_payments
  FOR SELECT TO authenticated
  USING (profile_id = (SELECT auth.uid()));

-- Release (or release again): replaces the month's rows with HR's sheet.
-- p_rows = [{ profile_id, hours, per_hour, pay }, …]; p_month 1..12.
CREATE OR REPLACE FUNCTION public.release_ot_payments(p_year integer, p_month integer, p_month_days integer, p_rows jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tenant uuid := my_tenant_id();
  v_count integer;
BEGIN
  IF my_role() IS DISTINCT FROM 'admin' OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'Only HR can release OT';
  END IF;
  IF p_month NOT BETWEEN 1 AND 12 OR p_month_days NOT BETWEEN 28 AND 31 THEN
    RAISE EXCEPTION 'Invalid month';
  END IF;
  IF EXISTS (
    SELECT 1 FROM jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
    LEFT JOIN profiles p ON p.id = (r->>'profile_id')::uuid AND p.tenant_id = v_tenant
    WHERE p.id IS NULL
  ) THEN
    RAISE EXCEPTION 'An employee does not belong to the company';
  END IF;

  DELETE FROM ot_payments WHERE tenant_id = v_tenant AND year = p_year AND month = p_month;

  INSERT INTO ot_payments (profile_id, tenant_id, year, month, hours, per_hour, pay, month_days, released_by)
  SELECT (r->>'profile_id')::uuid, v_tenant, p_year, p_month,
         (r->>'hours')::numeric, (r->>'per_hour')::numeric, (r->>'pay')::numeric, p_month_days, auth.uid()
  FROM jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) r
  WHERE coalesce((r->>'hours')::numeric, 0) > 0;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

-- Hold: employees stop seeing the month's OT.
CREATE OR REPLACE FUNCTION public.hold_ot_payments(p_year integer, p_month integer)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tenant uuid := my_tenant_id();
  v_count integer;
BEGIN
  IF my_role() IS DISTINCT FROM 'admin' OR v_tenant IS NULL THEN
    RAISE EXCEPTION 'Only HR can hold OT';
  END IF;
  DELETE FROM ot_payments WHERE tenant_id = v_tenant AND year = p_year AND month = p_month;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$function$;

REVOKE ALL ON FUNCTION public.release_ot_payments(integer, integer, integer, jsonb) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.hold_ot_payments(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.release_ot_payments(integer, integer, integer, jsonb) TO authenticated;
GRANT EXECUTE ON FUNCTION public.hold_ot_payments(integer, integer) TO authenticated;

-- The employee's released OT for a month (p_month 1..12), NULL until HR
-- releases it. Same shape as before, so app builds already on phones keep
-- working (they now just show nothing until the release).
CREATE OR REPLACE FUNCTION public.my_month_ot_pay(p_year integer, p_month integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT jsonb_build_object(
    'hours', o.hours,
    'hr_set', false,
    'month_days', o.month_days,
    'amounts', true,
    'per_hour', o.per_hour,
    'pay', o.pay,
    'released_at', o.released_at
  )
  FROM ot_payments o
  WHERE o.profile_id = auth.uid() AND o.year = p_year AND o.month = p_month;
$function$;

REVOKE ALL ON FUNCTION public.my_month_ot_pay(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_month_ot_pay(integer, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';
