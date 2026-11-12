-- =============================================================
-- Holidays follow the sandwich rule + employees see the paid days HR set
-- (3 Nov 2026).
--
-- User: a weekly off (Sunday) between absences is not paid under the
-- sandwich rule, "thats same for holidays also"; someone who is not present
-- in the month is not paid; "if hr reduces the pay days ... the employee
-- can see on app or on its account there actual paydays".
--
-- 1. apply_leave_sandwich (20261020_1): a holiday between two approved
--    full-day leaves is now leave too, charged to the balance like a weekly
--    off (Leave - Holiday - Leave = 3 days). Until today only weekly offs
--    were. Absent - Holiday - Absent (unpaid) is worked out by the web /
--    app paid-days code (lib/paidDays), not here.
--    Forward only: it runs when a leave is approved. Approved leaves already
--    on either side of a holiday (12 pairs in Oct 2026, e.g. Factory 20/22
--    Oct around the 21st) are NOT charged again by this migration.
--
-- 2. month_paid_days(profile, year, month): the paid days that payroll
--    will use / used for one employee and month, for the attendance screens
--    (web My Attendance, HR's Employee Calendar, the app):
--      hr_paid_days / hr_late_days - what HR typed on Run Payroll
--        (payroll_month_inputs, HR-only table; NULL = not set),
--      slip_paid_days / slip_month_days - the processed payslip.
--    The employee reads their own (payslip only once released, like the
--    payslips RLS); the company's HR admin reads anyone in the company.
--    HR Support (no payroll) and everyone else get NULL.
-- =============================================================

CREATE OR REPLACE FUNCTION public.apply_leave_sandwich(p_leave_request_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_req     leave_requests%ROWTYPE;
  v_other   leave_requests%ROWTYPE;
  v_cand    leave_requests%ROWTYPE;
  v_enabled boolean;
  v_from    date;
  v_dir     int;
  v_day     date;
  v_kind    text;
  v_offs    date[];
  v_off     date;
  v_i       int;
  v_type    uuid;
  v_paid    boolean;
  v_balance numeric;
  v_charged text;
  v_ok      boolean;
BEGIN
  SELECT * INTO v_req FROM leave_requests WHERE id = p_leave_request_id;
  IF NOT FOUND OR v_req.status IS DISTINCT FROM 'Approved' OR v_req.half_day IS NOT NULL THEN RETURN; END IF;

  SELECT sandwich_rule_enabled, sandwich_rule_from INTO v_enabled, v_from
    FROM tenants WHERE id = v_req.tenant_id;
  IF NOT COALESCE(v_enabled, false) THEN RETURN; END IF;

  FOREACH v_dir IN ARRAY ARRAY[-1, 1] LOOP
    v_day := CASE WHEN v_dir < 0 THEN v_req.start_date - 1 ELSE v_req.end_date + 1 END;
    v_offs := '{}';
    v_kind := NULL;
    -- A run of off days is a weekly off plus a holiday or two at most; stop
    -- after a week so a misconfigured calendar can't loop.
    FOR v_i IN 1..7 LOOP
      v_kind := employee_off_day_kind(v_req.profile_id, v_day);
      EXIT WHEN v_kind IS NULL;
      -- 3 Nov 2026: holidays are sandwiched too (until then weekly offs only).
      IF v_kind IN ('weekly_off', 'holiday') THEN v_offs := v_offs || v_day; END IF;
      v_day := v_day + v_dir;
    END LOOP;
    CONTINUE WHEN v_kind IS NOT NULL OR cardinality(v_offs) = 0;

    -- v_day is the first working day past the run.
    SELECT * INTO v_other FROM leave_requests
     WHERE profile_id = v_req.profile_id AND id <> v_req.id AND status = 'Approved'
       AND half_day IS NULL AND v_day BETWEEN start_date AND end_date
     ORDER BY created_at LIMIT 1;
    CONTINUE WHEN NOT FOUND;

    FOREACH v_off IN ARRAY v_offs LOOP
      CONTINUE WHEN v_from IS NOT NULL AND v_off < v_from;
      CONTINUE WHEN EXISTS (SELECT 1 FROM leave_sandwich_days WHERE profile_id = v_req.profile_id AND date = v_off);
      -- Came in on the off day: it was worked, not part of the leave.
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM attendance
         WHERE profile_id = v_req.profile_id AND date = v_off
           AND (COALESCE(total_hours, 0) > 0 OR status NOT IN ('Absent', 'Leave')));

      v_charged := NULL;
      FOREACH v_cand IN ARRAY ARRAY[v_req, v_other] LOOP
        IF v_cand.leave_type = 'Comp Off' THEN
          UPDATE profiles SET comp_off_balance = comp_off_balance - 1
           WHERE id = v_req.profile_id AND COALESCE(comp_off_balance, 0) >= 1;
          v_ok := FOUND;
        ELSE
          SELECT id, is_paid INTO v_type, v_paid FROM leave_types
           WHERE tenant_id = v_req.tenant_id AND name = v_cand.leave_type LIMIT 1;
          v_ok := false;
          IF v_type IS NOT NULL AND v_paid IS NOT FALSE THEN
            SELECT COALESCE(sum(days), 0) INTO v_balance FROM leave_ledger
             WHERE profile_id = v_req.profile_id AND leave_type_id = v_type;
            IF v_balance >= 1 THEN
              INSERT INTO leave_ledger (tenant_id, profile_id, leave_type_id, entry_type, days, effective_date, leave_request_id, note, created_by)
              VALUES (v_req.tenant_id, v_req.profile_id, v_type, 'Deduction', -1, v_off, v_cand.id,
                      'Sandwich rule: ' || replace(COALESCE(employee_off_day_kind(v_req.profile_id, v_off), 'weekly_off'), '_', ' ')
                        || ' ' || to_char(v_off, 'DD Mon YYYY') || ' between two leave days', auth.uid());
              v_ok := true;
            END IF;
          END IF;
        END IF;
        IF v_ok THEN
          v_charged := v_cand.leave_type;
          EXIT;
        END IF;
      END LOOP;

      INSERT INTO attendance (tenant_id, profile_id, date, status, total_hours, location)
      VALUES (v_req.tenant_id, v_req.profile_id, v_off, 'Leave', 0, 'Office')
      ON CONFLICT (profile_id, date) DO UPDATE SET status = 'Leave', total_hours = 0;

      INSERT INTO leave_sandwich_days (profile_id, date, tenant_id, leave_request_id, other_request_id, charged_leave_type, paid)
      VALUES (v_req.profile_id, v_off, v_req.tenant_id, v_req.id, v_other.id, v_charged, v_charged IS NOT NULL);
    END LOOP;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public.apply_leave_sandwich(uuid) FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.leave_sandwich_days IS
  'Weekly offs and (since 20261103_1) holidays counted as leave because approved leave sits on both sides (sandwich rule, 20261020_1). paid = false: no balance could pay it, Loss of Pay. Written only by apply_leave_sandwich.';


-- p_month is 1..12.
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
             AND NOT COALESCE(my_is_hr_support(), false)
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
       AND (who.hr OR pr.released_at IS NOT NULL)
     ORDER BY ps.created_at DESC
     LIMIT 1
  ) s ON true
  WHERE who.self OR who.hr;
$function$;

REVOKE ALL ON FUNCTION public.month_paid_days(uuid, integer, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.month_paid_days(uuid, integer, integer) TO authenticated;

NOTIFY pgrst, 'reload schema';
