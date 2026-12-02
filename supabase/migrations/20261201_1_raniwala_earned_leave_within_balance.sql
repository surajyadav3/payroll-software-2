-- =============================================================
-- Raniwala: no Earned Leave without balance; past the balance it splits
-- (1 Dec 2026)
--
-- User (2026-12-01): "if they dont have earned leave balance they cant apply
-- for the el leaves only unpaid will be applied from there end and like if
-- they have 3 balance and they applied for 5 days leaves so make sure there 2
-- days should automatically goes into unpaid days and in system unpaid leaves
-- means no paid days count".
--
-- (An earlier draft of this file, never applied, refused every Earned Leave
-- request bigger than the balance. Replaced by this one.)
--
-- * Available = 0 (ledger balance - days held by the employee's other
--   Pending / Approved-not-yet-ledgered Earned Leave requests, exactly as the
--   apply form's preview raniwala_earned_leave_split shows it): an employee
--   (or their L1 SPOC applying for them) cannot submit, or move the dates of,
--   an Earned Leave request. They apply for Unpaid Leave instead. A half day
--   needs 0.5 available.
-- * Some balance but not enough: accepted, the balance covers the first days
--   and the rest are unpaid_days (Loss of Pay) - 20261115_5, unchanged. The
--   employee is told which days by trg_notify_leave_unpaid_days, payroll
--   (src/lib/paidDays.js) does not pay them, the ledger never goes below zero
--   for them.
-- * HR (admin / superadmin of the company) and server-side jobs (no
--   auth.uid()) are not blocked; HR's own entries keep the split.
--
-- Body = the LIVE trg_leave_unpaid_days of 1 Dec 2026 (20261128_4 keep-split
-- switch + 20261128_5 restore re-split) with only the 20261201_1 part added.
-- =============================================================

CREATE OR REPLACE FUNCTION public.trg_leave_unpaid_days()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_split  jsonb;
  v_avail  numeric;
  v_fmt    text;
BEGIN
  IF COALESCE(current_setting('app.leave_keep_split', true), 'off') = 'on' THEN
    NEW.unpaid_days := COALESCE(NEW.unpaid_days, 0);
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND (NEW.start_date, NEW.end_date, NEW.half_day, NEW.leave_type)
         IS NOT DISTINCT FROM (OLD.start_date, OLD.end_date, OLD.half_day, OLD.leave_type)
     -- 20261128_5: a cancelled leave approved again is split afresh.
     AND NOT (OLD.status = 'Cancelled' AND NEW.status = 'Approved') THEN
    NEW.unpaid_days := OLD.unpaid_days;
    RETURN NEW;
  END IF;
  NEW.unpaid_days := 0;
  IF NEW.leave_type = 'Earned Leave' AND NEW.end_date >= NEW.start_date
     AND EXISTS (SELECT 1 FROM tenants WHERE id = NEW.tenant_id AND company_name ILIKE '%Raniwala%') THEN
    v_split := raniwala_earned_leave_split_core(
      NEW.profile_id, NEW.start_date, NEW.end_date, NEW.id, NEW.half_day);
    NEW.unpaid_days := (v_split ->> 'unpaid_days')::int;

    -- 20261201_1: nothing of it covered by the balance -> the employee / L1
    -- SPOC applies for Unpaid Leave instead. Partly covered -> split above.
    -- HR and server jobs keep the split.
    IF COALESCE((v_split ->> 'paid_days')::numeric, 0) <= 0
       AND NEW.status IS DISTINCT FROM 'Cancelled'
       AND auth.uid() IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM profiles
                        WHERE id = auth.uid() AND tenant_id = NEW.tenant_id
                          AND role IN ('admin', 'superadmin')) THEN
      v_avail := GREATEST((v_split ->> 'available')::numeric, 0);
      v_fmt := CASE WHEN v_avail = trunc(v_avail) THEN trunc(v_avail)::text ELSE round(v_avail, 1)::text END;
      RAISE EXCEPTION USING
        ERRCODE = 'check_violation',
        MESSAGE = 'No Earned Leave balance: ' || v_fmt || ' day' || CASE WHEN v_avail = 1 THEN '' ELSE 's' END
          || ' available'
          || CASE WHEN (v_split ->> 'held')::numeric > 0 THEN ' after your leave awaiting approval' ELSE '' END
          || CASE WHEN NEW.half_day IS NOT NULL AND v_avail > 0 THEN ' (a half day needs 0.5)' ELSE '' END
          || '. Apply for ' || CASE WHEN NEW.half_day IS NOT NULL THEN 'this half day' ELSE 'these days' END
          || ' as Unpaid Leave instead.';
    END IF;
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE ALL ON FUNCTION public.trg_leave_unpaid_days() FROM PUBLIC, anon, authenticated;
