-- =============================================================
-- Raniwala: Earned Leave balance never goes below zero (2 Dec 2026)
--
-- User (2026-12-02): two leaves of one employee approved at the same moment,
-- or the after-commit re-split (20261202_1) failing, could still take the
-- balance below zero - "fix this it should not be happened".
--
-- 1. trg_z_leave_el_approval_cap (BEFORE INSERT / UPDATE on leave_requests,
--    named to run after trg_enforce_leave_dual_approval, which is where a
--    request turns 'Approved'): when an Earned Leave request becomes Approved
--    (or an approved one's dates change), it locks the employee's Earned
--    Leave (the same per-employee lock raniwala_resplit_earned_leave takes)
--    and checks its paid days against the balance at that moment. Paid days
--    the balance cannot cover become unpaid_days, and the employee is told.
--    A second approval at the same moment waits for the first to commit,
--    then sees its deduction - so two approvals can never both use the same
--    days. This does not depend on the after-commit re-split at all.
-- 2. trg_z_leave_ledger_el_never_negative (BEFORE INSERT / UPDATE on
--    leave_ledger, after trg_leave_ledger_half_day): last line of defence -
--    an Earned Leave deduction for a leave request that would take the
--    balance below zero is refused with an error, so nothing is approved.
--    With (1) in place it should never fire.
--
-- Balance = sum of the employee's Earned Leave ledger. "Room" for a request
-- = balance - paid days of other Approved requests not on the ledger yet.
-- Not covered here: HR's own "Deduct" on Leave Balances (no leave request),
-- and balances that were already negative before 1 Dec.
-- =============================================================

CREATE OR REPLACE FUNCTION public.trg_raniwala_el_approval_cap()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_type  uuid;
  v_bal   numeric;
  v_held  numeric;
  v_room  numeric;
  v_days  integer;
  v_paid  numeric;
  v_max   numeric;
  v_new   integer;
  v_range text;
BEGIN
  IF NEW.leave_type IS DISTINCT FROM 'Earned Leave' OR NEW.status IS DISTINCT FROM 'Approved'
     OR NEW.end_date < NEW.start_date THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.status = 'Approved'
     AND (NEW.start_date, NEW.end_date, NEW.half_day, NEW.leave_type, NEW.unpaid_days)
         IS NOT DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.half_day, OLD.leave_type, OLD.unpaid_days) THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM tenants WHERE id = NEW.tenant_id AND company_name ILIKE '%Raniwala%') THEN
    RETURN NEW;
  END IF;
  SELECT id INTO v_type FROM leave_types WHERE tenant_id = NEW.tenant_id AND name = 'Earned Leave' LIMIT 1;
  IF v_type IS NULL THEN RETURN NEW; END IF;

  -- One approval / re-split of this employee's Earned Leave at a time.
  PERFORM pg_advisory_xact_lock(hashtext('raniwala_el_resplit:' || NEW.profile_id::text));

  -- Already taken off the ledger (e.g. the re-split converting unpaid days):
  -- that deduction was checked when it was written.
  IF EXISTS (SELECT 1 FROM leave_ledger WHERE leave_request_id = NEW.id) THEN
    RETURN NEW;
  END IF;

  SELECT COALESCE(sum(l.days), 0) INTO v_bal
    FROM leave_ledger l WHERE l.profile_id = NEW.profile_id AND l.leave_type_id = v_type;
  SELECT COALESCE(sum(CASE WHEN r.half_day IS NOT NULL THEN CASE WHEN r.unpaid_days > 0 THEN 0 ELSE 0.5 END
                           ELSE (r.end_date - r.start_date) + 1 - r.unpaid_days END), 0) INTO v_held
    FROM leave_requests r
   WHERE r.profile_id = NEW.profile_id AND r.leave_type = 'Earned Leave' AND r.status = 'Approved'
     AND r.id IS DISTINCT FROM NEW.id
     AND NOT EXISTS (SELECT 1 FROM leave_ledger l WHERE l.leave_request_id = r.id);
  v_room := v_bal - v_held;
  v_days := (NEW.end_date - NEW.start_date) + 1;

  IF NEW.half_day IS NOT NULL THEN
    IF COALESCE(NEW.unpaid_days, 0) > 0 OR v_room >= 0.5 THEN RETURN NEW; END IF;
    v_new := LEAST(v_days, 1);
  ELSE
    v_paid := v_days - COALESCE(NEW.unpaid_days, 0);
    v_max := LEAST(v_days, GREATEST(floor(v_room), 0));
    IF v_paid <= v_max THEN RETURN NEW; END IF;
    v_new := v_days - v_max::int;
  END IF;

  NEW.unpaid_days := v_new;

  -- A new request is told by trg_notify_leave_unpaid_days; tell the employee
  -- here when an existing one is approved with fewer paid days than it showed.
  IF TG_OP = 'UPDATE' THEN
    v_range := CASE WHEN NEW.half_day IS NOT NULL THEN to_char(NEW.start_date, 'DD Mon') || ' (half day)'
                    WHEN v_days = 1 THEN to_char(NEW.start_date, 'DD Mon')
                    ELSE to_char(NEW.start_date, 'DD Mon') || ' - ' || to_char(NEW.end_date, 'DD Mon') END;
    INSERT INTO app_notifications (tenant_id, profile_id, actor_id, type, title, body, link_key, related_id)
    VALUES (NEW.tenant_id, NEW.profile_id, NEW.profile_id, 'leave_unpaid_days',
            'Part of your leave will be unpaid',
            'Your leave ' || v_range || ' is approved. Your Earned Leave balance at approval covered '
              || CASE WHEN NEW.half_day IS NOT NULL THEN 'none of it'
                      ELSE (v_days - v_new) || ' of the ' || v_days || ' days' END
              || ', so ' || CASE WHEN NEW.half_day IS NOT NULL THEN 'the half day'
                                 ELSE v_new || ' day' || CASE WHEN v_new = 1 THEN '' ELSE 's' END END
              || ' will be Unpaid Leave (Loss of Pay).',
            'leave_requests', NEW.id);
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_raniwala_el_approval_cap() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_z_leave_el_approval_cap ON public.leave_requests;
CREATE TRIGGER trg_z_leave_el_approval_cap
  BEFORE INSERT OR UPDATE ON public.leave_requests
  FOR EACH ROW EXECUTE FUNCTION trg_raniwala_el_approval_cap();

-- ── Last line of defence on the ledger ──
CREATE OR REPLACE FUNCTION public.trg_raniwala_ledger_el_never_negative()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_bal numeric;
BEGIN
  IF NEW.leave_request_id IS NULL OR NEW.days >= 0 THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.days >= OLD.days THEN
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM leave_types lt JOIN tenants t ON t.id = lt.tenant_id
                  WHERE lt.id = NEW.leave_type_id AND lt.name = 'Earned Leave'
                    AND t.company_name ILIKE '%Raniwala%') THEN
    RETURN NEW;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('raniwala_el_resplit:' || NEW.profile_id::text));

  SELECT COALESCE(sum(l.days), 0) INTO v_bal
    FROM leave_ledger l
   WHERE l.profile_id = NEW.profile_id AND l.leave_type_id = NEW.leave_type_id
     AND l.id IS DISTINCT FROM NEW.id;
  IF v_bal + NEW.days < 0 THEN
    RAISE EXCEPTION USING
      ERRCODE = 'check_violation',
      MESSAGE = 'Not enough Earned Leave balance: ' || trim_scale(v_bal) || ' available, this needs '
                || trim_scale(-NEW.days) || '. Nothing was changed - please refresh and try again.';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_raniwala_ledger_el_never_negative() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_z_leave_ledger_el_never_negative ON public.leave_ledger;
CREATE TRIGGER trg_z_leave_ledger_el_never_negative
  BEFORE INSERT OR UPDATE ON public.leave_ledger
  FOR EACH ROW EXECUTE FUNCTION trg_raniwala_ledger_el_never_negative();
