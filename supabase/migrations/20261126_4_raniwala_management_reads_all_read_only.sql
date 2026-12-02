-- =============================================================
-- Raniwala: Management reviews every HR record, read-only (26 Nov 2026).
--
-- User: "in management show all official records from the hr portal in
-- requests and all ... they just reviewing how things working, and show
-- financial summary as well, months net pays, in what sector what paid,
-- in what department, all complete details".
--
--   1. my_is_raniwala_management(): the caller is a Raniwala Management
--      login (Abhiyant / Abhishek Raniwala, 20261126_3).
--   2. They read the whole company, not just their team: profiles,
--      attendance (and so punches), leave ledger, every request type
--      (pending ones too) and payroll (payslips, advances, OT payments).
--   3. Read-only: a restrictive policy blocks every insert / update /
--      delete by them on those tables, except on their own rows. HR keeps
--      the final call (20261126_3).
--   4. Punch approvals: they see the whole list (like HR) but never get a
--      punch to approve; a punch whose manager / HOD is Management goes
--      to HR, same as leaves and other requests.
-- =============================================================


-- ── 1. Helper ─────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.my_is_raniwala_management()
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT EXISTS (
    SELECT 1 FROM profiles p JOIN tenants t ON t.id = p.tenant_id
    WHERE p.id = auth.uid() AND p.role = 'management' AND t.company_name ILIKE '%Raniwala%'
  );
$function$;


-- ── 2. Read the whole company ─────────────────────────────────────────────
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'profiles', 'attendance', 'leave_ledger', 'leave_requests', 'regularize_requests',
    'wfh_requests', 'special_requests', 'expense_claims', 'travel_requests',
    'profile_verification_requests', 'payslips', 'advances', 'ot_payments'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS "%s: raniwala management reads tenant" ON %I', t, t);
    EXECUTE format(
      'CREATE POLICY "%s: raniwala management reads tenant" ON %I FOR SELECT TO authenticated '
      'USING ((SELECT my_is_raniwala_management()) AND tenant_id = (SELECT my_tenant_id()))', t, t);
  END LOOP;
END $$;

-- Child rows follow their parent (which the policies above already open).
DROP POLICY IF EXISTS "expense_claim_items: raniwala management reads tenant" ON expense_claim_items;
CREATE POLICY "expense_claim_items: raniwala management reads tenant" ON expense_claim_items
  FOR SELECT TO authenticated
  USING ((SELECT my_is_raniwala_management()) AND EXISTS (
    SELECT 1 FROM expense_claims c WHERE c.id = expense_claim_items.claim_id AND c.tenant_id = (SELECT my_tenant_id())));

DROP POLICY IF EXISTS "travel_legs: raniwala management reads tenant" ON travel_legs;
CREATE POLICY "travel_legs: raniwala management reads tenant" ON travel_legs
  FOR SELECT TO authenticated
  USING ((SELECT my_is_raniwala_management()) AND EXISTS (
    SELECT 1 FROM travel_requests r WHERE r.id = travel_legs.travel_request_id AND r.tenant_id = (SELECT my_tenant_id())));

-- Pending requests were hidden from everyone but their approver; Management
-- now sees them all (they still cannot decide them, section 3).
ALTER POLICY "leaves: raniwala pending only to its approvers" ON leave_requests
  USING ((NOT (((SELECT my_role()) = ANY (ARRAY['manager'::text, 'hod'::text])) AND (SELECT my_is_raniwala())))
    OR (status IS DISTINCT FROM 'Pending'::text)
    OR (profile_id = (SELECT auth.uid()))
    OR ((manager_id = (SELECT auth.uid())) AND (manager_status IS DISTINCT FROM 'Not Required'::text))
    OR ((hod_id = (SELECT auth.uid())) AND (hod_status IS DISTINCT FROM 'Not Required'::text)));

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['regularize_requests', 'wfh_requests', 'special_requests', 'expense_claims', 'travel_requests'] LOOP
    EXECUTE format(
      'ALTER POLICY "%s: raniwala pending only to approver" ON %I USING ('
      '(NOT (((SELECT my_role()) = ANY (ARRAY[''manager''::text, ''hod''::text])) AND (SELECT my_is_raniwala()))) '
      'OR (status IS DISTINCT FROM ''Pending''::text) '
      'OR (profile_id = (SELECT auth.uid())) '
      'OR (profile_id = ANY ((SELECT my_approvee_ids())::uuid[])))', t, t);
  END LOOP;
END $$;


-- ── 3. Read-only ──────────────────────────────────────────────────────────
-- Tables with a profile_id: Management may still change its own rows.
DO $$
DECLARE
  t   text;
  cmd text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'attendance', 'leave_ledger', 'leave_requests', 'regularize_requests', 'wfh_requests',
    'special_requests', 'expense_claims', 'travel_requests', 'profile_verification_requests',
    'payslips', 'advances', 'ot_payments'
  ] LOOP
    FOREACH cmd IN ARRAY ARRAY['UPDATE', 'DELETE'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS "%s: raniwala management read only (%s)" ON %I', t, lower(cmd), t);
      EXECUTE format(
        'CREATE POLICY "%s: raniwala management read only (%s)" ON %I AS RESTRICTIVE FOR %s TO authenticated '
        'USING (NOT (SELECT my_is_raniwala_management()) OR profile_id = (SELECT auth.uid()))',
        t, lower(cmd), t, cmd);
    END LOOP;
    EXECUTE format('DROP POLICY IF EXISTS "%s: raniwala management read only (insert)" ON %I', t, t);
    EXECUTE format(
      'CREATE POLICY "%s: raniwala management read only (insert)" ON %I AS RESTRICTIVE FOR INSERT TO authenticated '
      'WITH CHECK (NOT (SELECT my_is_raniwala_management()) OR profile_id = (SELECT auth.uid()))', t, t);
  END LOOP;
END $$;

-- Their own profile only (first-login password change, photo, ...).
DROP POLICY IF EXISTS "profiles: raniwala management read only (update)" ON profiles;
CREATE POLICY "profiles: raniwala management read only (update)" ON profiles AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (NOT (SELECT my_is_raniwala_management()) OR id = (SELECT auth.uid()));
DROP POLICY IF EXISTS "profiles: raniwala management read only (delete)" ON profiles;
CREATE POLICY "profiles: raniwala management read only (delete)" ON profiles AS RESTRICTIVE FOR DELETE TO authenticated
  USING (NOT (SELECT my_is_raniwala_management()));

-- No profile_id on these: Management never writes them.
DO $$
DECLARE
  t   text;
  cmd text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payrolls', 'punches', 'expense_claim_items', 'travel_legs'] LOOP
    FOREACH cmd IN ARRAY ARRAY['UPDATE', 'DELETE'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS "%s: raniwala management read only (%s)" ON %I', t, lower(cmd), t);
      EXECUTE format(
        'CREATE POLICY "%s: raniwala management read only (%s)" ON %I AS RESTRICTIVE FOR %s TO authenticated '
        'USING (NOT (SELECT my_is_raniwala_management()))', t, lower(cmd), t, cmd);
    END LOOP;
  END LOOP;
END $$;

-- The HOD "updates team" grants no longer include Management.
ALTER POLICY "regularize_requests: hod updates team" ON regularize_requests
  USING (((SELECT my_role()) = 'hod') AND (tenant_id = (SELECT my_tenant_id())) AND (profile_id = ANY ((SELECT my_team_ids())::uuid[])));
ALTER POLICY "special_requests: hod updates team" ON special_requests
  USING (((SELECT my_role()) = 'hod') AND (tenant_id = (SELECT my_tenant_id())) AND (profile_id = ANY ((SELECT my_team_ids())::uuid[])));
ALTER POLICY "wfh_requests: hod updates team" ON wfh_requests
  USING (((SELECT my_role()) = 'hod') AND (tenant_id = (SELECT my_tenant_id())) AND (profile_id = ANY ((SELECT my_team_ids())::uuid[])));


-- ── 4. Punch approvals ────────────────────────────────────────────────────
-- Approver = manager, else HOD, skipping a Management user (HR decides).
CREATE OR REPLACE FUNCTION public.trg_punch_mark_pending_approval()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_profile uuid;
BEGIN
  IF NEW.source IS DISTINCT FROM 'app'
     OR auth.uid() IS NULL
     OR current_setting('app.regularize_apply', true) = 'on' THEN
    RETURN NEW;
  END IF;

  SELECT profile_id INTO v_profile FROM attendance WHERE id = NEW.attendance_id;
  IF v_profile IS DISTINCT FROM auth.uid() OR NOT profile_app_punch_needs_approval(v_profile) THEN
    RETURN NEW;
  END IF;

  NEW.approval_status := 'pending';
  -- 20261126_4: a Management manager / HOD is skipped; with nobody left, HR approves.
  NEW.approver_id := (
    SELECT COALESCE(CASE WHEN m.role IS DISTINCT FROM 'management' THEN m.id END,
                    CASE WHEN h.role IS DISTINCT FROM 'management' THEN h.id END)
    FROM profiles e
    LEFT JOIN profiles m ON m.id = e.manager_id
    LEFT JOIN profiles h ON h.id = e.hod_id
    WHERE e.id = v_profile);
  NEW.reviewed_by := NULL;
  NEW.reviewed_at := NULL;
  RETURN NEW;
END;
$function$;

-- Management sees every punch in the list, like HR (review_punches still
-- lets only the approver or HR decide).
CREATE OR REPLACE FUNCTION public.list_punch_approvals(p_status text DEFAULT 'pending'::text, p_since date DEFAULT NULL::date)
RETURNS TABLE(punch_id uuid, attendance_id uuid, profile_id uuid, employee_name text, employee_code text, department text, outlet_name text, date date, punch_time text, punch_type text, approval_status text, approver_name text, reviewed_by_name text, reviewed_at timestamp with time zone, created_at timestamp with time zone, lat double precision, lng double precision, out_of_geofence boolean)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_uid    uuid := auth.uid();
  v_role   text;
  v_tenant uuid;
  v_all    boolean;
BEGIN
  SELECT pr.role, pr.tenant_id INTO v_role, v_tenant FROM profiles pr WHERE pr.id = v_uid;
  IF v_role IS NULL THEN
    RETURN;
  END IF;
  v_all := v_role IN ('admin', 'superadmin') OR my_is_raniwala_management();

  RETURN QUERY
  SELECT pu.id, a.id, a.profile_id,
         trim(concat_ws(' ', e.first_name, e.last_name)),
         COALESCE(e.employee_id, e.essl_employee_code),
         e.department, o.name,
         a.date, pu.punch_time::text, pu.punch_type::text, pu.approval_status,
         trim(concat_ws(' ', ap.first_name, ap.last_name)),
         trim(concat_ws(' ', rv.first_name, rv.last_name)),
         pu.reviewed_at, pu.created_at,
         (CASE WHEN pu.punch_type = 'in' THEN a.punch_in_lat ELSE a.punch_out_lat END)::double precision,
         (CASE WHEN pu.punch_type = 'in' THEN a.punch_in_lng ELSE a.punch_out_lng END)::double precision,
         a.out_of_geofence
  FROM punches pu
  JOIN attendance a ON a.id = pu.attendance_id
  JOIN profiles e ON e.id = a.profile_id
  LEFT JOIN outlets o ON o.id = e.outlet_id
  LEFT JOIN profiles ap ON ap.id = pu.approver_id
  LEFT JOIN profiles rv ON rv.id = pu.reviewed_by
  WHERE a.tenant_id = v_tenant
    AND (pu.reviewed_at IS NOT NULL OR pu.approval_status <> 'approved')
    AND (p_status = 'all' OR pu.approval_status = p_status)
    AND (pu.approval_status = 'pending' OR a.date >= COALESCE(p_since, current_date - 30))
    AND a.profile_id <> v_uid
    AND (
      v_all
      OR (pu.approval_status = 'pending' AND v_uid = pu.approver_id)
      OR (pu.approval_status <> 'pending' AND v_uid IN (pu.approver_id, pu.reviewed_by, e.manager_id, e.hod_id))
    )
  ORDER BY a.date DESC, pu.punch_time DESC;
END;
$function$;
