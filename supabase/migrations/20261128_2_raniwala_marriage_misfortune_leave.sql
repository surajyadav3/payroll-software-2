-- =============================================================
-- Raniwala Jewellers: two special paid leave types next to Earned Leave
-- and Unpaid Leave.
--
--   Own Marriage Leave : up to 2 days per request
--   Misfortune Leave   : 1 day per request
--
--   - Fully paid (is_paid) and no balance (is_unlimited): never blocked by,
--     and never taken from, Earned Leave. Payroll counts a day of a paid
--     type as paid, so nothing changes there.
--   - The approval ledger still posts the days against the type itself
--     (as for Unpaid Leave) -- a running count, not a balance.
--   - Employees apply from the website / app (same Manager -> HOD -> HR route
--     as Earned Leave). HR can also file one for an employee, approved at
--     once: hr_apply_leave_for_employee().
--   - HR's "Edit" on an approved leave (hr_change_approved_leave) can switch an
--     Earned Leave to one of these: the Earned Leave deduction is given back.
--
-- The two inactive types already on file ("Marriage Leave", "Misfortune
-- (Bereavement) Leave") have no requests and no ledger lines; they are
-- renamed and switched on, so there is one row per type.
-- =============================================================

DO $$
DECLARE
  v_tenant uuid;
BEGIN
  SELECT id INTO v_tenant FROM tenants WHERE company_name ILIKE '%Raniwala%';
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Raniwala Jewellers tenant not found -- aborting, nothing changed';
  END IF;

  UPDATE leave_types SET name = 'Own Marriage Leave'
   WHERE tenant_id = v_tenant AND name = 'Marriage Leave'
     AND NOT EXISTS (SELECT 1 FROM leave_types WHERE tenant_id = v_tenant AND name = 'Own Marriage Leave');
  UPDATE leave_types SET name = 'Misfortune Leave'
   WHERE tenant_id = v_tenant AND name = 'Misfortune (Bereavement) Leave'
     AND NOT EXISTS (SELECT 1 FROM leave_types WHERE tenant_id = v_tenant AND name = 'Misfortune Leave');

  INSERT INTO leave_types (tenant_id, name, is_paid, carry_forward, max_carry_forward_days, accrual_frequency, accrual_days, annual_quota, encashable, max_continuous_days, is_active, is_unlimited)
  VALUES (v_tenant, 'Own Marriage Leave', true, false, 0, 'none', 0, 0, false, 2, true, true),
         (v_tenant, 'Misfortune Leave',   true, false, 0, 'none', 0, 0, false, 1, true, true)
  ON CONFLICT (tenant_id, name) DO UPDATE SET
    is_paid = true, carry_forward = false, max_carry_forward_days = 0,
    accrual_frequency = 'none', accrual_days = 0, annual_quota = 0,
    encashable = false, max_continuous_days = EXCLUDED.max_continuous_days,
    is_active = true, is_unlimited = true;
END $$;


-- -------------------------------------------------------------
-- 1. Day limit per request (Raniwala: any type with max_continuous_days).
-- -------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_leave_max_days()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_max numeric;
BEGIN
  IF NEW.status IN ('Rejected', 'Cancelled') OR NEW.half_day IS NOT NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND (NEW.start_date, NEW.end_date, NEW.leave_type) IS NOT DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.leave_type) THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tenants WHERE id = NEW.tenant_id AND company_name ILIKE '%Raniwala%') THEN
    RETURN NEW;
  END IF;
  SELECT max_continuous_days INTO v_max FROM leave_types
   WHERE tenant_id = NEW.tenant_id AND name = NEW.leave_type;
  IF v_max IS NOT NULL AND (NEW.end_date - NEW.start_date) + 1 > v_max THEN
    RAISE EXCEPTION '% is for at most % day%. Pick % or fewer.',
      NEW.leave_type, trim_scale(v_max), CASE WHEN v_max = 1 THEN '' ELSE 's' END, trim_scale(v_max)
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$function$;

DROP TRIGGER IF EXISTS trg_leave_max_days ON public.leave_requests;
CREATE TRIGGER trg_leave_max_days
  BEFORE INSERT OR UPDATE OF start_date, end_date, half_day, leave_type, status ON public.leave_requests
  FOR EACH ROW EXECUTE FUNCTION trg_leave_max_days();


-- -------------------------------------------------------------
-- 2. HR may file a leave for an employee through hr_apply_leave_for_employee
--    (it sets app.hr_apply_leave for its own insert only). Everything else
--    is as before.
-- -------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.trg_enforce_leave_request_tier()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tier text;
BEGIN
  IF COALESCE(current_setting('app.hr_apply_leave', true), 'off') = 'on' THEN
    RETURN NEW;
  END IF;

  IF NEW.profile_id <> auth.uid() THEN
    RAISE EXCEPTION 'Cannot submit a leave request on behalf of another employee.';
  END IF;

  v_tier := evaluate_request_tier(NEW.tenant_id, NEW.profile_id);
  NEW.status := CASE WHEN v_tier = 'self' THEN 'Approved' ELSE 'Pending' END;
  NEW.required_approver_role := v_tier;
  NEW.approval_level := CASE WHEN v_tier = 'self' THEN 'self' ELSE NULL END;
  NEW.approved_by := CASE WHEN v_tier = 'self' THEN NEW.profile_id ELSE NULL END;
  RETURN NEW;
END;
$function$;


CREATE OR REPLACE FUNCTION public.hr_apply_leave_for_employee(
  p_employee uuid, p_leave_type text, p_start_date date, p_end_date date,
  p_half_day text DEFAULT NULL, p_reason text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_uid    uuid := auth.uid();
  v_role   text := my_role();
  v_emp    profiles%ROWTYPE;
  v_type   leave_types%ROWTYPE;
  v_end    date := COALESCE(p_end_date, p_start_date);
  v_half   text := NULLIF(p_half_day, '');
  v_reason text := NULLIF(trim(COALESCE(p_reason, '')), '');
  v_id     uuid;
  v_label  text;
BEGIN
  IF v_uid IS NULL OR v_role NOT IN ('admin', 'superadmin') THEN
    RAISE EXCEPTION 'Only HR can apply a leave for an employee.';
  END IF;
  IF v_reason IS NULL THEN
    RAISE EXCEPTION 'Please write the reason. The employee sees it.';
  END IF;
  IF p_start_date IS NULL THEN
    RAISE EXCEPTION 'Pick the date.';
  END IF;
  IF v_end < p_start_date THEN
    RAISE EXCEPTION 'The end date is before the start date.';
  END IF;
  IF v_half IS NOT NULL AND v_half NOT IN ('first_half', 'second_half') THEN
    RAISE EXCEPTION 'Half day must be the first half or the second half.';
  END IF;
  IF v_half IS NOT NULL THEN
    v_end := p_start_date;
  END IF;

  SELECT * INTO v_emp FROM profiles WHERE id = p_employee;
  IF NOT FOUND OR (v_role <> 'superadmin' AND v_emp.tenant_id IS DISTINCT FROM my_tenant_id()) THEN
    RAISE EXCEPTION 'Employee not found.';
  END IF;
  IF p_employee = v_uid THEN
    RAISE EXCEPTION 'Apply your own leave from My Leaves.';
  END IF;

  -- Only the special paid types with no balance (Own Marriage / Misfortune).
  SELECT * INTO v_type FROM leave_types WHERE tenant_id = v_emp.tenant_id AND name = trim(p_leave_type);
  IF NOT FOUND OR NOT v_type.is_active OR NOT v_type.is_paid OR NOT v_type.is_unlimited THEN
    RAISE EXCEPTION 'HR can apply only Own Marriage Leave or Misfortune Leave here.';
  END IF;

  PERFORM set_config('app.hr_apply_leave', 'on', true);
  INSERT INTO leave_requests (
    tenant_id, profile_id, leave_type, start_date, end_date, half_day, reason, status,
    approved_by, approval_level, required_approver_role, duration_days,
    manager_id, hod_id, manager_status, hod_status, management_status,
    hr_status, hr_decided_by, hr_decided_at, requires_hr_approval, current_stage, submitted_by)
  VALUES (
    v_emp.tenant_id, p_employee, v_type.name, p_start_date, v_end, v_half, v_reason, 'Approved',
    v_uid, 'admin', 'admin', (v_end - p_start_date) + 1,
    v_emp.manager_id, v_emp.hod_id, 'Not Required', 'Not Required', 'Not Required',
    'Approved', v_uid, now(), true, NULL, v_uid)
  RETURNING id INTO v_id;
  PERFORM set_config('app.hr_apply_leave', 'off', true);

  v_label := leave_request_label(v_type.name, p_start_date, v_end, v_half);
  INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
  VALUES (v_emp.tenant_id, p_employee, v_uid, 'leave_request_approved', 'Leave added by HR',
          format('HR added an approved %s for you. It is fully paid and your Earned Leave balance is not used. Reason: %s',
                 v_label, v_reason),
          'leave_requests', v_id);

  RETURN jsonb_build_object('id', v_id, 'label', v_label);
END;
$function$;

REVOKE ALL ON FUNCTION public.hr_apply_leave_for_employee(uuid, text, date, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_apply_leave_for_employee(uuid, text, date, date, text, text) TO authenticated;


-- -------------------------------------------------------------
-- 3. Sandwich rule: an off day between a special paid leave and another
--    leave is paid by the special leave -- it never falls through to the
--    Earned Leave of the other side. Only the marked line changed.
-- -------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.apply_leave_sandwich(p_leave_request_id uuid)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_req     leave_requests%ROWTYPE;
  v_other   leave_requests%ROWTYPE;
  v_cand    leave_requests%ROWTYPE;
  v_enabled boolean;
  v_from    date;
  v_exempt  date[];
  v_dir     int;
  v_day     date;
  v_kind    text;
  v_offs    date[];
  v_off     date;
  v_i       int;
  v_type    uuid;
  v_paid    boolean;
  v_unlim   boolean;
  v_balance numeric;
  v_charged text;
  v_ok      boolean;
BEGIN
  SELECT * INTO v_req FROM leave_requests WHERE id = p_leave_request_id;
  IF NOT FOUND OR v_req.status IS DISTINCT FROM 'Approved' OR v_req.half_day IS NOT NULL THEN RETURN; END IF;

  SELECT sandwich_rule_enabled, sandwich_rule_from, sandwich_exempt_dates INTO v_enabled, v_from, v_exempt
    FROM tenants WHERE id = v_req.tenant_id;
  IF NOT COALESCE(v_enabled, false) THEN RETURN; END IF;

  FOREACH v_dir IN ARRAY ARRAY[-1, 1] LOOP
    v_day := CASE WHEN v_dir < 0 THEN v_req.start_date - 1 ELSE v_req.end_date + 1 END;
    v_offs := '{}';
    v_kind := NULL;
    FOR v_i IN 1..7 LOOP
      v_kind := employee_off_day_kind(v_req.profile_id, v_day);
      EXIT WHEN v_kind IS NULL;
      IF v_kind IN ('weekly_off', 'holiday') THEN v_offs := v_offs || v_day; END IF;
      v_day := v_day + v_dir;
    END LOOP;
    CONTINUE WHEN v_kind IS NOT NULL OR cardinality(v_offs) = 0;

    SELECT * INTO v_other FROM leave_requests
     WHERE profile_id = v_req.profile_id AND id <> v_req.id AND status = 'Approved'
       AND half_day IS NULL AND v_day BETWEEN start_date AND end_date
     ORDER BY created_at LIMIT 1;
    CONTINUE WHEN NOT FOUND;

    FOREACH v_off IN ARRAY v_offs LOOP
      CONTINUE WHEN v_from IS NOT NULL AND v_off < v_from;
      CONTINUE WHEN v_off = ANY (COALESCE(v_exempt, '{}'));
      CONTINUE WHEN EXISTS (SELECT 1 FROM leave_sandwich_days WHERE profile_id = v_req.profile_id AND date = v_off);
      CONTINUE WHEN EXISTS (
        SELECT 1 FROM attendance
         WHERE profile_id = v_req.profile_id AND date = v_off
           AND (COALESCE(total_hours, 0) > 0 OR status NOT IN ('Absent', 'Leave')));

      v_charged := NULL;
      FOREACH v_cand IN ARRAY ARRAY[v_req, v_other] LOOP
        IF v_cand.leave_type = 'Comp Off' THEN
          UPDATE profiles SET comp_off_balance = comp_off_balance - 1
           WHERE id = v_req.profile_id AND COALESCE(comp_off_balance, 0) >= 1;
          v_ok := FOUND;
        ELSE
          SELECT id, is_paid, is_unlimited INTO v_type, v_paid, v_unlim FROM leave_types
           WHERE tenant_id = v_req.tenant_id AND name = v_cand.leave_type LIMIT 1;
          v_ok := false;
          IF v_type IS NOT NULL AND v_paid IS NOT FALSE AND v_unlim THEN
            -- 20261128_2: Own Marriage / Misfortune Leave -- paid, no balance.
            v_ok := true;
          ELSIF v_type IS NOT NULL AND v_paid IS NOT FALSE THEN
            SELECT COALESCE(sum(days), 0) INTO v_balance FROM leave_ledger
             WHERE profile_id = v_req.profile_id AND leave_type_id = v_type;
            IF v_balance >= 1 THEN
              INSERT INTO leave_ledger (tenant_id, profile_id, leave_type_id, entry_type, days, effective_date, leave_request_id, note, created_by)
              VALUES (v_req.tenant_id, v_req.profile_id, v_type, 'Deduction', -1, v_off, v_cand.id,
                      'Sandwich rule: ' || replace(COALESCE(employee_off_day_kind(v_req.profile_id, v_off), 'weekly_off'), '_', ' ')
                        || ' ' || to_char(v_off, 'DD Mon YYYY') || ' between two leave days', auth.uid());
              v_ok := true;
            END IF;
          END IF;
        END IF;
        IF v_ok THEN
          v_charged := v_cand.leave_type;
          EXIT;
        END IF;
      END LOOP;

      INSERT INTO attendance (tenant_id, profile_id, date, status, total_hours, location)
      VALUES (v_req.tenant_id, v_req.profile_id, v_off, 'Leave', 0, 'Office')
      ON CONFLICT (profile_id, date) DO UPDATE SET status = 'Leave', total_hours = 0;

      INSERT INTO leave_sandwich_days (profile_id, date, tenant_id, leave_request_id, other_request_id, charged_leave_type, paid)
      VALUES (v_req.profile_id, v_off, v_req.tenant_id, v_req.id, v_other.id, v_charged, v_charged IS NOT NULL);
    END LOOP;
  END LOOP;
END;
$function$;


-- -------------------------------------------------------------
-- 4. Balance snapshot (HR change notices): types with no balance are left
--    out, so a change to Own Marriage Leave reads "2 Earned Leave days given
--    back", not also "2 Own Marriage Leave days taken (balance now -2)".
-- -------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.leave_balance_snapshot(p_profile_id uuid)
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
  SELECT COALESCE((
           SELECT jsonb_object_agg(t.name, s.bal)
             FROM (SELECT leave_type_id, sum(days) AS bal FROM leave_ledger
                    WHERE profile_id = p_profile_id GROUP BY leave_type_id) s
             JOIN leave_types t ON t.id = s.leave_type_id
            WHERE t.name <> 'Comp Off' AND NOT COALESCE(t.is_unlimited, false)), '{}'::jsonb)
         || jsonb_build_object('Comp Off', (SELECT COALESCE(comp_off_balance, 0) FROM profiles WHERE id = p_profile_id));
$function$;
