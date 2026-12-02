-- =============================================================
-- Raniwala Office Staff: weekday comp off only for biometric punches,
-- from 1 Nov 2026 onwards (24 Nov 2026).
--
-- User, 24 Nov 2026: "for office as well ... people who is using phone
-- punch in and outs to earn compoff in weekdays ... only legit biometric
-- compoff employee will get and also comp off is only for weekends and
-- holidays." Clarified: "compoff from phone is allowed only on weekends
-- and holidays", and HR-entered (manual) punches still count.
--
-- Before: an eligible Office Staff employee earned comp off on a normal
-- working day for 4h+ past the shift (4h -> 0.5, 5h+ -> 1), whatever
-- the punch source.
--
-- New: outlets.comp_off_weekday_biometric_only_from. From that date, a
-- normal working day earns NO comp off at that outlet if any punch that
-- day came from the phone / web app (punches.source = 'app', not
-- rejected). Biometric ('device') and HR-entered ('manual') days earn
-- as before. Weekly off / holiday worked is unchanged: it earns whatever
-- the punch source (Office Staff: full day for any hours, 20261121_1).
-- Set to 1 Nov 2026 for Office Staff only; NULL (off) everywhere else.
-- October 2026 (already paid) is left as it was.
--
-- trg_comp_off_credit_from_hours: the live body (20261123_4, keeps the
-- B2B v_extra_stop cut-off) plus the phone-punch check on the
-- working-day branch.
--
-- One-time: Office Staff weekday credits from 1 Nov on phone-punched
-- days are taken back (7 days, 4.5 in all):
--   169 KUSHAGRA 5 Nov 0.5, 7 Nov 0.5      balance 1.0 -> 0
--   171 SUMIT    3 Nov 0.5                 balance 2.5 -> 2.0
--   401 AMAN     19, 20 Nov 0.5; 21, 23 Nov 1   balance 8.5 -> 5.5
-- =============================================================

ALTER TABLE public.outlets
  ADD COLUMN IF NOT EXISTS comp_off_weekday_biometric_only_from date;

COMMENT ON COLUMN public.outlets.comp_off_weekday_biometric_only_from IS
  'From this date, a normal working day with any phone/app punch earns no comp off at this outlet; biometric or HR-entered days still earn. Weekly off / holiday worked earns from any punch source. NULL = off (Raniwala Office Staff from 2026-11-01, 20261124_2).';

UPDATE public.outlets
SET comp_off_weekday_biometric_only_from = DATE '2026-11-01'
WHERE id = 'cb798dbe-32c4-467f-bfb4-5fd939cf2b59';  -- Raniwala Office Staff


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
         o.comp_off_weekday_biometric_only_from,
         COALESCE(shift_length_hours(o.shift_start, o.shift_end),
                  shift_length_hours(t.shift_start, t.shift_end),
                  8.5),
         COALESCE(o.comp_off_full_day_on_off_day, false)
  INTO v_flag, v_eligible, v_outlet, v_off_days, v_holidays, v_extra_from, v_extra_stop, v_bio_from, v_shift, v_full_day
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


-- One-time: re-score Office Staff working days from 1 Nov that earned comp
-- off on a phone-punched day. The punch recompute trigger skips
-- (app.regularize_apply), so only the comp-off trigger runs; hours and
-- statuses stay as they are.
SELECT set_config('app.regularize_apply', 'on', true);

UPDATE public.attendance a
SET total_hours = a.total_hours
FROM public.profiles p
WHERE p.id = a.profile_id
  AND p.outlet_id = 'cb798dbe-32c4-467f-bfb4-5fd939cf2b59'
  AND NOT COALESCE(a.comp_off_granted, false)
  AND COALESCE(a.comp_off_credit, 0) > 0
  AND a.date >= DATE '2026-11-01'
  AND EXISTS (SELECT 1 FROM public.punches pu
              WHERE pu.attendance_id = a.id
                AND pu.source = 'app'
                AND pu.approval_status IS DISTINCT FROM 'rejected');

SELECT set_config('app.regularize_apply', '', true);
