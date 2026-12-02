-- =============================================================
-- Raniwala, Diwali week: leaving early on 5 Nov (from 15:30) and 7 Nov
-- (from 17:30) is a full Present day (13 Nov 2026).
--
-- User: "employees who left early on 5th Nov (after 3.30 pm) and 7th Nov
-- (after 5.30 pm) will be mark full present."
--
-- Who: every Raniwala employee, any outlet, whose last punch that day is
-- at / after the time above AND still an early left by their own shift
-- (before shift end - early_left_minutes: Office before 19:00, Factory
-- before 17:45, Delhi / Gurgaon before 19:15). Someone who stayed to the
-- normal time did not leave early, so their day is left as it is.
--
-- What they get (same way as the 20 Oct early closing, 20261029_1):
--   * in on time (shift start + late allowed)      -> Present
--   * came in late, by the shift's late-arrival limit (Office 12:10)
--                                                   -> Late (a full paid day)
--   * came in after that limit                      -> left as it is
--   * a lone scan in that window (Mispunch)         -> Present
--   * no grace used and no mark on the day; the grace it held goes to the
--     employee's next November breach (early_late_rescore_month).
--   * never a lower status than the day already has; a day with a half-day
--     leave, a punch still waiting for approval, or a grace HR gave by
--     hand is left alone.
--
-- Done like an HR hand edit (punches 'manual', 'Office (Manual)', audit by
-- HR e2a0476b), so later ESSL passes and the grace score leave it alone,
-- and the employee gets the usual "attendance updated" notice.
--
-- One-off data change: no function or table is changed.
-- =============================================================

DO $$
DECLARE
  v_t        RECORD;
  v_tenant   uuid;
  v_hr       constant uuid := 'e2a0476b-c353-485f-9964-6ceba8b726e7';
  r          RECORD;
  v_first    time;
  v_last     time;
  v_n        int;
  v_start    time;
  v_end      time;
  v_late_min int;
  v_cap_in   time;
  v_close    time;
  v_target   text;
  v_rank     constant jsonb := '{"Present": 3, "Late": 2, "Half Day": 1, "Absent": 0, "Mispunch": 0}';
  v_done     int := 0;
  v_too_late int := 0;
  v_people   uuid[] := '{}';
  v_pid      uuid;
  v_rescored int := 0;
BEGIN
  SELECT * INTO v_t FROM tenants WHERE company_name ILIKE '%Raniwala%';
  v_tenant := v_t.id;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Raniwala tenant not found -- aborting, nothing changed';
  END IF;

  PERFORM set_config('app.regularize_apply', 'on', true);
  PERFORM set_config('app.early_late_quiet', 'on', true);

  FOR r IN
    SELECT a.id, a.profile_id, a.date, a.status, a.total_hours, a.early_late_graced, a.early_late_flag,
           p.shift_id, p.outlet_id
      FROM attendance a
      JOIN profiles p ON p.id = a.profile_id
     WHERE a.tenant_id = v_tenant
       AND a.date IN ('2026-11-05', '2026-11-07')
       AND a.status IN ('Present', 'Late', 'Half Day', 'Absent', 'Mispunch')
       AND NOT EXISTS (SELECT 1 FROM punches pu WHERE pu.attendance_id = a.id AND pu.approval_status <> 'approved')
       AND NOT EXISTS (SELECT 1 FROM leave_requests lr
                        WHERE lr.profile_id = a.profile_id AND lr.status = 'Approved'
                          AND lr.half_day IS NOT NULL AND lr.start_date = a.date)
       AND NOT EXISTS (SELECT 1 FROM early_late_grace_hr h WHERE h.attendance_id = a.id AND h.action = 'granted')
     ORDER BY a.date, a.profile_id
  LOOP
    SELECT COALESCE(min(punch_time) FILTER (WHERE NOT next_day), min(punch_time))::time,
           COALESCE(max(punch_time) FILTER (WHERE next_day), max(punch_time))::time,
           count(*)
      INTO v_first, v_last, v_n
      FROM punches WHERE attendance_id = r.id AND approval_status = 'approved';
    CONTINUE WHEN v_n = 0;

    SELECT substr(COALESCE(s.start_time::text, o.shift_start, v_t.shift_start, '10:30'), 1, 5)::time,
           substr(COALESCE(s.end_time::text,   o.shift_end,   v_t.shift_end,   '18:00'), 1, 5)::time,
           COALESCE(o.late_threshold, v_t.late_threshold, 0),
           s.late_arrival_allowance_until
      INTO v_start, v_end, v_late_min, v_cap_in
      FROM (SELECT 1) one
      LEFT JOIN shifts s ON s.id = r.shift_id
      LEFT JOIN outlets o ON o.id = r.outlet_id;
    -- Day shifts with a fixed start only (as the grace score).
    CONTINUE WHEN v_start = '00:00'::time OR v_end <= v_start;
    -- No shift, or one without limits: the limits of the company's shift with
    -- the same timings (as early_late_grace_score).
    IF v_cap_in IS NULL THEN
      SELECT s2.late_arrival_allowance_until INTO v_cap_in
        FROM shifts s2
       WHERE s2.tenant_id = v_tenant AND s2.start_time = v_start AND s2.end_time = v_end
         AND s2.late_arrival_allowance_until IS NOT NULL
       ORDER BY s2.name LIMIT 1;
    END IF;
    v_cap_in := COALESCE(v_cap_in, v_start + make_interval(mins => v_t.early_late_grace_minutes));

    v_close := CASE WHEN r.date = '2026-11-05' THEN '15:30' ELSE '17:30' END;
    -- Left early that day: from the closing time, before their own shift's
    -- early-left line. (A punch-out after midnight is not an early left.)
    CONTINUE WHEN v_last < v_close
               OR v_last >= v_end - make_interval(mins => COALESCE(v_t.early_left_minutes, v_t.early_late_grace_minutes))
               OR (v_n >= 2 AND v_last < v_first);

    IF v_n >= 2 AND v_first > v_cap_in THEN
      v_too_late := v_too_late + 1;
      CONTINUE;
    END IF;
    v_target := CASE
      WHEN v_n = 1 THEN 'Present'
      WHEN v_first <= v_start + make_interval(mins => v_late_min) THEN 'Present'
      ELSE 'Late'
    END;

    -- Never lower than it is.
    CONTINUE WHEN (v_rank ->> v_target)::int < (v_rank ->> r.status)::int;
    CONTINUE WHEN (r.status, r.early_late_graced, r.early_late_flag) IS NOT DISTINCT FROM (v_target, false, false);

    UPDATE punches SET source = 'manual' WHERE attendance_id = r.id AND source IS DISTINCT FROM 'manual';
    UPDATE attendance
       SET status = v_target, early_late_graced = false, early_late_flag = false, location = 'Office (Manual)'
     WHERE id = r.id;
    INSERT INTO attendance_audit_log
      (tenant_id, attendance_id, profile_id, changed_by, date, action,
       old_status, new_status, old_hours, new_hours, reason)
    VALUES
      (v_tenant, r.id, r.profile_id, v_hr, r.date, 'update',
       r.status, v_target, r.total_hours, r.total_hours,
       CASE WHEN r.date = '2026-11-05'
            THEN 'Diwali week, 5 Nov: leaving from 3:30 pm counts as a full day. Present (Late if came in late); no grace used.'
            ELSE 'Diwali week, 7 Nov: leaving from 5:30 pm counts as a full day. Present (Late if came in late); no grace used.' END);
    v_done := v_done + 1;
    IF NOT r.profile_id = ANY (v_people) THEN
      v_people := v_people || r.profile_id;
    END IF;
  END LOOP;

  -- The grace those days held is free again: it goes to the first other
  -- breach of November (punched days only; hand-edited days stay).
  FOREACH v_pid IN ARRAY v_people LOOP
    v_rescored := v_rescored + early_late_rescore_month(v_pid, '2026-11-01');
  END LOOP;

  PERFORM set_config('app.regularize_apply', 'off', true);
  PERFORM set_config('app.early_late_quiet', 'off', true);
  RAISE NOTICE 'Raniwala 5 + 7 Nov early leaving: % day(s) set for % employee(s); % left as is (came in after the late-arrival limit); % other November day(s) re-scored',
    v_done, cardinality(v_people), v_too_late, v_rescored;
END $$;
