-- =============================================================
-- HR marks any day as a Holiday from the Employee Calendar (28 Nov 2026).
--
-- User, 28 Nov 2026: "for raniwala for hr in attendance log employee
-- calender edit next to grace and weekoff give holiday if someone applied
-- leave on that date give it back to it if approved and changed that day to
-- holiday."
--
-- New attendance status 'Holiday', saved by hr_edit_attendance_day like
-- 'Weekly Off' (20261126_6): no punches, no hours, a paid off day that is
-- never an absence and never sandwiched (src/lib/paidDays.js and the app's
-- lib/paidDays.ts treat both HR off days the same). Every re-score leaves
-- the row alone (they only touch Present / Late / Half Day / Absent /
-- Mispunch), it earns no comp off (0 hours), and HR changes it back the same
-- way. It is for this one employee only: the company holiday list
-- (Settings > Holidays) is not touched.
--
-- Approved leave on that date is given back first, by
-- holiday_take_leave_off_day():
--   * a leave of that date only (full or half day) -> cancelled through
--     hr_change_approved_leave (whole balance back, its own notice);
--   * the date starts / ends a longer leave -> the leave starts a day later /
--     ends a day earlier;
--   * the date is in the middle -> the leave ends the day before, and the
--     rest becomes a second approved leave with the same approvals.
--   Exactly that one day comes back to the balance it came from (Earned
--   Leave ledger, or the Comp Off balance). A day that was already Loss of
--   Pay (the leave's unpaid tail, 20261115_5) gives nothing back: it simply
--   stops being unpaid. The other days keep their paid / unpaid split as
--   approved: trg_leave_unpaid_days keeps the given unpaid_days while
--   app.leave_keep_split is on (only set here), because re-splitting against
--   today's balance could turn paid days into Loss of Pay (the same reason
--   as the one-off 20261128_3).
--   The leave's sandwich days and "came in on a leave day" rows after the
--   date move with the rest of the leave. Each changed leave gets a
--   leave_request_hr_changes row and one notice to the employee
--   ('leave_balance_updated' when a balance moved, so the app reloads it).
--
-- Like Weekly Off, a day up to today only. (A holiday for everyone at an
-- outlet still goes in Settings > Holidays.)
-- =============================================================

ALTER TABLE public.attendance DROP CONSTRAINT IF EXISTS attendance_status_check;
ALTER TABLE public.attendance ADD CONSTRAINT attendance_status_check CHECK (status = ANY (ARRAY[
  'Present', 'Absent', 'Late', 'Half Day', 'Leave', 'Comp Off', 'Travel',
  'Show Visit', 'Mispunch', 'Pending Approval', 'Weekly Off', 'Holiday'
]::text[]));


-- trg_leave_unpaid_days: keep the given unpaid_days while
-- holiday_take_leave_off_day reshapes an approved leave.
CREATE OR REPLACE FUNCTION public.trg_leave_unpaid_days()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF COALESCE(current_setting('app.leave_keep_split', true), 'off') = 'on' THEN
    NEW.unpaid_days := COALESCE(NEW.unpaid_days, 0);
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND (NEW.start_date, NEW.end_date, NEW.half_day, NEW.leave_type)
         IS NOT DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.half_day, OLD.leave_type)
     -- 20261128_5 (applied before this file): a cancelled leave approved
     -- again is split afresh. Kept here so running this file never drops it.
     AND NOT (OLD.status = 'Cancelled' AND NEW.status = 'Approved') THEN
    NEW.unpaid_days := OLD.unpaid_days;
    RETURN NEW;
  END IF;
  NEW.unpaid_days := 0;
  IF NEW.leave_type = 'Earned Leave' AND NEW.end_date >= NEW.start_date
     AND EXISTS (SELECT 1 FROM tenants WHERE id = NEW.tenant_id AND company_name ILIKE '%Raniwala%') THEN
    NEW.unpaid_days := (raniwala_earned_leave_split_core(
      NEW.profile_id, NEW.start_date, NEW.end_date, NEW.id, NEW.half_day) ->> 'unpaid_days')::int;
  END IF;
  RETURN NEW;
END;
$function$;

-- trg_notify_leave_unpaid_days: the second part of a split leave is not a
-- new application, so no "your leave will be unpaid" notice for it.
CREATE OR REPLACE FUNCTION public.trg_notify_leave_unpaid_days()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_total integer := (NEW.end_date - NEW.start_date) + 1;
  v_paid  integer := v_total - COALESCE(NEW.unpaid_days, 0);
  v_from  date := NEW.start_date + v_paid;
BEGIN
  IF COALESCE(NEW.unpaid_days, 0) <= 0
     OR COALESCE(current_setting('app.leave_keep_split', true), 'off') = 'on' THEN
    RETURN NEW;
  END IF;
  INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
  VALUES (NEW.tenant_id, NEW.profile_id, NEW.profile_id, 'leave_unpaid_days',
    CASE WHEN v_paid = 0 THEN 'Your leave will be unpaid' ELSE 'Part of your leave will be unpaid' END,
    CASE WHEN NEW.half_day IS NOT NULL
      THEN 'You have no Earned Leave balance for your half day on ' || to_char(NEW.start_date, 'DD Mon')
           || ', so it will be Unpaid Leave (Loss of Pay) and cut from your salary.'
      WHEN v_paid = 0
      THEN 'You have no Earned Leave balance for ' || to_char(NEW.start_date, 'DD Mon')
           || CASE WHEN v_total > 1 THEN ' - ' || to_char(NEW.end_date, 'DD Mon') ELSE '' END
           || ', so all ' || v_total || ' day' || CASE WHEN v_total = 1 THEN '' ELSE 's' END
           || ' will be Unpaid Leave (Loss of Pay) and cut from your salary.'
      ELSE 'Your Earned Leave balance covers ' || v_paid || ' of the ' || v_total || ' days you applied for ('
           || to_char(NEW.start_date, 'DD Mon')
           || CASE WHEN v_paid > 1 THEN ' - ' || to_char(v_from - 1, 'DD Mon') ELSE '' END
           || '). The other ' || NEW.unpaid_days || ' day' || CASE WHEN NEW.unpaid_days = 1 THEN '' ELSE 's' END
           || ' (' || to_char(v_from, 'DD Mon')
           || CASE WHEN NEW.unpaid_days > 1 THEN ' - ' || to_char(NEW.end_date, 'DD Mon') ELSE '' END
           || ') will be Unpaid Leave (Loss of Pay) and cut from your salary.'
    END,
    'leave_requests', NEW.id);
  RETURN NEW;
END;
$function$;


-- Takes p_date out of every approved leave of the employee (see the header)
-- and gives that day back. Called by hr_edit_attendance_day only, after its
-- HR check, with its "HR's status stands" settings on. Returns one line per
-- leave changed, for HR's toast and the employee's holiday notice.
CREATE OR REPLACE FUNCTION public.holiday_take_leave_off_day(p_profile_id uuid, p_date date, p_note text)
 RETURNS text[]
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid       uuid := auth.uid();
  r           leave_requests%ROWTYPE;
  v_out       text[] := '{}';
  v_len       int;
  v_u         int;
  v_unpaid    boolean;
  v_comp      boolean;
  v_line      uuid;
  v_head      int;
  v_tail      int;
  v_head_u    int;
  v_tail_u    int;
  v_new       uuid;
  v_wd        RECORD;
  v_before    jsonb;
  v_after     jsonb;
  v_key       text;
  v_diff      numeric;
  v_lines     text[];
  v_old_label text;
  v_new_label text;
  v_newv      jsonb;
  v_body      text;
  v_res       jsonb;
BEGIN
  FOR r IN
    SELECT * FROM leave_requests
     WHERE profile_id = p_profile_id AND status = 'Approved'
       AND p_date BETWEEN start_date AND end_date
     ORDER BY start_date, created_at
  LOOP
    v_old_label := leave_request_label(r.leave_type, r.start_date, r.end_date, r.half_day);

    -- That date only (a half day too): the usual HR cancel gives it all back.
    IF r.start_date = r.end_date THEN
      v_res := hr_change_approved_leave(r.id, 'cancel',
        p_note || ' The leave is cancelled and the balance given back.');
      v_out := v_out || (v_old_label || ' cancelled'
        || CASE WHEN jsonb_array_length(COALESCE(v_res -> 'changes', '[]'::jsonb)) > 0
                THEN ': ' || (SELECT string_agg(x, '; ') FROM jsonb_array_elements_text(v_res -> 'changes') x)
                ELSE '' END);
      CONTINUE;
    END IF;

    IF r.profile_id = v_uid AND p_date > r.start_date AND p_date < r.end_date THEN
      RAISE EXCEPTION 'This day is in the middle of your own approved leave (%). Ask another HR to set it, or change the leave first.', v_old_label;
    END IF;

    v_before := leave_balance_snapshot(p_profile_id);
    PERFORM set_config('app.leave_hr_change', 'on', true);
    PERFORM set_config('app.leave_keep_split', 'on', true);

    v_len    := (r.end_date - r.start_date) + 1;
    v_u      := LEAST(GREATEST(COALESCE(r.unpaid_days, 0), 0), v_len);
    -- The unpaid days are the leave's last ones (20261115_5).
    v_unpaid := v_u > 0 AND p_date > r.end_date - v_u;
    v_comp   := r.leave_type = 'Comp Off';
    SELECT l.id INTO v_line FROM leave_ledger l
     WHERE l.leave_request_id = r.id AND l.entry_type = 'Deduction'
       AND COALESCE(l.note, '') NOT LIKE 'Sandwich rule%'
     ORDER BY l.created_at LIMIT 1;

    -- Came in on this day of the leave: HR's give-back of it (if any) is
    -- undone, as the whole day comes back below - never twice.
    FOR v_wd IN SELECT * FROM leave_worked_days WHERE leave_request_id = r.id AND date = p_date LOOP
      IF v_wd.status = 'approved' AND COALESCE(v_wd.refund_days, 0) > 0 THEN
        IF v_wd.ledger_entry_id IS NOT NULL THEN
          DELETE FROM leave_ledger WHERE id = v_wd.ledger_entry_id;
        ELSIF v_comp THEN
          UPDATE profiles SET comp_off_balance = COALESCE(comp_off_balance, 0) - v_wd.refund_days WHERE id = p_profile_id;
        END IF;
      END IF;
      DELETE FROM leave_worked_days WHERE id = v_wd.id;
    END LOOP;

    IF p_date = r.start_date OR p_date = r.end_date THEN
      -- First or last day: one day shorter.
      UPDATE leave_requests
         SET start_date = CASE WHEN p_date = r.start_date THEN p_date + 1 ELSE start_date END,
             end_date   = CASE WHEN p_date = r.end_date THEN p_date - 1 ELSE end_date END,
             duration_days = v_len - 1,
             unpaid_days = v_u - CASE WHEN v_unpaid THEN 1 ELSE 0 END,
             hr_changed_by = v_uid, hr_changed_at = now(), hr_change_note = p_note, updated_at = now()
       WHERE id = r.id;
      IF v_line IS NOT NULL AND NOT v_unpaid THEN
        UPDATE leave_ledger
           SET days = days + 1,
               effective_date = CASE WHEN p_date = r.start_date AND effective_date = r.start_date
                                     THEN p_date + 1 ELSE effective_date END
         WHERE id = v_line;
        DELETE FROM leave_ledger WHERE id = v_line AND days >= 0;
      END IF;
      IF v_comp THEN
        UPDATE profiles SET comp_off_balance = COALESCE(comp_off_balance, 0) + 1 WHERE id = p_profile_id;
        UPDATE leave_approval_effects SET comp_off_days = GREATEST(COALESCE(comp_off_days, 0) - 1, 0)
         WHERE leave_request_id = r.id;
      END IF;
      v_new_label := leave_request_label(r.leave_type,
        CASE WHEN p_date = r.start_date THEN p_date + 1 ELSE r.start_date END,
        CASE WHEN p_date = r.end_date THEN p_date - 1 ELSE r.end_date END, NULL);
      v_newv := jsonb_build_object('leave_type', r.leave_type,
        'start_date', CASE WHEN p_date = r.start_date THEN p_date + 1 ELSE r.start_date END,
        'end_date', CASE WHEN p_date = r.end_date THEN p_date - 1 ELSE r.end_date END,
        'half_day', NULL, 'status', 'Approved');
    ELSE
      -- In the middle: this leave ends the day before, the rest is a second
      -- approved leave. The unpaid days stay the last ones.
      v_head := p_date - r.start_date;
      v_tail := r.end_date - p_date;
      IF v_unpaid THEN
        v_tail_u := v_tail;
        v_head_u := v_u - v_tail - 1;
      ELSE
        v_tail_u := v_u;
        v_head_u := 0;
      END IF;

      UPDATE leave_requests
         SET end_date = p_date - 1, duration_days = v_head, unpaid_days = v_head_u,
             hr_changed_by = v_uid, hr_changed_at = now(), hr_change_note = p_note, updated_at = now()
       WHERE id = r.id;
      IF v_line IS NOT NULL THEN
        UPDATE leave_ledger SET days = -(v_head - v_head_u) WHERE id = v_line;
        DELETE FROM leave_ledger WHERE id = v_line AND days >= 0;
      END IF;
      IF v_comp THEN
        -- The second part is charged again by its own approval below.
        UPDATE profiles SET comp_off_balance = COALESCE(comp_off_balance, 0) + (v_len - v_head) WHERE id = p_profile_id;
        UPDATE leave_approval_effects SET comp_off_days = v_head WHERE leave_request_id = r.id;
      END IF;

      -- The holiday itself is not Leave any more, so the second part's
      -- sandwich check never takes it.
      INSERT INTO attendance (tenant_id, profile_id, date, status, total_hours, location)
      VALUES (r.tenant_id, p_profile_id, p_date, 'Holiday', 0, 'Office (Manual)')
      ON CONFLICT (profile_id, date) DO UPDATE SET status = 'Holiday', total_hours = 0;

      PERFORM set_config('app.hr_apply_leave', 'on', true);
      INSERT INTO leave_requests (
        tenant_id, profile_id, leave_type, start_date, end_date, half_day, reason, status,
        approved_by, required_approver_role, approval_level, manager_id, duration_days, requires_hr_approval,
        manager_status, manager_decided_by, manager_decided_at,
        hr_status, hr_decided_by, hr_decided_at,
        hod_id, hod_status, hod_decided_by, hod_decided_at,
        management_status, management_decided_by, management_decided_at,
        short_notice, current_stage, submitted_by,
        hr_changed_by, hr_changed_at, hr_change_note, unpaid_days)
      VALUES (
        r.tenant_id, r.profile_id, r.leave_type, p_date + 1, r.end_date, NULL, r.reason, 'Approved',
        r.approved_by, r.required_approver_role, r.approval_level, r.manager_id, v_tail, r.requires_hr_approval,
        r.manager_status, r.manager_decided_by, r.manager_decided_at,
        r.hr_status, r.hr_decided_by, r.hr_decided_at,
        r.hod_id, r.hod_status, r.hod_decided_by, r.hod_decided_at,
        r.management_status, r.management_decided_by, r.management_decided_at,
        r.short_notice, NULL, r.submitted_by,
        v_uid, now(), p_note, v_tail_u)
      RETURNING id INTO v_new;
      PERFORM set_config('app.hr_apply_leave', 'off', true);

      -- Charged before the ledger existed: its approval must not charge now.
      IF v_line IS NULL THEN
        DELETE FROM leave_ledger
         WHERE leave_request_id = v_new AND entry_type = 'Deduction'
           AND COALESCE(note, '') NOT LIKE 'Sandwich rule%';
      END IF;

      -- "Came in on a leave day" rows after the date belong to the second
      -- part (the copies its approval just made, and their HR notices, go).
      DELETE FROM app_notifications
       WHERE type = 'leave_worked_day' AND related_id IN (
         SELECT w.id FROM leave_worked_days w
          WHERE w.leave_request_id = v_new
            AND EXISTS (SELECT 1 FROM leave_worked_days o WHERE o.leave_request_id = r.id AND o.date = w.date));
      DELETE FROM leave_worked_days w
       WHERE w.leave_request_id = v_new
         AND EXISTS (SELECT 1 FROM leave_worked_days o WHERE o.leave_request_id = r.id AND o.date = w.date);
      UPDATE leave_worked_days SET leave_request_id = v_new
       WHERE leave_request_id = r.id AND date > p_date;
      -- So do the sandwich days after it, and their charge.
      UPDATE leave_sandwich_days SET leave_request_id = v_new WHERE leave_request_id = r.id AND date > p_date;
      UPDATE leave_sandwich_days SET other_request_id = v_new WHERE other_request_id = r.id AND date > p_date;
      UPDATE leave_ledger SET leave_request_id = v_new
       WHERE leave_request_id = r.id AND entry_type = 'Deduction'
         AND COALESCE(note, '') LIKE 'Sandwich rule%' AND effective_date > p_date;

      v_new_label := leave_request_label(r.leave_type, r.start_date, p_date - 1, NULL)
        || ' and ' || to_char(p_date + 1, 'DD Mon YYYY')
        || CASE WHEN r.end_date > p_date + 1 THEN ' – ' || to_char(r.end_date, 'DD Mon YYYY') ELSE '' END;
      v_newv := jsonb_build_object('leave_type', r.leave_type, 'start_date', r.start_date, 'end_date', p_date - 1,
        'half_day', NULL, 'status', 'Approved',
        'then', jsonb_build_object('request', v_new, 'start_date', p_date + 1, 'end_date', r.end_date));
    END IF;

    PERFORM set_config('app.leave_keep_split', 'off', true);
    PERFORM set_config('app.leave_hr_change', 'off', true);

    -- Record + tell the employee.
    v_after := leave_balance_snapshot(p_profile_id);
    v_lines := '{}';
    FOR v_key IN SELECT DISTINCT k FROM (SELECT jsonb_object_keys(v_before) k UNION SELECT jsonb_object_keys(v_after)) s ORDER BY 1 LOOP
      v_diff := COALESCE((v_after ->> v_key)::numeric, 0) - COALESCE((v_before ->> v_key)::numeric, 0);
      CONTINUE WHEN v_diff = 0;
      v_lines := v_lines || format('%s %s %s %s (balance now %s)',
        trim_scale(abs(v_diff)), v_key, CASE WHEN abs(v_diff) = 1 THEN 'day' ELSE 'days' END,
        CASE WHEN v_diff > 0 THEN 'given back' ELSE 'taken' END,
        trim_scale(COALESCE((v_after ->> v_key)::numeric, 0)));
    END LOOP;

    INSERT INTO leave_request_hr_changes
      (tenant_id, leave_request_id, profile_id, action, old_values, new_values, balance_before, balance_after, note, changed_by)
    VALUES (r.tenant_id, r.id, r.profile_id, 'edit',
            jsonb_build_object('leave_type', r.leave_type, 'start_date', r.start_date,
                               'end_date', r.end_date, 'half_day', r.half_day, 'status', r.status),
            v_newv, v_before, v_after, p_note, v_uid);

    v_body := format('HR took %s out of your approved leave (%s): it is a holiday. Your leave is now %s.',
                     to_char(p_date, 'DD Mon'), v_old_label, v_new_label)
              || CASE WHEN cardinality(v_lines) > 0 THEN ' ' || array_to_string(v_lines, '; ') || '.'
                      WHEN v_unpaid THEN ' That day was unpaid leave, so it is no longer cut from your salary.'
                      ELSE '' END
              || ' Reason: ' || p_note;
    INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
    VALUES (r.tenant_id, r.profile_id, v_uid,
            CASE WHEN cardinality(v_lines) > 0 THEN 'leave_balance_updated' ELSE 'leave_request_updated' END,
            'Leave changed by HR', v_body, 'leave_requests', r.id);

    v_out := v_out || (v_old_label || ' is now ' || v_new_label
      || CASE WHEN cardinality(v_lines) > 0 THEN ': ' || array_to_string(v_lines, '; ')
              WHEN v_unpaid THEN ': that day is no longer unpaid'
              ELSE '' END);
  END LOOP;

  RETURN v_out;
END;
$function$;

REVOKE ALL ON FUNCTION public.holiday_take_leave_off_day(uuid, date, text) FROM PUBLIC, anon, authenticated;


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
  v_holiday  boolean := p_status = 'Holiday';
  -- Weekly Off (20261126_6) and Holiday (20261128_4): HR's off days.
  v_off      boolean := p_status IN ('Weekly Off', 'Holiday');
  v_status   text := CASE WHEN p_status = 'Grace' THEN 'Present' ELSE p_status END;
  v_month    date := date_trunc('month', p_date)::date;
  v_att_id   uuid;
  v_hold_id  uuid;
  v_hold_on  date;
  v_label    text;
  v_times    text;
  v_title    text;
  v_body     text;
  v_leaves   text[] := '{}';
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

  IF p_status NOT IN ('Present', 'Late', 'Half Day', 'Absent', 'Grace', 'Weekly Off', 'Holiday') THEN
    RAISE EXCEPTION 'Pick Present, Late, Half Day, Absent, Grace, Weekly Off or Holiday';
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

  -- An off day has no punches and no hours.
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

  -- A Holiday takes the day out of any approved leave (below); every other
  -- status leaves approved leave alone.
  IF NOT v_holiday AND EXISTS (
    SELECT 1 FROM leave_requests lr
     WHERE lr.profile_id = p_profile_id AND lr.status = 'Approved'
       AND p_date BETWEEN lr.start_date AND lr.end_date
       AND lr.half_day IS NULL
  ) THEN
    RAISE EXCEPTION 'This day is on approved leave. Change or cancel the leave request instead.';
  END IF;
  IF p_status = 'Weekly Off' AND EXISTS (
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

  -- Holiday: approved leave on the day is given back first (20261128_4).
  IF v_holiday THEN
    v_leaves := holiday_take_leave_off_day(p_profile_id, p_date, btrim(p_reason));
  END IF;

  INSERT INTO attendance (tenant_id, profile_id, date, status, total_hours, location)
  VALUES (v_emp.tenant_id, p_profile_id, p_date, v_status, v_hours, 'Office (Manual)')
  ON CONFLICT (profile_id, date) DO UPDATE
    SET status = EXCLUDED.status, total_hours = EXCLUDED.total_hours, location = EXCLUDED.location,
        -- HR's off day is never an auto-marked absence (a leave cancelled
        -- above may have left one).
        auto_marked = CASE WHEN v_off THEN false ELSE attendance.auto_marked END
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
  ELSIF v_holiday THEN
    v_title := 'Holiday set for ' || to_char(p_date, 'DD Mon');
    v_body  := format('HR marked %s as a holiday for you.', to_char(p_date, 'DD Mon'))
            || CASE WHEN cardinality(v_leaves) > 0
                    THEN ' Your leave on that day was taken off: ' || array_to_string(v_leaves, '; ') || '.'
                    ELSE '' END
            || ' Reason: ' || btrim(p_reason);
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
    'moved_from', v_hold_on,
    'leave_changes', to_jsonb(v_leaves)
  );
END;
$function$;
