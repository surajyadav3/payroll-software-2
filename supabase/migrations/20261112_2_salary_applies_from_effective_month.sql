-- =============================================================
-- A salary change applies from its effective month (12 Nov 2026).
--
-- User: "next month hr did my increment so make sure the new gross and ctc
-- will be applicable from the next month effective month and not from this
-- month - don't override it for this month, keep my existing for this month".
--
-- Until now set_employee_salary() overwrote employee_salaries the moment HR
-- saved, whatever the effective date. Payroll already picks a month's salary
-- from employee_salary_history by effective date (web lib/salaryAsOf), but
-- everything that reads the current row (employee list and form, increment
-- modal, reports, payslip pages) showed next month's figures at once.
--
-- Now:
--   * a change effective in a LATER month than the current one (India time)
--     is only recorded in employee_salary_history as `pending`; the
--     employee's current row keeps this month's salary;
--   * apply_due_salary_changes() (daily, 00:05 IST) writes it into
--     employee_salaries once its effective month has started and stamps
--     `applied_at`;
--   * a change effective this month or earlier, or with no date, or the
--     first salary of an employee: unchanged, written at once.
--
-- A month is paid whole on the salary in force on its last day (as payroll
-- does), so "later month" = effective date after this month's last day.
-- Additive only: two columns, one index, one function, one cron job.
-- =============================================================

ALTER TABLE public.employee_salary_history
  ADD COLUMN IF NOT EXISTS pending    boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS applied_at timestamptz;

COMMENT ON COLUMN public.employee_salary_history.pending IS
  'Saved for a later month: not yet in employee_salaries. apply_due_salary_changes() applies it in its effective month.';
COMMENT ON COLUMN public.employee_salary_history.applied_at IS
  'When a change saved for a later month was written into employee_salaries (NULL for changes written at once).';

CREATE INDEX IF NOT EXISTS employee_salary_history_pending_idx
  ON public.employee_salary_history (effective_from) WHERE pending;

-- History: one row per real change, except when a pending change is being
-- applied (its history row already exists).
CREATE OR REPLACE FUNCTION public.trg_employee_salaries_history()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF current_setting('app.salary_skip_history', true) = '1' THEN
    RETURN NEW;
  END IF;

  IF TG_OP = 'UPDATE'
     AND NEW.gross IS NOT DISTINCT FROM OLD.gross
     AND NEW.ctc IS NOT DISTINCT FROM OLD.ctc
     AND NEW.actual_gross IS NOT DISTINCT FROM OLD.actual_gross THEN
    RETURN NEW;
  END IF;

  INSERT INTO employee_salary_history (
    tenant_id, profile_id, gross, ctc, actual_gross,
    prev_gross, prev_ctc, prev_actual_gross,
    effective_from, source, note, changed_by
  ) VALUES (
    NEW.tenant_id, NEW.profile_id, NEW.gross, NEW.ctc, NEW.actual_gross,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.gross END,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.ctc END,
    CASE WHEN TG_OP = 'UPDATE' THEN OLD.actual_gross END,
    NULLIF(current_setting('app.salary_effective_from', true), '')::date,
    COALESCE(NULLIF(current_setting('app.salary_source', true), ''), 'manual'),
    NULLIF(current_setting('app.salary_note', true), ''),
    COALESCE(auth.uid(), NEW.updated_by)
  );
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION public.set_employee_salary(
  p_profile_id      uuid,
  p_gross           numeric DEFAULT NULL,
  p_ctc             numeric DEFAULT NULL,
  p_actual_gross    numeric DEFAULT NULL,
  p_effective_from  date DEFAULT NULL,
  p_source          text DEFAULT 'manual',
  p_note            text DEFAULT NULL
)
RETURNS public.employee_salaries
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_tenant    uuid;
  v_row       employee_salaries;
  v_month_end date := (date_trunc('month', (now() AT TIME ZONE 'Asia/Kolkata')::date) + interval '1 month - 1 day')::date;
BEGIN
  SELECT tenant_id INTO v_tenant FROM profiles WHERE id = p_profile_id;
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;

  IF auth.uid() IS NOT NULL AND NOT (
       my_role() = 'superadmin'
       OR (my_is_employee_hr() AND my_tenant_id() = v_tenant)
     ) THEN
    RAISE EXCEPTION 'Only HR can set an employee''s salary';
  END IF;

  IF COALESCE(p_gross, 0) < 0 OR COALESCE(p_ctc, 0) < 0 OR COALESCE(p_actual_gross, 0) < 0 THEN
    RAISE EXCEPTION 'Salary amounts cannot be negative';
  END IF;

  -- Effective in a later month: keep this month's salary, record the change
  -- as pending. (An employee with no salary yet gets it at once.)
  IF p_effective_from IS NOT NULL AND p_effective_from > v_month_end THEN
    SELECT * INTO v_row FROM employee_salaries WHERE profile_id = p_profile_id FOR UPDATE;
    IF FOUND THEN
      INSERT INTO employee_salary_history (
        tenant_id, profile_id, gross, ctc, actual_gross,
        prev_gross, prev_ctc, prev_actual_gross,
        effective_from, source, note, changed_by, pending, changed_at
      ) VALUES (
        v_row.tenant_id, p_profile_id,
        COALESCE(p_gross, v_row.gross),
        CASE WHEN p_ctc IS NULL THEN v_row.ctc ELSE NULLIF(p_ctc, 0) END,
        CASE WHEN p_actual_gross IS NULL THEN v_row.actual_gross ELSE NULLIF(p_actual_gross, 0) END,
        v_row.gross, v_row.ctc, v_row.actual_gross,
        p_effective_from,
        COALESCE(NULLIF(trim(p_source), ''), 'manual'),
        NULLIF(p_note, ''),
        -- The real moment, so two saves for one month keep their order.
        auth.uid(), true, clock_timestamp()
      );
      RETURN v_row;
    END IF;
  END IF;

  PERFORM set_config('app.salary_source', COALESCE(NULLIF(trim(p_source), ''), 'manual'), true);
  PERFORM set_config('app.salary_note', COALESCE(p_note, ''), true);
  PERFORM set_config('app.salary_effective_from', COALESCE(p_effective_from::text, ''), true);

  INSERT INTO employee_salaries AS s (profile_id, tenant_id, gross, ctc, actual_gross, updated_by, updated_at)
  VALUES (
    p_profile_id, v_tenant, p_gross, NULLIF(p_ctc, 0), NULLIF(p_actual_gross, 0), auth.uid(), now()
  )
  ON CONFLICT (profile_id) DO UPDATE SET
    gross        = COALESCE(p_gross, s.gross),
    ctc          = CASE WHEN p_ctc IS NULL THEN s.ctc ELSE NULLIF(p_ctc, 0) END,
    actual_gross = CASE WHEN p_actual_gross IS NULL THEN s.actual_gross ELSE NULLIF(p_actual_gross, 0) END,
    updated_by   = auth.uid(),
    updated_at   = now()
  RETURNING * INTO v_row;

  PERFORM set_config('app.salary_source', '', true);
  PERFORM set_config('app.salary_note', '', true);
  PERFORM set_config('app.salary_effective_from', '', true);
  RETURN v_row;
END;
$$;

REVOKE ALL ON FUNCTION public.set_employee_salary(uuid, numeric, numeric, numeric, date, text, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_employee_salary(uuid, numeric, numeric, numeric, date, text, text) TO authenticated;

-- Writes every pending change whose effective month has started into
-- employee_salaries, oldest effective date first (same date: saved last
-- wins). Returns how many were applied.
CREATE OR REPLACE FUNCTION public.apply_due_salary_changes()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  v_month_end date := (date_trunc('month', (now() AT TIME ZONE 'Asia/Kolkata')::date) + interval '1 month - 1 day')::date;
  r           employee_salary_history;
  v_count     integer := 0;
BEGIN
  FOR r IN
    SELECT * FROM employee_salary_history
    WHERE pending AND effective_from <= v_month_end
    ORDER BY effective_from, changed_at, id
    FOR UPDATE
  LOOP
    PERFORM set_config('app.salary_skip_history', '1', true);
    UPDATE employee_salaries SET
      gross        = r.gross,
      ctc          = r.ctc,
      actual_gross = r.actual_gross,
      updated_by   = r.changed_by,
      updated_at   = now()
    WHERE profile_id = r.profile_id;
    PERFORM set_config('app.salary_skip_history', '', true);

    UPDATE employee_salary_history SET pending = false, applied_at = now() WHERE id = r.id;
    v_count := v_count + 1;
  END LOOP;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.apply_due_salary_changes() FROM PUBLIC, anon, authenticated;

-- 18:35 UTC = 00:05 IST, every day (so a missed night is caught the next).
SELECT cron.unschedule('salary-apply-due')
WHERE EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'salary-apply-due');
SELECT cron.schedule('salary-apply-due', '35 18 * * *', $$ SELECT public.apply_due_salary_changes(); $$);
