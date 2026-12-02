-- HR sends a REJECTED leave back to Pending (Leave Management > Rejected).
-- A rejection takes nothing off the balance or attendance, so there is
-- nothing to undo: the request just opens again.
--  * Staged (Raniwala) requests: the stage that rejected goes back to Pending,
--    and any stage HR skipped by deciding early is restored, so the request
--    waits on whoever was due (HR can still decide at any stage).
--  * Single-stage requests: status back to Pending for the same approver tier.
-- Logged in leave_request_hr_changes (action 'reopen') and the employee is
-- notified with HR's reason. Re-runnable.

ALTER TABLE leave_request_hr_changes DROP CONSTRAINT IF EXISTS leave_request_hr_changes_action_check;
ALTER TABLE leave_request_hr_changes ADD CONSTRAINT leave_request_hr_changes_action_check
  CHECK (action IN ('cancel', 'edit', 'reopen'));

CREATE OR REPLACE FUNCTION hr_reopen_rejected_leave(p_leave_request_id uuid, p_note text)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid    uuid := auth.uid();
  v_role   text := my_role();
  v_req    leave_requests%ROWTYPE;
  v_note   text := NULLIF(trim(COALESCE(p_note, '')), '');
  v_other  record;
  v_mgr    text;
  v_hod    text;
  v_hr     text;
  v_mgmt   text;
  v_stage  text;
  v_label  text;
  v_body   text;
BEGIN
  IF v_uid IS NULL OR v_role NOT IN ('admin', 'superadmin') THEN
    RAISE EXCEPTION 'Only HR can send a rejected leave back to pending.';
  END IF;
  IF v_note IS NULL THEN
    RAISE EXCEPTION 'Please write the reason. The employee sees it.';
  END IF;

  SELECT * INTO v_req FROM leave_requests WHERE id = p_leave_request_id FOR UPDATE;
  IF NOT FOUND OR (v_role <> 'superadmin' AND v_req.tenant_id IS DISTINCT FROM my_tenant_id()) THEN
    RAISE EXCEPTION 'Leave request not found.';
  END IF;
  IF v_req.status IS DISTINCT FROM 'Rejected' THEN
    RAISE EXCEPTION 'Only a rejected leave can be sent back to pending (this one is %).', v_req.status;
  END IF;

  -- The employee may have applied again for the same day(s) since.
  SELECT lr.leave_type, lr.status, GREATEST(lr.start_date, v_req.start_date) AS day INTO v_other
    FROM leave_requests lr
   WHERE lr.profile_id = v_req.profile_id
     AND lr.id <> v_req.id
     AND lr.status IN ('Pending', 'Approved')
     AND lr.start_date <= v_req.end_date AND lr.end_date >= v_req.start_date
     AND NOT (lr.half_day IS NOT NULL AND v_req.half_day IS NOT NULL AND lr.half_day <> v_req.half_day)
   ORDER BY lr.start_date
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'There is already a % % leave for % -- this one cannot be reopened.',
      lower(v_other.status), v_other.leave_type, to_char(v_other.day, 'DD Mon YYYY');
  END IF;

  PERFORM set_config('app.leave_hr_change', 'on', true);

  IF v_req.manager_status IS NOT NULL THEN
    v_mgr  := CASE WHEN v_req.manager_status IN ('Rejected', 'Skipped') THEN 'Pending' ELSE v_req.manager_status END;
    v_hod  := CASE WHEN v_req.hod_status IN ('Rejected', 'Skipped') THEN 'Pending' ELSE v_req.hod_status END;
    v_hr   := CASE WHEN v_req.hr_status = 'Rejected' THEN 'Pending' ELSE v_req.hr_status END;
    v_mgmt := CASE WHEN v_req.management_status IN ('Rejected', 'Skipped') THEN 'Pending' ELSE v_req.management_status END;
    v_stage := leave_current_stage(v_mgr, v_hod, v_hr, v_mgmt);
    IF v_stage IS NULL THEN  -- nothing left to decide: put it on HR's desk
      v_hr := 'Pending';
      v_stage := 'hr';
    END IF;

    UPDATE leave_requests SET
      status = 'Pending', approved_by = NULL,
      manager_status = v_mgr,
      manager_decided_by = CASE WHEN v_mgr = 'Pending' THEN NULL ELSE manager_decided_by END,
      manager_decided_at = CASE WHEN v_mgr = 'Pending' THEN NULL ELSE manager_decided_at END,
      hod_status = v_hod,
      hod_decided_by = CASE WHEN v_hod = 'Pending' THEN NULL ELSE hod_decided_by END,
      hod_decided_at = CASE WHEN v_hod = 'Pending' THEN NULL ELSE hod_decided_at END,
      hr_status = v_hr,
      hr_decided_by = CASE WHEN v_hr = 'Pending' THEN NULL ELSE hr_decided_by END,
      hr_decided_at = CASE WHEN v_hr = 'Pending' THEN NULL ELSE hr_decided_at END,
      management_status = v_mgmt,
      management_decided_by = CASE WHEN v_mgmt = 'Pending' THEN NULL ELSE management_decided_by END,
      management_decided_at = CASE WHEN v_mgmt = 'Pending' THEN NULL ELSE management_decided_at END,
      current_stage = v_stage,
      required_approver_role = CASE WHEN v_stage = 'hr' THEN 'admin' ELSE v_stage END,
      hr_changed_by = v_uid, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
    WHERE id = v_req.id;
  ELSE
    UPDATE leave_requests SET
      status = 'Pending', approved_by = NULL,
      hr_changed_by = v_uid, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
    WHERE id = v_req.id;
  END IF;

  PERFORM set_config('app.leave_hr_change', 'off', true);

  v_label := leave_request_label(v_req.leave_type, v_req.start_date, v_req.end_date, v_req.half_day);
  v_body := format('HR sent your rejected leave (%s) back for approval. It is pending again. Reason: %s', v_label, v_note);

  INSERT INTO leave_request_hr_changes
    (tenant_id, leave_request_id, profile_id, action, old_values, new_values, balance_before, balance_after, note, changed_by)
  VALUES (v_req.tenant_id, v_req.id, v_req.profile_id, 'reopen',
          jsonb_build_object('status', 'Rejected', 'manager_status', v_req.manager_status, 'hod_status', v_req.hod_status,
                             'hr_status', v_req.hr_status, 'management_status', v_req.management_status,
                             'approved_by', v_req.approved_by),
          jsonb_build_object('status', 'Pending', 'current_stage', v_stage),
          leave_balance_snapshot(v_req.profile_id), leave_balance_snapshot(v_req.profile_id), v_note, v_uid);

  INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
  VALUES (v_req.tenant_id, v_req.profile_id, v_uid, 'leave_request_updated', 'Leave sent back to pending',
          v_body, 'leave_requests', v_req.id);

  RETURN jsonb_build_object('status', 'Pending', 'current_stage', v_stage, 'message', v_body);
END;
$$;

REVOKE ALL ON FUNCTION hr_reopen_rejected_leave(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION hr_reopen_rejected_leave(uuid, text) TO authenticated;
