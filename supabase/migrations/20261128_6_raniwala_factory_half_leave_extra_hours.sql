-- =============================================================
-- Raniwala Factory: on a half-day leave day, only the other half is the
-- day's work — every hour past it counts as extra, for comp off and OT,
-- from 1 Nov 2026 onwards (28 Nov 2026).
--
-- User, 28 Nov 2026: "for people who are eligible for comp off and ot in
-- the factory only ... as of ashok swami case on a day he applied for first
-- half and then worked second half and worked 9 hours in that case keep its
-- job work until second half and for rest hours he worked give what they
-- are eligible for ... only for factory workers".
--
-- 87 ASHOK SWAMI, 27 Nov: Earned Leave first half (09:30-13:45), worked
-- 13:47-23:44 = 9.95 h. Before: extra = 9.95 - 8.5 shift = 1.45 h -> no comp
-- off. Now: the job that day is the second half (8.5 / 2 = 4.25 h), so the
-- extra is 9.95 - 4.25 = 5.7 h -> 1 comp off (5h+ slab, unchanged).
--
-- Rule (outlets.comp_off_half_leave_from; Factory Staff = 2026-11-01):
--   * a working day with an approved half-day leave (any type) on it, where
--     the leave half is KEPT -> the day's own hours are half the shift.
--   * HR gave the half day back on "Came in on a leave day"
--     (leave_worked_days approved) -> it is a full working day again, the
--     full shift counts as before (no double pay: the leave half is
--     already paid back as worked).
--   * weekly off / holiday: unchanged (every hour already counts).
-- attendance.half_leave_work carries the flag so the web app's OT slabs
-- (raniwalaPayableOtHours) use the same 4.25 h baseline.
--
-- Re-score: HR's give-back / keep decision now re-scores the day
-- (trg_leave_worked_day_rescore). Leave approve / cancel / edit already
-- touch the attendance row.
--
-- One-time: Factory days from 1 Nov with an approved half-day leave are
-- re-scored. Comp off gained: 87 ASHOK SWAMI 27 Nov +1, 711 CHETAN GOENKA
-- 12 Nov +1 (10.43 h, half day kept). No OT change in Nov: the OT people
-- with big hours on a half-leave day had the half given back by HR, or
-- were already on the 8 h slab. October (paid) is left as it was.
-- =============================================================

ALTER TABLE public.outlets
  ADD COLUMN IF NOT EXISTS comp_off_half_leave_from date;

COMMENT ON COLUMN public.outlets.comp_off_half_leave_from IS
  'From this date, on a working day with an approved half-day leave kept (not given back by HR), only half the shift is the day''s work: every hour past it counts for comp off and OT. NULL = off. Raniwala Factory Staff from 2026-11-01 (20261128_6).';

UPDATE public.outlets
SET comp_off_half_leave_from = DATE '2026-11-01'
WHERE id = '186df642-f56b-4ae0-9cb1-5753dcdc4d5e';  -- Raniwala Factory Staff

ALTER TABLE public.attendance
  ADD COLUMN IF NOT EXISTS half_leave_work boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.attendance.half_leave_work IS
  'Set by trg_comp_off_credit_from_hours: an approved half-day leave is kept on this day at an outlet with comp_off_half_leave_from, so only half the shift is the day''s work (comp off and OT count every hour past it). 20261128_6.';


CREATE OR REPLACE FUNCTION public.trg_comp_off_credit_from_hours()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_flag       boolean;
  v_eligible   boolean;
  v_outlet     uuid;
  v_off_days   int[];
  v_holidays   boolean;
  v_extra_from date;
  v_extra_stop date;
  v_bio_from   date;
  v_half_from  date;
  v_shift      numeric;
  v_full_day   boolean;
  v_off        boolean := false;
  v_half       boolean := false;
  v_extra      numeric;
  v_new        numeric := 0;
  v_old        numeric := 0;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF COALESCE(OLD.comp_off_credit, 0) <> 0 THEN
      UPDATE profiles
      SET comp_off_balance = GREATEST(0, COALESCE(comp_off_balance, 0) - OLD.comp_off_credit)
      WHERE id = OLD.profile_id;
    END IF;
    RETURN OLD;
  END IF;

  SELECT t.auto_comp_off_on_weekly_off_worked, p.comp_off_eligible, p.outlet_id,
         employee_weekly_off_days(p.id),
         COALESCE(o.holidays_enabled, true),
         t.comp_off_extra_hours_from,
         o.comp_off_extra_hours_off_from,
         o.comp_off_weekday_biometric_only_from,
         o.comp_off_half_leave_from,
         COALESCE(shift_length_hours(o.shift_start, o.shift_end),
                  shift_length_hours(t.shift_start, t.shift_end),
                  8.5),
         COALESCE(o.comp_off_full_day_on_off_day, false)
  INTO v_flag, v_eligible, v_outlet, v_off_days, v_holidays, v_extra_from, v_extra_stop, v_bio_from, v_half_from, v_shift, v_full_day
  FROM profiles p
  JOIN tenants t ON t.id = p.tenant_id
  LEFT JOIN outlets o ON o.id = p.outlet_id
  WHERE p.id = NEW.profile_id;

  -- Half-day leave kept on this day (Factory from 1 Nov 2026, 20261128_6):
  -- only the other half is the day's work. Not when HR gave the half day
  -- back (leave_worked_days approved) — then it is a full working day.
  v_half := v_half_from IS NOT NULL AND NEW.date >= v_half_from
    AND EXISTS (SELECT 1 FROM leave_requests lr
                WHERE lr.profile_id = NEW.profile_id
                  AND lr.status = 'Approved'
                  AND NULLIF(lr.half_day, '') IS NOT NULL
                  AND NEW.date BETWEEN lr.start_date AND lr.end_date)
    AND NOT EXISTS (SELECT 1 FROM leave_worked_days w
                    WHERE w.profile_id = NEW.profile_id
                      AND w.date = NEW.date
                      AND w.status = 'approved');
  NEW.half_leave_work := v_half;

  IF NOT COALESCE(v_flag, false) AND v_extra_from IS NULL THEN
    RETURN NEW;
  END IF;

  IF COALESCE(v_flag, false) THEN
    -- The outlet's own holidays always count; company-wide ones only where
    -- the outlet observes holidays (20261020_2).
    v_off := EXTRACT(DOW FROM NEW.date)::int = ANY (v_off_days)
      OR EXISTS (
        SELECT 1 FROM holidays h
        WHERE h.tenant_id = NEW.tenant_id
          AND h.date = NEW.date
          AND (h.outlet_id = v_outlet OR (v_holidays AND h.outlet_id IS NULL))
      );
  END IF;

  IF v_off THEN
    -- Weekly off / holiday worked. No shift that day: never Late, Half Day
    -- or Absent for short hours -- any day with hours worked is Present.
    -- Earns from any punch source, phone included (20261124_2).
    NEW.comp_off_granted := true;

    IF NEW.status = 'Late'
       OR (NEW.status IN ('Half Day', 'Absent') AND COALESCE(NEW.total_hours, 0) > 0) THEN
      NEW.status := 'Present';
    END IF;

    IF COALESCE(v_eligible, false) AND NEW.status NOT IN ('Leave', 'Comp Off') THEN
      v_new := CASE
        -- Full day for any hours worked (Office Staff, 20261121_1).
        WHEN v_full_day AND COALESCE(NEW.total_hours, 0) > 0 THEN 1
        WHEN COALESCE(NEW.total_hours, 0) >= 5 THEN 1
        WHEN COALESCE(NEW.total_hours, 0) >= 4 THEN 0.5
        ELSE 0
      END;
    END IF;
  ELSIF v_extra_from IS NOT NULL AND NEW.date >= v_extra_from THEN
    -- Normal working day: time past the employee's own shift. Not a weekly
    -- off / holiday (any more), so clear a flag left by an earlier score.
    IF COALESCE(v_flag, false) THEN
      NEW.comp_off_granted := false;
    END IF;

    -- No working-day comp off at this outlet from its cut-off date
    -- (B2B SALES from 1 Nov 2026, 20261123_4): v_new stays 0.
    -- No working-day comp off for a phone-punched day from the outlet's
    -- biometric-only date (Office Staff from 1 Nov 2026, 20261124_2):
    -- any non-rejected 'app' punch that day -> v_new stays 0.
    IF COALESCE(v_eligible, false)
       AND (v_extra_stop IS NULL OR NEW.date < v_extra_stop)
       AND NOT (v_bio_from IS NOT NULL AND NEW.date >= v_bio_from
                AND EXISTS (SELECT 1 FROM punches pu
                            WHERE pu.attendance_id = NEW.id
                              AND pu.source = 'app'
                              AND pu.approval_status IS DISTINCT FROM 'rejected'))
       AND NEW.status NOT IN ('Leave', 'Comp Off', 'Absent', 'Pending Approval', 'Mispunch') THEN
      -- Half-day leave kept: the day's job is half the shift (20261128_6).
      v_extra := COALESCE(NEW.total_hours, 0) - CASE WHEN v_half THEN v_shift / 2 ELSE v_shift END;
      v_new := CASE
        WHEN v_extra >= 5 THEN 1
        WHEN v_extra >= 4 THEN 0.5
        ELSE 0
      END;
    END IF;
  ELSE
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    v_old := COALESCE(OLD.comp_off_credit, 0);
  END IF;

  IF v_new <> v_old THEN
    UPDATE profiles
    SET comp_off_balance = GREATEST(0, COALESCE(comp_off_balance, 0) + v_new - v_old)
    WHERE id = NEW.profile_id;
  END IF;

  NEW.comp_off_credit := v_new;
  RETURN NEW;
END;
$function$;


-- HR's "Came in on a leave day" decision changes whether the half day is
-- kept, so the day is scored again (comp off + half_leave_work). Only the
-- comp-off side runs: the punch recompute skips (app.regularize_apply).
CREATE OR REPLACE FUNCTION public.trg_leave_worked_day_rescore()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_prev text := current_setting('app.regularize_apply', true);
BEGIN
  PERFORM set_config('app.regularize_apply', 'on', true);
  UPDATE attendance SET total_hours = total_hours
   WHERE profile_id = NEW.profile_id AND date = NEW.date;
  PERFORM set_config('app.regularize_apply', COALESCE(v_prev, ''), true);
  RETURN NULL;
END;
$function$;

REVOKE ALL ON FUNCTION public.trg_leave_worked_day_rescore() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_leave_worked_day_rescore ON public.leave_worked_days;
CREATE TRIGGER trg_leave_worked_day_rescore
  AFTER UPDATE OF status ON public.leave_worked_days
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status)
  EXECUTE FUNCTION public.trg_leave_worked_day_rescore();


-- One-time: re-score Factory days from 1 Nov with an approved half-day
-- leave. Hours and statuses stay as they are.
SELECT set_config('app.regularize_apply', 'on', true);

UPDATE public.attendance a
SET total_hours = a.total_hours
FROM public.profiles p
WHERE p.id = a.profile_id
  AND p.outlet_id = '186df642-f56b-4ae0-9cb1-5753dcdc4d5e'
  AND a.date >= DATE '2026-11-01'
  AND EXISTS (SELECT 1 FROM public.leave_requests lr
              WHERE lr.profile_id = a.profile_id
                AND lr.status = 'Approved'
                AND NULLIF(lr.half_day, '') IS NOT NULL
                AND a.date BETWEEN lr.start_date AND lr.end_date);

SELECT set_config('app.regularize_apply', '', true);
