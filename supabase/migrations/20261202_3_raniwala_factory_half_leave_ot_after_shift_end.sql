-- =============================================================
-- Raniwala Factory: on a half-day leave day, the hours punched after the
-- employee's shift ends always count as extra (OT / comp off), also when HR
-- gave the half day back (2 Dec 2026).
--
-- User, 2 Dec 2026: "for raniwala biswajit adak on 25 nov he applied for
-- first half day and presented second half and worked till 11:30 pm why
-- after his office shift ends he got not paid for ot properly ... for the
-- half day leave approval cases make sure give ot proper after the shift
-- ends for an employee if he is eligible for whatever compoff or ot".
-- Answer (same day): extra = the larger of (total - the day's baseline) and
-- (time punched after the shift end).
--
-- 532 BISWAJIT ADAK, 25 Nov: Earned Leave first half, punched 13:15-23:34
-- = 10.32 h. HR approved "Came in on a leave day" (27 Nov, 0.5 EL back), so
-- 20261128_6 made it a full working day: extra = 10.32 - 8.5 = 1.82 h ->
-- no OT. Now: after the 18:00 shift end = 5.57 h -> the 8 h OT slab.
--
-- Rule (outlets.comp_off_half_leave_from, Factory Staff from 2026-11-01):
--   * a working day with an approved half-day leave on it (kept or given
--     back) -> attendance.after_shift_hours = last approved punch minus
--     the later of (first approved punch, the shift end). The shift is the
--     day's shift, else the employee's, else the outlet's, else the
--     company's; a shift past midnight is skipped (no Factory shift is).
--   * extra hours = GREATEST(total - baseline, after_shift_hours), where
--     the baseline is half the shift when the half day is kept (20261128_6)
--     or the full shift when HR gave it back. Comp off here, OT in the web
--     app (raniwalaExtraHours) from the same column.
--   * weekly off / holiday: unchanged (every hour already counts).
--   * any other day: after_shift_hours stays NULL, nothing changes.
--
-- One-time: Factory days from 1 Nov with an approved half-day leave are
-- re-scored (hours and statuses stay as they are).
-- =============================================================

ALTER TABLE public.attendance
  ADD COLUMN IF NOT EXISTS after_shift_hours numeric;

COMMENT ON COLUMN public.attendance.after_shift_hours IS
  'Set by trg_comp_off_credit_from_hours on a working day with an approved half-day leave at an outlet with comp_off_half_leave_from: hours punched after the employee''s shift end. Extra hours (comp off, OT) are never less than this. NULL on any other day. 20261202_3.';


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
  v_half_leave boolean := false;
  v_half       boolean := false;
  v_s_start    text;
  v_s_end      text;
  v_end_h      numeric;
  v_first_h    numeric;
  v_last_h     numeric;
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

  -- Half-day leave on this day (Factory from 1 Nov 2026, 20261128_6).
  v_half_leave := v_half_from IS NOT NULL AND NEW.date >= v_half_from
    AND EXISTS (SELECT 1 FROM leave_requests lr
                WHERE lr.profile_id = NEW.profile_id
                  AND lr.status = 'Approved'
                  AND NULLIF(lr.half_day, '') IS NOT NULL
                  AND NEW.date BETWEEN lr.start_date AND lr.end_date);
  -- Kept: only the other half is the day's work. Not when HR gave the half
  -- day back (leave_worked_days approved) -- then it is a full working day.
  v_half := v_half_leave
    AND NOT EXISTS (SELECT 1 FROM leave_worked_days w
                    WHERE w.profile_id = NEW.profile_id
                      AND w.date = NEW.date
                      AND w.status = 'approved');
  NEW.half_leave_work := v_half;

  -- Hours punched after the shift end on a half-day leave day, kept or
  -- given back (20261202_3). Same punches as the hours recompute: approved
  -- ones, first to last, a past-midnight (next_day) punch the day's last.
  NEW.after_shift_hours := NULL;
  IF v_half_leave THEN
    SELECT s.start_time::text, s.end_time::text INTO v_s_start, v_s_end
    FROM shifts s WHERE s.id = NEW.shift_id;
    IF v_s_end IS NULL THEN
      SELECT s.start_time::text, s.end_time::text INTO v_s_start, v_s_end
      FROM profiles p JOIN shifts s ON s.id = p.shift_id
      WHERE p.id = NEW.profile_id;
    END IF;
    IF v_s_end IS NULL THEN
      SELECT CASE WHEN COALESCE(o.shift_start, '') ~ '^\d{1,2}:\d{2}' AND COALESCE(o.shift_end, '') ~ '^\d{1,2}:\d{2}'
                  THEN o.shift_start ELSE t.shift_start END,
             CASE WHEN COALESCE(o.shift_start, '') ~ '^\d{1,2}:\d{2}' AND COALESCE(o.shift_end, '') ~ '^\d{1,2}:\d{2}'
                  THEN o.shift_end ELSE t.shift_end END
      INTO v_s_start, v_s_end
      FROM profiles p
      JOIN tenants t ON t.id = p.tenant_id
      LEFT JOIN outlets o ON o.id = p.outlet_id
      WHERE p.id = NEW.profile_id;
    END IF;

    IF COALESCE(v_s_start, '') ~ '^\d{1,2}:\d{2}' AND COALESCE(v_s_end, '') ~ '^\d{1,2}:\d{2}'
       AND v_s_end::time > v_s_start::time THEN
      v_end_h := EXTRACT(EPOCH FROM v_s_end::time) / 3600.0;
      SELECT COALESCE(min(x.h) FILTER (WHERE NOT x.nd), min(x.h)), max(x.h)
      INTO v_first_h, v_last_h
      FROM (SELECT EXTRACT(EPOCH FROM pu.punch_time::time) / 3600.0
                     + CASE WHEN COALESCE(pu.next_day, false) THEN 24 ELSE 0 END AS h,
                   COALESCE(pu.next_day, false) AS nd
            FROM punches pu
            WHERE pu.attendance_id = NEW.id
              AND pu.approval_status = 'approved'
              AND pu.punch_time ~ '^\d{1,2}:\d{2}') x;
      IF v_last_h IS NOT NULL THEN
        NEW.after_shift_hours := ROUND(LEAST(
          GREATEST(0, v_last_h - GREATEST(v_first_h, v_end_h)),
          COALESCE(NEW.total_hours, 24)), 2);
      END IF;
    END IF;
  END IF;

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
      -- Half-day leave, kept or given back: never less than the hours
      -- punched after the shift end (20261202_3).
      v_extra := GREATEST(
        COALESCE(NEW.total_hours, 0) - CASE WHEN v_half THEN v_shift / 2 ELSE v_shift END,
        COALESCE(NEW.after_shift_hours, 0));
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


-- One-time: re-score days from 1 Nov with an approved half-day leave at an
-- outlet with comp_off_half_leave_from (Factory Staff). Hours and statuses
-- stay as they are (the punch recompute skips under app.regularize_apply).
SELECT set_config('app.regularize_apply', 'on', true);

UPDATE public.attendance a
SET total_hours = a.total_hours
FROM public.profiles p
JOIN public.outlets o ON o.id = p.outlet_id
WHERE p.id = a.profile_id
  AND o.comp_off_half_leave_from IS NOT NULL
  AND a.date >= o.comp_off_half_leave_from
  AND EXISTS (SELECT 1 FROM public.leave_requests lr
              WHERE lr.profile_id = a.profile_id
                AND lr.status = 'Approved'
                AND NULLIF(lr.half_day, '') IS NOT NULL
                AND a.date BETWEEN lr.start_date AND lr.end_date);

SELECT set_config('app.regularize_apply', '', true);
