-- =============================================================
-- Only full HR changes rights and runs payroll (26 Nov 2026).
--
-- "Full HR" = role 'admin' WITHOUT hr_support, or the platform superadmin.
-- HR Support (admin + hr_support, 20261012_1) keeps adding employees
-- (employee / manager / HOD — enforced in create-employee-user), but:
--
--   1. Role changes on an existing profile: full HR only. Before this, any
--      admin incl. HR Support could change a role (the hr_support guard
--      only stopped it handing out full HR), so HR Support could make
--      someone Management. Service-role callers (edge functions, cron,
--      auth.uid() NULL) are unchanged.
--   2. Payroll RPCs: process_payroll_by_country / revert_payroll_atomic
--      accepted admin|manager|superadmin and release_ot_payments /
--      hold_ot_payments accepted any admin — so a manager, or HR Support
--      calling the RPC directly, could run or undo payroll even though
--      the website hides it. Now full HR only. Every payroll run so far
--      (Raniwala Sep + Oct, CrewCore Aug) was made by a full HR login.
--   3. Direct writes to payrolls / payslips / advances: full HR only
--      (restrictive policy; reads unchanged). Managers had write access
--      through "admin/manager can write". Raniwala managers were already
--      blocked; IndWell and SK Square have no payroll rows.
--   4. Deleting a profile: HR only (admin incl. HR Support, superadmin) —
--      the same people the website shows the Delete button to. Managers
--      could delete team members through the API. Deletes are archived by
--      20261126_9.
--
-- Bodies of the four payroll RPCs are patched in place (only the role
-- check text changes; the migration fails loudly if the text is not found).
-- No row of any table is touched.
-- =============================================================

CREATE OR REPLACE FUNCTION public.my_is_full_hr()
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE((
    SELECT p.role = 'superadmin' OR (p.role = 'admin' AND NOT COALESCE(p.hr_support, false))
    FROM profiles p WHERE p.id = auth.uid()
  ), false);
$$;
REVOKE EXECUTE ON FUNCTION public.my_is_full_hr() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_is_full_hr() TO authenticated, service_role;

-- 1. Role changes: full HR only.
CREATE OR REPLACE FUNCTION public.guard_profile_role_change()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  -- auth.uid() is NULL for service-role callers (edge functions, cron).
  IF NEW.role IS DISTINCT FROM OLD.role
     AND auth.uid() IS NOT NULL
     AND NOT my_is_full_hr() THEN
    RAISE EXCEPTION 'Only HR can change a user''s role';
  END IF;
  IF NEW.role = 'superadmin' AND OLD.role IS DISTINCT FROM 'superadmin'
     AND auth.uid() IS NOT NULL AND my_role() <> 'superadmin' THEN
    RAISE EXCEPTION 'Not authorized to assign the superadmin role';
  END IF;
  RETURN NEW;
END;
$$;

-- 2. Payroll RPCs: patch the role check only.
DO $$
DECLARE
  v_def text;
  v_new text;
  r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('public.process_payroll_by_country(uuid, integer, integer, text, jsonb)',
     'role\s+IN\s*\(\s*''admin'',\s*''manager'',\s*''superadmin''\s*\)',
     '(role = ''superadmin'' OR (role = ''admin'' AND NOT COALESCE(hr_support, false)))'),
    ('public.revert_payroll_atomic(uuid)',
     'role\s+IN\s*\(\s*''admin'',\s*''manager'',\s*''superadmin''\s*\)',
     '(role = ''superadmin'' OR (role = ''admin'' AND NOT COALESCE(hr_support, false)))'),
    ('public.release_ot_payments(integer, integer, integer, jsonb)',
     'IF\s+my_role\(\)\s+IS\s+DISTINCT\s+FROM\s+''admin''\s+OR\s+v_tenant\s+IS\s+NULL',
     'IF my_role() IS DISTINCT FROM ''admin'' OR my_is_hr_support() OR v_tenant IS NULL'),
    ('public.hold_ot_payments(integer, integer)',
     'IF\s+my_role\(\)\s+IS\s+DISTINCT\s+FROM\s+''admin''\s+OR\s+v_tenant\s+IS\s+NULL',
     'IF my_role() IS DISTINCT FROM ''admin'' OR my_is_hr_support() OR v_tenant IS NULL')
  ) AS t(fn, pat, repl) LOOP
    v_def := pg_get_functiondef(r.fn::regprocedure);
    v_new := regexp_replace(v_def, r.pat, r.repl);
    IF v_new = v_def THEN
      RAISE EXCEPTION 'Role check not found in %, refusing to continue', r.fn;
    END IF;
    EXECUTE v_new;
  END LOOP;
END $$;

-- 3. Direct payroll writes: full HR only (reads unchanged).
DO $$
DECLARE
  t text;
  c text;
BEGIN
  FOREACH t IN ARRAY ARRAY['payrolls', 'payslips', 'advances'] LOOP
    FOREACH c IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE'] LOOP
      EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || ': full hr writes (' || lower(c) || ')', t);
      IF c = 'INSERT' THEN
        EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR INSERT TO authenticated WITH CHECK ((SELECT my_is_full_hr()))',
                       t || ': full hr writes (' || lower(c) || ')', t);
      ELSIF c = 'UPDATE' THEN
        EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR UPDATE TO authenticated USING ((SELECT my_is_full_hr())) WITH CHECK ((SELECT my_is_full_hr()))',
                       t || ': full hr writes (' || lower(c) || ')', t);
      ELSE
        EXECUTE format('CREATE POLICY %I ON public.%I AS RESTRICTIVE FOR DELETE TO authenticated USING ((SELECT my_is_full_hr()))',
                       t || ': full hr writes (' || lower(c) || ')', t);
      END IF;
    END LOOP;
  END LOOP;
END $$;

-- 4. Deleting a profile: HR (incl. HR Support) or superadmin only.
DROP POLICY IF EXISTS "profiles: only hr deletes" ON public.profiles;
CREATE POLICY "profiles: only hr deletes" ON public.profiles
  AS RESTRICTIVE FOR DELETE TO authenticated
  USING ((SELECT my_role()) IN ('admin', 'superadmin'));
