-- =============================================================
-- Raniwala Factory, Diwali week (15 Nov 2026).
--
-- User: "7th Nov, factory employees worked from 8.00 am to 4.00 pm, please
-- mark their full present; 10th Tuesday 1 day leave deduct from monthly
-- earned 1.5 leave for factory EE, and 11th Wednesday 0.5 day leave
-- deduction from their leave balance."
--
-- User's answers (15 Nov):
--   * 7 Nov: full Present for those who came in by 9:30 and stayed till
--     about 4 pm (last punch from 15:30), and for a lone morning scan
--     (in by 9:30, no out-punch). Those who left before 15:30 (10 people,
--     12:17 - 15:05) and 199 (in 11:53) stay as they are.
--   * 11 Nov: half day Earned Leave; the other half is unpaid.
--   * Balance below 1.5: deduct anyway, the balance may go negative.
--   * Factory staff with no day at work in November (566, 574, 613, 741,
--     532, 670) are skipped.
--
-- 1. 7 Nov: done like an HR hand edit (as 20261113_3): punches 'manual',
--    'Office (Manual)', no grace used, audit row by HR e2a0476b, freed grace
--    re-scored for November. Never lowers a day.
--
-- 2. 10 Nov (full day) + 11 Nov (first half) Earned Leave: an approved
--    leave request per employee, decided by HR. The usual approval trigger
--    marks the day 'Leave' and writes the ledger line (-1 / -0.5), so the
--    web, Run Payroll and the app all see it as any approved leave.
--    Skipped for a date that already has a leave request (approved or
--    pending): 711 (Comp Off 10-11), 87 (10 + 11), 786 (10 only),
--    676 (pending Earned Leave 3-22 Nov, for HR to decide).
--    enforce_leave_request_tier (BEFORE INSERT, would reset the status to
--    the employee's own tier) is switched off inside this transaction only.
--
-- 3. One notice per employee (app + push + web bell): the audit-log notice
--    trigger only fires for web edits, so it is written here.
-- =============================================================

DO $$
DECLARE
  v_tenant   uuid;
  v_factory  uuid;
  v_hr       constant uuid := 'e2a0476b-c353-485f-9964-6ceba8b726e7';
  r          RECORD;
  v_first    time;
  v_last     time;
  v_n        int;
  v_present  uuid[] := '{}';
  v_on10     uuid[] := '{}';
  v_on11     uuid[] := '{}';
  v_pid      uuid;
  v_el       uuid;
  v_balance  numeric;
  v_parts    text[];
  v_rescored int := 0;
  v_notices  int := 0;
BEGIN
  SELECT id INTO v_tenant FROM tenants WHERE company_name ILIKE '%Raniwala%';
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Raniwala tenant not found -- aborting, nothing changed';
  END IF;
  SELECT id INTO v_factory FROM outlets WHERE tenant_id = v_tenant AND name = 'Factory Staff';
  SELECT id INTO v_el FROM leave_types WHERE tenant_id = v_tenant AND name = 'Earned Leave';
  IF v_factory IS NULL OR v_el IS NULL THEN
    RAISE EXCEPTION 'Factory outlet or Earned Leave type not found -- aborting, nothing changed';
  END IF;

  -- ── 1. 7 Nov: worked 8 am - 4 pm = full Present ──
  PERFORM set_config('app.regularize_apply', 'on', true);
  PERFORM set_config('app.early_late_quiet', 'on', true);

  FOR r IN
    SELECT a.id, a.profile_id, a.date, a.status, a.total_hours
      FROM attendance a
      JOIN profiles p ON p.id = a.profile_id
     WHERE a.tenant_id = v_tenant AND p.outlet_id = v_factory
       AND a.date = '2026-11-07'
       AND a.status IN ('Half Day', 'Mispunch')
       AND NOT EXISTS (SELECT 1 FROM punches pu WHERE pu.attendance_id = a.id AND pu.approval_status <> 'approved')
       AND NOT EXISTS (SELECT 1 FROM leave_requests lr
                        WHERE lr.profile_id = a.profile_id AND lr.status = 'Approved'
                          AND lr.start_date <= a.date AND lr.end_date >= a.date)
     ORDER BY a.profile_id
  LOOP
    SELECT min(punch_time)::time, max(punch_time)::time, count(*)
      INTO v_first, v_last, v_n
      FROM punches WHERE attendance_id = r.id AND approval_status = 'approved' AND NOT COALESCE(next_day, false);
    CONTINUE WHEN v_n = 0 OR v_first > '09:30'::time;
    CONTINUE WHEN v_n >= 2 AND v_last < '15:30'::time;

    UPDATE punches SET source = 'manual' WHERE attendance_id = r.id AND source IS DISTINCT FROM 'manual';
    UPDATE attendance
       SET status = 'Present', early_late_graced = false, early_late_flag = false, location = 'Office (Manual)'
     WHERE id = r.id;
    INSERT INTO attendance_audit_log
      (tenant_id, attendance_id, profile_id, changed_by, date, action,
       old_status, new_status, old_hours, new_hours, reason)
    VALUES
      (v_tenant, r.id, r.profile_id, v_hr, r.date, 'update', r.status, 'Present', r.total_hours, r.total_hours,
       'Diwali week, 7 Nov: the factory worked 8 am - 4 pm, so the day is a full Present; no grace used.');
    v_present := v_present || r.profile_id;
  END LOOP;

  FOREACH v_pid IN ARRAY v_present LOOP
    v_rescored := v_rescored + early_late_rescore_month(v_pid, '2026-11-01');
  END LOOP;

  PERFORM set_config('app.regularize_apply', 'off', true);
  PERFORM set_config('app.early_late_quiet', 'off', true);

  -- ── 2. 10 Nov full day + 11 Nov half day Earned Leave ──
  ALTER TABLE public.leave_requests DISABLE TRIGGER enforce_leave_request_tier;

  FOR r IN
    SELECT p.id
      FROM profiles p
     WHERE p.tenant_id = v_tenant AND p.outlet_id = v_factory
       AND COALESCE(p.status, 'Active') <> 'Inactive'
       AND (p.join_date IS NULL OR p.join_date <= '2026-11-10')
       -- Came in at least once in November.
       AND EXISTS (SELECT 1 FROM attendance a
                    WHERE a.profile_id = p.id AND a.date BETWEEN '2026-11-01' AND '2026-11-14'
                      AND (COALESCE(a.total_hours, 0) > 0 OR a.status NOT IN ('Absent', 'Leave')))
     ORDER BY p.id
  LOOP
    IF NOT EXISTS (SELECT 1 FROM leave_requests lr
                    WHERE lr.profile_id = r.id AND lr.status NOT IN ('Rejected', 'Cancelled')
                      AND lr.start_date <= '2026-11-10' AND lr.end_date >= '2026-11-10') THEN
      INSERT INTO leave_requests
        (tenant_id, profile_id, leave_type, start_date, end_date, half_day, reason, status,
         required_approver_role, approval_level, approved_by, duration_days, requires_hr_approval,
         manager_status, hod_status, management_status, hr_status, hr_decided_by, hr_decided_at, submitted_by)
      VALUES
        (v_tenant, r.id, 'Earned Leave', '2026-11-10', '2026-11-10', NULL,
         'Diwali: factory closed on 10 Nov - 1 day Earned Leave (by HR)', 'Approved',
         'admin', 'admin', v_hr, 1, true,
         'Not Required', 'Not Required', 'Not Required', 'Approved', v_hr, now(), v_hr);
      v_on10 := v_on10 || r.id;
    END IF;

    IF NOT EXISTS (SELECT 1 FROM leave_requests lr
                    WHERE lr.profile_id = r.id AND lr.status NOT IN ('Rejected', 'Cancelled')
                      AND lr.start_date <= '2026-11-11' AND lr.end_date >= '2026-11-11') THEN
      INSERT INTO leave_requests
        (tenant_id, profile_id, leave_type, start_date, end_date, half_day, reason, status,
         required_approver_role, approval_level, approved_by, duration_days, requires_hr_approval,
         manager_status, hod_status, management_status, hr_status, hr_decided_by, hr_decided_at, submitted_by)
      VALUES
        (v_tenant, r.id, 'Earned Leave', '2026-11-11', '2026-11-11', 'first_half',
         'Diwali: factory closed on 11 Nov - half day Earned Leave, other half unpaid (by HR)', 'Approved',
         'admin', 'admin', v_hr, 1, true,
         'Not Required', 'Not Required', 'Not Required', 'Approved', v_hr, now(), v_hr);
      v_on11 := v_on11 || r.id;
    END IF;
  END LOOP;

  ALTER TABLE public.leave_requests ENABLE TRIGGER enforce_leave_request_tier;

  -- ── 3. One notice per employee ──
  FOR v_pid IN SELECT DISTINCT x FROM unnest(v_present || v_on10 || v_on11) x LOOP
    v_parts := '{}';
    IF v_pid = ANY (v_present) THEN
      v_parts := v_parts || '7 Nov: the factory worked 8 am - 4 pm, so your day is marked full Present.'::text;
    END IF;
    IF v_pid = ANY (v_on10) AND v_pid = ANY (v_on11) THEN
      v_parts := v_parts || 'Diwali factory closure: 10 Nov is 1 day Earned Leave and 11 Nov is half day Earned Leave (the other half is unpaid).'::text;
    ELSIF v_pid = ANY (v_on10) THEN
      v_parts := v_parts || 'Diwali factory closure: 10 Nov is 1 day Earned Leave.'::text;
    ELSIF v_pid = ANY (v_on11) THEN
      v_parts := v_parts || 'Diwali factory closure: 11 Nov is half day Earned Leave (the other half is unpaid).'::text;
    END IF;
    IF v_pid = ANY (v_on10) OR v_pid = ANY (v_on11) THEN
      SELECT COALESCE(sum(days), 0) INTO v_balance FROM leave_ledger WHERE profile_id = v_pid AND leave_type_id = v_el;
      v_parts := v_parts || format('Your Earned Leave balance is now %s.', trim_scale(v_balance));
    END IF;

    INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body)
    VALUES (v_tenant, v_pid, v_hr,
            CASE WHEN v_pid = ANY (v_on10) OR v_pid = ANY (v_on11) THEN 'leave_balance_updated' ELSE 'attendance_marked_by_hr' END,
            CASE WHEN v_pid = ANY (v_on10) OR v_pid = ANY (v_on11) THEN 'Diwali leave and attendance' ELSE 'Attendance updated for 07 Nov' END,
            array_to_string(v_parts, ' '));
    v_notices := v_notices + 1;
  END LOOP;

  RAISE NOTICE 'Raniwala Factory Diwali: 7 Nov Present % day(s) (% other Nov day(s) re-scored); 10 Nov leave %; 11 Nov half leave %; % notice(s)',
    cardinality(v_present), v_rescored, cardinality(v_on10), cardinality(v_on11), v_notices;
END $$;
