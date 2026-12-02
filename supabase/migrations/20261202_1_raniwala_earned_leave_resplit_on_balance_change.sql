-- =============================================================
-- Raniwala: unpaid Earned Leave days become paid when the balance catches up
-- (2 Dec 2026)
--
-- User (2026-12-02): an employee applies in late November for 1-2 Dec with 1
-- day of balance -> 1 paid + 1 unpaid (20261115_5). On 1 Dec the monthly
-- credit of 1.5 brings the balance to 2.5, so both days should be paid:
-- "at the time of approval or showing request ... if it meets the proper or
-- exact balance so make them as both paid leaves instead of remaining it
-- unpaid".
--
-- raniwala_resplit_earned_leave(profile) re-splits one employee's Earned
-- Leave against the balance as it is NOW, oldest request first (the order
-- they were applied in, the same first-come order the apply-time split uses):
--   * Pending requests: unpaid_days worked out afresh (fewer when the balance
--     grew, more only if it really dropped - the ledger never goes negative).
--   * Approved requests already taken off the ledger whose unpaid days all
--     fall in this month or later (payroll for the month not run yet): unpaid days
--     the balance now covers become paid - an extra 'Deduction' line for the
--     request (HR's cancel / edit of the leave removes it with the rest) and
--     unpaid_days lowered. Never the other way round, and never for an
--     earlier month.
--   * The employee is told which leave changed.
--
-- It runs, at the end of the transaction (deferred constraint triggers, so
-- HR's multi-step changes are seen finished), whenever:
--   * an Earned Leave ledger line is added / changed / removed (monthly
--     credit, HR add / deduct, a leave approved, cancelled or edited);
--   * an Earned Leave request is approved, rejected or cancelled (days it
--     held are freed, and approval re-checks it against today's balance).
-- A failure there is logged as a warning and never blocks the action itself.
--
-- The rows it changes are written with app.leave_keep_split (the split
-- trigger keeps the value given) and app.leave_hr_change (the stage guard
-- leaves the approval columns alone) on for those statements only.
--
-- At the end every Raniwala employee is re-split once, so requests like the
-- ones made before the 1 Dec credit are put right now.
-- =============================================================

CREATE OR REPLACE FUNCTION public.raniwala_resplit_earned_leave(p_profile_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tenant   uuid;
  v_type     uuid;
  v_bal      numeric;
  v_held     numeric;
  v_avail    numeric;
  v_month    date := date_trunc('month', (now() AT TIME ZONE 'Asia/Kolkata'))::date;
  r          record;
  v_days     integer;
  v_paid     numeric;
  v_new      integer;
  v_conv     integer;
  v_changed  integer := 0;
  v_keep     text;
  v_hrc      text;
  v_range    text;
  v_title    text;
  v_body     text;
BEGIN
  SELECT p.tenant_id INTO v_tenant
    FROM profiles p JOIN tenants t ON t.id = p.tenant_id
   WHERE p.id = p_profile_id AND t.company_name ILIKE '%Raniwala%';
  IF v_tenant IS NULL THEN RETURN 0; END IF;
  SELECT id INTO v_type FROM leave_types WHERE tenant_id = v_tenant AND name = 'Earned Leave' LIMIT 1;
  IF v_type IS NULL THEN RETURN 0; END IF;

  PERFORM pg_advisory_xact_lock(hashtext('raniwala_el_resplit:' || p_profile_id::text));

  SELECT COALESCE(sum(l.days), 0) INTO v_bal
    FROM leave_ledger l WHERE l.profile_id = p_profile_id AND l.leave_type_id = v_type;
  -- Approved but not on the ledger yet: held as they stand.
  SELECT COALESCE(sum(CASE WHEN r2.half_day IS NOT NULL THEN CASE WHEN r2.unpaid_days > 0 THEN 0 ELSE 0.5 END
                           ELSE (r2.end_date - r2.start_date) + 1 - r2.unpaid_days END), 0) INTO v_held
    FROM leave_requests r2
   WHERE r2.profile_id = p_profile_id AND r2.leave_type = 'Earned Leave' AND r2.status = 'Approved'
     AND NOT EXISTS (SELECT 1 FROM leave_ledger l WHERE l.leave_request_id = r2.id);
  v_avail := v_bal - v_held;

  v_keep := current_setting('app.leave_keep_split', true);
  v_hrc  := current_setting('app.leave_hr_change', true);

  FOR r IN
    SELECT lr.*
      FROM leave_requests lr
     WHERE lr.profile_id = p_profile_id AND lr.leave_type = 'Earned Leave'
       AND lr.end_date >= lr.start_date
       AND (lr.status = 'Pending'
            -- every unpaid day (the last unpaid_days dates) in this month or later
            OR (lr.status = 'Approved' AND lr.unpaid_days > 0
                AND lr.end_date - lr.unpaid_days + 1 >= v_month
                AND EXISTS (SELECT 1 FROM leave_ledger l WHERE l.leave_request_id = lr.id)))
     ORDER BY lr.created_at, lr.id
  LOOP
    v_days := (r.end_date - r.start_date) + 1;
    v_range := CASE WHEN r.half_day IS NOT NULL THEN to_char(r.start_date, 'DD Mon') || ' (half day)'
                    WHEN v_days = 1 THEN to_char(r.start_date, 'DD Mon')
                    ELSE to_char(r.start_date, 'DD Mon') || ' - ' || to_char(r.end_date, 'DD Mon') END;
    v_title := NULL;

    IF r.status = 'Pending' THEN
      IF r.half_day IS NOT NULL THEN
        v_new := CASE WHEN v_avail >= 0.5 THEN 0 ELSE LEAST(v_days, 1) END;
        v_paid := CASE WHEN v_new = 0 THEN 0.5 ELSE 0 END;
      ELSE
        v_paid := LEAST(v_days, GREATEST(floor(v_avail), 0)::int);
        v_new := v_days - v_paid::int;
      END IF;
      v_avail := v_avail - v_paid;

      IF v_new IS DISTINCT FROM r.unpaid_days THEN
        PERFORM set_config('app.leave_keep_split', 'on', true);
        PERFORM set_config('app.leave_hr_change', 'on', true);
        UPDATE leave_requests SET unpaid_days = v_new WHERE id = r.id;
        PERFORM set_config('app.leave_keep_split', COALESCE(v_keep, ''), true);
        PERFORM set_config('app.leave_hr_change', COALESCE(v_hrc, ''), true);
        v_changed := v_changed + 1;
        IF v_new < r.unpaid_days THEN
          v_title := CASE WHEN v_new = 0 THEN 'Your leave is now fully paid' ELSE 'More of your leave is now paid' END;
          v_body := 'Your Earned Leave balance now covers '
            || CASE WHEN v_new = 0 THEN 'all of your leave ' || v_range || ' - no unpaid days.'
                    ELSE v_paid || ' of the ' || v_days || ' days of your leave ' || v_range || '; '
                         || v_new || ' day' || CASE WHEN v_new = 1 THEN '' ELSE 's' END || ' still unpaid.' END;
        ELSE
          v_title := 'Part of your leave will be unpaid';
          v_body := 'Your Earned Leave balance changed: of your leave ' || v_range || ', '
            || v_new || ' day' || CASE WHEN v_new = 1 THEN '' ELSE 's' END
            || ' will now be Unpaid Leave (Loss of Pay).';
        END IF;
      END IF;

    ELSE
      -- Approved, ledgered, unpaid days in this month or later.
      IF r.half_day IS NOT NULL THEN
        v_conv := CASE WHEN v_avail >= 0.5 THEN 1 ELSE 0 END;
        v_paid := v_conv * 0.5;
      ELSE
        v_conv := LEAST(r.unpaid_days, GREATEST(floor(v_avail), 0)::int);
        v_paid := v_conv;
      END IF;
      IF v_conv > 0 THEN
        v_avail := v_avail - v_paid;
        INSERT INTO leave_ledger (tenant_id, profile_id, leave_type_id, entry_type, days, effective_date,
                                  leave_request_id, note, created_by)
        VALUES (r.tenant_id, r.profile_id, v_type, 'Deduction', -v_paid,
                r.end_date - r.unpaid_days + 1, r.id,
                'Unpaid days now covered by the Earned Leave balance', auth.uid());
        PERFORM set_config('app.leave_keep_split', 'on', true);
        PERFORM set_config('app.leave_hr_change', 'on', true);
        UPDATE leave_requests SET unpaid_days = r.unpaid_days - v_conv WHERE id = r.id;
        PERFORM set_config('app.leave_keep_split', COALESCE(v_keep, ''), true);
        PERFORM set_config('app.leave_hr_change', COALESCE(v_hrc, ''), true);
        v_changed := v_changed + 1;
        v_title := CASE WHEN r.unpaid_days - v_conv = 0 THEN 'Your leave is now fully paid' ELSE 'More of your leave is now paid' END;
        v_body := 'Your Earned Leave balance now covers '
          || CASE WHEN r.unpaid_days - v_conv = 0 THEN 'all of your approved leave ' || v_range || ' - no unpaid days.'
                  ELSE v_conv || ' more day' || CASE WHEN v_conv = 1 THEN '' ELSE 's' END || ' of your approved leave '
                       || v_range || '; ' || (r.unpaid_days - v_conv) || ' still unpaid.' END;
      END IF;
    END IF;

    IF v_title IS NOT NULL THEN
      INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
      VALUES (r.tenant_id, r.profile_id, r.profile_id, 'leave_request_updated', v_title, v_body, 'leave_requests', r.id);
    END IF;
  END LOOP;

  RETURN v_changed;
END;
$function$;
REVOKE ALL ON FUNCTION public.raniwala_resplit_earned_leave(uuid) FROM PUBLIC, anon, authenticated;

-- ── Ledger changes (credit, HR add / deduct, approval, cancel, edit) ──
CREATE OR REPLACE FUNCTION public.trg_raniwala_el_resplit_ledger()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_profile uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.profile_id ELSE NEW.profile_id END;
  v_type    uuid := CASE WHEN TG_OP = 'DELETE' THEN OLD.leave_type_id ELSE NEW.leave_type_id END;
BEGIN
  IF EXISTS (SELECT 1 FROM leave_types lt JOIN tenants t ON t.id = lt.tenant_id
              WHERE lt.id = v_type AND lt.name = 'Earned Leave' AND t.company_name ILIKE '%Raniwala%') THEN
    BEGIN
      PERFORM raniwala_resplit_earned_leave(v_profile);
    EXCEPTION WHEN others THEN
      RAISE WARNING 'raniwala_resplit_earned_leave(%) failed: %', v_profile, SQLERRM;
    END;
  END IF;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_raniwala_el_resplit_ledger() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS zz_raniwala_el_resplit ON public.leave_ledger;
CREATE CONSTRAINT TRIGGER zz_raniwala_el_resplit
  AFTER INSERT OR UPDATE OR DELETE ON public.leave_ledger
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION trg_raniwala_el_resplit_ledger();

-- ── A request approved, rejected or cancelled ──
CREATE OR REPLACE FUNCTION public.trg_raniwala_el_resplit_request()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  BEGIN
    PERFORM raniwala_resplit_earned_leave(NEW.profile_id);
  EXCEPTION WHEN others THEN
    RAISE WARNING 'raniwala_resplit_earned_leave(%) failed: %', NEW.profile_id, SQLERRM;
  END;
  RETURN NULL;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_raniwala_el_resplit_request() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS zz_raniwala_el_resplit_request ON public.leave_requests;
CREATE CONSTRAINT TRIGGER zz_raniwala_el_resplit_request
  AFTER UPDATE OF status ON public.leave_requests
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW.leave_type = 'Earned Leave' AND NEW.status IS DISTINCT FROM OLD.status
        AND NEW.status IN ('Approved', 'Rejected', 'Cancelled'))
  EXECUTE FUNCTION trg_raniwala_el_resplit_request();

-- ── Put today's requests right (e.g. those made before the 1 Dec credit) ──
DO $$
DECLARE
  r record;
  n integer := 0;
BEGIN
  FOR r IN
    SELECT DISTINCT lr.profile_id
      FROM leave_requests lr JOIN tenants t ON t.id = lr.tenant_id
     WHERE t.company_name ILIKE '%Raniwala%' AND lr.leave_type = 'Earned Leave'
       AND (lr.status = 'Pending'
            OR (lr.status = 'Approved' AND lr.unpaid_days > 0
                AND lr.end_date - lr.unpaid_days + 1 >= date_trunc('month', (now() AT TIME ZONE 'Asia/Kolkata'))::date))
  LOOP
    n := n + raniwala_resplit_earned_leave(r.profile_id);
  END LOOP;
  RAISE NOTICE 'raniwala_resplit_earned_leave: % request(s) re-split', n;
END;
$$;
