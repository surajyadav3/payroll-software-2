-- 20261113_1: HR cancels or edits an APPROVED leave and the balance follows.
--
-- User, 13 Nov 2026: on Leave Management > Approved, HR gets an Edit option
-- to cancel an approved leave (balance given back) or change it, and the
-- employee is told about it.
--
-- * leave_requests.status may now be 'Cancelled' (only this function sets it).
--   Cancelled is treated like Rejected by the one-request-per-day and half-day
--   checks, so the dates are free again.
-- * hr_change_approved_leave(id, 'cancel' | 'edit', note, ...) (HR only):
--     1. undoes what approval did: the leave_ledger Deduction (balance back),
--        the Comp Off taken from profiles.comp_off_balance, the sandwich-rule
--        days charged on either side, "came in on a leave day" rows (and any
--        day HR already gave back for them, so nothing is given back twice),
--        and the leave_approval_effects marker;
--     2. cancels the row, or moves it to the new type / dates / half;
--     3. puts each freed day back: re-scored from its punches if it has any,
--        else Absent on a past working day, else (holiday / weekly off /
--        today / future) the 'Leave' mark is removed;
--     4. edit only: runs approval again (deduction, Leave marks, sandwich);
--     5. keeps a leave_request_hr_changes row (before / after, balances) and
--        sends the employee one notice (push goes with every app_notifications
--        row). Type 'leave_balance_updated' when a balance moved, so the app
--        reloads its balances at once (lib/balanceEvents).
-- * enforce_leave_dual_approval lets this function's own update through
--   (GUC app.leave_hr_change, set only inside it; clients cannot set GUCs).

ALTER TABLE public.leave_requests DROP CONSTRAINT IF EXISTS leave_requests_status_check;
ALTER TABLE public.leave_requests ADD CONSTRAINT leave_requests_status_check
  CHECK (status = ANY (ARRAY['Pending'::text, 'Approved'::text, 'Rejected'::text, 'Cancelled'::text]));

ALTER TABLE public.leave_requests
  ADD COLUMN IF NOT EXISTS hr_changed_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS hr_changed_at timestamptz,
  ADD COLUMN IF NOT EXISTS hr_change_note text;

CREATE TABLE IF NOT EXISTS public.leave_request_hr_changes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES public.tenants(id) ON DELETE CASCADE,
  leave_request_id uuid NOT NULL REFERENCES public.leave_requests(id) ON DELETE CASCADE,
  profile_id       uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  action           text NOT NULL CHECK (action IN ('cancel', 'edit')),
  old_values       jsonb NOT NULL,
  new_values       jsonb,
  balance_before   jsonb,
  balance_after    jsonb,
  note             text,
  changed_by       uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  changed_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS leave_request_hr_changes_request_idx ON public.leave_request_hr_changes (leave_request_id);

ALTER TABLE public.leave_request_hr_changes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "leave hr changes: hr reads tenant, employee reads own" ON public.leave_request_hr_changes;
CREATE POLICY "leave hr changes: hr reads tenant, employee reads own" ON public.leave_request_hr_changes
  FOR SELECT USING (
    profile_id = (SELECT auth.uid())
    OR (tenant_id = (SELECT my_tenant_id()) AND (SELECT my_role()) IN ('admin', 'superadmin'))
  );
REVOKE INSERT, UPDATE, DELETE ON public.leave_request_hr_changes FROM anon, authenticated;

-- Every balance of one employee: {"Earned Leave": 11.5, ..., "Comp Off": 0}.
CREATE OR REPLACE FUNCTION public.leave_balance_snapshot(p_profile_id uuid)
RETURNS jsonb
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $$
  SELECT COALESCE((
           SELECT jsonb_object_agg(t.name, s.bal)
             FROM (SELECT leave_type_id, sum(days) AS bal FROM leave_ledger
                    WHERE profile_id = p_profile_id GROUP BY leave_type_id) s
             JOIN leave_types t ON t.id = s.leave_type_id
            WHERE t.name <> 'Comp Off'), '{}'::jsonb)
         || jsonb_build_object('Comp Off', (SELECT COALESCE(comp_off_balance, 0) FROM profiles WHERE id = p_profile_id));
$$;
REVOKE ALL ON FUNCTION public.leave_balance_snapshot(uuid) FROM PUBLIC, anon, authenticated;

-- "Earned Leave, 11 Nov 2026" / "…, 3 Oct 2026 (first half)" / "…, 10 Nov 2026 – 12 Nov 2026"
CREATE OR REPLACE FUNCTION public.leave_request_label(p_type text, p_start date, p_end date, p_half text)
RETURNS text
LANGUAGE sql
IMMUTABLE
SET search_path TO 'public'
AS $$
  SELECT COALESCE(NULLIF(p_type, ''), 'Leave') || ', '
         || CASE
              WHEN p_half IS NOT NULL THEN to_char(p_start, 'DD Mon YYYY') || ' ('
                   || CASE p_half WHEN 'first_half' THEN 'first half' ELSE 'second half' END || ')'
              WHEN p_start = p_end THEN to_char(p_start, 'DD Mon YYYY')
              ELSE to_char(p_start, 'DD Mon YYYY') || ' – ' || to_char(p_end, 'DD Mon YYYY')
            END;
$$;

CREATE OR REPLACE FUNCTION public.hr_change_approved_leave(
  p_leave_request_id uuid,
  p_action           text,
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
  v_type      text;
  v_start     date;
  v_end       date;
  v_half      text;
  v_note      text := NULLIF(trim(COALESCE(p_note, '')), '');
  v_before    jsonb;
  v_after     jsonb;
  v_days      date[] := '{}';
  v_day       date;
  v_sw        RECORD;
  v_wd        RECORD;
  v_att       RECORD;
  v_comp      numeric;
  v_wd_comp   numeric := 0;
  v_sw_comp   numeric := 0;
  v_prev      text;
  v_today     date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
  v_key       text;
  v_diff      numeric;
  v_lines     text[] := '{}';
  v_old_label text;
  v_new_label text;
  v_ntype     text;
  v_title     text;
  v_body      text;
  v_status    text;
BEGIN
  IF v_uid IS NULL OR v_role NOT IN ('admin', 'superadmin') THEN
    RAISE EXCEPTION 'Only HR can change an approved leave.';
  END IF;
  IF p_action NOT IN ('cancel', 'edit') THEN
    RAISE EXCEPTION 'Unknown change: %', p_action;
  END IF;
  IF v_note IS NULL THEN
    RAISE EXCEPTION 'Please write the reason. The employee sees it.';
  END IF;

  SELECT * INTO v_req FROM leave_requests WHERE id = p_leave_request_id FOR UPDATE;
  IF NOT FOUND OR (v_role <> 'superadmin' AND v_req.tenant_id IS DISTINCT FROM my_tenant_id()) THEN
    RAISE EXCEPTION 'Leave request not found.';
  END IF;
  IF v_req.status IS DISTINCT FROM 'Approved' THEN
    RAISE EXCEPTION 'Only an approved leave can be changed here (this one is %).', v_req.status;
  END IF;

  IF p_action = 'edit' THEN
    v_type  := NULLIF(trim(COALESCE(p_leave_type, '')), '');
    v_start := p_start_date;
    v_end   := COALESCE(p_end_date, p_start_date);
    v_half  := NULLIF(p_half_day, '');
    IF v_type IS NULL OR v_start IS NULL THEN
      RAISE EXCEPTION 'Pick the leave type and the dates.';
    END IF;
    IF v_end < v_start THEN
      RAISE EXCEPTION 'The end date is before the start date.';
    END IF;
    IF v_half IS NOT NULL AND v_half NOT IN ('first_half', 'second_half') THEN
      RAISE EXCEPTION 'Half day must be the first half or the second half.';
    END IF;
    IF v_half IS NOT NULL AND v_end <> v_start THEN
      RAISE EXCEPTION 'A half-day leave is for one date only.';
    END IF;
    IF v_type <> 'Comp Off' AND NOT EXISTS (
         SELECT 1 FROM leave_types WHERE tenant_id = v_req.tenant_id AND name = v_type) THEN
      RAISE EXCEPTION 'Unknown leave type: %', v_type;
    END IF;
    IF v_type = v_req.leave_type AND v_start = v_req.start_date AND v_end = v_req.end_date
       AND v_half IS NOT DISTINCT FROM v_req.half_day THEN
      RAISE EXCEPTION 'Nothing was changed.';
    END IF;
  END IF;

  v_before := leave_balance_snapshot(v_req.profile_id);
  PERFORM set_config('app.leave_hr_change', 'on', true);

  -- 1. Sandwich-rule days this leave is one side of.
  FOR v_sw IN
    SELECT * FROM leave_sandwich_days
     WHERE profile_id = v_req.profile_id
       AND (leave_request_id = v_req.id OR other_request_id = v_req.id)
  LOOP
    IF v_sw.paid THEN
      IF v_sw.charged_leave_type = 'Comp Off' THEN
        v_sw_comp := v_sw_comp + 1;
      ELSE
        DELETE FROM leave_ledger WHERE id = (
          SELECT l.id FROM leave_ledger l
           WHERE l.profile_id = v_req.profile_id AND l.entry_type = 'Deduction'
             AND l.effective_date = v_sw.date AND l.note LIKE 'Sandwich rule%'
             AND l.leave_request_id IN (v_sw.leave_request_id, v_sw.other_request_id)
           ORDER BY l.created_at LIMIT 1);
      END IF;
    END IF;
    v_days := v_days || v_sw.date;
    DELETE FROM leave_sandwich_days WHERE profile_id = v_sw.profile_id AND date = v_sw.date;
  END LOOP;

  -- 2. Came in on a day of this leave: a day HR already gave back is part
  --    of the deduction we now reverse whole, so take that refund back out.
  FOR v_wd IN SELECT * FROM leave_worked_days WHERE leave_request_id = v_req.id LOOP
    IF v_wd.status = 'approved' AND COALESCE(v_wd.refund_days, 0) > 0 THEN
      IF v_wd.ledger_entry_id IS NOT NULL THEN
        DELETE FROM leave_ledger WHERE id = v_wd.ledger_entry_id;
      ELSIF v_wd.leave_type = 'Comp Off' THEN
        v_wd_comp := v_wd_comp + v_wd.refund_days;
      END IF;
    END IF;
  END LOOP;
  DELETE FROM leave_worked_days WHERE leave_request_id = v_req.id;

  -- 3. The deduction itself.
  SELECT comp_off_days INTO v_comp FROM leave_approval_effects WHERE leave_request_id = v_req.id;
  IF NOT FOUND AND v_req.leave_type = 'Comp Off' THEN
    -- Approved before 20261016_1: the client took it off the balance.
    v_comp := CASE WHEN v_req.half_day IS NOT NULL THEN 0.5 ELSE (v_req.end_date - v_req.start_date) + 1 END;
  END IF;
  v_comp := GREATEST(COALESCE(v_comp, 0) - v_wd_comp, 0) + v_sw_comp;
  IF v_comp > 0 THEN
    UPDATE profiles SET comp_off_balance = COALESCE(comp_off_balance, 0) + v_comp WHERE id = v_req.profile_id;
  END IF;
  DELETE FROM leave_ledger
   WHERE leave_request_id = v_req.id AND entry_type = 'Deduction'
     AND COALESCE(note, '') NOT LIKE 'Sandwich rule%';
  DELETE FROM leave_approval_effects WHERE leave_request_id = v_req.id;

  SELECT v_days || array_agg(d::date) INTO v_days
    FROM generate_series(v_req.start_date, v_req.end_date, interval '1 day') d;

  -- 4. The request.
  IF p_action = 'cancel' THEN
    UPDATE leave_requests
       SET status = 'Cancelled', current_stage = NULL,
           hr_changed_by = v_uid, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
     WHERE id = v_req.id;
  ELSE
    -- trg_leave_one_request_per_day / trg_leave_half_day check the new dates.
    UPDATE leave_requests
       SET leave_type = v_type, start_date = v_start, end_date = v_end, half_day = v_half,
           duration_days = (v_end - v_start) + 1,
           hr_changed_by = v_uid, hr_changed_at = now(), hr_change_note = v_note, updated_at = now()
     WHERE id = v_req.id;
  END IF;

  -- 5. Freed days back to what they really were.
  FOR v_day IN SELECT DISTINCT x FROM unnest(v_days) x ORDER BY 1 LOOP
    SELECT a.id, a.status INTO v_att FROM attendance a WHERE a.profile_id = v_req.profile_id AND a.date = v_day;
    CONTINUE WHEN NOT FOUND;
    IF EXISTS (SELECT 1 FROM punches WHERE attendance_id = v_att.id) THEN
      v_prev := current_setting('app.punch_review', true);
      PERFORM set_config('app.punch_review', 'on', true);
      UPDATE attendance SET total_hours = total_hours WHERE id = v_att.id;
      PERFORM set_config('app.punch_review', COALESCE(v_prev, 'off'), true);
    ELSIF v_att.status = 'Leave' THEN
      IF v_day < v_today AND employee_off_day_kind(v_req.profile_id, v_day) IS NULL THEN
        UPDATE attendance SET status = 'Absent', total_hours = 0, auto_marked = true WHERE id = v_att.id;
      ELSE
        DELETE FROM attendance WHERE id = v_att.id;
      END IF;
    END IF;
  END LOOP;

  -- 6. Edit: approve the new version again.
  IF p_action = 'edit' THEN
    PERFORM apply_leave_approval_effects(v_req.id);
    PERFORM apply_leave_sandwich(v_req.id);
  END IF;

  PERFORM set_config('app.leave_hr_change', 'off', true);

  -- 7. Record + tell the employee.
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
  IF p_action = 'cancel' THEN
    v_new_label := NULL;
    v_title := 'Leave cancelled by HR';
    v_body := format('HR cancelled your leave (%s).', v_old_label);
  ELSE
    v_new_label := leave_request_label(v_type, v_start, v_end, v_half);
    v_title := 'Leave changed by HR';
    v_body := format('HR changed your approved leave from %s to %s.', v_old_label, v_new_label);
  END IF;
  IF cardinality(v_lines) > 0 THEN
    v_body := v_body || ' ' || array_to_string(v_lines, '; ') || '.';
  END IF;
  v_body := v_body || ' Reason: ' || v_note;
  v_ntype := CASE WHEN cardinality(v_lines) > 0 THEN 'leave_balance_updated' ELSE 'leave_request_updated' END;

  INSERT INTO leave_request_hr_changes
    (tenant_id, leave_request_id, profile_id, action, old_values, new_values, balance_before, balance_after, note, changed_by)
  VALUES (v_req.tenant_id, v_req.id, v_req.profile_id, p_action,
          jsonb_build_object('leave_type', v_req.leave_type, 'start_date', v_req.start_date,
                             'end_date', v_req.end_date, 'half_day', v_req.half_day, 'status', v_req.status),
          CASE WHEN p_action = 'edit' THEN jsonb_build_object('leave_type', v_type, 'start_date', v_start,
                             'end_date', v_end, 'half_day', v_half, 'status', 'Approved') END,
          v_before, v_after, v_note, v_uid);

  INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
  VALUES (v_req.tenant_id, v_req.profile_id, v_uid, v_ntype, v_title, v_body, 'leave_requests', v_req.id);

  SELECT status INTO v_status FROM leave_requests WHERE id = v_req.id;
  RETURN jsonb_build_object('status', v_status, 'balance_before', v_before, 'balance_after', v_after,
                            'changes', to_jsonb(v_lines), 'message', v_body);
END;
$$;

REVOKE ALL ON FUNCTION public.hr_change_approved_leave(uuid, text, text, text, date, date, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_change_approved_leave(uuid, text, text, text, date, date, text) TO authenticated;

-- Cancelled = free date again (live definitions, only the status tests changed);
-- enforce_leave_dual_approval lets hr_change_approved_leave's update through.

CREATE OR REPLACE FUNCTION public.enforce_leave_dual_approval()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_role  text;
  v_uid   uuid := auth.uid();
  v_stage text;
  v_want_mgr  text := NEW.manager_status;
  v_want_hod  text := NEW.hod_status;
  v_want_hr   text := NEW.hr_status;
  v_want_mgmt text := NEW.management_status;
BEGIN
  -- HR cancelling / editing an approved leave (hr_change_approved_leave,
  -- 20261113_1) sets the row itself; the stage columns stay as decided.
  IF COALESCE(current_setting('app.leave_hr_change', true), '') = 'on' THEN
    RETURN NEW;
  END IF;

  IF OLD.manager_status IS NULL THEN
    RETURN NEW;
  END IF;

  v_stage := leave_current_stage(OLD.manager_status, OLD.hod_status, OLD.hr_status, OLD.management_status);

  IF v_uid IS NOT NULL THEN
    v_role := my_role();

    NEW.manager_status := OLD.manager_status; NEW.manager_decided_by := OLD.manager_decided_by; NEW.manager_decided_at := OLD.manager_decided_at;
    NEW.hod_status := OLD.hod_status;         NEW.hod_decided_by := OLD.hod_decided_by;         NEW.hod_decided_at := OLD.hod_decided_at;
    NEW.hr_status := OLD.hr_status;           NEW.hr_decided_by := OLD.hr_decided_by;           NEW.hr_decided_at := OLD.hr_decided_at;
    NEW.management_status := OLD.management_status; NEW.management_decided_by := OLD.management_decided_by; NEW.management_decided_at := OLD.management_decided_at;
    NEW.hod_id := OLD.hod_id; NEW.manager_id := OLD.manager_id;
    NEW.duration_days := OLD.duration_days; NEW.short_notice := OLD.short_notice;
    NEW.requires_hr_approval := OLD.requires_hr_approval;

    IF v_want_mgr IS DISTINCT FROM OLD.manager_status THEN
      IF OLD.manager_id IS DISTINCT FROM v_uid THEN
        RAISE EXCEPTION 'Not this leave request''s reporting manager';
      END IF;
      IF v_stage IS DISTINCT FROM 'manager' THEN
        RAISE EXCEPTION 'This request has already been reviewed by its manager';
      END IF;
      IF v_want_mgr NOT IN ('Approved', 'Rejected') THEN RAISE EXCEPTION 'Invalid decision'; END IF;
      NEW.manager_status := v_want_mgr; NEW.manager_decided_by := v_uid; NEW.manager_decided_at := now();

    ELSIF v_want_hod IS DISTINCT FROM OLD.hod_status THEN
      IF OLD.hod_id IS DISTINCT FROM v_uid THEN
        RAISE EXCEPTION 'Not this leave request''s HOD';
      END IF;
      IF v_stage IS DISTINCT FROM 'hod' THEN
        RAISE EXCEPTION 'It''s not the HOD''s turn to review this request';
      END IF;
      IF v_want_hod NOT IN ('Approved', 'Rejected') THEN RAISE EXCEPTION 'Invalid decision'; END IF;
      NEW.hod_status := v_want_hod; NEW.hod_decided_by := v_uid; NEW.hod_decided_at := now();

    ELSIF v_want_hr IS DISTINCT FROM OLD.hr_status THEN
      IF v_role NOT IN ('admin', 'superadmin') THEN
        RAISE EXCEPTION 'Only HR can decide the HR stage';
      END IF;
      -- HR may step in at any stage while the leave is still open.
      IF OLD.status IS DISTINCT FROM 'Pending' OR v_stage IS NULL THEN
        RAISE EXCEPTION 'This request has already been decided';
      END IF;
      IF v_want_hr NOT IN ('Approved', 'Rejected') THEN RAISE EXCEPTION 'Invalid decision'; END IF;
      NEW.hr_status := v_want_hr; NEW.hr_decided_by := v_uid; NEW.hr_decided_at := now();
      -- HR's decision is final: stages still waiting are skipped.
      IF NEW.manager_status = 'Pending' THEN NEW.manager_status := 'Skipped'; END IF;
      IF NEW.hod_status = 'Pending' THEN NEW.hod_status := 'Skipped'; END IF;
      IF NEW.management_status = 'Pending' THEN NEW.management_status := 'Skipped'; END IF;

    ELSIF v_want_mgmt IS DISTINCT FROM OLD.management_status THEN
      IF v_role <> 'management' THEN
        RAISE EXCEPTION 'Only Management can decide the Management stage';
      END IF;
      IF v_stage IS DISTINCT FROM 'management' THEN
        RAISE EXCEPTION 'Manager/HOD/HR approval is required before Management can act';
      END IF;
      IF v_want_mgmt NOT IN ('Approved', 'Rejected') THEN RAISE EXCEPTION 'Invalid decision'; END IF;
      NEW.management_status := v_want_mgmt; NEW.management_decided_by := v_uid; NEW.management_decided_at := now();
    END IF;
  END IF;

  IF NEW.manager_status = 'Rejected' THEN
    NEW.status := 'Rejected'; NEW.approved_by := NEW.manager_decided_by;
  ELSIF NEW.hod_status = 'Rejected' THEN
    NEW.status := 'Rejected'; NEW.approved_by := NEW.hod_decided_by;
  ELSIF NEW.hr_status = 'Rejected' THEN
    NEW.status := 'Rejected'; NEW.approved_by := NEW.hr_decided_by;
  ELSIF NEW.management_status = 'Rejected' THEN
    NEW.status := 'Rejected'; NEW.approved_by := NEW.management_decided_by;
  ELSIF leave_current_stage(NEW.manager_status, NEW.hod_status, NEW.hr_status, NEW.management_status) IS NULL THEN
    NEW.status := 'Approved';
    NEW.approved_by := COALESCE(NEW.management_decided_by, NEW.hr_decided_by, NEW.hod_decided_by, NEW.manager_decided_by);
  ELSE
    NEW.status := 'Pending';
  END IF;

  NEW.current_stage := CASE WHEN NEW.status = 'Pending'
    THEN leave_current_stage(NEW.manager_status, NEW.hod_status, NEW.hr_status, NEW.management_status) END;
  NEW.required_approver_role := CASE WHEN NEW.current_stage = 'hr' THEN 'admin'
    ELSE COALESCE(NEW.current_stage, NEW.required_approver_role) END;

  RETURN NEW;
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_leave_one_request_per_day()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_moved     boolean;
  v_approving boolean;
  v_other     record;
  v_day       date;
BEGIN
  IF NEW.status IN ('Rejected', 'Cancelled')
     OR NOT COALESCE((SELECT one_request_per_leave_day FROM tenants WHERE id = NEW.tenant_id), false) THEN
    RETURN NEW;
  END IF;

  v_moved := TG_OP = 'INSERT'
     OR NEW.start_date IS DISTINCT FROM OLD.start_date
     OR NEW.end_date IS DISTINCT FROM OLD.end_date
     OR NEW.half_day IS DISTINCT FROM OLD.half_day;
  v_approving := TG_OP = 'UPDATE' AND NEW.status = 'Approved' AND OLD.status IS DISTINCT FROM 'Approved';
  IF NOT v_moved AND NOT v_approving THEN
    RETURN NEW;
  END IF;

  -- New or moved request: clashes with any open or approved one.
  -- Approval only: clashes with an approved one (of a duplicate pending pair
  -- one can still be approved).
  SELECT lr.leave_type, lr.status, lr.start_date, lr.end_date INTO v_other
    FROM leave_requests lr
   WHERE lr.profile_id = NEW.profile_id
     AND lr.id <> NEW.id
     AND (CASE WHEN v_moved THEN lr.status NOT IN ('Rejected', 'Cancelled') ELSE lr.status = 'Approved' END)
     AND lr.start_date <= NEW.end_date AND lr.end_date >= NEW.start_date
     AND NOT (lr.half_day IS NOT NULL AND NEW.half_day IS NOT NULL AND lr.half_day <> NEW.half_day)
   ORDER BY lr.start_date
   LIMIT 1;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  v_day := GREATEST(v_other.start_date, NEW.start_date);
  IF v_other.status = 'Approved' AND v_approving THEN
    RAISE EXCEPTION '% already has an approved % leave on %. This request is a duplicate -- reject it instead.',
      (SELECT trim(first_name || ' ' || COALESCE(last_name, '')) FROM profiles WHERE id = NEW.profile_id),
      v_other.leave_type, to_char(v_day, 'DD Mon YYYY')
      USING ERRCODE = 'check_violation';
  END IF;
  RAISE EXCEPTION 'A leave request (%, %) is already there for %. You can send only one leave for a day.',
    v_other.leave_type, v_other.status, to_char(v_day, 'DD Mon YYYY')
    USING ERRCODE = 'check_violation';
END;
$function$;

CREATE OR REPLACE FUNCTION public.trg_leave_half_day()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_other record;
BEGIN
  IF TG_OP = 'UPDATE'
     AND NEW.half_day IS NOT DISTINCT FROM OLD.half_day
     AND NEW.start_date IS NOT DISTINCT FROM OLD.start_date
     AND NEW.end_date IS NOT DISTINCT FROM OLD.end_date THEN
    -- The times are only ever set here.
    NEW.half_day_from := OLD.half_day_from;
    NEW.half_day_to := OLD.half_day_to;
    RETURN NEW;
  END IF;

  IF NEW.half_day IS NULL THEN
    NEW.half_day_from := NULL;
    NEW.half_day_to := NULL;
    IF TG_OP = 'INSERT' THEN
      SELECT lr.start_date, lr.half_day INTO v_other
        FROM leave_requests lr
       WHERE lr.profile_id = NEW.profile_id AND lr.status NOT IN ('Rejected', 'Cancelled')
         AND lr.half_day IS NOT NULL
         AND lr.start_date BETWEEN NEW.start_date AND NEW.end_date
       LIMIT 1;
      IF FOUND THEN
        RAISE EXCEPTION 'You already have a half-day leave (%) on %.',
          leave_half_day_label(v_other.half_day, NULL, NULL), to_char(v_other.start_date, 'DD Mon YYYY');
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.half_day NOT IN ('first_half', 'second_half') THEN
    RAISE EXCEPTION 'Half day must be the first half or the second half.';
  END IF;
  IF NEW.end_date IS DISTINCT FROM NEW.start_date THEN
    RAISE EXCEPTION 'A half-day leave is for one date only.';
  END IF;

  SELECT lr.half_day INTO v_other
    FROM leave_requests lr
   WHERE lr.profile_id = NEW.profile_id AND lr.id <> NEW.id AND lr.status NOT IN ('Rejected', 'Cancelled')
     AND NEW.start_date BETWEEN lr.start_date AND lr.end_date
     AND (lr.half_day IS NULL OR lr.half_day = NEW.half_day)
   LIMIT 1;
  IF FOUND THEN
    IF v_other.half_day IS NULL THEN
      RAISE EXCEPTION 'You already have a leave request for %.', to_char(NEW.start_date, 'DD Mon YYYY');
    END IF;
    RAISE EXCEPTION 'You already asked for the % of %.',
      leave_half_day_label(NEW.half_day, NULL, NULL), to_char(NEW.start_date, 'DD Mon YYYY');
  END IF;

  SELECT w.o_from, w.o_to INTO NEW.half_day_from, NEW.half_day_to
    FROM leave_half_day_window(NEW.profile_id, NEW.half_day) w;
  RETURN NEW;
END;
$function$;
