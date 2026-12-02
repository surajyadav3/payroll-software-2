-- =============================================================
-- Security audit fixes, part 1 (26 Nov 2026).
--
-- 1. profile_directory is a SECURITY DEFINER view (owner postgres, which
--    bypasses RLS) and Postgres treats a simple view as auto-updatable.
--    authenticated had INSERT/UPDATE/DELETE on it, so any signed-in
--    employee could PATCH/DELETE any colleague's profiles row in their
--    tenant through /rest/v1/profile_directory, skipping every profiles
--    policy. Web and app only ever SELECT from it (42 call sites, all
--    embeds/reads), so only the write grants go. Reads are unchanged.
--
-- 2. Cron-only SECURITY DEFINER functions with no caller check were
--    executable by anon (the key shipped in every app build). None is
--    called by the website or the app; pg_cron runs them as postgres and
--    the two triggers that call evaluate_request_tier /
--    notify_via_edge_function are SECURITY DEFINER (owner postgres), so
--    they keep working. service_role keeps EXECUTE for scripts.
--
-- 3. New functions: the default privileges handed EXECUTE on every new
--    public function to anon. From now on a new function is callable by
--    authenticated + service_role only; a function meant for signed-out
--    callers (joining form, careers page, org-code lookup, a policy
--    helper used by an anon storage policy) needs an explicit
--    GRANT EXECUTE ... TO anon in its migration.
--
-- No row of any table is touched.
-- =============================================================

-- 1. profile_directory: read-only.
REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER
  ON public.profile_directory FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.profile_directory TO authenticated;

-- 2. Cron / trigger-only functions: no API access.
DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.process_payroll_atomic(uuid, integer, integer, jsonb)',
    'public.mark_attendance_from_punches(date)',
    'public.run_yearly_leave_carry_forward()',
    'public.send_birthday_notifications()',
    'public.notify_via_edge_function(jsonb)',
    'public.get_email_by_phone(text)',
    'public.evaluate_request_tier(uuid, uuid)'
  ] LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon, authenticated', f);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f);
  END LOOP;
END $$;

-- 3. Future functions created by postgres (migrations): not anon by default.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, anon;
