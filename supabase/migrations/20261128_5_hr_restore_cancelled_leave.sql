-- 20261128_5: HR edits a CANCELLED leave (Leave Management > Cancelled).
--
-- User, 28 Nov 2026: "in cancelled leave give option to edit as approved,
-- rejected, changes to another type of leave with note". Raised when HR
-- cancelled Mukesh Sharma's (259) 7 Nov Earned Leave meaning to make it
-- Misfortune Leave, so the day went back to Absent.
--
-- * hr_restore_cancelled_leave(id, 'Approved' | 'Rejected', note, type,
--   start, end, half) (HR only):
--     Approved: the request is approved again, as it was or with another
--       type / dates / half (e.g. Earned Leave -> Misfortune Leave). The usual
--       approval triggers do the rest: attendance 'Leave' marks, the balance
--       deduction (none for Own Marriage / Misfortune / Unpaid Leave), the
--       sandwich rule. The one-request-per-day check refuses it when another
--       approved leave already covers the dates.
--     Rejected: the request is recorded as rejected (nothing to undo: the
--       cancel already gave the balance back and took the Leave marks off).
--   Logged in leave_request_hr_changes (action 'restore'); the employee gets
--   one notice with HR's note.
-- * trg_leave_unpaid_days: a cancelled Earned Leave approved again with the
--   same dates is re-split against today's balance (its cancel gave the days
--   back), instead of keeping the old unpaid_days.
-- * trg_notify_leave_status_changed: no extra "Leave Approved / Rejected"
--   push for HR's own changes (app.leave_hr_change): their notice is the one.

ALTER TABLE leave_request_hr_changes DROP CONSTRAINT IF EXISTS leave_request_hr_changes_action_check;
ALTER TABLE leave_request_hr_changes ADD CONSTRAINT leave_request_hr_changes_action_check
  CHECK (action IN ('cancel', 'edit', 'reopen', 'restore'));


CREATE OR REPLACE FUNCTION public.trg_leave_unpaid_days()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  IF TG_OP = 'UPDATE'
     AND (NEW.start_date, NEW.end_date, NEW.half_day, NEW.leave_type)
         IS NOT DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.half_day, OLD.leave_type)
     -- 20261128_5: a cancelled leave approved again is split afresh.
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


CREATE OR REPLACE FUNCTION public.trg_notify_leave_status_changed()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- HR's own change (hr_change_approved_leave / hr_restore_cancelled_leave)
  -- sends its own notice with HR's reason.
  IF COALESCE(current_setting('app.leave_hr_change', true), '') = 'on' THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN ('Approved', 'Rejected') THEN
    PERFORM notify_via_edge_function(jsonb_build_object(
      'tenant_id', NEW.tenant_id, 'target', 'user:' || NEW.profile_id,
      'type', CASE WHEN NEW.status = 'Approved' THEN 'leave_approved' ELSE 'leave_rejected' END,
      'title', CASE WHEN NEW.status = 'Approved' THEN 'Leave Approved' ELSE 'Leave Rejected' END,
      'body', NEW.leave_type || ' ('
              || CASE WHEN NEW.half_day IS NOT NULL
                   THEN NEW.start_date || ', ' || leave_half_day_label(NEW.half_day, NEW.half_day_from, NEW.half_day_to)
                   ELSE NEW.start_date || ' to ' || NEW.end_date END
              || ') was ' || lower(NEW.status) || '.'
    ));
  END IF;
  RETURN NEW;
END;
$function$;


CREATE OR REPLACE FUNCTION public.hr_restore_cancelled_leave(
  p_leave_request_id uuid,
  p_decision         text,
  p_note             text,
  p_leave_type       text DEFAULT NULL,
  p_start_date       date DEFAULT NULL,
  p_end_date         date DEFAULT NULL,
  p_half_day         text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_uid       uuid := auth.uid();
  v_role      text := my_role();
  v_req       leave_requests%ROWTYPE;
  v_new       leave_requests%ROWTYPE;
  v_note      text := NULLIF(trim(COALESCE(p_note, '')), '');
  v_type      text;
  v_start     date;
  v_end       date;
  v_half      text;
  v_before    jsonb;
  v_after     jsonb;
  v_key       text;
  v_diff      numeric;
  v_lines     text[] := '{}';
  v_old_label text;
  v_new_label text;
  v_title     text;
  v_body      text;
BEGIN
  IF v_uid IS NULL OR v_role NOT IN ('admin', 'superadmin') THEN
    RAISE EXCEPTION 'Only HR can change a cancelled leave.';
  END IF;
  IF p_decision NOT IN ('Approved', 'Rejected') THEN
    RAISE EXCEPTION 'Pick Approved or Rejected.';
  END IF;
  IF v_note IS NULL THEN
    RAISE EXCEPTION 'Please write the reason. The employee sees it.';
  END IF;

  SELECT * INTO v_req FROM leave_requests WHERE id = p_leave_request_id FOR UPDATE;
  IF NOT FOUND OR (v_role <> 'superadmin' AND v_req.tenant_id IS DISTINCT FROM my_tenant_id()) THEN
    RAISE EXCEPTION 'Leave request not found.';
  END IF;
  IF v_req.status IS DISTINCT FROM 'Cancelled' THEN
    RAISE EXCEPTION 'Only a cancelled leave can be changed here (this one is %).', v_req.status;
  END IF;

  v_type  := COALESCE(NULLIF(trim(COALESCE(p_leave_type, '')), ''), v_req.leave_type);
  v_start := COALESCE(p_start_date, v_req.start_date);
  v_half  := CASE WHEN p_leave_type IS NULL AND p_start_date IS NULL THEN v_req.half_day ELSE NULLIF(p_half_day, '') END;
  v_end   := CASE WHEN v_half IS NOT NULL THEN v_start ELSE COALESCE(p_end_date, CASE WHEN p_start_date IS NULL THEN v_req.end_date ELSE v_start END) END;

  IF p_decision = 'Approved' THEN
    IF v_type IS NULL OR v_type = '' THEN
      RAISE EXCEPTION 'Pick the leave type.';
    END IF;
    IF v_end < v_start THEN
      RAISE EXCEPTION 'The end date is before the start date.';
    END IF;
    IF v_half IS NOT NULL AND v_half NOT IN ('first_half', 'second_half') THEN
      RAISE EXCEPTION 'Half day must be the first half or the second half.';
    END IF;
    IF v_type <> 'Comp Off' AND NOT EXISTS (
         SELECT 1 FROM leave_types WHERE tenant_id = v_req.tenant_id AND name = v_type AND is_active IS NOT FALSE) THEN
      RAISE EXCEPTION 'Unknown leave type: %', v_type;
    END IF;
  END IF;

  v_before := leave_balance_snapshot(v_req.profile_id);
  PERFORM set_config('app.leave_hr_change', 'on', true);

  IF p_decision = 'Approved' THEN
    -- trg_leave_one_request_per_day / _half_day / _max_days check the new
    -- version; the approval triggers deduct, mark attendance, run the sandwich rule.
    UPDATE leave_requests
       SET status = 'Approved', leave_type = v_type, start_date = v_start, end_date = v_end, half_day = v_half,
           duration_days = (v_end - v_start) + 1,
           approved_by = v_uid, current_stage = NULL,
           hr_status = CASE WHEN manager_status IS NULL THEN hr_status ELSE 'Approved' END,
           hr_decided_by = CASE WHEN manager_status IS NULL THEN hr_decided_by ELSE v_uid END,
           hr_decided_at = CASE WHEN manager_status IS NULL THEN hr_decided_at ELSE now() END,
           hr_changed_by = v_uid, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
     WHERE id = v_req.id;
  ELSE
    UPDATE leave_requests
       SET status = 'Rejected', current_stage = NULL,
           hr_status = CASE WHEN manager_status IS NULL THEN hr_status ELSE 'Rejected' END,
           hr_decided_by = CASE WHEN manager_status IS NULL THEN hr_decided_by ELSE v_uid END,
           hr_decided_at = CASE WHEN manager_status IS NULL THEN hr_decided_at ELSE now() END,
           hr_changed_by = v_uid, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
     WHERE id = v_req.id;
  END IF;

  PERFORM set_config('app.leave_hr_change', 'off', true);
  SELECT * INTO v_new FROM leave_requests WHERE id = v_req.id;

  v_after := leave_balance_snapshot(v_req.profile_id);
  FOR v_key IN SELECT DISTINCT k FROM (SELECT jsonb_object_keys(v_before) k UNION SELECT jsonb_object_keys(v_after)) s ORDER BY 1 LOOP
    v_diff := COALESCE((v_after ->> v_key)::numeric, 0) - COALESCE((v_before ->> v_key)::numeric, 0);
    CONTINUE WHEN v_diff = 0;
    v_lines := v_lines || format('%s %s %s %s (balance now %s)',
      trim_scale(abs(v_diff)), v_key, CASE WHEN abs(v_diff) = 1 THEN 'day' ELSE 'days' END,
      CASE WHEN v_diff > 0 THEN 'given back' ELSE 'taken' END,
      trim_scale(COALESCE((v_after ->> v_key)::numeric, 0)));
  END LOOP;

  v_old_label := leave_request_label(v_req.leave_type, v_req.start_date, v_req.end_date, v_req.half_day);
  IF p_decision = 'Approved' THEN
    v_new_label := leave_request_label(v_new.leave_type, v_new.start_date, v_new.end_date, v_new.half_day);
    v_title := 'Leave approved by HR';
    v_body := CASE WHEN v_new_label = v_old_label
      THEN format('HR approved your cancelled leave (%s) again.', v_old_label)
      ELSE format('HR approved your cancelled leave (%s) as %s.', v_old_label, v_new_label) END;
    IF COALESCE(v_new.unpaid_days, 0) > 0 THEN
      v_body := v_body || format(' %s day%s unpaid: no Earned Leave balance.',
        v_new.unpaid_days, CASE WHEN v_new.unpaid_days = 1 THEN ' is' ELSE 's are' END);
    END IF;
  ELSE
    v_new_label := NULL;
    v_title := 'Leave rejected by HR';
    v_body := format('HR marked your cancelled leave (%s) as rejected.', v_old_label);
  END IF;
  IF cardinality(v_lines) > 0 THEN
    v_body := v_body || ' ' || array_to_string(v_lines, '; ') || '.';
  END IF;
  v_body := v_body || ' Reason: ' || v_note;

  INSERT INTO leave_request_hr_changes
    (tenant_id, leave_request_id, profile_id, action, old_values, new_values, balance_before, balance_after, note, changed_by)
  VALUES (v_req.tenant_id, v_req.id, v_req.profile_id, 'restore',
          jsonb_build_object('leave_type', v_req.leave_type, 'start_date', v_req.start_date,
                             'end_date', v_req.end_date, 'half_day', v_req.half_day, 'status', v_req.status),
          jsonb_build_object('leave_type', v_new.leave_type, 'start_date', v_new.start_date,
                             'end_date', v_new.end_date, 'half_day', v_new.half_day, 'status', v_new.status,
                             'unpaid_days', v_new.unpaid_days),
          v_before, v_after, v_note, v_uid);

  INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
  VALUES (v_req.tenant_id, v_req.profile_id, v_uid,
          CASE WHEN cardinality(v_lines) > 0 THEN 'leave_balance_updated' ELSE 'leave_request_updated' END,
          v_title, v_body, 'leave_requests', v_req.id);

  RETURN jsonb_build_object('status', v_new.status, 'leave_type', v_new.leave_type, 'unpaid_days', v_new.unpaid_days,
                            'balance_before', v_before, 'balance_after', v_after,
                            'changes', to_jsonb(v_lines), 'message', v_body);
END;
$$;

REVOKE ALL ON FUNCTION public.hr_restore_cancelled_leave(uuid, text, text, text, date, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_restore_cancelled_leave(uuid, text, text, text, date, date, text) TO authenticated;
