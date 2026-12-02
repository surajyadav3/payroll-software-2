-- =============================================================
-- Raniwala: Management accounts for ABHIYANT RANIWALA and ABHISHEK
-- RANIWALA, with HR keeping the final call on approvals (26 Nov 2026).
--
-- User: "for now keep it to hr for the final call, hr told them verbally
-- about it and then approve it. in future we can send them to them, but
-- make sure list employees under them as team ... reporting manager and
-- hod should be correctly represented under them".
--
--   1. A Management user is never an approver (for now):
--        - resolve_leave_approvers skips a manager / HOD whose role is
--          'management', so that stage goes to HR instead;
--        - raniwala_leave_route never adds a Management stage;
--        - raniwala_request_approver (regularize / WFH / special / expense /
--          travel) skips them too, so HR decides those.
--      Management still sees their whole team (my_team_ids, 20260926_12)
--      and the team's decided leaves; they just get no approval requests.
--      To hand approvals to them later, drop the role checks below.
--   2. Creates the two logins (role management, must change password on
--      first login; HR sees the temp password like any new employee).
--   3. Turns HR's sheet labels (manager_display_name / hod_display_name =
--      'ABHISHEK SIR' / 'ABHIYANT SIR', 20260926_9) into real manager_id /
--      hod_id links, and puts Abhiyant above Abhishek (20260926_13).
-- =============================================================


-- ── 1. Management is not an approver ──────────────────────────────────────
CREATE OR REPLACE FUNCTION public.resolve_leave_approvers(p_profile_id uuid, OUT o_manager uuid, OUT o_hod uuid)
RETURNS record
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
BEGIN
  SELECT m.id INTO o_manager
  FROM profiles e JOIN profiles m ON m.id = e.manager_id
  WHERE e.id = p_profile_id AND m.id <> p_profile_id AND COALESCE(m.status, 'Active') = 'Active'
    AND m.role IS DISTINCT FROM 'management';   -- 20261126_3: HR decides instead

  SELECT h.id INTO o_hod
  FROM profiles e JOIN profiles h ON h.id = e.hod_id
  WHERE e.id = p_profile_id AND h.id <> p_profile_id AND COALESCE(h.status, 'Active') = 'Active'
    AND h.role IS DISTINCT FROM 'management';   -- 20261126_3: HR decides instead

  -- Same person is manager and HOD: one approval, on the HOD stage.
  IF o_manager = o_hod THEN
    o_manager := NULL;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.raniwala_leave_route(p_profile_id uuid, p_tenant_id uuid, p_start date, p_end date, p_applied_on date, OUT o_manager uuid, OUT o_hod uuid, OUT o_duration integer, OUT o_manager_status text, OUT o_hod_status text, OUT o_hr_status text, OUT o_management_status text, OUT o_short_notice boolean)
RETURNS record
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
DECLARE
  v_hod_role text;
BEGIN
  o_duration := (p_end - p_start) + 1;
  SELECT r.o_manager, r.o_hod INTO o_manager, o_hod FROM resolve_leave_approvers(p_profile_id) r;
  SELECT role INTO v_hod_role FROM profiles WHERE id = o_hod;

  o_manager_status := CASE WHEN o_manager IS NULL THEN 'Not Required' ELSE 'Pending' END;
  -- 20261126_3: no Management stage for now; HR has the final call.
  o_management_status := 'Not Required';
  o_short_notice := false;

  -- Manager = HOD = HR: that one person's approval is the whole flow.
  IF o_manager IS NULL AND o_hod IS NOT NULL AND v_hod_role IN ('admin', 'superadmin') THEN
    o_hod_status := 'Pending';
    o_hr_status := 'Not Required';
    o_short_notice := o_duration >= 6 AND p_start - p_applied_on < 15;
    RETURN;
  END IF;

  IF o_duration <= 3 THEN
    o_hod_status := CASE WHEN o_manager IS NULL AND o_hod IS NOT NULL THEN 'Pending' ELSE 'Not Required' END;
    o_hr_status  := CASE WHEN o_manager IS NULL AND o_hod IS NULL THEN 'Pending' ELSE 'Not Required' END;
  ELSIF o_duration <= 5 THEN
    o_hod_status := CASE WHEN o_hod IS NULL THEN 'Not Required' ELSE 'Pending' END;
    o_hr_status  := CASE WHEN o_hod IS NULL THEN 'Pending' ELSE 'Not Required' END;
  ELSE
    o_hod_status := CASE WHEN o_hod IS NULL THEN 'Not Required' ELSE 'Pending' END;
    o_hr_status  := 'Pending';
    o_short_notice := p_start - p_applied_on < 15;
  END IF;
END;
$function$;

CREATE OR REPLACE FUNCTION public.raniwala_request_approver(p_profile_id uuid)
RETURNS uuid
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path TO 'public'
AS $function$
  SELECT COALESCE(m.id, h.id)
  FROM profiles e
  LEFT JOIN profiles m ON m.id = e.manager_id AND m.id <> e.id AND COALESCE(m.status, 'Active') = 'Active'
                      AND m.role IS DISTINCT FROM 'management'   -- 20261126_3
  LEFT JOIN profiles h ON h.id = e.hod_id     AND h.id <> e.id AND COALESCE(h.status, 'Active') = 'Active'
                      AND h.role IS DISTINCT FROM 'management'   -- 20261126_3
  WHERE e.id = p_profile_id;
$function$;


-- ── 2 + 3. Accounts and team links ────────────────────────────────────────
DO $$
DECLARE
  v_tenant   uuid := (SELECT id FROM tenants WHERE company_name ILIKE '%Raniwala%' LIMIT 1);
  v_acc      record;
  v_id       uuid;
  v_pw       text;
  v_abhishek uuid;
  v_abhiyant uuid;
BEGIN
  IF v_tenant IS NULL THEN RAISE EXCEPTION 'Raniwala tenant not found'; END IF;

  FOR v_acc IN
    SELECT * FROM (VALUES
      ('abhiyant@raniwalajewellers.com', 'ABHIYANT'),
      ('abhishek@raniwalajewellers.com', 'ABHISHEK')
    ) AS a(email, first_name)
  LOOP
    v_id := NULL;
    SELECT id INTO v_id FROM auth.users WHERE lower(email) = v_acc.email;
    IF v_id IS NULL THEN
      v_id := gen_random_uuid();
      v_pw := 'Pay@' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 6));

      INSERT INTO auth.users (
        id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
        raw_app_meta_data, raw_user_meta_data, created_at, updated_at,
        confirmation_token, recovery_token, email_change_token_new, email_change)
      VALUES (
        v_id, '00000000-0000-0000-0000-000000000000', 'authenticated', 'authenticated',
        v_acc.email, extensions.crypt(v_pw, extensions.gen_salt('bf')), now(),
        '{"provider":"email","providers":["email"]}'::jsonb,
        jsonb_build_object('first_name', v_acc.first_name, 'middle_name', '', 'last_name', 'RANIWALA'),
        now(), now(), '', '', '', '');

      INSERT INTO auth.identities (id, user_id, provider_id, provider, identity_data, created_at, updated_at)
      VALUES (gen_random_uuid(), v_id, v_id::text, 'email',
              jsonb_build_object('sub', v_id::text, 'email', v_acc.email,
                                 'email_verified', true, 'phone_verified', false),
              now(), now());
    END IF;

    -- handle_new_user() made a bare profile row; fill it in (same fields the
    -- create-employee-user edge function sets for HR's "Add employee").
    INSERT INTO profiles (id, email) VALUES (v_id, v_acc.email) ON CONFLICT (id) DO NOTHING;
    UPDATE profiles SET
      tenant_id = v_tenant,
      first_name = v_acc.first_name, middle_name = '', last_name = 'RANIWALA',
      email = v_acc.email,
      department = COALESCE(NULLIF(department, ''), 'MANAGEMENT'),
      designation = COALESCE(NULLIF(designation, ''), 'MANAGEMENT'),
      country = COALESCE(NULLIF(country, ''), 'India'),
      weekly_holiday = COALESCE(NULLIF(weekly_holiday, ''), 'Sunday'),
      role = 'management',
      status = 'Active',
      temp_password = COALESCE(v_pw, temp_password),
      must_change_password = CASE WHEN v_pw IS NOT NULL THEN true ELSE must_change_password END
    WHERE id = v_id;

    IF v_pw IS NOT NULL THEN
      INSERT INTO employee_current_passwords (profile_id, tenant_id, password, updated_at)
      VALUES (v_id, v_tenant, v_pw, now())
      ON CONFLICT (profile_id) DO UPDATE SET password = EXCLUDED.password, updated_at = now();
    END IF;
    v_pw := NULL;
  END LOOP;

  SELECT id INTO v_abhishek FROM profiles WHERE lower(email) = 'abhishek@raniwalajewellers.com';
  SELECT id INTO v_abhiyant FROM profiles WHERE lower(email) = 'abhiyant@raniwalajewellers.com';

  UPDATE profiles SET manager_id = v_abhishek, manager_display_name = NULL
  WHERE tenant_id = v_tenant AND manager_id IS NULL AND manager_display_name = 'ABHISHEK SIR';
  UPDATE profiles SET manager_id = v_abhiyant, manager_display_name = NULL
  WHERE tenant_id = v_tenant AND manager_id IS NULL AND manager_display_name = 'ABHIYANT SIR';

  UPDATE profiles SET hod_id = v_abhishek, hod_display_name = NULL
  WHERE tenant_id = v_tenant AND hod_id IS NULL AND hod_display_name = 'ABHISHEK SIR';
  UPDATE profiles SET hod_id = v_abhiyant, hod_display_name = NULL
  WHERE tenant_id = v_tenant AND hod_id IS NULL AND hod_display_name = 'ABHIYANT SIR';

  -- Abhiyant sits above Abhishek.
  UPDATE profiles SET manager_id = v_abhiyant WHERE id = v_abhishek AND manager_id IS NULL;
END $$;
