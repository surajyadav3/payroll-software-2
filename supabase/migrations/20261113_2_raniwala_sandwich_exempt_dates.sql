-- =============================================================
-- Sunday 8 Nov 2026 is not counted in the sandwich rule (13 Nov 2026).
--
-- User: "for Raniwala 8th Sunday will not be counted as sandwich."
-- (Diwali Sunday.) That day is a paid off day whatever is on either side
-- of it: not leave between two leaves, not absent between two absences.
--
-- 1. tenants.sandwich_exempt_dates date[]: dates HR took out of the rule.
--    Raniwala = {2026-11-08}. The web (lib/paidDays, attendance register)
--    and the app (lib/paidDays.ts) read it for the absent side of the rule
--    (Absent - Sunday - Absent).
--
-- 2. apply_leave_sandwich (20261103_1): an exempt date is stepped over but
--    never charged as leave. Body otherwise unchanged.
--
-- 3. What the rule already did to 8 Nov is undone (7 employees: 249, 310,
--    320, 363, 365, 417, 447 -- each has approved leave on both sides):
--      * the 8 Nov leave_sandwich_days row and its 'Leave' attendance mark
--        are removed, so the day is a paid weekly off again;
--      * the Earned Leave / Comp Off day charged for 8 Nov goes to the
--        employee's first later sandwich day in the same run that had no
--        balance to pay it (it was Loss of Pay) -- 249 (10 Nov), 447
--        (9 Nov); with no such day it goes back to the balance and the
--        employee gets a notice -- 320, 417.
--    The other sandwiched days of those runs (holidays 9 - 11 Nov) stay.
--
-- The "no present day in the month" rule is separate and unchanged: with
-- no present day at all in November, 8 Nov is unpaid like every other off
-- day.
-- =============================================================

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS sandwich_exempt_dates date[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN public.tenants.sandwich_exempt_dates IS
  'Weekly offs / holidays HR took out of the sandwich rule: always a paid off day (20261113_2). Read by apply_leave_sandwich and the web / app paid-days code.';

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
    -- A run of off days is a weekly off plus a holiday or two at most; stop
    -- after a week so a misconfigured calendar can't loop.
    FOR v_i IN 1..7 LOOP
      v_kind := employee_off_day_kind(v_req.profile_id, v_day);
      EXIT WHEN v_kind IS NULL;
      -- 3 Nov 2026: holidays are sandwiched too (until then weekly offs only).
      IF v_kind IN ('weekly_off', 'holiday') THEN v_offs := v_offs || v_day; END IF;
      v_day := v_day + v_dir;
    END LOOP;
    CONTINUE WHEN v_kind IS NOT NULL OR cardinality(v_offs) = 0;

    -- v_day is the first working day past the run.
    SELECT * INTO v_other FROM leave_requests
     WHERE profile_id = v_req.profile_id AND id <> v_req.id AND status = 'Approved'
       AND half_day IS NULL AND v_day BETWEEN start_date AND end_date
     ORDER BY created_at LIMIT 1;
    CONTINUE WHEN NOT FOUND;

    FOREACH v_off IN ARRAY v_offs LOOP
      CONTINUE WHEN v_from IS NOT NULL AND v_off < v_from;
      -- A date HR took out of the rule (20261113_2): stays a paid off day.
      CONTINUE WHEN v_off = ANY (COALESCE(v_exempt, '{}'));
      CONTINUE WHEN EXISTS (SELECT 1 FROM leave_sandwich_days WHERE profile_id = v_req.profile_id AND date = v_off);
      -- Came in on the off day: it was worked, not part of the leave.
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
          SELECT id, is_paid INTO v_type, v_paid FROM leave_types
           WHERE tenant_id = v_req.tenant_id AND name = v_cand.leave_type LIMIT 1;
          v_ok := false;
          IF v_type IS NOT NULL AND v_paid IS NOT FALSE THEN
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

REVOKE ALL ON FUNCTION public.apply_leave_sandwich(uuid) FROM PUBLIC, anon, authenticated;

-- ── Raniwala: 8 Nov 2026 out of the rule, and undone where already applied ──
DO $$
DECLARE
  v_tenant  uuid;
  v_day     constant date := '2026-11-08';
  v_hr      constant uuid := 'e2a0476b-c353-485f-9964-6ceba8b726e7';
  r         RECORD;
  v_next    RECORD;
  v_ledger  uuid;
  v_type    text;
  v_balance numeric;
  v_rows    int := 0;
  v_moved   int := 0;
  v_back    int := 0;
BEGIN
  SELECT id INTO v_tenant FROM tenants WHERE company_name ILIKE '%Raniwala%';
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Raniwala tenant not found -- aborting, nothing changed';
  END IF;

  UPDATE tenants
     SET sandwich_exempt_dates = (SELECT array_agg(DISTINCT d ORDER BY d) FROM unnest(sandwich_exempt_dates || v_day) d)
   WHERE id = v_tenant;

  PERFORM set_config('app.leave_hr_change', 'on', true);

  FOR r IN SELECT * FROM leave_sandwich_days WHERE tenant_id = v_tenant AND date = v_day LOOP
    v_rows := v_rows + 1;

    IF r.paid THEN
      -- The first later day of the same run that no balance could pay.
      SELECT * INTO v_next FROM leave_sandwich_days s
       WHERE s.profile_id = r.profile_id AND s.date > v_day AND s.date <= v_day + 7
         AND s.paid = false AND s.leave_request_id = r.leave_request_id
       ORDER BY s.date LIMIT 1;

      v_ledger := NULL;
      IF r.charged_leave_type IS DISTINCT FROM 'Comp Off' THEN
        SELECT l.id INTO v_ledger FROM leave_ledger l
         WHERE l.profile_id = r.profile_id AND l.entry_type = 'Deduction'
           AND l.effective_date = v_day AND l.note LIKE 'Sandwich rule%'
         ORDER BY l.created_at LIMIT 1;
      END IF;

      IF v_next.date IS NOT NULL THEN
        -- The day already charged pays that day instead.
        IF v_ledger IS NOT NULL THEN
          UPDATE leave_ledger
             SET effective_date = v_next.date,
                 note = 'Sandwich rule: ' || replace(COALESCE(employee_off_day_kind(r.profile_id, v_next.date), 'holiday'), '_', ' ')
                        || ' ' || to_char(v_next.date, 'DD Mon YYYY') || ' between two leave days'
           WHERE id = v_ledger;
        END IF;
        UPDATE leave_sandwich_days SET paid = true, charged_leave_type = r.charged_leave_type
         WHERE profile_id = r.profile_id AND date = v_next.date;
        v_moved := v_moved + 1;
      ELSE
        -- Back to the balance.
        IF r.charged_leave_type = 'Comp Off' THEN
          UPDATE profiles SET comp_off_balance = COALESCE(comp_off_balance, 0) + 1 WHERE id = r.profile_id
          RETURNING comp_off_balance INTO v_balance;
          v_type := 'comp off';
        ELSIF v_ledger IS NOT NULL THEN
          SELECT lt.name, (SELECT COALESCE(sum(days), 0) FROM leave_ledger x
                            WHERE x.profile_id = r.profile_id AND x.leave_type_id = l.leave_type_id) + 1
            INTO v_type, v_balance
            FROM leave_ledger l JOIN leave_types lt ON lt.id = l.leave_type_id WHERE l.id = v_ledger;
          DELETE FROM leave_ledger WHERE id = v_ledger;
        ELSE
          v_type := NULL;
        END IF;
        IF v_type IS NOT NULL THEN
          INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body)
          VALUES (v_tenant, r.profile_id, v_hr,
                  CASE WHEN r.charged_leave_type = 'Comp Off' THEN 'comp_off_updated' ELSE 'leave_balance_updated' END,
                  initcap(v_type) || ' added',
                  format('Sunday 8 Nov 2026 is not counted as leave. 1 %s day is back in your balance. Your %s balance is now %s.',
                         v_type, v_type, trim_scale(v_balance)));
          v_back := v_back + 1;
        END IF;
      END IF;
    END IF;

    DELETE FROM leave_sandwich_days WHERE profile_id = r.profile_id AND date = v_day;
    -- The 'Leave' mark the rule wrote: the day is a weekly off again.
    DELETE FROM attendance a
     WHERE a.profile_id = r.profile_id AND a.date = v_day AND a.status = 'Leave'
       AND COALESCE(a.total_hours, 0) = 0
       AND NOT EXISTS (SELECT 1 FROM punches pu WHERE pu.attendance_id = a.id);
  END LOOP;

  PERFORM set_config('app.leave_hr_change', 'off', true);
  RAISE NOTICE 'Raniwala 8 Nov out of the sandwich rule: % day(s) undone, % charge(s) moved to a later unpaid day, % given back', v_rows, v_moved, v_back;
END $$;

NOTIFY pgrst, 'reload schema';
