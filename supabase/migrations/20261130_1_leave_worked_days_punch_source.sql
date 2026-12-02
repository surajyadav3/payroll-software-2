-- "Came in on a leave day" card (Leave Management): show whether each punch
-- came from the mobile app or the biometric device. list_leave_worked_days
-- now also returns punch_list — [{time, type, source}] — next to the old
-- punches text, which stays for older web builds.

CREATE OR REPLACE FUNCTION public.list_leave_worked_days(p_status text DEFAULT 'pending')
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_tenant uuid;
  v_role   text;
BEGIN
  SELECT tenant_id, role INTO v_tenant, v_role FROM profiles WHERE id = auth.uid();
  IF v_role IS DISTINCT FROM 'admin' AND v_role IS DISTINCT FROM 'superadmin' THEN
    RAISE EXCEPTION 'Only HR can see this';
  END IF;

  RETURN COALESCE((
    SELECT jsonb_agg(row_to_json(x) ORDER BY x.status <> 'pending', x.date DESC, x.name)
    FROM (
      SELECT w.id, w.date, w.status, w.leave_type, w.refund_days, w.note, w.decided_at, w.created_at,
             w.profile_id, trim(concat_ws(' ', p.first_name, p.last_name)) AS name,
             p.employee_id, p.department, p.outlet_id,
             lr.start_date, lr.end_date, lr.reason, lr.half_day,
             a.status AS attendance_status, a.total_hours,
             (SELECT string_agg(left(pu.punch_time, 5) || ' ' || pu.punch_type, ', ' ORDER BY pu.punch_time)
                FROM punches pu WHERE pu.attendance_id = a.id AND pu.approval_status = 'approved') AS punches,
             (SELECT jsonb_agg(jsonb_build_object('time', left(pu.punch_time, 5), 'type', pu.punch_type, 'source', pu.source)
                               ORDER BY pu.punch_time)
                FROM punches pu WHERE pu.attendance_id = a.id AND pu.approval_status = 'approved') AS punch_list,
             trim(concat_ws(' ', d.first_name, d.last_name)) AS decided_by_name
        FROM leave_worked_days w
        JOIN profiles p ON p.id = w.profile_id
        JOIN leave_requests lr ON lr.id = w.leave_request_id
        LEFT JOIN attendance a ON a.profile_id = w.profile_id AND a.date = w.date
        LEFT JOIN profiles d ON d.id = w.decided_by
       WHERE w.tenant_id = v_tenant
         AND (p_status IS NULL OR p_status = 'all' OR w.status = p_status)
       ORDER BY w.date DESC
       LIMIT 500
    ) x
  ), '[]'::jsonb);
END;
$$;
REVOKE EXECUTE ON FUNCTION public.list_leave_worked_days(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_leave_worked_days(text) TO authenticated;
