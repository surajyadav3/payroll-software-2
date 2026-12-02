-- =============================================================
-- Factory OT pay on the employee's payslip screen (21 Nov 2026).
--
-- User: Raniwala Factory staff must see the month's overtime pay where
-- they see their payslip — website My Payslips, Android and iPhone app —
-- not inside the payslip itself. From October 2026 Factory OT is paid on
-- HR's separate OT sheet (raniwalaPayroll.js factoryOtSeparate), which
-- Run Payroll works out live and never stores, so the employee could not
-- see it anywhere.
--
-- my_month_ot_pay(year, month 1..12) gives the signed-in employee the same
-- figure as HR's Factory OT sheet (PayrollPage raniwalaRows `ot`):
--   hours     HR's OT hours for the month (payroll_month_inputs.ot_hours)
--             where set, else — for "Apply overtime" staff — each day of the
--             month slabbed on its own (raniwalaPayableOtHours: only time
--             past 8h 30m, every hour on the weekly off; <2h 0, 2h 2,
--             3h 3, 5h+ 8).
--   pay       round(OT base ÷ month days ÷ 8 × hours); OT base = the actual
--             gross where set, else the monthly gross (calcRaniwalaOtPay).
--
-- NULL when the month has no OT sheet for this employee (not Raniwala, not
-- the Factory outlet, or before October 2026 — then OT is in the slip).
-- Salaries are hidden from Raniwala employees (salary_visible_to_employee),
-- and per_hour / pay give the salary away, so the amounts come back only
-- once the employee's payslip for that month is released (or salaries are
-- visible); before that, hours only.
-- =============================================================

CREATE OR REPLACE FUNCTION public.my_month_ot_pay(p_year integer, p_month integer)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  WITH me AS (
    SELECT p.id, p.tenant_id, p.ctc, p.overtime_applicable, p.weekly_holiday,
           o.weekly_off_days AS o_off, o.weekly_off_per_employee AS per_emp,
           t.weekly_off_days AS t_off, t.weekly_off_day AS t_off1,
           (NOT coalesce(t.salary_private, false) OR coalesce(t.salary_visible_to_employee, false)) AS salary_open,
           s.profile_id IS NOT NULL AS has_salary, s.gross, s.actual_gross
    FROM profiles p
    JOIN tenants t ON t.id = p.tenant_id
    LEFT JOIN outlets o ON o.id = p.outlet_id
    LEFT JOIN employee_salaries s ON s.profile_id = p.id
    WHERE p.id = auth.uid()
      AND t.company_name ~* 'raniwala'
      AND coalesce(o.name, '') ~* 'factory'
      AND p_month BETWEEN 1 AND 12
      AND p_year * 12 + (p_month - 1) >= 2026 * 12 + 9
  ),
  span AS (
    SELECT make_date(p_year, p_month, 1) AS d1,
           (make_date(p_year, p_month, 1) + interval '1 month - 1 day')::date AS d2
  ),
  -- getTenantWeeklyOffDays: per-employee outlet → the employee's day; else
  -- the outlet's days; else the tenant's; else the legacy single day; else Sunday.
  offd AS (
    SELECT CASE
      WHEN me.per_emp AND x.idx IS NOT NULL THEN ARRAY[x.idx]
      WHEN coalesce(array_length(me.o_off, 1), 0) > 0 THEN me.o_off::int[]
      WHEN coalesce(array_length(me.t_off, 1), 0) > 0 THEN me.t_off::int[]
      WHEN me.t_off1 IS NOT NULL THEN ARRAY[me.t_off1::int]
      ELSE ARRAY[0] END AS days
    FROM me, LATERAL (
      SELECT array_position(
        ARRAY['sunday','monday','tuesday','wednesday','thursday','friday','saturday'],
        lower(trim(coalesce(me.weekly_holiday, '')))) - 1 AS idx
    ) x
  ),
  worked AS (
    SELECT coalesce(sum(CASE WHEN e.extra >= 5 THEN 8 WHEN e.extra >= 3 THEN 3 WHEN e.extra >= 2 THEN 2 ELSE 0 END), 0) AS hours
    FROM me, span, offd, attendance a,
    LATERAL (
      SELECT CASE WHEN extract(dow FROM a.date)::int = ANY (offd.days)
                  THEN greatest(coalesce(a.total_hours, 0), 0)
                  ELSE greatest(coalesce(a.total_hours, 0) - 8.5, 0) END AS extra
    ) e
    WHERE a.profile_id = me.id AND a.date BETWEEN span.d1 AND span.d2
  ),
  calc AS (
    SELECT
      coalesce(
        (SELECT i.ot_hours FROM payroll_month_inputs i
          WHERE i.profile_id = me.id AND i.year = p_year AND i.month = p_month),
        CASE WHEN me.overtime_applicable THEN (SELECT hours FROM worked) ELSE 0 END
      )::numeric AS hours,
      EXISTS (SELECT 1 FROM payroll_month_inputs i
               WHERE i.profile_id = me.id AND i.year = p_year AND i.month = p_month AND i.ot_hours IS NOT NULL) AS hr_set,
      coalesce(nullif(me.actual_gross, 0), CASE WHEN me.has_salary THEN coalesce(me.gross, 0) ELSE coalesce(me.ctc, 0) END)::numeric AS base,
      extract(day FROM span.d2)::int AS month_days,
      me.salary_open OR EXISTS (
        SELECT 1 FROM payslips ps JOIN payrolls pr ON pr.id = ps.payroll_id
        WHERE ps.profile_id = me.id AND pr.tenant_id = me.tenant_id
          AND pr.year = p_year AND pr.month = p_month AND pr.released_at IS NOT NULL
      ) AS amounts_open
    FROM me, span
  )
  SELECT jsonb_build_object(
    'hours', hours,
    'hr_set', hr_set,
    'month_days', month_days,
    'amounts', amounts_open,
    'per_hour', CASE WHEN amounts_open THEN round(base / month_days / 8, 2) END,
    'pay', CASE WHEN amounts_open THEN
             CASE WHEN base > 0 AND hours > 0 THEN round(base / month_days / 8 * hours) ELSE 0 END
           END
  )
  FROM calc;
$function$;

REVOKE ALL ON FUNCTION public.my_month_ot_pay(integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_month_ot_pay(integer, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';
