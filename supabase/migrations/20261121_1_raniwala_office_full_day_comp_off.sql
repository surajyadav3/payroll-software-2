-- =============================================================
-- Raniwala Office Staff: a full comp off day for any weekly off / holiday
-- worked (21 Nov 2026).
--
-- Until now every Raniwala outlet used the hours rule from 20260928_4:
--   weekly off / holiday worked < 4h -> 0, 4h – <5h -> 0.5, 5h+ -> 1.
-- For Office Staff, HR wants an eligible employee (profiles.
-- comp_off_eligible) who worked their weekly off (Sunday) or a holiday to
-- get a FULL comp off day for it, whatever the hours.
--
-- New: outlets.comp_off_full_day_on_off_day. When on, a weekly off /
-- holiday with any hours worked (total_hours > 0) earns 1 day. A one-punch
-- Mispunch has no hours yet, so it earns nothing until it is regularized;
-- the trigger re-scores the row then. Off everywhere except Office Staff,
-- so Factory, Delhi, Gurgaon and B2B Sales keep the 4h / 5h rule.
--
-- Normal working days are unchanged (comp off only for 4h+ past the shift).
--
-- trg_comp_off_credit_from_hours: the live body (20261023_1) plus the
-- full-day branch.
--
-- One-time: Office Staff's off days from 1 Oct are re-scored for employees
-- who are eligible today (7 days, +5.5 in all):
--   74 TARUN 2 Oct 4.45h, 231 BHANWAR 2 Oct 4.58h, 78 ANUJ 4 Oct 4.57h  0.5 -> 1
--   310 DIVYA 4 Oct 3.75h, 138 SHIPRA 4 Oct 3.63h,
--   446 NIHARIKA 25 Oct 3.30h, 282 KHUSHBOO 15 Nov 2.65h                0   -> 1
-- Employees who are not eligible today are left out of the re-score, so a
-- credit they earned while eligible is not taken back by this migration.
-- =============================================================

ALTER TABLE public.outlets
  ADD COLUMN IF NOT EXISTS comp_off_full_day_on_off_day boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.outlets.comp_off_full_day_on_off_day IS
  'When true, a comp-off-eligible employee who works any hours on their weekly off or a holiday earns 1 full comp off day (instead of 4h = 0.5, 5h+ = 1).';

UPDATE public.outlets
SET comp_off_full_day_on_off_day = true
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
         COALESCE(shift_length_hours(o.shift_start, o.shift_end),
                  shift_length_hours(t.shift_start, t.shift_end),
                  8.5),
         COALESCE(o.comp_off_full_day_on_off_day, false)
  INTO v_flag, v_eligible, v_outlet, v_off_days, v_holidays, v_extra_from, v_shift, v_full_day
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

    IF COALESCE(v_eligible, false)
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


-- One-time: re-score Office Staff's weekly offs / holidays from 1 Oct for
-- employees eligible today. The punch recompute trigger skips
-- (app.regularize_apply), so only the comp-off trigger runs; hours and
-- statuses stay as they are.
SELECT set_config('app.regularize_apply', 'on', true);

UPDATE public.attendance a
SET total_hours = a.total_hours
FROM public.profiles p
WHERE p.id = a.profile_id
  AND p.outlet_id = 'cb798dbe-32c4-467f-bfb4-5fd939cf2b59'
  AND p.comp_off_eligible
  AND a.comp_off_granted
  AND a.date >= DATE '2026-10-01';

SELECT set_config('app.regularize_apply', '', true);
