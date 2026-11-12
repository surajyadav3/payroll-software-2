-- =============================================================
-- Advances: HR can skip a month's instalment (1 Nov 2026).
--
-- User (Raniwala): "if HR wants to skip any advance for an employee through
-- payroll settings, add a skip-the-advance for that month and the system
-- adds a month extra for him to pay - like I skipped Oct, then the Oct
-- instalment is deducted in November payroll, and so on."
--
-- advances.skip_months holds the payroll months ('YYYY-MM') HR skipped.
-- Payroll takes no instalment in a skipped month, so the balance stays as it
-- is and is recovered at the same monthly deduction from the next month on:
-- every skipped month moves the last instalment one month later. Nothing
-- else is stored - the schedule follows from balance / monthly deduction.
--
-- A month can be skipped (or un-skipped) only while the employee's payroll
-- for that month is not processed yet: once a payslip exists the instalment
-- for that month is already settled (revert the payroll to change it).
-- =============================================================

ALTER TABLE public.advances
  ADD COLUMN IF NOT EXISTS skip_months text[] NOT NULL DEFAULT '{}';

COMMENT ON COLUMN public.advances.skip_months IS
  'Payroll months (YYYY-MM) HR skipped: no instalment that month, the balance moves on a month (20261101_2).';

ALTER TABLE public.advances DROP CONSTRAINT IF EXISTS advances_skip_months_format;
ALTER TABLE public.advances ADD CONSTRAINT advances_skip_months_format
  CHECK (array_to_string(skip_months, ',') ~ '^(\d{4}-(0[1-9]|1[0-2])(,\d{4}-(0[1-9]|1[0-2]))*)?$');

CREATE OR REPLACE FUNCTION public.trg_advance_skip_months_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_changed text[];
  v_month   text;
BEGIN
  -- Keep the list tidy: no repeats, in month order.
  NEW.skip_months := COALESCE(ARRAY(SELECT DISTINCT m FROM unnest(NEW.skip_months) m ORDER BY m), '{}');

  -- The months added or removed by this change.
  v_changed := ARRAY(
    (SELECT m FROM unnest(NEW.skip_months) m EXCEPT SELECT m FROM unnest(COALESCE(OLD.skip_months, '{}')) m)
    UNION
    (SELECT m FROM unnest(COALESCE(OLD.skip_months, '{}')) m EXCEPT SELECT m FROM unnest(NEW.skip_months) m)
  );

  FOREACH v_month IN ARRAY v_changed LOOP
    IF EXISTS (
      SELECT 1
      FROM payslips s
      JOIN payrolls p ON p.id = s.payroll_id
      WHERE s.profile_id = NEW.profile_id
        AND p.tenant_id  = NEW.tenant_id
        AND p.year  = split_part(v_month, '-', 1)::int
        AND p.month = split_part(v_month, '-', 2)::int
    ) THEN
      RAISE EXCEPTION 'Payroll for % is already processed for this employee, so its advance instalment cannot be skipped or restored',
        to_char(to_date(v_month || '-01', 'YYYY-MM-DD'), 'Mon YYYY');
    END IF;
  END LOOP;

  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.trg_advance_skip_months_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS advance_skip_months_guard ON public.advances;
CREATE TRIGGER advance_skip_months_guard
  BEFORE INSERT OR UPDATE OF skip_months ON public.advances
  FOR EACH ROW EXECUTE FUNCTION public.trg_advance_skip_months_guard();

NOTIFY pgrst, 'reload schema';
