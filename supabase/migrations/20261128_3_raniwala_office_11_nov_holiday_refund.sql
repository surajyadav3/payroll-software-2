-- =============================================================
-- Raniwala Office Staff: 11 Nov 2026 (Bhai Dooj) is a holiday.
--
-- User (28 Nov): "for 11 nov for office employee mark as holiday and if
-- someone applied for leave and got approved give them their balance back."
--
-- The holiday is already on the Office Staff calendar (added 17 Sep) and
-- 11 Nov is a sandwich-exempt date; HR already cancelled most single-day
-- leaves for it. This finishes the job for every APPROVED leave of an
-- Office Staff employee that still covers 11 Nov:
--
--   * 11 Nov only               -> cancelled through hr_change_approved_leave
--                                   (balance back, attendance freed, notice).
--   * starts on 11 Nov          -> starts on 12 Nov.
--   * ends on 11 Nov            -> ends on 10 Nov.
--   * 11 Nov in the middle      -> ends on 10 Nov, and the rest (12 Nov on)
--                                   becomes a second approved leave.
--   In every case exactly one day comes back to the balance it was taken
--   from. The other days keep their paid / unpaid split as approved:
--   trg_a_leave_unpaid_days is off for this transaction, because it would
--   re-split them against today's (partly negative) balances and turn paid
--   days into Loss of Pay.
--
--   The 11 Nov 'Leave' attendance mark comes off (no punches that day), so
--   it shows as the holiday. One notice per employee, by HR e2a0476b.
--   Anything not handled here (Comp Off, a leave with unpaid days) aborts.
-- =============================================================

DO $$
DECLARE
  v_tenant  uuid;
  v_office  uuid;
  v_hr      constant uuid := 'e2a0476b-c353-485f-9964-6ceba8b726e7';
  v_day     constant date := '2026-11-11';
  v_note    constant text := '11 Nov 2026 is a holiday (Bhai Dooj) for Office Staff, so it is not a leave day.';
  r         RECORD;
  v_type    uuid;
  v_line    uuid;
  v_before  numeric;
  v_after   numeric;
  v_new     uuid;
  v_old     jsonb;
  v_newv    jsonb;
  v_body    text;
  v_done    int := 0;
  v_cancel  int := 0;
BEGIN
  SELECT id INTO v_tenant FROM tenants WHERE company_name ILIKE '%Raniwala%';
  SELECT id INTO v_office FROM outlets WHERE tenant_id = v_tenant AND name = 'Office Staff';
  IF v_tenant IS NULL OR v_office IS NULL THEN
    RAISE EXCEPTION 'Raniwala Office Staff outlet not found -- aborting, nothing changed';
  END IF;

  -- The holiday itself (already there; added only if missing).
  IF NOT EXISTS (SELECT 1 FROM holidays WHERE tenant_id = v_tenant AND outlet_id = v_office AND date = v_day) THEN
    INSERT INTO holidays (tenant_id, outlet_id, name, date, type) VALUES (v_tenant, v_office, 'Bhai Dooj', v_day, 'Festival');
  END IF;

  -- Act as HR (ledger created_by, hr_change_approved_leave's role check).
  PERFORM set_config('request.jwt.claim.sub', v_hr::text, true);
  PERFORM set_config('request.jwt.claims', json_build_object('sub', v_hr, 'role', 'authenticated')::text, true);

  -- ── 11 Nov only: cancel (the usual HR path) ──
  FOR r IN
    SELECT lr.id FROM leave_requests lr JOIN profiles p ON p.id = lr.profile_id
     WHERE lr.tenant_id = v_tenant AND p.outlet_id = v_office AND lr.status = 'Approved'
       AND lr.start_date = v_day AND lr.end_date = v_day
  LOOP
    PERFORM hr_change_approved_leave(r.id, 'cancel', v_note || ' The leave is cancelled and the balance given back.');
    v_cancel := v_cancel + 1;
  END LOOP;

  -- ── Longer leaves: take 11 Nov out, keep the rest exactly as approved ──
  ALTER TABLE public.leave_requests DISABLE TRIGGER trg_a_leave_unpaid_days;
  PERFORM set_config('app.leave_hr_change', 'on', true);
  PERFORM set_config('app.hr_apply_leave', 'on', true);

  FOR r IN
    SELECT lr.*, trim(concat_ws(' ', p.first_name, p.last_name)) AS emp_name
      FROM leave_requests lr JOIN profiles p ON p.id = lr.profile_id
     WHERE lr.tenant_id = v_tenant AND p.outlet_id = v_office AND lr.status = 'Approved'
       AND lr.start_date <= v_day AND lr.end_date >= v_day
     ORDER BY lr.start_date
  LOOP
    IF r.leave_type = 'Comp Off' OR COALESCE(r.unpaid_days, 0) > 0 OR r.half_day IS NOT NULL THEN
      RAISE EXCEPTION 'Leave % (%, %) needs a manual look -- aborting, nothing changed', r.id, r.emp_name, r.leave_type;
    END IF;

    SELECT id INTO v_type FROM leave_types WHERE tenant_id = v_tenant AND name = r.leave_type;
    SELECT l.id INTO v_line FROM leave_ledger l
     WHERE l.leave_request_id = r.id AND l.entry_type = 'Deduction' AND COALESCE(l.note, '') NOT LIKE 'Sandwich rule%'
     ORDER BY l.created_at LIMIT 1;
    SELECT COALESCE(sum(days), 0) INTO v_before FROM leave_ledger WHERE profile_id = r.profile_id AND leave_type_id = v_type;
    v_old := jsonb_build_object('leave_type', r.leave_type, 'start_date', r.start_date, 'end_date', r.end_date, 'half_day', r.half_day, 'status', r.status);
    v_new := NULL;

    IF r.start_date = v_day THEN
      UPDATE leave_requests SET start_date = v_day + 1, duration_days = r.end_date - v_day,
             hr_changed_by = v_hr, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
       WHERE id = r.id;
      v_newv := jsonb_build_object('leave_type', r.leave_type, 'start_date', v_day + 1, 'end_date', r.end_date, 'status', 'Approved');
      IF v_line IS NOT NULL THEN
        UPDATE leave_ledger SET days = days + 1, effective_date = v_day + 1 WHERE id = v_line;
      END IF;
    ELSIF r.end_date = v_day THEN
      UPDATE leave_requests SET end_date = v_day - 1, duration_days = v_day - r.start_date,
             hr_changed_by = v_hr, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
       WHERE id = r.id;
      v_newv := jsonb_build_object('leave_type', r.leave_type, 'start_date', r.start_date, 'end_date', v_day - 1, 'status', 'Approved');
      IF v_line IS NOT NULL THEN
        UPDATE leave_ledger SET days = days + 1 WHERE id = v_line;
      END IF;
    ELSE
      -- 11 Nov in the middle: first part keeps the request, the rest is a new one.
      UPDATE leave_requests SET end_date = v_day - 1, duration_days = v_day - r.start_date,
             hr_changed_by = v_hr, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
       WHERE id = r.id;
      IF v_line IS NOT NULL THEN
        UPDATE leave_ledger SET days = -(v_day - r.start_date) WHERE id = v_line;
      END IF;
      -- Approved at insert: the approval trigger posts its own ledger line
      -- for the days 12 Nov on and keeps them marked 'Leave'.
      INSERT INTO leave_requests
        (tenant_id, profile_id, leave_type, start_date, end_date, half_day, reason, status,
         required_approver_role, approval_level, approved_by, duration_days, requires_hr_approval,
         manager_id, hod_id, manager_status, hod_status, management_status,
         hr_status, hr_decided_by, hr_decided_at, submitted_by, unpaid_days,
         hr_changed_by, hr_changed_at, hr_change_note)
      VALUES
        (r.tenant_id, r.profile_id, r.leave_type, v_day + 1, r.end_date, NULL,
         COALESCE(r.reason, '') || ' (rest of the leave after the 11 Nov holiday)', 'Approved',
         'admin', 'admin', v_hr, r.end_date - v_day, true,
         r.manager_id, r.hod_id, 'Not Required', 'Not Required', 'Not Required',
         'Approved', v_hr, now(), v_hr, 0,
         v_hr, now(), v_note)
      RETURNING id INTO v_new;
      v_newv := jsonb_build_object('leave_type', r.leave_type, 'start_date', r.start_date, 'end_date', v_day - 1,
                                   'then', jsonb_build_object('start_date', v_day + 1, 'end_date', r.end_date, 'request', v_new),
                                   'status', 'Approved');
    END IF;

    -- 11 Nov shows as the holiday.
    DELETE FROM attendance a
     WHERE a.profile_id = r.profile_id AND a.date = v_day AND a.status = 'Leave'
       AND NOT EXISTS (SELECT 1 FROM punches pu WHERE pu.attendance_id = a.id);

    SELECT COALESCE(sum(days), 0) INTO v_after FROM leave_ledger WHERE profile_id = r.profile_id AND leave_type_id = v_type;
    IF v_line IS NOT NULL AND v_after - v_before <> 1 THEN
      RAISE EXCEPTION 'Leave % (%): balance moved by % instead of 1 -- aborting, nothing changed', r.id, r.emp_name, v_after - v_before;
    END IF;

    INSERT INTO leave_request_hr_changes
      (tenant_id, leave_request_id, profile_id, action, old_values, new_values, balance_before, balance_after, note, changed_by)
    VALUES (r.tenant_id, r.id, r.profile_id, 'edit', v_old, v_newv,
            jsonb_build_object(COALESCE(NULLIF(r.leave_type, ''), 'Leave'), v_before),
            jsonb_build_object(COALESCE(NULLIF(r.leave_type, ''), 'Leave'), v_after), v_note, v_hr);

    v_body := format('HR took 11 Nov out of your approved %s (%s – %s): %s',
                     COALESCE(NULLIF(r.leave_type, ''), 'leave'), to_char(r.start_date, 'DD Mon'), to_char(r.end_date, 'DD Mon'), v_note)
              || CASE WHEN v_line IS NOT NULL
                      THEN format(' 1 %s day given back (balance now %s).', r.leave_type, trim_scale(v_after)) ELSE '' END;
    INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
    VALUES (r.tenant_id, r.profile_id, v_hr,
            CASE WHEN v_line IS NOT NULL THEN 'leave_balance_updated' ELSE 'leave_request_updated' END,
            'Leave changed by HR', v_body, 'leave_requests', r.id);
    v_done := v_done + 1;
  END LOOP;

  PERFORM set_config('app.hr_apply_leave', 'off', true);
  PERFORM set_config('app.leave_hr_change', 'off', true);
  ALTER TABLE public.leave_requests ENABLE TRIGGER trg_a_leave_unpaid_days;

  RAISE NOTICE 'Raniwala Office 11 Nov holiday: % single-day leave(s) cancelled, % longer leave(s) shortened', v_cancel, v_done;
END $$;
