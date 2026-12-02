-- Raniwala: approved half-day leave + no punch = Half Day, not Absent
-- (user, 28 Nov 2026 -- Jaishri Dhir, 409, first half on 12 Nov, no punch,
-- showed absent). The leave covers one half; the other half is marked
-- present, so the day is paid in full (lib/paidDays.js: Half Day + a paid
-- half-day leave = a whole day).
--
-- From 1 Nov 2026 (October is paid). Working days only (not the employee's
-- weekly off or an outlet holiday), one half approved (both halves = a day of
-- Leave, as before), days already over (IST).
--
--   * trg_leave_overrides_attendance_status: on such a date 'Absent' becomes
--     'Half Day', and a 'Half Day' with no hours stays 'Half Day' (it was
--     turned into 'Present', meant for a worked half).
--   * raniwala_mark_half_leave_days(from, to): writes the missing rows
--     ('Half Day', 0 h, auto_marked) and re-marks the Absent ones.
--   * Run on approval / HR edit of a half-day leave (also for a past date),
--     nightly after the eSSL finalize, and now for 1 Nov onwards.
--   * Leave cancelled / moved: the auto row of the old date is removed.
--
-- A punch arriving later re-scores the row from its punches as usual.

CREATE OR REPLACE FUNCTION public.trg_leave_overrides_attendance_status()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_halves int;
BEGIN
  IF EXISTS (
    SELECT 1 FROM leave_requests lr
    WHERE lr.profile_id = NEW.profile_id
      AND lr.status = 'Approved'
      AND NEW.date BETWEEN lr.start_date AND lr.end_date
      AND lr.half_day IS NULL
  ) AND NOT leave_day_worked(NEW.profile_id, NEW.date, NEW.id) THEN
    -- (20261024_6: unless they came in that day -- then it is scored from
    -- its punches like any working day, and HR decides on the leave.)
    NEW.status := 'Leave';
    NEW.total_hours := 0;
    RETURN NEW;
  END IF;

  -- Half-day leave (20261013_2): half leave, half work.
  SELECT count(DISTINCT lr.half_day) INTO v_halves
    FROM leave_requests lr
   WHERE lr.profile_id = NEW.profile_id AND lr.status = 'Approved'
     AND lr.half_day IS NOT NULL AND lr.start_date = NEW.date;
  IF v_halves = 0 THEN
    RETURN NEW;
  END IF;
  IF v_halves = 2 THEN
    NEW.status := 'Leave';
    NEW.total_hours := 0;
    RETURN NEW;
  END IF;

  -- record_leave_deduction upserts every date of an approved leave as
  -- 'Leave' with 0 hours. Not for a half day: no row until they punch (or
  -- raniwala_mark_half_leave_days writes the Half Day), and a day already
  -- punched keeps what it had (its upsert goes on to the UPDATE branch below).
  IF NEW.status = 'Leave' AND TG_OP = 'INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM attendance a WHERE a.profile_id = NEW.profile_id AND a.date = NEW.date) THEN
      RETURN NULL;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'Leave' AND OLD.status IS DISTINCT FROM 'Leave' THEN
    NEW.status := OLD.status;
    NEW.total_hours := OLD.total_hours;
  END IF;

  -- 20261128_1 (Raniwala, from 1 Nov 2026): not Absent on a half-day leave
  -- date -- the other half is marked present.
  IF NEW.status = 'Absent' AND NEW.date >= DATE '2026-11-01'
     AND raniwala_is_tenant(NEW.tenant_id)
     AND employee_off_day_kind(NEW.profile_id, NEW.date) IS NULL THEN
    NEW.status := 'Half Day';
  END IF;
  -- A Half Day with no hours (marked, not worked) stays Half Day.
  IF NEW.status = 'Half Day' AND COALESCE(NEW.total_hours, 0) = 0 THEN
    NEW.early_late_flag := false;
    NEW.early_late_graced := false;
    NEW.monthly_allowance_used := false;
    RETURN NEW;
  END IF;

  -- Came in for the leave half too (20261024_6): a full day's hours keep
  -- the day as punched, and HR decides on the half day of leave.
  IF NEW.status IN ('Present', 'Late')
     AND COALESCE(NEW.total_hours, 0) >= leave_full_day_hours(NEW.profile_id)
     AND leave_day_worked(NEW.profile_id, NEW.date, NEW.id) THEN
    RETURN NEW;
  END IF;

  -- Worked the other half (20261031_1): Present -- the leave covers the
  -- half they are off. Not Late, and no early-exit / late-arrival marks for
  -- the half they are on leave.
  IF NEW.status IN ('Present', 'Late', 'Half Day') THEN
    NEW.status := 'Present';
  END IF;
  NEW.early_late_flag := false;
  NEW.early_late_graced := false;
  NEW.monthly_allowance_used := false;
  RETURN NEW;
END;
$function$;

-- Half Day rows for Raniwala's approved half-day leave dates in p_from..p_to
-- with no punch. Returns how many rows it wrote or re-marked.
CREATE OR REPLACE FUNCTION public.raniwala_mark_half_leave_days(p_from date, p_to date)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_prev text := COALESCE(current_setting('app.regularize_apply', true), '');
  v_today date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_n int := 0;
  v_m int := 0;
BEGIN
  PERFORM set_config('app.regularize_apply', 'on', true);

  WITH days AS (
    SELECT DISTINCT lr.tenant_id, lr.profile_id, lr.start_date AS date
      FROM leave_requests lr
      JOIN profiles p ON p.id = lr.profile_id
     WHERE lr.status = 'Approved' AND lr.half_day IS NOT NULL
       AND lr.start_date BETWEEN GREATEST(p_from, DATE '2026-11-01') AND LEAST(p_to, v_today - 1)
       AND raniwala_is_tenant(lr.tenant_id)
       AND (p.join_date IS NULL OR lr.start_date >= p.join_date)
       AND employee_off_day_kind(lr.profile_id, lr.start_date) IS NULL
       -- one half only, no full-day leave over the date
       AND (SELECT count(DISTINCT x.half_day) FROM leave_requests x
             WHERE x.profile_id = lr.profile_id AND x.status = 'Approved'
               AND x.half_day IS NOT NULL AND x.start_date = lr.start_date) = 1
       AND NOT EXISTS (SELECT 1 FROM leave_requests x
             WHERE x.profile_id = lr.profile_id AND x.status = 'Approved' AND x.half_day IS NULL
               AND lr.start_date BETWEEN x.start_date AND x.end_date)
  )
  INSERT INTO attendance (tenant_id, profile_id, date, status, total_hours, location, auto_marked)
  SELECT d.tenant_id, d.profile_id, d.date, 'Half Day', 0, 'Half-day leave (auto)', true
    FROM days d
   WHERE NOT EXISTS (SELECT 1 FROM attendance a WHERE a.profile_id = d.profile_id AND a.date = d.date)
  ON CONFLICT (profile_id, date) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;

  -- Absent rows on those dates: the override trigger turns them into Half Day.
  UPDATE attendance a
     SET status = 'Half Day'
    FROM leave_requests lr
   WHERE lr.profile_id = a.profile_id AND lr.start_date = a.date
     AND lr.status = 'Approved' AND lr.half_day IS NOT NULL
     AND a.status = 'Absent'
     AND a.date BETWEEN GREATEST(p_from, DATE '2026-11-01') AND LEAST(p_to, v_today - 1)
     AND raniwala_is_tenant(a.tenant_id)
     AND employee_off_day_kind(a.profile_id, a.date) IS NULL
     AND (SELECT count(DISTINCT x.half_day) FROM leave_requests x
           WHERE x.profile_id = a.profile_id AND x.status = 'Approved'
             AND x.half_day IS NOT NULL AND x.start_date = a.date) = 1;
  GET DIAGNOSTICS v_m = ROW_COUNT;

  PERFORM set_config('app.regularize_apply', v_prev, true);
  RETURN v_n + v_m;
END;
$function$;

REVOKE ALL ON FUNCTION public.raniwala_mark_half_leave_days(date, date) FROM PUBLIC, anon, authenticated;

-- Approval / HR edit / cancellation of a half-day leave.
CREATE OR REPLACE FUNCTION public.trg_leave_half_day_attendance()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_prev text := COALESCE(current_setting('app.regularize_apply', true), '');
BEGIN
  IF NOT raniwala_is_tenant(NEW.tenant_id) THEN
    RETURN NULL;
  END IF;
  -- The old date's auto row goes when the half-day leave no longer holds it.
  IF TG_OP = 'UPDATE' AND OLD.status = 'Approved' AND OLD.half_day IS NOT NULL
     AND (NEW.status IS DISTINCT FROM 'Approved' OR NEW.half_day IS NULL
          OR NEW.start_date IS DISTINCT FROM OLD.start_date) THEN
    PERFORM set_config('app.regularize_apply', 'on', true);
    DELETE FROM attendance a
     WHERE a.profile_id = OLD.profile_id AND a.date = OLD.start_date
       AND a.status = 'Half Day' AND a.auto_marked AND a.location = 'Half-day leave (auto)'
       AND COALESCE(a.total_hours, 0) = 0
       AND NOT EXISTS (SELECT 1 FROM punches pu WHERE pu.attendance_id = a.id)
       AND NOT EXISTS (SELECT 1 FROM leave_requests x
             WHERE x.id <> NEW.id AND x.profile_id = OLD.profile_id AND x.status = 'Approved'
               AND x.half_day IS NOT NULL AND x.start_date = OLD.start_date);
    PERFORM set_config('app.regularize_apply', v_prev, true);
  END IF;
  IF NEW.status = 'Approved' AND NEW.half_day IS NOT NULL THEN
    PERFORM raniwala_mark_half_leave_days(NEW.start_date, NEW.start_date);
  END IF;
  RETURN NULL;
END;
$function$;

DROP TRIGGER IF EXISTS zzz_leave_half_day_attendance ON public.leave_requests;
CREATE TRIGGER zzz_leave_half_day_attendance
  AFTER INSERT OR UPDATE OF status, start_date, end_date, half_day ON public.leave_requests
  FOR EACH ROW EXECUTE FUNCTION trg_leave_half_day_attendance();

-- Nightly, after essl-finalize-yesterday (20:20 UTC): the last few days.
SELECT cron.unschedule('raniwala-half-leave-days')
 WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'raniwala-half-leave-days');
SELECT cron.schedule('raniwala-half-leave-days', '30 20 * * *', $$
  SELECT raniwala_mark_half_leave_days(((now() AT TIME ZONE 'Asia/Kolkata')::date - 4), ((now() AT TIME ZONE 'Asia/Kolkata')::date - 1));
$$);

-- Backfill: 1 Nov 2026 to yesterday.
SELECT raniwala_mark_half_leave_days(DATE '2026-11-01', (now() AT TIME ZONE 'Asia/Kolkata')::date - 1);
