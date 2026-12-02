-- =============================================================
-- Attendance change history (30 Nov 2026).
--
-- HR asked: every change a person makes to an employee's attendance day
-- (regularisation approved, HR edit on the Employee Calendar, grace given,
-- punch approved / rejected, leave approved / changed, etc.) is kept with
-- WHO made it, WHEN, WHY, and the day as it was BEFORE and AFTER. HR and HR
-- Support see it from the History button on the Employee Calendar, to
-- answer employees' questions. Employees never see it.
--
-- How it works:
--   * attendance_change_history: one row per (transaction, employee, day).
--   * a0_attendance_history_capture (BEFORE row trigger on attendance and
--     punches): on the first touch of a day in a transaction, saves the day
--     as it was ("before") with auth.uid() as the person and the action
--     that caused it (read from the request's top-level query: the RPC name,
--     or the table a PostgREST write went to).
--   * zz_attendance_history_finalize (deferred constraint trigger, fires at
--     COMMIT): saves the day as it ended up ("after") and the reason; drops
--     the row when nothing visible changed (e.g. a no-op rescore).
--   Only people are logged: the device feed, cron jobs and edge functions
--   run without auth.uid() and are skipped (the WHEN clause keeps even the
--   trigger call off those paths). An employee's own clock in / out (app or
--   kiosk) is the original data, not a change, and is skipped too.
--   Logging never blocks an attendance write: every error is swallowed.
--
--   attendance_audit_log stays as it is (hr_edit / grace code reads it as
--   the "hand-edited day" marker), so the history is its own table.
--
-- Backfill: November 2026 onward from what was already recorded before this
-- migration — attendance_audit_log (HR edits + regularisations: status and
-- hours before/after, who, reason), punch approvals (punches.reviewed_by)
-- and HR grace marks (early_late_grace_hr). Those rows are legacy = true
-- (no full before/after punch detail).
-- =============================================================

CREATE TABLE IF NOT EXISTS public.attendance_change_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenants(id)  ON DELETE CASCADE,
  profile_id  uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  date        date NOT NULL,
  -- No FK: a login without a profile row must never block an attendance write.
  changed_by  uuid,
  changed_at  timestamptz NOT NULL DEFAULT now(),
  txid        bigint,
  -- 'rpc:<function>', 'table:<table>', 'other', or 'legacy:<kind>'
  source      text NOT NULL DEFAULT 'other',
  reason      text,
  before      jsonb,
  after       jsonb,
  finalized   boolean NOT NULL DEFAULT false,
  legacy      boolean NOT NULL DEFAULT false
);

CREATE UNIQUE INDEX IF NOT EXISTS attendance_change_history_tx_day
  ON public.attendance_change_history (txid, profile_id, date);
CREATE INDEX IF NOT EXISTS attendance_change_history_tenant_date
  ON public.attendance_change_history (tenant_id, date);
CREATE INDEX IF NOT EXISTS attendance_change_history_profile_date
  ON public.attendance_change_history (profile_id, date);

ALTER TABLE public.attendance_change_history ENABLE ROW LEVEL SECURITY;

-- Read: HR + HR Support of the company (role admin) and the platform
-- superadmin. No write policies: only the SECURITY DEFINER triggers write.
DROP POLICY IF EXISTS "attendance_change_history: hr read" ON public.attendance_change_history;
CREATE POLICY "attendance_change_history: hr read" ON public.attendance_change_history
  FOR SELECT
  USING (
    ((select my_role()) = 'superadmin')
    OR (tenant_id = (select my_tenant_id()) AND (select my_role()) = 'admin')
  );

REVOKE ALL ON public.attendance_change_history FROM anon;
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.attendance_change_history FROM authenticated;
GRANT SELECT ON public.attendance_change_history TO authenticated;


-- The day as the Employee Calendar shows it. NULL = no attendance row.
CREATE OR REPLACE FUNCTION public.attendance_day_snapshot(p_profile_id uuid, p_date date)
RETURNS jsonb
LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT jsonb_build_object(
    'status', a.status,
    'hours', a.total_hours,
    'graced', COALESCE(a.early_late_graced, false),
    'counted', COALESCE(a.early_late_flag, false),
    'kind', a.early_late_kind,
    'half_leave_work', COALESCE(a.half_leave_work, false),
    'punches', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
               't', p.punch_time, 'type', p.punch_type,
               'ok', COALESCE(p.approval_status, 'pending'),
               'src', p.source, 'nd', COALESCE(p.next_day, false))
             ORDER BY COALESCE(p.next_day, false), p.punch_time, p.punch_type)
        FROM punches p WHERE p.attendance_id = a.id
    ), '[]'::jsonb)
  )
  FROM attendance a
  WHERE a.profile_id = p_profile_id AND a.date = p_date;
$$;

-- What the person did: the RPC they called, or the table a PostgREST write
-- went to (e.g. approving a regularisation = UPDATE regularize_requests).
CREATE OR REPLACE FUNCTION public.attendance_change_source()
RETURNS text
LANGUAGE plpgsql STABLE
SET search_path = public
AS $$
DECLARE
  q text := COALESCE(current_query(), '');
  m text[];
BEGIN
  m := regexp_match(q, '(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+"?public"?\."?([A-Za-z0-9_]+)"?', 'i');
  IF m IS NOT NULL THEN
    RETURN 'table:' || lower(m[1]);
  END IF;
  m := regexp_match(q, '"?public"?\."?([A-Za-z0-9_]+)"?\s*\(', 'i');
  IF m IS NOT NULL THEN
    RETURN 'rpc:' || lower(m[1]);
  END IF;
  RETURN 'other';
END;
$$;

-- Why: the reason written in this same transaction (now() = transaction
-- start, the default of each of these columns), else the request's reason.
CREATE OR REPLACE FUNCTION public.attendance_change_reason(p_profile_id uuid, p_date date, p_source text)
RETURNS text
LANGUAGE sql STABLE
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT NULLIF(btrim(l.reason), '') FROM attendance_audit_log l
      WHERE l.profile_id = p_profile_id AND l.date = p_date AND l.created_at = now()
      ORDER BY l.id DESC LIMIT 1),
    (SELECT NULLIF(btrim(g.reason), '') FROM early_late_grace_hr g
      WHERE g.profile_id = p_profile_id AND g.date = p_date AND g.set_at = now()
      LIMIT 1),
    (SELECT NULLIF(btrim(c.note), '') FROM leave_request_hr_changes c
      WHERE c.profile_id = p_profile_id AND c.changed_at = now()
      ORDER BY c.id DESC LIMIT 1),
    CASE WHEN p_source ILIKE '%regulari%' THEN
      (SELECT NULLIF(btrim(r.reason), '') FROM regularize_requests r
        WHERE r.profile_id = p_profile_id AND r.date = p_date
        ORDER BY r.reviewed_at DESC NULLS LAST, r.created_at DESC LIMIT 1)
    END,
    CASE WHEN p_source ILIKE '%leave%' THEN
      (SELECT NULLIF(btrim(lr.leave_type || COALESCE(': ' || NULLIF(btrim(lr.reason), ''), '')), '')
         FROM leave_requests lr
        WHERE lr.profile_id = p_profile_id AND p_date BETWEEN lr.start_date AND lr.end_date
        ORDER BY lr.updated_at DESC NULLS LAST LIMIT 1)
    END
  );
$$;

REVOKE EXECUTE ON FUNCTION public.attendance_day_snapshot(uuid, date) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.attendance_change_source() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.attendance_change_reason(uuid, date, text) FROM PUBLIC, anon, authenticated;


-- BEFORE: keep the day as it was, once per transaction.
CREATE OR REPLACE FUNCTION public.trg_attendance_history_capture()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid     uuid := auth.uid();
  v_profile uuid;
  v_date    date;
  v_tenant  uuid;
  v_src     text;
BEGIN
  IF v_uid IS NOT NULL THEN
    BEGIN
      IF TG_TABLE_NAME = 'attendance' THEN
        IF TG_OP = 'DELETE' THEN
          v_profile := OLD.profile_id; v_date := OLD.date; v_tenant := OLD.tenant_id;
        ELSE
          v_profile := NEW.profile_id; v_date := NEW.date; v_tenant := NEW.tenant_id;
        END IF;
      ELSE
        SELECT a.profile_id, a.date, a.tenant_id INTO v_profile, v_date, v_tenant
          FROM attendance a
         WHERE a.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.attendance_id ELSE NEW.attendance_id END;
      END IF;

      IF v_profile IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM attendance_change_history h
         WHERE h.txid = txid_current() AND h.profile_id = v_profile AND h.date = v_date
      ) THEN
        v_src := attendance_change_source();
        -- The employee's own clock in / out is the original data, not a change.
        IF v_src <> 'rpc:kiosk_record_punch'
           AND NOT (v_uid = v_profile AND v_src IN ('table:attendance', 'table:punches', 'other')) THEN
          INSERT INTO attendance_change_history (tenant_id, profile_id, date, changed_by, txid, source, before)
          VALUES (v_tenant, v_profile, v_date, v_uid, txid_current(), v_src,
                  attendance_day_snapshot(v_profile, v_date))
          ON CONFLICT (txid, profile_id, date) DO NOTHING;
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      NULL; -- history must never block an attendance write
    END;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

-- AT COMMIT: keep the day as it ended up, and the reason.
CREATE OR REPLACE FUNCTION public.trg_attendance_history_finalize()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_profile uuid;
  v_date    date;
  v_h       RECORD;
  v_after   jsonb;
BEGIN
  IF TG_TABLE_NAME = 'attendance' THEN
    IF TG_OP = 'DELETE' THEN
      v_profile := OLD.profile_id; v_date := OLD.date;
    ELSE
      v_profile := NEW.profile_id; v_date := NEW.date;
    END IF;
  ELSE
    SELECT a.profile_id, a.date INTO v_profile, v_date
      FROM attendance a
     WHERE a.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.attendance_id ELSE NEW.attendance_id END;
    IF v_profile IS NULL THEN
      RETURN NULL; -- the day itself was deleted; its own event handles it
    END IF;
  END IF;

  SELECT h.id, h.before, h.source INTO v_h
    FROM attendance_change_history h
   WHERE h.txid = txid_current() AND h.profile_id = v_profile AND h.date = v_date
     AND NOT h.finalized;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_after := attendance_day_snapshot(v_profile, v_date);
  IF v_after IS NOT DISTINCT FROM v_h.before THEN
    DELETE FROM attendance_change_history WHERE id = v_h.id;
  ELSE
    UPDATE attendance_change_history
       SET after = v_after, finalized = true,
           reason = COALESCE(reason, attendance_change_reason(v_profile, v_date, v_h.source))
     WHERE id = v_h.id;
  END IF;
  RETURN NULL;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL; -- history must never block an attendance write
END;
$$;

REVOKE EXECUTE ON FUNCTION public.trg_attendance_history_capture() FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.trg_attendance_history_finalize() FROM PUBLIC, anon, authenticated;

-- "a0_" sorts first among the BEFORE triggers, so the day is read before any
-- other trigger touches it.
DROP TRIGGER IF EXISTS a0_attendance_history_capture ON public.attendance;
CREATE TRIGGER a0_attendance_history_capture
  BEFORE INSERT OR UPDATE OR DELETE ON public.attendance
  FOR EACH ROW WHEN (auth.uid() IS NOT NULL)
  EXECUTE FUNCTION public.trg_attendance_history_capture();

DROP TRIGGER IF EXISTS a0_attendance_history_capture ON public.punches;
CREATE TRIGGER a0_attendance_history_capture
  BEFORE INSERT OR UPDATE OR DELETE ON public.punches
  FOR EACH ROW WHEN (auth.uid() IS NOT NULL)
  EXECUTE FUNCTION public.trg_attendance_history_capture();

DROP TRIGGER IF EXISTS zz_attendance_history_finalize ON public.attendance;
CREATE CONSTRAINT TRIGGER zz_attendance_history_finalize
  AFTER INSERT OR UPDATE OR DELETE ON public.attendance
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (auth.uid() IS NOT NULL)
  EXECUTE FUNCTION public.trg_attendance_history_finalize();

DROP TRIGGER IF EXISTS zz_attendance_history_finalize ON public.punches;
CREATE CONSTRAINT TRIGGER zz_attendance_history_finalize
  AFTER INSERT OR UPDATE OR DELETE ON public.punches
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (auth.uid() IS NOT NULL)
  EXECUTE FUNCTION public.trg_attendance_history_finalize();


-- Read for the Employee Calendar's History button: HR / HR Support only.
CREATE OR REPLACE FUNCTION public.get_attendance_change_history(
  p_tenant_id uuid, p_from date, p_to date, p_profile_id uuid DEFAULT NULL)
RETURNS TABLE (
  id uuid, profile_id uuid, employee_name text, employee_code text, date date,
  changed_at timestamptz, changed_by uuid, changed_by_name text, changed_by_role text,
  changed_by_hr_support boolean, changed_by_code text,
  source text, reason text, before jsonb, after jsonb, legacy boolean)
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM profiles me WHERE me.id = auth.uid()
      AND (me.role = 'superadmin' OR (me.tenant_id = p_tenant_id AND me.role = 'admin'))
  ) THEN
    RAISE EXCEPTION 'Only HR can see attendance change history';
  END IF;
  IF p_from IS NULL OR p_to IS NULL OR p_to < p_from OR p_to - p_from > 62 THEN
    RAISE EXCEPTION 'Pick a range of up to two months';
  END IF;

  RETURN QUERY
  SELECT h.id, h.profile_id,
         btrim(COALESCE(e.first_name, '') || ' ' || COALESCE(e.last_name, '')),
         e.employee_id::text, h.date, h.changed_at, h.changed_by,
         NULLIF(btrim(COALESCE(a.first_name, '') || ' ' || COALESCE(a.last_name, '')), ''),
         a.role::text, COALESCE(a.hr_support, false), a.employee_id::text,
         h.source, h.reason, h.before, h.after, h.legacy
    FROM attendance_change_history h
    JOIN profiles e ON e.id = h.profile_id
    LEFT JOIN profiles a ON a.id = h.changed_by
   WHERE h.tenant_id = p_tenant_id
     AND h.date BETWEEN p_from AND p_to
     AND (p_profile_id IS NULL OR h.profile_id = p_profile_id)
     AND (h.finalized OR h.legacy)
   ORDER BY h.date, h.changed_at, h.id;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.get_attendance_change_history(uuid, date, date, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_attendance_change_history(uuid, date, date, uuid) TO authenticated;


-- =============================================================
-- Backfill: November 2026 onward, from records made before this migration.
-- Re-runnable: legacy rows are rebuilt; anything after the first live
-- history row is left to the triggers.
-- =============================================================
DELETE FROM public.attendance_change_history WHERE legacy;

-- 1. HR edits and regularisations (attendance_audit_log).
INSERT INTO public.attendance_change_history
  (tenant_id, profile_id, date, changed_by, changed_at, source, reason, before, after, finalized, legacy)
SELECT l.tenant_id, l.profile_id, l.date, l.changed_by, l.created_at,
       CASE WHEN r.id IS NOT NULL THEN 'legacy:regularize'
            WHEN cb.role IN ('admin', 'superadmin') THEN 'legacy:hr_edit'
            ELSE 'legacy:edit' END,
       NULLIF(btrim(l.reason), ''),
       CASE WHEN l.old_status IS NULL AND l.old_hours IS NULL THEN NULL
            ELSE jsonb_build_object('status', l.old_status, 'hours', l.old_hours) END,
       jsonb_build_object('status', l.new_status, 'hours', l.new_hours)
         || CASE WHEN r.id IS NOT NULL THEN jsonb_build_object('punches', jsonb_build_array(
                   jsonb_build_object('t', to_char(r.clock_in_time, 'HH24:MI'), 'type', 'in', 'ok', 'approved'),
                   jsonb_build_object('t', to_char(r.clock_out_time, 'HH24:MI'), 'type', 'out', 'ok', 'approved')))
                 ELSE '{}'::jsonb END,
       true, true
  FROM public.attendance_audit_log l
  LEFT JOIN public.profiles cb ON cb.id = l.changed_by
  LEFT JOIN LATERAL (
    SELECT rr.id, rr.clock_in_time, rr.clock_out_time
      FROM public.regularize_requests rr
     WHERE rr.profile_id = l.profile_id AND rr.date = l.date AND rr.status = 'Approved'
       AND rr.reason IS NOT DISTINCT FROM l.reason
       AND rr.clock_in_time IS NOT NULL AND rr.clock_out_time IS NOT NULL
     ORDER BY abs(EXTRACT(EPOCH FROM (COALESCE(rr.reviewed_at, rr.created_at) - l.created_at)))
     LIMIT 1
  ) r ON true
 WHERE l.date >= DATE '2026-11-01'
   AND l.created_at < COALESCE((SELECT min(x.changed_at) FROM public.attendance_change_history x WHERE NOT x.legacy), now());

-- 2. Punch approvals / rejections (one row per review action).
INSERT INTO public.attendance_change_history
  (tenant_id, profile_id, date, changed_by, changed_at, source, reason, before, after, finalized, legacy)
SELECT a.tenant_id, a.profile_id, a.date, p.reviewed_by, p.reviewed_at, 'legacy:punch_review', NULL,
       jsonb_build_object('punches', jsonb_agg(jsonb_build_object(
         't', p.punch_time, 'type', p.punch_type, 'ok', 'pending', 'nd', COALESCE(p.next_day, false))
         ORDER BY COALESCE(p.next_day, false), p.punch_time)),
       jsonb_build_object('punches', jsonb_agg(jsonb_build_object(
         't', p.punch_time, 'type', p.punch_type, 'ok', p.approval_status, 'nd', COALESCE(p.next_day, false))
         ORDER BY COALESCE(p.next_day, false), p.punch_time)),
       true, true
  FROM public.punches p
  JOIN public.attendance a ON a.id = p.attendance_id
 WHERE p.reviewed_by IS NOT NULL AND p.reviewed_at IS NOT NULL
   AND a.date >= DATE '2026-11-01'
   AND p.reviewed_at < COALESCE((SELECT min(x.changed_at) FROM public.attendance_change_history x WHERE NOT x.legacy), now())
 GROUP BY a.tenant_id, a.profile_id, a.date, p.reviewed_by, p.reviewed_at;

-- 3. HR grace marks not already covered by an HR edit row.
INSERT INTO public.attendance_change_history
  (tenant_id, profile_id, date, changed_by, changed_at, source, reason, before, after, finalized, legacy)
SELECT g.tenant_id, g.profile_id, g.date, g.set_by, g.set_at, 'legacy:grace', NULLIF(btrim(g.reason), ''),
       jsonb_build_object('graced', g.action <> 'granted'),
       jsonb_build_object('graced', g.action = 'granted', 'kind', g.kind),
       true, true
  FROM public.early_late_grace_hr g
 WHERE g.date >= DATE '2026-11-01'
   AND g.set_at < COALESCE((SELECT min(x.changed_at) FROM public.attendance_change_history x WHERE NOT x.legacy), now())
   AND NOT EXISTS (
     SELECT 1 FROM public.attendance_audit_log l
      WHERE l.profile_id = g.profile_id AND l.date = g.date AND l.created_at = g.set_at
   );
