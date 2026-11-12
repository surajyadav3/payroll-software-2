-- 20261031_4: Raniwala B2B SALES team (mobile app punches) - a day with any
-- punch never ends Mispunch / Half Day / Absent: it is a full Present day, or
-- Late if the first punch is past the late cut. One punch is enough.
--
-- User, 31 Oct 2026: "for raniwala b2b sales team which using mobile punches
-- for attendance for them only mark present if late the mark late but even
-- with only single punch for that day mark them present. no half day just
-- late and present. shift is same as office for all of them 10:20 - 19:15,
-- late after 10:30."
--
-- User, 1 Nov 2026 (narrowed before this was applied): "for raniwala b2b
-- staff outlet mark full day present for those who even punched for a day
-- like just clock in for a day mark them present on mispunch. leave late as
-- it is"
--
-- How:
--   * outlets.presence_only_attendance (on for B2B SALES only). The outlet's
--     shift is not changed: the late cut stays what it is today (employee's
--     shift, else outlet, else tenant 10:20 + 10 min = 10:30).
--   * Trigger zzzzy_presence_only_attendance runs after every other BEFORE
--     trigger on attendance (names sort: zz_, zzz_, zzzz_ < zzzzy_). Only a
--     punched day that the other rules left Mispunch / Half Day / Absent is
--     changed: to Late if the first approved punch is past the late cut,
--     else Present (full day), with its early/late flag cleared so no
--     "marked Half Day" notice goes out. Present and Late days - graced or
--     not - stay exactly as the normal rules score them ("leave late as it
--     is").
--   * Left as they are:
--       - mirror accounts (profiles.essl_mirror_code, e.g. SHHAIL -> 82):
--         they copy their owner's day through the mirror sync;
--       - days with no approved punch (HR's Absent / no-show days);
--       - Leave / Comp Off / Travel / Show Visit / Pending Approval days, and
--         any day covered by an approved leave (full or half day);
--       - HR's own hand edits: HR writing the row directly (same rule as the
--         punch recompute), hr_edit_attendance_day (sets app.hr_hand_edit to
--         '<profile>:<date>'), and days whose latest attendance_audit_log
--         row is an HR hand edit (attendance_hand_edited) - except while an
--         approved regularize request is replacing that day's punches in
--         this same transaction. A day last set by an approved regularize
--         request follows the rule like any punched day.
--   * October 2026 B2B days re-scored (September payroll is final), except
--     the staff HR set to full October Present on 31 Oct (Mehul 82,
--     Narendra 94; SHHAIL mirrors 82).

-- 1. Switch -----------------------------------------------------------------
ALTER TABLE public.outlets
  ADD COLUMN IF NOT EXISTS presence_only_attendance boolean NOT NULL DEFAULT false;

COMMENT ON COLUMN public.outlets.presence_only_attendance IS
  'A punched day never ends Mispunch / Half Day / Absent: it becomes Present, or Late if the first punch is past shift start + late_threshold. Present / Late days keep the normal rules (Raniwala B2B SALES, 20261031_4).';

UPDATE public.outlets o
   SET presence_only_attendance = true
  FROM public.tenants t
 WHERE t.id = o.tenant_id
   AND t.company_name = 'Raniwala Jewellers'
   AND o.name = 'B2B SALES';

-- 2. Hand edit test ---------------------------------------------------------
-- The day's latest audit row is HR's own edit, not the row an approved
-- regularize request writes (same reason, within 60 s of its approval).
CREATE OR REPLACE FUNCTION public.attendance_hand_edited(p_att_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT COALESCE((
    SELECT NOT EXISTS (
             SELECT 1 FROM regularize_requests r
              WHERE r.profile_id = l.profile_id AND r.date = l.date
                AND r.status = 'Approved'
                AND r.reason IS NOT DISTINCT FROM l.reason
                AND abs(EXTRACT(EPOCH FROM (l.created_at - r.reviewed_at))) < 60)
      FROM attendance_audit_log l
     WHERE l.attendance_id = p_att_id
     ORDER BY l.created_at DESC
     LIMIT 1), false);
$function$;

REVOKE ALL ON FUNCTION public.attendance_hand_edited(uuid) FROM PUBLIC, anon;

-- 3. Trigger -----------------------------------------------------------------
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

DROP TRIGGER IF EXISTS zzzzy_presence_only_attendance ON public.attendance;
CREATE TRIGGER zzzzy_presence_only_attendance
  BEFORE INSERT OR UPDATE ON public.attendance
  FOR EACH ROW EXECUTE FUNCTION public.trg_presence_only_attendance();

-- 4. October 2026 onward re-score (punched Mispunch / Half Day / Absent) --------------------------------------------------
-- The punch recompute stands aside (keeps total_hours); no grace notices.
DO $$
BEGIN
  PERFORM set_config('app.regularize_apply', 'on', true);
  PERFORM set_config('app.early_late_quiet', 'on', true);

  UPDATE public.attendance a
     SET status = a.status
    FROM public.profiles p
    JOIN public.outlets o ON o.id = p.outlet_id AND o.presence_only_attendance
   WHERE p.id = a.profile_id
     AND p.essl_mirror_code IS NULL
     AND a.date >= '2026-10-01'
     AND a.status IN ('Half Day', 'Absent', 'Mispunch')
     AND NOT public.attendance_hand_edited(a.id)
     -- HR's "full October Present" staff (31 Oct: Mehul 82, Narendra 94) keep
     -- October as HR left it.
     AND NOT EXISTS (SELECT 1 FROM public.attendance_audit_log l
                      WHERE l.profile_id = a.profile_id
                        AND l.date >= '2026-10-01' AND l.date < '2026-11-01'
                        AND l.reason ILIKE 'Full October%')
     AND EXISTS (SELECT 1 FROM public.punches pu WHERE pu.attendance_id = a.id AND pu.approval_status = 'approved');

  PERFORM set_config('app.regularize_apply', 'off', true);
  PERFORM set_config('app.early_late_quiet', 'off', true);
END $$;
