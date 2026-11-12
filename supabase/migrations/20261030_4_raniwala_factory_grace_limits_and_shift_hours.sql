-- Raniwala Factory late arrival / early left grace (user, 30 Oct 2026).
--
-- 1. Factory Staff shift (09:30 - 18:00) limits move to the same gap as
--    Office (start + 1h50, end - 1h45): late arrival graced up to 11:20
--    (was 11:00), early left graced from 16:15 (was 16:30). Factory staff
--    with no shift take these through the 09:30 - 18:00 fallback.
-- 2. outlets.late_hours_until_shift_end (Factory on): a late arrival that is
--    not graced (past the limit, or the month's grace already used) is
--    judged on the shift only. In at 13:00, out at 23:30 = Half Day on
--    13:00 - 18:00; the time after 18:00 is overtime (total_hours keeps the
--    full span, so OT / extra-hours comp off are unchanged).
-- 3. October re-scored for Factory staff (hand-edited / request days and
--    the 20 Oct early closing are skipped by early_late_rescore_month).

ALTER TABLE public.outlets
  ADD COLUMN IF NOT EXISTS late_hours_until_shift_end boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.outlets.late_hours_until_shift_end IS
  'Late arrival without grace: status from first punch to the shift end only; time after the end is overtime (Raniwala Factory, 20261030_4).';

UPDATE public.outlets SET late_hours_until_shift_end = true
 WHERE id = '186df642-f56b-4ae0-9cb1-5753dcdc4d5e';           -- Raniwala Factory Staff

UPDATE public.shifts
   SET late_arrival_allowance_until = '11:20', early_departure_after = '16:15'
 WHERE id = '0ccfc839-7ed2-42fb-b464-22e8e7d66e6c';           -- Raniwala "Factory Staff" 09:30 - 18:00

CREATE OR REPLACE FUNCTION public.early_late_grace_score(p_att_id uuid, p_profile_id uuid, p_date date, p_first text, p_last text, p_n integer, p_open boolean, p_status text)
 RETURNS TABLE(status text, graced boolean, counted boolean)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_mins     int;
  v_out_mins int;
  v_waive    numeric;
  v_tenant   uuid;
  v_outlet   uuid;
  v_start    time;
  v_end      time;
  v_cap_in   time;
  v_cap_out  time;
  v_late_min int;
  v_off_days int[];
  v_holidays boolean;
  v_first    time := p_first::time;
  v_last     time := p_last::time;
  v_basic    boolean;
  v_late     boolean;
  v_early    boolean;
  v_nine     boolean;
  v_past     boolean;
  v_hr       text;
  v_to_end   boolean;
  v_half     numeric;
  v_full     numeric;
  v_shift_h  numeric;
BEGIN
  SELECT t.early_late_grace_minutes, COALESCE(t.early_left_minutes, t.early_late_grace_minutes),
         t.late_waived_after_hours, p.tenant_id, p.outlet_id,
         substr(COALESCE(s.start_time::text, o.shift_start, t.shift_start, '10:30'), 1, 5)::time,
         substr(COALESCE(s.end_time::text,   o.shift_end,   t.shift_end,   '18:00'), 1, 5)::time,
         s.late_arrival_allowance_until, s.early_departure_after,
         COALESCE(o.late_threshold, t.late_threshold, 0),
         employee_weekly_off_days(p.id),
         COALESCE(o.holidays_enabled, true),
         COALESCE(o.late_hours_until_shift_end, false),
         COALESCE(o.min_half_day_hours, t.min_half_day_hours, 4),
         COALESCE(o.min_full_day_hours, t.min_full_day_hours, 8)
    INTO v_mins, v_out_mins, v_waive, v_tenant, v_outlet, v_start, v_end, v_cap_in, v_cap_out,
         v_late_min, v_off_days, v_holidays, v_to_end, v_half, v_full
    FROM profiles p
    JOIN tenants t ON t.id = p.tenant_id
    LEFT JOIN outlets o ON o.id = p.outlet_id
    LEFT JOIN shifts s ON s.id = p.shift_id
   WHERE p.id = p_profile_id;

  IF v_mins IS NULL THEN
    RETURN;
  END IF;
  -- Reached from triggers as the employee; never answer for another company.
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM profiles WHERE id = auth.uid() AND (tenant_id = v_tenant OR role = 'superadmin')
  ) THEN
    RETURN;
  END IF;

  -- No shift (44 Raniwala staff) or a shift without limits: the limits of
  -- the company's shift with the same timings (Office 10:20 - 19:15 ->
  -- "Office Staff" 12:10 / 17:30).
  IF v_cap_in IS NULL AND v_cap_out IS NULL THEN
    SELECT s2.late_arrival_allowance_until, s2.early_departure_after
      INTO v_cap_in, v_cap_out
      FROM shifts s2
     WHERE s2.tenant_id = v_tenant
       AND s2.start_time = v_start AND s2.end_time = v_end
       AND (s2.late_arrival_allowance_until IS NOT NULL OR s2.early_departure_after IS NOT NULL)
     ORDER BY s2.name
     LIMIT 1;
  END IF;

  status := p_status; graced := false; counted := false;

  -- Basic Late (Office 10:30 - 11:00), late arrival (after 11:00), early
  -- left (before 19:00: early_left_minutes before the end, 29 Oct 2026).
  v_basic := COALESCE(v_first > v_start + make_interval(mins => v_late_min), false);
  v_late  := COALESCE(v_first > v_start + make_interval(mins => v_mins), false);
  -- v_last >= v_first: a punch-out after midnight is not Early Left (20261024_5)
  v_early := COALESCE(p_n >= 2 AND NOT p_open AND v_last >= v_first
                      AND v_last < v_end - make_interval(mins => v_out_mins), false);
  -- A finished day of late_waived_after_hours+ (first to last punch, same
  -- sum as total_hours), 20261019_1.
  v_nine := COALESCE(v_waive IS NOT NULL
     AND p_status IN ('Present', 'Late')
     AND p_first IS NOT NULL AND p_n >= 2 AND NOT p_open
     AND ((EXTRACT(EPOCH FROM (v_last - v_first))::numeric % 86400 + 86400) % 86400) / 3600.0 >= v_waive, false);

  -- 9 h+ is Present and uses no grace, unless they came in after 11:00:
  -- then it is a late arrival like any other (user, 29 Oct 2026).
  IF v_nine AND NOT v_late THEN
    status := 'Present';
    RETURN NEXT;
    RETURN;
  END IF;

  IF p_status NOT IN ('Present', 'Late', 'Half Day', 'Absent')
     OR p_first IS NULL
     OR v_start = '00:00'::time                       -- no fixed start (Office Consultant)
     OR v_end <= v_start                              -- day shifts only
     -- weekly off / holiday worked: no shift that day (20261014_3); the
     -- outlet's own holidays always count (20261020_2)
     OR EXTRACT(DOW FROM p_date)::int = ANY (v_off_days)
     OR EXISTS (
          SELECT 1 FROM holidays h
           WHERE h.tenant_id = v_tenant AND h.date = p_date
             AND (h.outlet_id = v_outlet OR (v_holidays AND h.outlet_id IS NULL)))
     -- half-day leave: only due for the other half (20261013_2)
     OR EXISTS (
          SELECT 1 FROM leave_requests lr
           WHERE lr.profile_id = p_profile_id AND lr.status = 'Approved'
             AND lr.half_day IS NOT NULL AND lr.start_date = p_date)
     -- edited by hand by a manager / HR from 21 Oct 2026 (20261021_3):
     -- their status stands and the day uses no grace. An approved
     -- regularize request is scored (app.early_late_request, 20261029_1).
     OR (COALESCE(current_setting('app.early_late_request', true), '') <> 'on' AND EXISTS (
          SELECT 1 FROM attendance a2
            JOIN attendance_audit_log l ON l.attendance_id = a2.id
           WHERE a2.id = p_att_id AND a2.location IN ('Office (Manual)', 'Office (Regularized)')
             AND l.created_at >= '2026-10-21 00:00:00+05:30')) THEN
    IF v_nine THEN
      status := 'Present';
    END IF;
    RETURN NEXT;
    RETURN;
  END IF;

  -- HR's call on this day (20261028_1): marked graced = Present with the
  -- month's grace, however late / early (a 10:35 Late too).
  SELECT h.action INTO v_hr FROM early_late_grace_hr h WHERE h.attendance_id = p_att_id;
  IF v_hr = 'granted' THEN
    status := 'Present'; graced := true;
    RETURN NEXT;
    RETURN;
  END IF;

  IF NOT (v_late OR v_early) THEN
    RETURN NEXT;
    RETURN;
  END IF;

  -- Under 4 h (Absent) is not a working day: no grace, no mark.
  IF p_status = 'Absent' THEN
    RETURN NEXT;
    RETURN;
  END IF;

  -- Early left with 8 h+ already worked: the hours stand (Present, or Late
  -- after a 10:30 - 11:00 arrival), no grace, no mark (user, 29 Oct 2026).
  IF NOT v_late AND p_status IN ('Present', 'Late') THEN
    RETURN NEXT;
    RETURN;
  END IF;

  -- The grace covers ONE breach within the shift's limits (Office in by
  -- 12:10 / out from 17:30), the first of the month (user, 27 Oct 2026).
  -- Past a limit no grace: the hours decide and the grace stays free.
  v_past := NOT (
       (v_late AND (v_cap_in IS NULL OR v_first <= v_cap_in))
    OR (v_early AND (v_cap_out IS NULL OR v_last >= v_cap_out)));

  -- Late arrival AND early left on one day (20261028_6): no grace, Half Day.
  IF v_late AND v_early THEN
    status := 'Half Day'; counted := true;
    RETURN NEXT;
    RETURN;
  END IF;

  -- HR took the grace off this day: no grace, the hours decide. A day HR
  -- marked graced holds the month's grace whether it is before or after
  -- this one.
  IF NOT v_past AND v_hr IS DISTINCT FROM 'removed' AND NOT EXISTS (
    SELECT 1 FROM attendance a
     WHERE a.profile_id = p_profile_id
       AND a.id IS DISTINCT FROM p_att_id
       AND a.date >= date_trunc('month', p_date)::date
       AND a.date < (date_trunc('month', p_date) + interval '1 month')::date
       AND a.status NOT IN ('Leave', 'Comp Off')
       AND a.early_late_graced
       AND (a.date < p_date OR EXISTS (
             SELECT 1 FROM early_late_grace_hr h
              WHERE h.attendance_id = a.id AND h.action = 'granted'))
  ) THEN
    graced := true;
    -- An early left after a 10:30 - 11:00 arrival: the grace covers the
    -- early left, the late arrival still stands (user, 29 Oct 2026).
    status := CASE WHEN v_early AND v_basic THEN 'Late' ELSE 'Present' END;
  ELSE
    counted := true;
    IF v_late AND v_to_end AND p_n >= 2 AND NOT p_open THEN
      -- Factory (30 Oct 2026): only the shift counts, the time after its end
      -- is overtime. In 13:00, out 23:30 = 5 h on 13:00 - 18:00 = Half Day.
      v_shift_h := EXTRACT(EPOCH FROM (
                     CASE WHEN v_last < v_first OR v_last > v_end THEN v_end ELSE v_last END
                     - v_first)) / 3600.0;
      status := CASE WHEN v_shift_h >= v_full THEN 'Late'
                     WHEN v_shift_h >= v_half THEN 'Half Day'
                     ELSE 'Absent' END;
      IF status = 'Absent' THEN
        counted := false;
      END IF;
    -- After 11:00 with no grace: never Present, 9 h+ included.
    ELSIF v_late AND p_status IN ('Present', 'Late') THEN
      status := 'Late';
    END IF;
  END IF;

  RETURN NEXT;
END;
$function$;

-- October re-score for Factory staff (grace moves to the first breach that
-- is now inside the limits).
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT DISTINCT a.profile_id
      FROM attendance a JOIN profiles p ON p.id = a.profile_id
     WHERE p.outlet_id = '186df642-f56b-4ae0-9cb1-5753dcdc4d5e'
       AND a.date BETWEEN '2026-10-01' AND '2026-10-31'
  LOOP
    PERFORM early_late_rescore_month(r.profile_id, '2026-10-01');
  END LOOP;
END $$;
