-- =============================================================
-- Raniwala B2B SALES: a day with only one punch is Mispunch again
-- (21 Nov 2026). Narrows 20261031_4.
--
-- User, 21 Nov 2026 (RAHUL SETHIA 302, only clock-ins all November, shown
-- Present / Late): "just show mispunch instead of showing present, make
-- sure if single punch a day means mispunch, for now to future".
--
-- Before: trg_presence_only_attendance turned any punched Mispunch /
-- Half Day / Absent day of a presence_only_attendance outlet into Present
-- or Late, so the nightly raniwala-mispunch-midnight / -ot jobs
-- (mark_mispunches_for) were undone the moment they marked a lone
-- clock-in.
--
-- Now: a day with exactly one approved punch is left to the normal rules,
-- i.e. Mispunch once the day is over (Raniwala mark_single_punch_mispunch),
-- the same as every other Raniwala outlet. Today's open clock-in still
-- shows Present / Late until the midnight job runs. Days with two or more
-- punches keep the B2B rule (Half Day / Absent -> Present / Late).
--
-- November 2026 re-score: B2B single-punch days from 1 Nov to yesterday
-- shown Present / Late -> Mispunch (38 days incl. SHHAIL's mirror day,
-- which follows its owner 82 through the mirror sync). None were HR hand
-- edits or approved-leave days; those would be left alone. No notices.
-- =============================================================

CREATE OR REPLACE FUNCTION public.trg_presence_only_attendance()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_start    text;
  v_late_min int;
  v_first    text;
  v_n        int;
  v_reg      boolean := COALESCE(current_setting('app.regularize_apply', true), '') = 'on';
  v_review   boolean := COALESCE(current_setting('app.punch_review', true), '') = 'on';
BEGIN
  -- Present / Late (graced or not) keep the normal rules.
  IF NEW.status NOT IN ('Half Day', 'Absent', 'Mispunch') THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(s.start_time::text, o.shift_start, t.shift_start, '10:30'),
         COALESCE(o.late_threshold, t.late_threshold, 0)
    INTO v_start, v_late_min
    FROM profiles p
    JOIN outlets o ON o.id = p.outlet_id AND o.presence_only_attendance
    JOIN tenants t ON t.id = p.tenant_id
    LEFT JOIN shifts s ON s.id = p.shift_id
   WHERE p.id = NEW.profile_id
     AND p.essl_mirror_code IS NULL;  -- a mirror account copies its owner's day
  IF NOT FOUND THEN
    RETURN NEW;  -- every other outlet: untouched
  END IF;

  -- Leave days keep the leave rules (full and half day).
  IF EXISTS (SELECT 1 FROM leave_requests lr
              WHERE lr.profile_id = NEW.profile_id AND lr.status = 'Approved'
                AND NEW.date BETWEEN lr.start_date AND lr.end_date) THEN
    RETURN NEW;
  END IF;

  -- HR's own hand edits stand.
  IF COALESCE(current_setting('app.hr_hand_edit', true), '') = NEW.profile_id::text || ':' || NEW.date::text THEN
    RETURN NEW;
  END IF;
  IF my_role() IN ('admin', 'manager', 'superadmin', 'hr_support')
     AND auth.uid() IS DISTINCT FROM NEW.profile_id
     AND NOT v_reg AND NOT v_review THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND attendance_hand_edited(NEW.id)
     AND NOT (v_reg AND NOT EXISTS (
           -- an approved regularize request is replacing the punches now
           SELECT 1 FROM punches pu WHERE pu.attendance_id = NEW.id
              AND (pu.source IS DISTINCT FROM 'manual' OR pu.created_at < now()))
         AND EXISTS (SELECT 1 FROM punches pu WHERE pu.attendance_id = NEW.id)) THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(min(punch_time) FILTER (WHERE NOT next_day), min(punch_time)), count(*)
    INTO v_first, v_n
    FROM punches
   WHERE attendance_id = NEW.id AND approval_status = 'approved';
  IF v_n = 0 OR v_first IS NULL THEN
    RETURN NEW;  -- no punch: not this rule's day
  END IF;

  -- 20261121_5: a single punch is a Mispunch day (normal Raniwala rule).
  IF v_n = 1 THEN
    RETURN NEW;
  END IF;

  NEW.status := CASE
    WHEN EXTRACT(EPOCH FROM (substr(v_first, 1, 5)::time - substr(v_start, 1, 5)::time)) / 60 > v_late_min
      THEN 'Late'
    ELSE 'Present'
  END;
  NEW.early_late_flag := false;
  NEW.early_late_kind := CASE WHEN NEW.early_late_graced THEN NEW.early_late_kind END;
  RETURN NEW;
END;
$function$;

COMMENT ON COLUMN public.outlets.presence_only_attendance IS
  'A day with two or more punches never ends Half Day / Absent / Mispunch: it becomes Present, or Late if the first punch is past shift start + late_threshold. A single-punch day stays Mispunch (20261121_5). Present / Late days keep the normal rules (Raniwala B2B SALES, 20261031_4).';

-- November 2026 re-score: single-punch B2B days, 1 Nov .. yesterday.
DO $$
BEGIN
  PERFORM set_config('app.punch_review', 'off', true);
  PERFORM set_config('app.early_late_quiet', 'on', true);

  UPDATE public.attendance a
     SET status = 'Mispunch'
    FROM public.profiles p
    JOIN public.outlets o ON o.id = p.outlet_id AND o.presence_only_attendance
   WHERE p.id = a.profile_id
     AND p.essl_mirror_code IS NULL
     AND a.date >= '2026-11-01'
     AND a.date < (now() AT TIME ZONE 'Asia/Kolkata')::date
     AND a.status IN ('Present', 'Late', 'Half Day', 'Absent')
     AND (SELECT count(*) FROM public.punches pu WHERE pu.attendance_id = a.id) = 1
     AND NOT public.attendance_hand_edited(a.id)
     AND NOT EXISTS (SELECT 1 FROM public.leave_requests lr
                      WHERE lr.profile_id = a.profile_id AND lr.status = 'Approved'
                        AND a.date BETWEEN lr.start_date AND lr.end_date);

  PERFORM set_config('app.early_late_quiet', 'off', true);
END $$;
