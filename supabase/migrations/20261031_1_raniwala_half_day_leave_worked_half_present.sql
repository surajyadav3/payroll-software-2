-- Raniwala half-day leave: worked the other half = Present (user, 31 Oct 2026).
--
-- Until now an approved half-day leave date they punched on was turned from
-- Present / Late into 'Half Day' (20261013_2). HR wants it shown as Present:
-- half a day of leave + the other half worked is a full day there.
--
--   * Present / Late / Half Day (scored from the punches: at least the
--     half-day minimum, 4 h) -> 'Present'. Still no Late and no early-exit /
--     late-arrival marks for the half they are on leave.
--   * A full day's hours with the leave not kept (20261024_6) stays as
--     punched, as before; HR decides on giving the half day back.
--   * Absent (under 4 h), Mispunch, Pending Approval: unchanged.
--
-- Pay is unchanged: lib/paidDays.js counts a Present half-day-leave date
-- under a full day's hours as the worked half only (so an unpaid half-day
-- leave still loses its half).
--
-- Backfill: every such date already scored 'Half Day' / 'Late' is set to
-- 'Present' now. app.regularize_apply = 'on' keeps the punch recompute from
-- re-scoring those rows (hand edits stay as HR made them); the override
-- below still runs.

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
  -- 'Leave' with 0 hours. Not for a half day: no row until they punch, and a
  -- day already punched keeps what it had (its upsert goes on to the UPDATE
  -- branch below).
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

-- Backfill the dates already scored.
SELECT set_config('app.regularize_apply', 'on', true);

UPDATE attendance a
   SET status = 'Present'
 WHERE a.status IN ('Half Day', 'Late')
   AND (SELECT count(DISTINCT lr.half_day) FROM leave_requests lr
         WHERE lr.profile_id = a.profile_id AND lr.status = 'Approved'
           AND lr.half_day IS NOT NULL AND lr.start_date = a.date) = 1
   AND NOT EXISTS (
     SELECT 1 FROM leave_requests lr
      WHERE lr.profile_id = a.profile_id AND lr.status = 'Approved'
        AND a.date BETWEEN lr.start_date AND lr.end_date AND lr.half_day IS NULL)
   -- a Late full day HR has yet to decide on stays Late
   AND NOT (a.status = 'Late'
            AND COALESCE(a.total_hours, 0) >= leave_full_day_hours(a.profile_id)
            AND leave_day_worked(a.profile_id, a.date, a.id));

SELECT set_config('app.regularize_apply', '', true);
