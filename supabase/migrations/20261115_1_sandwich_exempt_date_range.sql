-- =============================================================
-- HR takes a date range out of the sandwich rule (15 Nov 2026).
--
-- User: "for raniwala along with Office employees, B2B sales team were also
-- having holidays from 8th to 11th Nov; remove the sandwich rule from these
-- days only, and give HR a date range in a month to remove the sandwich
-- rule for a few days when the company allows employees, for all
-- employees, synced across the apps."
--
-- 1. undo_sandwich_on_dates(tenant, dates, actor) -- internal: what the rule
--    already did on those dates is undone (same steps as 8 Nov, 20261113_2):
--      * the leave_sandwich_days row and its 'Leave' attendance mark go, so
--        the day is a paid off day again;
--      * a day a balance paid for: the charge moves to the first later
--        day of the same leave run that had no balance (Loss of Pay) and
--        is not exempt; with none, it goes back to the balance
--        (Earned Leave ledger row removed / comp off +1 with history) and
--        the employee gets one notice per leave type (app + push + web bell).
--
-- 2. hr_set_sandwich_exempt_dates(from, to, exempt) -- HR only (admin incl.
--    HR Support, superadmin), own tenant, one month at a time:
--      exempt = true : dates added to tenants.sandwich_exempt_dates + undo.
--      exempt = false: dates back in the rule; apply_leave_sandwich is run
--                      again for approved leaves around them (charges what
--                      the rule charges, as on approval).
--    tenants.sandwich_exempt_dates is what the web (lib/paidDays,
--    attendance register) and the app (lib/paidDays.ts) read for the
--    absent side of the rule; apply_leave_sandwich reads it for the leave
--    side (20261113_2). So one list drives web, app and DB.
--
-- 3. Raniwala data (one-off):
--      * B2B SALES gets the Office holidays 9 / 10 / 11 Nov 2026 (Diwali,
--        Govardhan Pooja, Bhai Dooj); 8 Nov is its Sunday weekly off.
--        None of the 11 B2B staff punched or had leave on 9 - 11 Nov, so
--        those 3 days turn from absent to paid holiday.
--      * 9, 10, 11 Nov join 8 Nov in sandwich_exempt_dates, and the 18
--        rows already applied on 9 - 11 Nov (6 Office employees) are
--        undone: 249 +2 EL, 320 +3 EL, 363 +1 EL, 447 +1 Comp Off back,
--        each with a notice; 310 / 365 had no balance (unpaid) -> now paid.
--
-- Additive: two new functions + data. Nothing existing is redefined.
-- =============================================================

CREATE OR REPLACE FUNCTION public.undo_sandwich_on_dates(p_tenant uuid, p_dates date[], p_actor uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_exempt  date[];
  v_emp     uuid;
  r         RECORD;
  v_next    RECORD;
  v_ledger  uuid;
  v_el      jsonb;        -- leave type name -> days given back (ledger types)
  v_co      int;          -- comp off days given back
  v_key     text;
  v_days    numeric;
  v_balance numeric;
  v_range   text;
  v_rows    int := 0;
  v_moved   int := 0;
  v_back    int := 0;
  v_emps    int := 0;
BEGIN
  IF p_dates IS NULL OR cardinality(p_dates) = 0 THEN
    RETURN jsonb_build_object('rows', 0, 'moved', 0, 'given_back', 0, 'employees', 0);
  END IF;

  SELECT COALESCE(sandwich_exempt_dates, '{}') INTO v_exempt FROM tenants WHERE id = p_tenant;
  v_range := CASE WHEN (SELECT min(d) FROM unnest(p_dates) d) = (SELECT max(d) FROM unnest(p_dates) d)
                  THEN to_char((SELECT min(d) FROM unnest(p_dates) d), 'DD Mon YYYY')
                  ELSE to_char((SELECT min(d) FROM unnest(p_dates) d), 'DD Mon') || ' - '
                       || to_char((SELECT max(d) FROM unnest(p_dates) d), 'DD Mon YYYY') END;

  FOR v_emp IN
    SELECT DISTINCT profile_id FROM leave_sandwich_days
     WHERE tenant_id = p_tenant AND date = ANY (p_dates) ORDER BY profile_id
  LOOP
    v_emps := v_emps + 1;
    v_el := '{}';
    v_co := 0;

    FOR r IN
      SELECT * FROM leave_sandwich_days
       WHERE profile_id = v_emp AND date = ANY (p_dates) ORDER BY date
    LOOP
      v_rows := v_rows + 1;

      IF r.paid THEN
        v_ledger := NULL;
        IF r.charged_leave_type IS DISTINCT FROM 'Comp Off' THEN
          SELECT l.id INTO v_ledger FROM leave_ledger l
           WHERE l.profile_id = v_emp AND l.entry_type = 'Deduction'
             AND l.effective_date = r.date AND l.note LIKE 'Sandwich rule%'
           ORDER BY l.created_at LIMIT 1;
        END IF;

        -- First later unpaid day of the same leave run that stays in the rule.
        SELECT * INTO v_next FROM leave_sandwich_days s
         WHERE s.profile_id = v_emp AND s.date > r.date AND s.date <= r.date + 7
           AND s.paid = false AND s.leave_request_id IS NOT DISTINCT FROM r.leave_request_id
           AND NOT (s.date = ANY (p_dates)) AND NOT (s.date = ANY (v_exempt))
         ORDER BY s.date LIMIT 1;

        IF FOUND THEN
          IF v_ledger IS NOT NULL THEN
            UPDATE leave_ledger
               SET effective_date = v_next.date,
                   note = 'Sandwich rule: ' || replace(COALESCE(employee_off_day_kind(v_emp, v_next.date), 'weekly_off'), '_', ' ')
                          || ' ' || to_char(v_next.date, 'DD Mon YYYY') || ' between two leave days'
             WHERE id = v_ledger;
          END IF;
          UPDATE leave_sandwich_days SET paid = true, charged_leave_type = r.charged_leave_type
           WHERE profile_id = v_emp AND date = v_next.date;
          v_moved := v_moved + 1;
        ELSIF r.charged_leave_type = 'Comp Off' THEN
          v_co := v_co + 1;
          v_back := v_back + 1;
        ELSIF v_ledger IS NOT NULL THEN
          SELECT lt.name INTO v_key FROM leave_ledger l JOIN leave_types lt ON lt.id = l.leave_type_id WHERE l.id = v_ledger;
          DELETE FROM leave_ledger WHERE id = v_ledger;
          v_el := jsonb_set(v_el, ARRAY[v_key], to_jsonb(COALESCE((v_el ->> v_key)::numeric, 0) + 1));
          v_back := v_back + 1;
        END IF;
      END IF;

      DELETE FROM leave_sandwich_days WHERE profile_id = v_emp AND date = r.date;
      -- The 'Leave' mark the rule wrote: the day is an off day again.
      DELETE FROM attendance a
       WHERE a.profile_id = v_emp AND a.date = r.date AND a.status = 'Leave'
         AND COALESCE(a.total_hours, 0) = 0
         AND NOT EXISTS (SELECT 1 FROM punches pu WHERE pu.attendance_id = a.id);
    END LOOP;

    -- Comp off back, with history, then one notice per leave type.
    IF v_co > 0 THEN
      UPDATE profiles SET comp_off_balance = COALESCE(comp_off_balance, 0) + v_co
       WHERE id = v_emp RETURNING comp_off_balance INTO v_balance;
      INSERT INTO comp_off_adjustments (tenant_id, profile_id, days, balance_after, note, created_by, effective_date)
      VALUES (p_tenant, v_emp, v_co, v_balance, 'Sandwich rule removed for ' || v_range, p_actor, (SELECT min(d) FROM unnest(p_dates) d));
      INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body)
      VALUES (p_tenant, v_emp, p_actor, 'comp_off_updated', 'Comp off added',
              format('The sandwich rule does not apply to %s. %s comp off day%s back in your balance. Your comp off balance is now %s.',
                     v_range, v_co, CASE WHEN v_co = 1 THEN ' is' ELSE 's are' END, trim_scale(v_balance)));
    END IF;

    FOR v_key, v_days IN SELECT key, value::numeric FROM jsonb_each_text(v_el) LOOP
      SELECT COALESCE(sum(l.days), 0) INTO v_balance FROM leave_ledger l
        JOIN leave_types lt ON lt.id = l.leave_type_id
       WHERE l.profile_id = v_emp AND lt.tenant_id = p_tenant AND lt.name = v_key;
      INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body)
      VALUES (p_tenant, v_emp, p_actor, 'leave_balance_updated', v_key || ' added',
              format('The sandwich rule does not apply to %s. %s %s day%s back in your balance. Your %s balance is now %s.',
                     v_range, trim_scale(v_days), v_key, CASE WHEN v_days = 1 THEN ' is' ELSE 's are' END,
                     v_key, trim_scale(v_balance)));
    END LOOP;
  END LOOP;

  RETURN jsonb_build_object('rows', v_rows, 'moved', v_moved, 'given_back', v_back, 'employees', v_emps);
END;
$$;

REVOKE ALL ON FUNCTION public.undo_sandwich_on_dates(uuid, date[], uuid) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.hr_set_sandwich_exempt_dates(p_from date, p_to date, p_exempt boolean)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_tenant uuid;
  v_dates  date[];
  v_result jsonb := '{}';
  v_req    uuid;
  v_redone int := 0;
BEGIN
  SELECT tenant_id INTO v_tenant FROM profiles
   WHERE id = auth.uid() AND role IN ('admin', 'superadmin');
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Only HR can change the sandwich rule';
  END IF;
  IF p_from IS NULL OR p_to IS NULL THEN
    RAISE EXCEPTION 'Pick a from and a to date';
  END IF;
  IF p_to < p_from THEN
    RAISE EXCEPTION 'The to date is before the from date';
  END IF;
  IF date_trunc('month', p_from) <> date_trunc('month', p_to) THEN
    RAISE EXCEPTION 'Pick dates inside one month';
  END IF;

  SELECT array_agg(d::date ORDER BY d) INTO v_dates FROM generate_series(p_from, p_to, interval '1 day') d;

  -- Row lock: two HR changes at once queue up instead of losing a date.
  PERFORM 1 FROM tenants WHERE id = v_tenant FOR UPDATE;

  IF COALESCE(p_exempt, true) THEN
    UPDATE tenants
       SET sandwich_exempt_dates = (SELECT array_agg(DISTINCT d ORDER BY d)
                                      FROM unnest(COALESCE(sandwich_exempt_dates, '{}') || v_dates) d)
     WHERE id = v_tenant;
    v_result := undo_sandwich_on_dates(v_tenant, v_dates, auth.uid());
  ELSE
    UPDATE tenants
       SET sandwich_exempt_dates = COALESCE((SELECT array_agg(d ORDER BY d)
                                               FROM unnest(sandwich_exempt_dates) d
                                              WHERE NOT (d = ANY (v_dates))), '{}')
     WHERE id = v_tenant;
    -- Back in the rule: run it again for approved full-day leaves that can
    -- reach these dates (a run of off days is at most a week).
    FOR v_req IN
      SELECT id FROM leave_requests
       WHERE tenant_id = v_tenant AND status = 'Approved' AND half_day IS NULL
         AND end_date >= p_from - 8 AND start_date <= p_to + 8
       ORDER BY created_at
    LOOP
      PERFORM apply_leave_sandwich(v_req);
      v_redone := v_redone + 1;
    END LOOP;
    v_result := jsonb_build_object('leaves_rechecked', v_redone);
  END IF;

  RETURN v_result || jsonb_build_object(
    'exempt_dates', (SELECT to_jsonb(sandwich_exempt_dates) FROM tenants WHERE id = v_tenant));
END;
$$;

REVOKE ALL ON FUNCTION public.hr_set_sandwich_exempt_dates(date, date, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.hr_set_sandwich_exempt_dates(date, date, boolean) TO authenticated;

-- ── Raniwala: B2B gets the 9 - 11 Nov holidays; 9 - 11 Nov out of the rule ──
DO $$
DECLARE
  v_tenant uuid;
  v_b2b    uuid;
  v_hr     constant uuid := 'e2a0476b-c353-485f-9964-6ceba8b726e7';
  v_dates  constant date[] := ARRAY['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11']::date[];
  v_added  int;
  v_res    jsonb;
BEGIN
  SELECT id INTO v_tenant FROM tenants WHERE company_name ILIKE '%Raniwala%';
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Raniwala tenant not found -- aborting, nothing changed';
  END IF;
  SELECT id INTO v_b2b FROM outlets WHERE tenant_id = v_tenant AND name ILIKE 'B2B%';
  IF v_b2b IS NULL THEN
    RAISE EXCEPTION 'Raniwala B2B SALES outlet not found -- aborting, nothing changed';
  END IF;

  INSERT INTO holidays (tenant_id, outlet_id, date, name, type)
  VALUES (v_tenant, v_b2b, '2026-11-09', 'Diwali', 'Public Holiday'),
         (v_tenant, v_b2b, '2026-11-10', 'Govardhan Pooja', 'Festival'),
         (v_tenant, v_b2b, '2026-11-11', 'Bhai Dooj', 'Festival')
  ON CONFLICT ON CONSTRAINT holidays_tenant_outlet_date_key DO NOTHING;
  GET DIAGNOSTICS v_added = ROW_COUNT;

  UPDATE tenants
     SET sandwich_exempt_dates = (SELECT array_agg(DISTINCT d ORDER BY d)
                                    FROM unnest(COALESCE(sandwich_exempt_dates, '{}') || v_dates) d)
   WHERE id = v_tenant;

  v_res := undo_sandwich_on_dates(v_tenant, v_dates, v_hr);
  RAISE NOTICE 'Raniwala: % B2B holiday(s) added; 8 - 11 Nov out of the sandwich rule: %', v_added, v_res;
END $$;

NOTIFY pgrst, 'reload schema';
