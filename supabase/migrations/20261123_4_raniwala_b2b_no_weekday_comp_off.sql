-- =============================================================
-- Raniwala B2B SALES: no comp off for extra hours on a normal working day,
-- from 1 Nov 2026 onwards (23 Nov 2026).
--
-- User, 23 Nov 2026: "for raniwala b2b sales remove the compoff feature for
-- weekdays from 1 nov keep only holidays working and weekend working as
-- there comp off and remove weekdays earning and keep this for future. no
-- compoff in weekdays working hours for b2b sales."
--
-- Before: every Raniwala outlet earned comp off on a normal working day for
-- 4h+ past the shift (20261012_4: 4h -> 0.5, 5h+ -> 1).
--
-- New: outlets.comp_off_extra_hours_off_from. From that date, a normal
-- working day earns no comp off at that outlet, whatever the hours.
-- Weekly off / holiday worked is unchanged (B2B keeps the 4h / 5h rule).
-- Set to 1 Nov 2026 for B2B SALES only; NULL (off) everywhere else.
-- October 2026 and earlier is left as it was.
--
-- trg_comp_off_credit_from_hours: the live body (20261121_1) plus the
-- cut-off on the working-day branch.
--
-- One-time: B2B working-day credits from 1 Nov are taken back (2 days):
--   94 NARENDRA 19 Nov 15.58h 1 -> 0, 21 Nov 13.58h 0.5 -> 0
-- (balance is already 0 and is floored at 0, so it stays 0). The two
-- 1 Nov weekly-off credits (302 RAHUL 0.5, 82 MEHUL 1) stay.
-- =============================================================

ALTER TABLE public.outlets
  ADD COLUMN IF NOT EXISTS comp_off_extra_hours_off_from date;

COMMENT ON COLUMN public.outlets.comp_off_extra_hours_off_from IS
  'From this date, a normal working day earns no comp off at this outlet (no 4h+ past the shift credit). Weekly off / holiday worked still earns. NULL = off (Raniwala B2B SALES from 2026-11-01, 20261123_4).';

UPDATE public.outlets
SET comp_off_extra_hours_off_from = DATE '2026-11-01'
WHERE id = '9a33dd3e-bd76-4bc9-918a-14c01f56e012';  -- Raniwala B2B SALES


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
  v_shift      numeric;
  v_full_day   boolean;
  v_off        boolean := false;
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
         COALESCE(shift_length_hours(o.shift_start, o.shift_end),
                  shift_length_hours(t.shift_start, t.shift_end),
                  8.5),
         COALESCE(o.comp_off_full_day_on_off_day, false)
  INTO v_flag, v_eligible, v_outlet, v_off_days, v_holidays, v_extra_from, v_extra_stop, v_shift, v_full_day
  FROM profiles p
  JOIN tenants t ON t.id = p.tenant_id
  LEFT JOIN outlets o ON o.id = p.outlet_id
  WHERE p.id = NEW.profile_id;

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
    IF COALESCE(v_eligible, false)
       AND (v_extra_stop IS NULL OR NEW.date < v_extra_stop)
       AND NEW.status NOT IN ('Leave', 'Comp Off', 'Absent', 'Pending Approval', 'Mispunch') THEN
      v_extra := COALESCE(NEW.total_hours, 0) - v_shift;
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


-- One-time: re-score B2B working days from 1 Nov that earned comp off. The
-- punch recompute trigger skips (app.regularize_apply), so only the
-- comp-off trigger runs; hours and statuses stay as they are.
SELECT set_config('app.regularize_apply', 'on', true);

UPDATE public.attendance a
SET total_hours = a.total_hours
FROM public.profiles p
WHERE p.id = a.profile_id
  AND p.outlet_id = '9a33dd3e-bd76-4bc9-918a-14c01f56e012'
  AND NOT COALESCE(a.comp_off_granted, false)
  AND COALESCE(a.comp_off_credit, 0) > 0
  AND a.date >= DATE '2026-11-01';

SELECT set_config('app.regularize_apply', '', true);
