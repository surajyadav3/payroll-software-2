-- =============================================================
-- HR marks any day as a Weekly Off from the Employee Calendar (26 Nov 2026).
--
-- User, 26 Nov 2026: "for raniwala in attendance employee calender for hr in
-- edit show a weekoff option where at any day hr can set it to weekoff for
-- some employees having random weekoff so it will not count as absent for
-- them."
--
-- New attendance status 'Weekly Off'. HR's Edit Attendance (Employee
-- Calendar, hr_edit_attendance_day) can now save it on any day up to today:
-- the day keeps no punches and no hours, and is a paid off day, never an
-- absence. It is HR's own call, so the sandwich rule never takes it
-- (src/lib/paidDays.js, the app's lib/paidDays.ts). HR changes it back the
-- same way (Present / Absent ...).
--
-- The day's row is left alone by every re-score (they only touch Present /
-- Late / Half Day / Absent / Mispunch rows, as with Leave), earns no comp
-- off (0 hours) and the employee is notified like any other HR edit.
-- It is in addition to the employee's usual weekly off: that is unchanged.
-- =============================================================

ALTER TABLE public.attendance DROP CONSTRAINT IF EXISTS attendance_status_check;
ALTER TABLE public.attendance ADD CONSTRAINT attendance_status_check CHECK (status = ANY (ARRAY[
  'Present', 'Absent', 'Late', 'Half Day', 'Leave', 'Comp Off', 'Travel',
  'Show Visit', 'Mispunch', 'Pending Approval', 'Weekly Off'
]::text[]));


CREATE OR REPLACE FUNCTION public.hr_edit_attendance_day(p_profile_id uuid, p_date date, p_status text, p_clock_in text DEFAULT NULL::text, p_clock_out text DEFAULT NULL::text, p_reason text DEFAULT ''::text, p_kind text DEFAULT NULL::text, p_move boolean DEFAULT false)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_emp      RECORD;
  v_old      RECORD;
  v_now      RECORD;
  v_prev_reg text := COALESCE(current_setting('app.regularize_apply', true), 'off');
  v_prev_q   text := COALESCE(current_setting('app.early_late_quiet', true), 'off');
  v_today    date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_in       time;
  v_out      time;
  v_hours    numeric := 0;
  v_grace    boolean := p_status = 'Grace';
  v_off      boolean := p_status = 'Weekly Off';
  v_status   text := CASE WHEN p_status = 'Grace' THEN 'Present' ELSE p_status END;
  v_month    date := date_trunc('month', p_date)::date;
  v_att_id   uuid;
  v_hold_id  uuid;
  v_hold_on  date;
  v_label    text;
  v_times    text;
  v_title    text;
  v_body     text;
BEGIN
  SELECT p.id, p.tenant_id, p.join_date, t.early_late_grace_minutes AS mins
    INTO v_emp
    FROM profiles p JOIN tenants t ON t.id = p.tenant_id
   WHERE p.id = p_profile_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM profiles WHERE id = auth.uid()
      AND (role = 'superadmin' OR (tenant_id = v_emp.tenant_id AND role = 'admin'))
  ) THEN
    RAISE EXCEPTION 'Only HR can edit attendance';
  END IF;

  IF p_status NOT IN ('Present', 'Late', 'Half Day', 'Absent', 'Grace', 'Weekly Off') THEN
    RAISE EXCEPTION 'Pick Present, Late, Half Day, Absent, Grace or Weekly Off';
  END IF;
  IF btrim(COALESCE(p_reason, '')) = '' THEN
    RAISE EXCEPTION 'A reason is required';
  END IF;
  IF p_date IS NULL OR p_date > v_today THEN
    RAISE EXCEPTION 'Pick a day up to today';
  END IF;
  IF v_emp.join_date IS NOT NULL AND p_date < v_emp.join_date THEN
    RAISE EXCEPTION 'This day is before the employee joined (%)', to_char(v_emp.join_date, 'DD Mon YYYY');
  END IF;

  -- A weekly off has no punches and no hours.
  IF NOT v_off THEN
    v_in  := NULLIF(btrim(COALESCE(p_clock_in, '')), '')::time;
    v_out := NULLIF(btrim(COALESCE(p_clock_out, '')), '')::time;
  END IF;
  IF v_in IS NULL AND v_out IS NOT NULL THEN
    RAISE EXCEPTION 'Give the Clock In time too';
  END IF;
  IF v_in IS NOT NULL AND v_out IS NOT NULL THEN
    IF v_out = v_in THEN
      RAISE EXCEPTION 'Clock Out must be after Clock In';
    END IF;
    -- out before in = a punch-out after midnight (stored as next_day)
    v_hours := round(((EXTRACT(EPOCH FROM (v_out - v_in))::numeric % 86400 + 86400) % 86400) / 36.0) / 100.0;
  END IF;

  IF v_grace THEN
    IF v_emp.mins IS NULL THEN
      RAISE EXCEPTION 'This company has no late arrival / early left grace';
    END IF;
    IF p_kind NOT IN ('late_arrival', 'early_left', 'both') THEN
      RAISE EXCEPTION 'Pick Late Arrival or Early Left for the grace';
    END IF;
    IF v_in IS NULL THEN
      RAISE EXCEPTION 'A graced day needs its Clock In time';
    END IF;
  END IF;

  IF EXISTS (
    SELECT 1 FROM leave_requests lr
     WHERE lr.profile_id = p_profile_id AND lr.status = 'Approved'
       AND p_date BETWEEN lr.start_date AND lr.end_date
       AND lr.half_day IS NULL
  ) THEN
    RAISE EXCEPTION 'This day is on approved leave. Change or cancel the leave request instead.';
  END IF;
  IF v_off AND EXISTS (
    SELECT 1 FROM leave_requests lr
     WHERE lr.profile_id = p_profile_id AND lr.status = 'Approved'
       AND p_date BETWEEN lr.start_date AND lr.end_date
  ) THEN
    RAISE EXCEPTION 'This day has an approved half-day leave. Cancel the leave request before marking it a weekly off.';
  END IF;

  SELECT a.id, a.status, a.total_hours, a.early_late_graced
    INTO v_old
    FROM attendance a
   WHERE a.profile_id = p_profile_id AND a.date = p_date
   FOR UPDATE;

  -- The day holding the month's grace now.
  IF v_grace THEN
    SELECT a.id, a.date INTO v_hold_id, v_hold_on
      FROM attendance a
     WHERE a.profile_id = p_profile_id AND a.id IS DISTINCT FROM v_old.id
       AND a.early_late_graced
       AND a.date >= v_month AND a.date < (v_month + interval '1 month')::date
     ORDER BY a.date
     LIMIT 1;
    IF v_hold_id IS NOT NULL AND NOT p_move THEN
      RAISE EXCEPTION 'GRACE_USED:%', v_hold_on;
    END IF;
  END IF;

  -- HR's status stands: the recompute trigger stands aside, no same-day
  -- grace notices (the notice below says what HR did).
  PERFORM set_config('app.regularize_apply', 'on', true);
  PERFORM set_config('app.early_late_quiet', 'on', true);
  -- B2B SALES presence-only trigger (20261031_4) stands aside for this day.
  PERFORM set_config('app.hr_hand_edit', p_profile_id::text || ':' || p_date::text, true);

  INSERT INTO attendance (tenant_id, profile_id, date, status, total_hours, location)
  VALUES (v_emp.tenant_id, p_profile_id, p_date, v_status, v_hours, 'Office (Manual)')
  ON CONFLICT (profile_id, date) DO UPDATE
    SET status = EXCLUDED.status, total_hours = EXCLUDED.total_hours, location = EXCLUDED.location
  RETURNING id INTO v_att_id;

  DELETE FROM punches WHERE attendance_id = v_att_id;
  IF v_in IS NOT NULL THEN
    INSERT INTO punches (attendance_id, punch_time, punch_type, source, approval_status)
    VALUES (v_att_id, to_char(v_in, 'HH24:MI'), 'in', 'manual', 'approved');
  END IF;
  IF v_out IS NOT NULL THEN
    INSERT INTO punches (attendance_id, punch_time, punch_type, source, approval_status, next_day)
    VALUES (v_att_id, to_char(v_out, 'HH24:MI'), 'out', 'manual', 'approved', v_out < v_in);
  END IF;

  IF v_grace THEN
    INSERT INTO early_late_grace_hr (attendance_id, tenant_id, profile_id, date, action, kind, reason, set_by, set_at)
    VALUES (v_att_id, v_emp.tenant_id, p_profile_id, p_date, 'granted', p_kind, btrim(p_reason), auth.uid(), now())
    ON CONFLICT (attendance_id) DO UPDATE
      SET action = EXCLUDED.action, kind = EXCLUDED.kind, reason = EXCLUDED.reason,
          set_by = EXCLUDED.set_by, set_at = EXCLUDED.set_at;
  ELSE
    -- HR's own status: no grace mark of theirs on this day any more.
    DELETE FROM early_late_grace_hr WHERE attendance_id = v_att_id;
  END IF;

  -- Grace: written with regularize_apply on, so the hand-edit trigger does
  -- not take the grace off. Otherwise off, so it frees the grace if the day
  -- held it (and re-scores the rest of the month).
  IF NOT v_grace THEN
    PERFORM set_config('app.regularize_apply', 'off', true);
  END IF;
  INSERT INTO attendance_audit_log (tenant_id, attendance_id, profile_id, changed_by, date, action,
                                    old_status, new_status, old_hours, new_hours, reason)
  VALUES (v_emp.tenant_id, v_att_id, p_profile_id, auth.uid(), p_date,
          CASE WHEN v_old.id IS NULL THEN 'create' ELSE 'update' END,
          v_old.status, v_status, v_old.total_hours, v_hours,
          CASE WHEN v_grace THEN 'Grace (' || CASE p_kind
                 WHEN 'late_arrival' THEN 'Late Arrival'
                 WHEN 'early_left'   THEN 'Early Left'
                 ELSE 'Late Arrival + Early Left' END || '): '
               ELSE '' END || btrim(p_reason));
  PERFORM set_config('app.regularize_apply', 'on', true);

  IF v_grace THEN
    UPDATE attendance
       SET status = 'Present', early_late_graced = true, early_late_flag = false
     WHERE id = v_att_id;
    -- Moving it: the old day gives it up and goes by its hours.
    IF v_hold_id IS NOT NULL THEN
      DELETE FROM early_late_grace_hr WHERE attendance_id = v_hold_id AND action = 'granted';
      -- A hand-edited day is not re-scored below: it goes by its hours
      -- here (Late when the grace covered a late arrival).
      IF EXISTS (SELECT 1 FROM attendance_audit_log WHERE attendance_id = v_hold_id) THEN
        UPDATE attendance a
           SET status = CASE
                 WHEN a.total_hours >= COALESCE((SELECT sx.min_full_day_hours FROM shifts sx WHERE sx.id = p.shift_id), o.min_full_day_hours, t.min_full_day_hours, 8)
                   THEN CASE WHEN a.early_late_kind IN ('late_arrival', 'both') THEN 'Late' ELSE 'Present' END
                 WHEN a.total_hours >= COALESCE((SELECT sx.min_half_day_hours FROM shifts sx WHERE sx.id = p.shift_id), o.min_half_day_hours, t.min_half_day_hours, 4) THEN 'Half Day'
                 ELSE 'Absent' END,
               early_late_graced = false, early_late_flag = false
          FROM profiles p
          JOIN tenants t ON t.id = p.tenant_id
          LEFT JOIN outlets o ON o.id = p.outlet_id
         WHERE a.id = v_hold_id AND p.id = a.profile_id;
      ELSE
        UPDATE attendance SET early_late_graced = false, early_late_flag = false WHERE id = v_hold_id;
      END IF;
    END IF;
  ELSE
    UPDATE attendance SET early_late_graced = false, early_late_flag = false
     WHERE id = v_att_id AND (early_late_graced OR early_late_flag);
  END IF;

  -- The rest of the month follows (device days only; hand edits stay).
  IF v_emp.mins IS NOT NULL THEN
    PERFORM early_late_rescore_month(p_profile_id, p_date);
  END IF;

  PERFORM set_config('app.regularize_apply', v_prev_reg, true);
  PERFORM set_config('app.early_late_quiet', v_prev_q, true);
  PERFORM set_config('app.hr_hand_edit', '', true);

  SELECT a.status, a.early_late_graced INTO v_now FROM attendance a WHERE a.id = v_att_id;
  IF v_now.status IS DISTINCT FROM v_status OR (v_grace AND NOT v_now.early_late_graced) THEN
    RAISE EXCEPTION 'This day cannot be marked % (it has an approved half-day leave or another rule sets it to %). Nothing was changed.',
      p_status, v_now.status;
  END IF;

  -- Tell the employee.
  v_times := CASE
    WHEN v_in IS NOT NULL AND v_out IS NOT NULL THEN format(' (%s - %s)', to_char(v_in, 'HH12:MI AM'), to_char(v_out, 'HH12:MI AM'))
    WHEN v_in IS NOT NULL THEN format(' (in %s)', to_char(v_in, 'HH12:MI AM'))
    ELSE '' END;
  IF v_grace THEN
    v_label := CASE p_kind
      WHEN 'late_arrival' THEN 'late arrival'
      WHEN 'early_left'   THEN 'early left'
      ELSE 'late arrival and early left' END;
    v_title := 'Grace given for ' || to_char(p_date, 'DD Mon');
    v_body  := format('HR marked your %s on %s%s as graced, so the day is Present. This is %s''s one late arrival / early left grace.',
                      v_label, to_char(p_date, 'DD Mon'), v_times, to_char(p_date, 'FMMonth'))
            || CASE WHEN v_hold_id IS NOT NULL
                    THEN format(' It was on %s, which now goes by your hours (%s).',
                                to_char(v_hold_on, 'DD Mon'),
                                (SELECT status FROM attendance WHERE id = v_hold_id))
                    ELSE '' END;
  ELSIF v_off THEN
    v_title := 'Weekly off set for ' || to_char(p_date, 'DD Mon');
    v_body  := format('HR marked %s as your weekly off. Reason: %s',
                      to_char(p_date, 'DD Mon'), btrim(p_reason));
  ELSE
    v_title := 'Attendance updated for ' || to_char(p_date, 'DD Mon');
    v_body  := format('HR marked your attendance on %s%s as %s. Reason: %s',
                      to_char(p_date, 'DD Mon'), v_times, v_status, btrim(p_reason));
  END IF;
  INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
  VALUES (v_emp.tenant_id, p_profile_id, auth.uid(),
          CASE WHEN v_grace THEN 'early_late_grace' ELSE 'attendance_marked_by_hr' END,
          v_title, v_body, 'attendance', v_att_id);

  RETURN jsonb_build_object(
    'attendance_id', v_att_id,
    'status', v_now.status,
    'graced', v_now.early_late_graced,
    'moved_from', v_hold_on
  );
END;
$function$;
