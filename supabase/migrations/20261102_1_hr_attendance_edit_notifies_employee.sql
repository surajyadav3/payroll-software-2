-- =============================================================
-- Every HR attendance edit on the website reaches the employee's app (2 Nov 2026).
--
-- User: "any changes done from website make sure that will change on
-- the app also for that particular employee".
--
-- The Employee Calendar's Edit Attendance (hr_edit_attendance_day,
-- 20261031_2) already sends the employee an 'attendance_marked_by_hr'
-- notice. The app pushes it, the realtime feed reloads the Attendance
-- and Home screens, and a tap opens Attendance. Two other website
-- screens change a day silently, so the employee's app kept showing the
-- old status until they reopened it:
--   * Attendance Log -> edit a day   (saveManualAttendance)
--   * Regularize Attendance (bulk)   (regularizeAttendance)
-- Both end by inserting attendance_audit_log rows straight from the
-- browser, i.e. as the 'authenticated' role.
--
-- This trigger sends the same 'attendance_marked_by_hr' notice for those
-- rows: one notice per employee per insert statement (a bulk save of
-- many days is one notice, not one per day).
--
-- Not affected:
--   * rows the employee writes about their own day (changed_by = profile_id);
--   * DB functions (hr_edit_attendance_day, apply_approved_regularize_request)
--     are SECURITY DEFINER owned by postgres, so current_user there is
--     'postgres'. They already notify, so there are no duplicates;
--   * SQL fixes run directly (postgres / service role) do not notify.
-- =============================================================

CREATE OR REPLACE FUNCTION public.trg_audit_notify_employee_of_hr_edit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
  SELECT g.tenant_id, g.profile_id, g.changed_by, 'attendance_marked_by_hr',
         CASE WHEN g.n = 1 THEN 'Attendance updated for ' || to_char(g.d_from, 'DD Mon')
              ELSE format('Attendance updated for %s days', g.n) END,
         CASE WHEN g.n = 1
              THEN format('HR marked your attendance on %s as %s.', to_char(g.d_from, 'DD Mon'), g.statuses)
              ELSE format('HR marked your attendance from %s to %s (%s days) as %s.',
                          to_char(g.d_from, 'DD Mon'), to_char(g.d_to, 'DD Mon'), g.n, g.statuses)
         END || CASE WHEN g.reason <> '' THEN ' Reason: ' || g.reason ELSE '' END,
         'attendance',
         CASE WHEN g.n = 1 THEN g.attendance_id END
  FROM (
    SELECT r.tenant_id, r.profile_id,
           (array_agg(r.changed_by))[1]                           AS changed_by,
           count(DISTINCT r.date)::int                            AS n,
           min(r.date)                                            AS d_from,
           max(r.date)                                            AS d_to,
           string_agg(DISTINCT COALESCE(r.new_status, 'updated'), ' / ') AS statuses,
           COALESCE(btrim((array_agg(r.reason))[1]), '')          AS reason,
           (array_agg(r.attendance_id))[1]                        AS attendance_id
    FROM new_rows r
    WHERE r.profile_id IS NOT NULL
      AND r.changed_by IS NOT NULL
      AND r.changed_by IS DISTINCT FROM r.profile_id
      AND EXISTS (SELECT 1 FROM profiles p WHERE p.id = r.changed_by)
    GROUP BY r.tenant_id, r.profile_id
  ) g;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.trg_audit_notify_employee_of_hr_edit() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS zz_notify_employee_of_hr_edit ON public.attendance_audit_log;
CREATE TRIGGER zz_notify_employee_of_hr_edit
  AFTER INSERT ON public.attendance_audit_log
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT
  WHEN (current_user = 'authenticated')
  EXECUTE FUNCTION public.trg_audit_notify_employee_of_hr_edit();
