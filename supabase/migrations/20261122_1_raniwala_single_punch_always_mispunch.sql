-- =============================================================
-- Raniwala: a finished day with a single punch is ALWAYS Mispunch
-- (22 Nov 2026).
--
-- User, 22 Nov 2026: "for raniwala this is mandatory that is someone got
-- single punch a day mark that mispunch".
--
-- The nightly raniwala-mispunch-midnight / -ot jobs (20261008_2/_3) already
-- do this for yesterday, but November still had 11 one-punch days showing
-- Present / Late:
--   a. 3 Nov, emp 756: app Clock In rejected + one device scan. The sweep
--      counted the rejected punch (2 punches), and the recompute trigger's
--      "keep Mispunch" guard did the same, so the day stayed Late.
--   b. 5 Nov (2) and 7 Nov (8): lone scans turned Mispunch -> Present by the
--      Diwali-week one-offs (20261113_3 / the 15 Nov factory 7 Nov fix). The
--      sweep only ever looks at yesterday, so nothing caught them later.
--   c. hr_edit_attendance_day let HR save a past day with a Clock In and no
--      Clock Out as Present / Late / Half Day / Absent.
--
-- Fix (tenants with mark_single_punch_mispunch, i.e. Raniwala):
--   1. A "punch" is one that is not rejected (sweeps + trigger guard).
--   2. The nightly jobs sweep the whole current month up to yesterday, not
--      just yesterday, so a day changed later (HR edit, one-off, a punch
--      rejected) goes back to Mispunch the next night. Hand edits included:
--      the rule is mandatory. Leave / comp off / Pending Approval / holiday
--      statuses are untouched (only Present, Late, Half Day, Absent).
--   3. hr_edit_attendance_day: a past day with only a Clock In is refused --
--      HR gives the Clock Out too (or no times at all).
--   4. November re-score of the 11 days above -> Mispunch (audit row as HR,
--      no notices, same as 20261121_5).
-- =============================================================

-- 1 + 2. Sweeps --------------------------------------------------------------
CREATE OR REPLACE FUNCTION mark_mispunches(p_date date)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_count int;
BEGIN
  PERFORM set_config('app.punch_review', 'off', true);
  UPDATE attendance a
  SET status = 'Mispunch'
  FROM tenants t
  WHERE t.id = a.tenant_id
    AND t.mark_single_punch_mispunch
    AND a.date = p_date
    AND a.status IN ('Present','Late','Half Day','Absent')
    AND (SELECT count(*) FROM punches pu
          WHERE pu.attendance_id = a.id AND pu.approval_status <> 'rejected') = 1;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION mark_mispunches(date) FROM PUBLIC, anon, authenticated;

-- p_date is the day that just ended (IST yesterday). Every finished day of
-- its month is checked again; the OT class split only matters for p_date
-- itself, earlier days are long over for everyone, and the two nightly jobs
-- between them cover both classes.
CREATE OR REPLACE FUNCTION mark_mispunches_for(p_date date, p_overtime boolean)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_count int;
BEGIN
  PERFORM set_config('app.punch_review', 'off', true);
  PERFORM set_config('app.early_late_quiet', 'on', true);
  UPDATE attendance a
  SET status = 'Mispunch'
  FROM tenants t, profiles p
  WHERE t.id = a.tenant_id
    AND p.id = a.profile_id
    AND t.mark_single_punch_mispunch
    AND COALESCE(p.overtime_applicable, false) = p_overtime
    AND a.date BETWEEN date_trunc('month', p_date)::date AND p_date
    AND a.date < (now() AT TIME ZONE 'Asia/Kolkata')::date
    AND a.status IN ('Present','Late','Half Day','Absent')
    AND (SELECT count(*) FROM punches pu
          WHERE pu.attendance_id = a.id AND pu.approval_status <> 'rejected') = 1;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  PERFORM set_config('app.early_late_quiet', 'off', true);
  RETURN v_count;
END;
$$;
REVOKE ALL ON FUNCTION mark_mispunches_for(date, boolean) FROM PUBLIC, anon, authenticated;

-- 1. Recompute trigger: its "keep Mispunch on a one-punch day" guard counts
-- non-rejected punches too (a rejected app Clock In is not a punch).
DO $$
DECLARE
  v_def text;
  v_old constant text := '(SELECT count(*) FROM punches WHERE attendance_id = NEW.id) <= 1';
  v_new constant text := '(SELECT count(*) FROM punches WHERE attendance_id = NEW.id AND approval_status <> ''rejected'') <= 1';
BEGIN
  SELECT pg_get_functiondef('public.trg_recompute_attendance_from_punches()'::regprocedure) INTO v_def;
  IF position(v_new IN v_def) > 0 THEN
    RETURN;  -- already applied
  END IF;
  IF position(v_old IN v_def) = 0 THEN
    RAISE EXCEPTION 'trg_recompute_attendance_from_punches: Mispunch guard not found -- nothing changed';
  END IF;
  EXECUTE replace(v_def, v_old, v_new);
END $$;

-- 3. HR edit: no single-punch past day for Mispunch tenants ------------------
DO $$
DECLARE
  v_def text;
  v_anchor constant text := '  IF v_grace THEN
    IF v_emp.mins IS NULL THEN';
  v_add constant text := '  -- 20261122_1: a finished day with only a Clock In is a Mispunch.
  IF v_in IS NOT NULL AND v_out IS NULL AND p_date < v_today
     AND (SELECT COALESCE(t.mark_single_punch_mispunch, false) FROM tenants t WHERE t.id = v_emp.tenant_id) THEN
    RAISE EXCEPTION ''A day with only a Clock In is a Mispunch. Give the Clock Out time too, or leave both times empty.'';
  END IF;

';
BEGIN
  SELECT pg_get_functiondef('public.hr_edit_attendance_day(uuid,date,text,text,text,text,text,boolean)'::regprocedure) INTO v_def;
  IF position('20261122_1' IN v_def) > 0 THEN
    RETURN;  -- already applied
  END IF;
  IF position(v_anchor IN v_def) = 0 THEN
    RAISE EXCEPTION 'hr_edit_attendance_day: anchor not found -- nothing changed';
  END IF;
  EXECUTE replace(v_def, v_anchor, v_add || v_anchor);
END $$;

-- 4. November re-score -------------------------------------------------------
DO $$
DECLARE
  v_hr   constant uuid := 'e2a0476b-c353-485f-9964-6ceba8b726e7';  -- RANIWALA HR
  v_n    int;
BEGIN
  PERFORM set_config('app.punch_review', 'off', true);
  PERFORM set_config('app.early_late_quiet', 'on', true);

  WITH hit AS (
    SELECT a.id, a.tenant_id, a.profile_id, a.date, a.status, a.total_hours
      FROM attendance a
      JOIN tenants t ON t.id = a.tenant_id AND t.mark_single_punch_mispunch
     WHERE a.date >= '2026-11-01'
       AND a.date < (now() AT TIME ZONE 'Asia/Kolkata')::date
       AND a.status IN ('Present','Late','Half Day','Absent')
       AND (SELECT count(*) FROM punches pu
             WHERE pu.attendance_id = a.id AND pu.approval_status <> 'rejected') = 1
  ), upd AS (
    UPDATE attendance a SET status = 'Mispunch', early_late_graced = false, early_late_flag = false
      FROM hit WHERE a.id = hit.id
    RETURNING a.id
  ), aud AS (
    INSERT INTO attendance_audit_log
      (tenant_id, attendance_id, profile_id, changed_by, date, action,
       old_status, new_status, old_hours, new_hours, reason)
    SELECT hit.tenant_id, hit.id, hit.profile_id, v_hr, hit.date, 'update',
           hit.status, 'Mispunch', hit.total_hours, hit.total_hours,
           'Single punch on the day: Mispunch (Raniwala rule, mandatory).'
      FROM hit JOIN upd ON upd.id = hit.id
    RETURNING 1
  )
  SELECT count(*) INTO v_n FROM aud;

  PERFORM set_config('app.early_late_quiet', 'off', true);
  RAISE NOTICE 'Raniwala November: % single-punch day(s) set to Mispunch', v_n;
END $$;
