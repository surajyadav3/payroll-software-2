-- =============================================================
-- CrewCore app: My Team / Company tab empty for HR, managers and HODs
-- (27 Nov 2026).
--
-- The app's teamService.fetchMyTeam reads profile_directory with
-- weekly_holiday (per-employee weekly off, used for the "Off" status).
-- The view never exposed that column, so PostgREST answered 400 for the
-- whole request: the team list came back empty and the tab showed
-- "Some team data failed to load." on every open.
--
-- Fix server-side so installed builds work without a store update:
-- append weekly_holiday to the view (appending keeps CREATE OR REPLACE
-- legal and leaves existing columns, filters and grants unchanged; it is
-- still SELECT-only per 20261126_7). No row of any table is touched.
-- =============================================================

CREATE OR REPLACE VIEW profile_directory AS
  SELECT id, tenant_id, first_name, middle_name, last_name, employee_id, role, status,
         department, designation, division, manager_id, outlet_id, outlet_location, hod_id,
         weekly_holiday
  FROM profiles p
  WHERE tenant_id = (SELECT my_tenant_id()) OR (SELECT my_role()) = 'superadmin';

REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.profile_directory FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.profile_directory TO authenticated;

NOTIFY pgrst, 'reload schema';
